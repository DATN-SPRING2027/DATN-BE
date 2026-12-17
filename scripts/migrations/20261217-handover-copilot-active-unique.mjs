import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import {
  COPILOT_PLANS_COLLECTION,
  HANDOVER_DATABASE,
  planHandoverCopilotActiveUniqueMigration,
} from './handover-copilot-active-unique.plan.mjs';

const apply = process.argv.includes('--apply');
const rollback = process.argv.includes('--rollback');
const dryRun = process.argv.includes('--dry-run');
const expectedHash = process.argv
  .find((value) => value.startsWith('--expected-report-sha256='))
  ?.split('=')[1];

if (apply && rollback) {
  throw new Error('Choose either --apply or --rollback');
}

const executeMutation = (apply || rollback) && !dryRun;
if (executeMutation && !expectedHash) {
  throw new Error(
    rollback
      ? 'Rollback execution requires a reviewed rollback dry-run report SHA-256. Run with --rollback --dry-run first, then pass --rollback --expected-report-sha256=<hash>.'
      : 'Apply execution requires a reviewed dry-run report SHA-256. Run without --apply (or with --dry-run) first, then pass --apply --expected-report-sha256=<hash>.',
  );
}
if (!process.env.MONGODB_URI) {
  throw new Error('MONGODB_URI must be provided by the invoking process');
}

const databaseName =
  process.env.HANDOVER_DATABASE_NAME || HANDOVER_DATABASE;
const targetFingerprint = createHash('sha256')
  .update(`${process.env.MONGODB_URI}\n${databaseName}`)
  .digest('hex');

const connection = mongoose.createConnection(process.env.MONGODB_URI, {
  dbName: databaseName,
  autoIndex: false,
  serverSelectionTimeoutMS: 5000,
});

async function inspect(db) {
  const listed = await db
    .listCollections({ name: COPILOT_PLANS_COLLECTION })
    .toArray();
  const objectType = listed.length ? listed[0].type : null;
  const collection = db.collection(COPILOT_PLANS_COLLECTION);
  const indexes = objectType === 'collection' ? await collection.indexes() : [];
  const documentCount =
    objectType === 'collection' ? await collection.countDocuments() : 0;

  let duplicateActiveScopes = [];
  if (objectType === 'collection') {
    const agg = await collection
      .aggregate([
        { $match: { status: 'ACTIVE' } },
        {
          $group: {
            _id: {
              organizationId: '$organizationId',
              projectId: '$projectId',
              handoverId: '$handoverId',
              schemaVersion: '$schemaVersion',
            },
            count: { $sum: 1 },
            planIds: { $push: { $toString: '$_id' } },
          },
        },
        { $match: { count: { $gt: 1 } } },
        {
          $sort: {
            '_id.organizationId': 1,
            '_id.projectId': 1,
            '_id.handoverId': 1,
          },
        },
      ])
      .toArray();
    duplicateActiveScopes = agg.map((row) => ({
      organizationId: String(row._id.organizationId),
      projectId: String(row._id.projectId),
      handoverId: String(row._id.handoverId),
      schemaVersion: row._id.schemaVersion ?? 1,
      activeCount: row.count,
      planIds: row.planIds.sort(),
    }));
  }

  return planHandoverCopilotActiveUniqueMigration(
    {
      databaseName: db.databaseName,
      targetFingerprint,
      collection: {
        objectType,
        documentCount,
        indexes,
        duplicateActiveScopes,
      },
    },
    { rollback },
  );
}

try {
  await connection.asPromise();
  const db = connection.db;
  if (!db || db.databaseName !== databaseName) {
    throw new Error(
      'Connected handover database does not match the configured target',
    );
  }
  const plan = await inspect(db);
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);

  if (executeMutation) {
    if (!plan.clean || expectedHash !== plan.reportSha256) {
      throw new Error(
        'Migration refused: report is not clean or SHA-256 hash differs',
      );
    }

    if (apply && plan.createCollection) {
      await db.createCollection(COPILOT_PLANS_COLLECTION);
    }
    const collection = db.collection(COPILOT_PLANS_COLLECTION);
    if (apply && plan.index.action === 'CREATE') {
      await collection.createIndex(plan.index.key, {
        name: plan.index.name,
        ...(plan.index.options ?? {}),
      });
    }
    if (rollback && plan.index.action === 'DROP') {
      await collection.dropIndex(plan.index.name);
    }

    const verification = await inspect(db);
    if (!verification.clean) {
      throw new Error('Handover Copilot active-unique migration verification failed');
    }
    if (apply && verification.index.action !== 'KEEP') {
      throw new Error(
        'Handover Copilot active-unique apply verification failed',
      );
    }
    if (rollback && verification.index.action !== 'SKIP') {
      throw new Error(
        'Handover Copilot active-unique rollback verification failed',
      );
    }
    process.stdout.write(
      `${JSON.stringify({ verified: true, mode: verification.mode, reportSha256: verification.reportSha256 }, null, 2)}\n`,
    );
  }
} finally {
  await connection.close();
}
