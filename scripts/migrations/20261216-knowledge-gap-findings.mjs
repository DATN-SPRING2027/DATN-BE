import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import {
  DESIRED_KNOWLEDGE_GAP_COLLECTIONS,
  planKnowledgeGapFindingsMigration,
} from './knowledge-gap-findings.plan.mjs';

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
  process.env.LIFECYCLE_DATABASE_NAME || 'continuum_lifecycle';
const targetFingerprint = createHash('sha256')
  .update(`${process.env.MONGODB_URI}\n${databaseName}`)
  .digest('hex');

const connection = mongoose.createConnection(process.env.MONGODB_URI, {
  dbName: databaseName,
  autoIndex: false,
  serverSelectionTimeoutMS: 5000,
});

async function inspect(db) {
  const collections = {};
  for (const collectionName of Object.keys(DESIRED_KNOWLEDGE_GAP_COLLECTIONS)) {
    const listed = await db
      .listCollections({ name: collectionName })
      .toArray();
    const objectType = listed.length ? listed[0].type : null;
    const collection = db.collection(collectionName);
    const indexes =
      objectType === 'collection' ? await collection.indexes() : [];
    const documentCount =
      objectType === 'collection' ? await collection.countDocuments() : 0;
    collections[collectionName] = { objectType, documentCount, indexes };
  }
  return planKnowledgeGapFindingsMigration(
    {
      databaseName: db.databaseName,
      targetFingerprint,
      collections,
    },
    { rollback },
  );
}

try {
  await connection.asPromise();
  const db = connection.db;
  if (!db || db.databaseName !== databaseName) {
    throw new Error(
      'Connected lifecycle database does not match the configured target',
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

    for (const colPlan of plan.collections) {
      if (apply && colPlan.createCollection) {
        await db.createCollection(colPlan.collectionName);
      }
      const collection = db.collection(colPlan.collectionName);
      for (const index of colPlan.desiredIndexes) {
        if (apply && index.action === 'CREATE') {
          await collection.createIndex(index.key, {
            name: index.name,
            ...(index.options ?? {}),
          });
        }
        if (rollback && index.action === 'DROP') {
          await collection.dropIndex(index.name);
        }
      }
    }

    const verification = await inspect(db);
    if (!verification.clean) {
      throw new Error('Knowledge Gap migration verification failed');
    }
    for (const colPlan of verification.collections) {
      if (
        apply &&
        colPlan.desiredIndexes.some((index) => index.action !== 'KEEP')
      ) {
        throw new Error(
          `Knowledge Gap apply verification failed on ${colPlan.collectionName}`,
        );
      }
      if (
        rollback &&
        colPlan.desiredIndexes.some((index) => index.action !== 'SKIP')
      ) {
        throw new Error(
          `Knowledge Gap rollback verification failed on ${colPlan.collectionName}`,
        );
      }
    }
    process.stdout.write(
      `Verified Knowledge Gap additive indexes ${apply ? 'installed' : 'removed'}; existing collections and documents were preserved.\n`,
    );
  }
} finally {
  await connection.close();
}
