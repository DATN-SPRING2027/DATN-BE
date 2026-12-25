import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { DATABASE, validateTarget } from './handover-v2.plan.mjs';
import {
  COLLECTION,
  planFollowupOpenUnique,
} from './handover-followup-open-unique.plan.mjs';

/** Read-only. Reports counts and index definitions, never document content. */
export async function inspectFollowupIndexes(
  db,
  { rollback = false, targetFingerprint = 'isolated-test' } = {},
) {
  const collection = db.collection(COLLECTION);
  const exists = Boolean(await db.listCollections({ name: COLLECTION }).next());
  const countItemsWithMany = async (match) => {
    const [row] = await collection
      .aggregate([
        { $match: { schemaVersion: 2, ...match } },
        {
          $group: {
            _id: {
              handoverId: '$handoverId',
              revisionId: '$revisionId',
              itemId: '$itemId',
            },
            count: { $sum: 1 },
          },
        },
        { $match: { count: { $gt: 1 } } },
        { $count: 'items' },
      ])
      .toArray();
    return row?.items ?? 0;
  };
  return planFollowupOpenUnique(
    {
      databaseName: db.databaseName,
      targetFingerprint,
      exists,
      indexes: exists ? await collection.indexes() : [],
      itemsWithManyOpen: await countItemsWithMany({ status: 'OPEN' }),
      itemsWithMany: await countItemsWithMany({}),
    },
    { rollback },
  );
}

export async function migrateFollowupIndexes(
  db,
  {
    apply = false,
    rollback = false,
    expectedReportSha256,
    targetFingerprint,
  } = {},
) {
  const options = { rollback, targetFingerprint };
  const plan = await inspectFollowupIndexes(db, options);
  if (!apply) return { ...plan, applied: false };
  if (!expectedReportSha256 || expectedReportSha256 !== plan.reportSha256)
    throw new Error('Reviewed report changed; run dry-run and review again');
  if (plan.blockers.length)
    throw new Error('Migration blocked by preflight; no writes performed');
  const collection = db.collection(COLLECTION);
  for (const { key, ...indexOptions } of plan.create)
    await collection.createIndex(key, indexOptions);
  for (const name of plan.drop) await collection.dropIndex(name);
  const after = await inspectFollowupIndexes(db, options);
  if (after.blockers.length || after.create.length || after.drop.length)
    throw new Error('Post-apply verification failed; inspect a new dry-run');
  return { ...after, applied: true };
}

export function parseArguments(args) {
  const hashes = args.filter((arg) =>
    /^--expected-report-sha256=[a-f0-9]{64}$/.test(arg),
  );
  const flags = args.filter((arg) => !hashes.includes(arg));
  if (
    hashes.length > 1 ||
    new Set(flags).size !== flags.length ||
    flags.some(
      (arg) =>
        !['--apply', '--rollback', '--allow-shared-database'].includes(arg),
    )
  )
    throw new Error('Unknown or duplicate migration argument');
  const apply = flags.includes('--apply');
  if (apply && !hashes.length)
    throw new Error('Apply requires --expected-report-sha256');
  return {
    apply,
    rollback: flags.includes('--rollback'),
    allowShared: flags.includes('--allow-shared-database'),
    expectedReportSha256: hashes[0]?.split('=')[1],
  };
}

async function run() {
  const options = parseArguments(process.argv.slice(2));
  const uri = process.env.HANDOVER_MONGODB_URI;
  if (!uri)
    throw new Error('HANDOVER_MONGODB_URI is required; .env is never loaded');
  const target = validateTarget(uri, options.allowShared);
  if (
    !target.loopback &&
    process.env.HANDOVER_MIGRATION_CONFIRM_DATABASE !== DATABASE
  )
    throw new Error('Shared target requires explicit confirmation');
  const client = new mongoose.mongo.MongoClient(uri, {
    serverSelectionTimeoutMS: 5000,
    appName: 'handover-followup-open-unique',
  });
  try {
    await client.connect();
    const report = await migrateFollowupIndexes(client.db(DATABASE), {
      ...options,
      targetFingerprint: target.targetFingerprint,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.blockers.length) process.exitCode = 2;
  } finally {
    await client.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  run().catch(() => {
    // Driver errors can contain URI credentials.
    process.stderr.write(
      'Follow-up index migration failed. Check target/arguments and rerun the read-only preflight; no raw driver error is logged.\n',
    );
    process.exitCode = 1;
  });
}
