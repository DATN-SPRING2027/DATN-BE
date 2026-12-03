import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import {
  MEETING_COLLECTION,
  MEETING_DATABASE,
  MEETING_INDEXES,
  MEETING_VALIDATOR,
  exactMeetingIndex,
  parseMeetingMigrationArgs,
  planMeetingMigration,
} from './20261130-meeting-schema.plan.mjs';

export async function inspectMeetingSchema(
  db,
  { targetFingerprint = 'isolated-test', rollback = false } = {},
) {
  if (db.databaseName !== MEETING_DATABASE)
    throw new Error(`Expected database ${MEETING_DATABASE}`);
  const info = await db.listCollections({ name: MEETING_COLLECTION }).next();
  let inventory = {
    exists: Boolean(info),
    objectType: info?.type ?? null,
    validator: info?.options?.validator ?? {},
    validationLevel: info?.options?.validationLevel,
    validationAction: info?.options?.validationAction,
  };
  if (info?.type === 'collection') {
    const collection = db.collection(MEETING_COLLECTION);
    const [documentCount, invalidDocumentCount, indexes, duplicateRoomNames] =
      await Promise.all([
        collection.countDocuments(),
        collection.countDocuments({ $nor: [MEETING_VALIDATOR] }),
        collection.listIndexes().toArray(),
        collection
          .aggregate([
            { $group: { _id: '$roomName', count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $count: 'count' },
          ])
          .toArray(),
      ]);
    inventory = {
      ...inventory,
      documentCount,
      invalidDocumentCount,
      indexes,
      duplicateRoomNameCount: duplicateRoomNames[0]?.count ?? 0,
    };
  }
  return planMeetingMigration({
    databaseName: db.databaseName,
    targetFingerprint,
    inventory,
    rollback,
  });
}

export async function migrateMeetingSchema(
  db,
  {
    apply = false,
    writesPaused = false,
    expectedReportSha256,
    targetFingerprint = 'isolated-test',
  } = {},
) {
  const report = await inspectMeetingSchema(db, { targetFingerprint });
  if (!apply) return { ...report, applied: false };
  if (!writesPaused)
    throw new Error('Apply requires the writes-paused assertion');
  if (!expectedReportSha256 || report.reportSha256 !== expectedReportSha256)
    throw new Error(
      'Apply refused: current dry-run differs from reviewed hash',
    );
  if (!report.clean) throw new Error('Apply blocked by preflight findings');
  if (report.collection.action === 'CREATE') {
    await db.createCollection(MEETING_COLLECTION, {
      validator: MEETING_VALIDATOR,
      validationLevel: 'strict',
      validationAction: 'error',
    });
  } else if (report.collection.action === 'VALIDATE') {
    await db.command({
      collMod: MEETING_COLLECTION,
      validator: MEETING_VALIDATOR,
      validationLevel: 'strict',
      validationAction: 'error',
    });
  }
  for (const index of report.indexes) {
    if (index.action !== 'CREATE') continue;
    await db.collection(MEETING_COLLECTION).createIndex(index.key, {
      name: index.name,
      ...(index.unique ? { unique: true } : {}),
    });
  }
  const verified = await inspectMeetingSchema(db, { targetFingerprint });
  if (
    !verified.clean ||
    verified.collection.action !== 'NOOP' ||
    verified.indexes.some((index) => index.action !== 'NOOP') ||
    verified.documentCount !== report.documentCount
  ) {
    throw new Error(
      'Post-apply verification failed; preserve data and inspect a fresh dry-run',
    );
  }
  return { ...verified, applied: true };
}

export async function rollbackMeetingSchema(
  db,
  {
    execute = false,
    writesPaused = false,
    expectedReportSha256,
    targetFingerprint = 'isolated-test',
  } = {},
) {
  const report = await inspectMeetingSchema(db, {
    targetFingerprint,
    rollback: true,
  });
  if (!execute) return { ...report, rolledBack: false };
  if (!writesPaused)
    throw new Error('Rollback requires the writes-paused assertion');
  if (!expectedReportSha256 || report.reportSha256 !== expectedReportSha256)
    throw new Error(
      'Rollback refused: current rollback plan differs from reviewed hash',
    );
  if (!report.clean) throw new Error('Rollback blocked by preflight findings');
  for (const planned of report.indexes) {
    if (planned.action !== 'DROP') continue;
    const current = await db
      .collection(MEETING_COLLECTION)
      .listIndexes()
      .toArray();
    const spec = MEETING_INDEXES.find((index) => index.name === planned.name);
    if (!current.some((index) => exactMeetingIndex(index, spec)))
      throw new Error('Rollback refused: index changed after preflight');
    await db.collection(MEETING_COLLECTION).dropIndex(planned.name);
  }
  if (report.collection.action === 'CLEAR_VALIDATOR')
    await db.command({ collMod: MEETING_COLLECTION, validator: {} });
  const verified = await inspectMeetingSchema(db, {
    targetFingerprint,
    rollback: true,
  });
  if (
    !verified.clean ||
    verified.collection.action !== 'NOOP' ||
    verified.indexes.some((index) => index.action !== 'NOOP') ||
    verified.documentCount !== report.documentCount
  ) {
    throw new Error(
      'Post-rollback verification failed; preserve data and inspect current state',
    );
  }
  return { ...verified, rolledBack: true };
}

async function runCli() {
  const options = parseMeetingMigrationArgs(process.argv.slice(2), process.env);
  const client = new mongoose.mongo.MongoClient(options.uri, {
    serverSelectionTimeoutMS: 10000,
    appName: 'meeting-schema-migration',
  });
  try {
    await client.connect();
    const db = client.db(MEETING_DATABASE);
    const common = {
      writesPaused: true,
      expectedReportSha256: options.expectedReportSha256,
      targetFingerprint: options.target.targetFingerprint,
    };
    const report = ['dry-run', 'apply'].includes(options.mode)
      ? await migrateMeetingSchema(db, {
          ...common,
          apply: options.mode === 'apply',
        })
      : await rollbackMeetingSchema(db, {
          ...common,
          execute: options.mode === 'rollback',
        });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.clean) process.exitCode = 2;
  } finally {
    await client.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runCli().catch((error) => {
    const safe =
      error instanceof Error &&
      /^(Expected database|MEETING_MONGODB_URI|Duplicate migration|Unknown migration|Choose one|--expected|Apply |Rollback |Post-|Mutating a non-loopback)/.test(
        error.message,
      );
    process.stderr.write(
      `${safe ? error.message : 'Meeting migration failed; inspect target and rerun the read-only dry-run. Raw driver errors are withheld.'}\n`,
    );
    process.exitCode = 1;
  });
}
