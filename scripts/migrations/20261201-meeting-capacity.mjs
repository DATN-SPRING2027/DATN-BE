import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import {
  MEETING_COLLECTION,
  MEETING_DATABASE,
  MEETING_VALIDATOR,
  parseMeetingMigrationArgs,
} from './20261130-meeting-schema.plan.mjs';

// Keep the original migration immutable so upgrades have an exact known source contract.
export const CAPACITY_VALIDATOR = structuredClone(MEETING_VALIDATOR);
CAPACITY_VALIDATOR.$and[0].$jsonSchema.properties.maxParticipants.enum = [
  6, 50,
];
CAPACITY_VALIDATOR.$and[0].$jsonSchema.properties.reservations.maxItems = 50;
CAPACITY_VALIDATOR.$and.push({
  $or: [{ maxParticipants: 50 }, { 'reservations.6': { $exists: false } }],
});

export async function inspectMeetingCapacity(
  db,
  { rollback = false, targetFingerprint = 'isolated-test' } = {},
) {
  if (db.databaseName !== MEETING_DATABASE)
    throw new Error(`Expected database ${MEETING_DATABASE}`);
  const info = await db.listCollections({ name: MEETING_COLLECTION }).next();
  const validator = info?.options?.validator ?? {};
  const recognized = [MEETING_VALIDATOR, CAPACITY_VALIDATOR].some((known) =>
    isDeepStrictEqual(known, validator),
  );
  const issues = [];
  if (
    info?.type !== 'collection' ||
    !recognized ||
    info.options.validationLevel !== 'strict' ||
    info.options.validationAction !== 'error'
  )
    issues.push(
      'Expected the original or capacity-upgraded strict Meet validator',
    );
  const collection = db.collection(MEETING_COLLECTION);
  const [
    documentCount,
    invalidCount,
    upgradeCount,
    rollbackCount,
    oversizedCount,
    leasedCount,
  ] =
    info?.type === 'collection'
      ? await Promise.all([
          collection.countDocuments(),
          collection.countDocuments({ $nor: [CAPACITY_VALIDATOR] }),
          collection.countDocuments({ status: 'OPEN', maxParticipants: 6 }),
          collection.countDocuments({ maxParticipants: 50 }),
          collection.countDocuments({ 'reservations.6': { $exists: true } }),
          collection.countDocuments({ operationOwner: { $ne: null } }),
        ])
      : [0, 0, 0, 0, 0, 0];
  if (invalidCount)
    issues.push('Invalid Meet documents block capacity migration');
  if (leasedCount)
    issues.push('Active operation leases must be released before migration');
  if (rollback && oversizedCount)
    issues.push('Rollback requires at most six reservations per document');
  const report = {
    migration: '20261201-meeting-capacity',
    mode: rollback ? 'rollback-plan' : 'dry-run',
    databaseName: db.databaseName,
    targetFingerprint,
    clean: issues.length === 0,
    documentCount,
    invalidCount,
    upgradeCount,
    rollbackCount,
    oversizedCount,
    leasedCount,
    validator,
    desiredValidator: rollback ? MEETING_VALIDATOR : CAPACITY_VALIDATOR,
    issues,
  };
  return {
    ...report,
    reportSha256: createHash('sha256')
      .update(JSON.stringify(report))
      .digest('hex'),
  };
}

export async function migrateMeetingCapacity(
  db,
  {
    apply = false,
    rollback = false,
    writesPaused = false,
    mediaRoomsDrained = false,
    expectedReportSha256,
    targetFingerprint = 'isolated-test',
  } = {},
) {
  const report = await inspectMeetingCapacity(db, {
    rollback,
    targetFingerprint,
  });
  if (!apply) return { ...report, applied: false };
  if (!writesPaused || !mediaRoomsDrained)
    throw new Error(
      'Capacity mutation requires writes-paused and media-rooms-drained assertions',
    );
  if (!expectedReportSha256 || report.reportSha256 !== expectedReportSha256)
    throw new Error(
      'Capacity mutation refused: current report differs from reviewed hash',
    );
  if (!report.clean)
    throw new Error('Capacity mutation blocked by preflight findings');
  // Never bypass validation. Widen first; on rollback narrow only after every row is valid.
  if (!rollback)
    await db.command({
      collMod: MEETING_COLLECTION,
      validator: CAPACITY_VALIDATOR,
      validationLevel: 'strict',
      validationAction: 'error',
    });
  const result = await db
    .collection(MEETING_COLLECTION)
    .updateMany(
      rollback
        ? { maxParticipants: 50 }
        : { status: 'OPEN', maxParticipants: 6 },
      { $set: { maxParticipants: rollback ? 6 : 50 }, $inc: { version: 1 } },
    );
  if (rollback)
    await db.command({
      collMod: MEETING_COLLECTION,
      validator: MEETING_VALIDATOR,
      validationLevel: 'strict',
      validationAction: 'error',
    });
  const verified = await inspectMeetingCapacity(db, {
    rollback,
    targetFingerprint,
  });
  if (
    !verified.clean ||
    verified.documentCount !== report.documentCount ||
    (rollback ? verified.rollbackCount !== 0 : verified.upgradeCount !== 0) ||
    !isDeepStrictEqual(verified.validator, verified.desiredValidator)
  )
    throw new Error(
      'Post-migration verification failed; keep writes paused and review a fresh plan',
    );
  return { ...verified, applied: true, modifiedCount: result.modifiedCount };
}

async function runCli() {
  const args = process.argv.slice(2);
  if (args.filter((arg) => arg === '--media-rooms-drained').length > 1)
    throw new Error('Duplicate media-rooms-drained argument');
  const mediaRoomsDrained = args.includes('--media-rooms-drained');
  const options = parseMeetingMigrationArgs(
    args.filter((arg) => arg !== '--media-rooms-drained'),
    process.env,
  );
  const client = new mongoose.mongo.MongoClient(options.uri, {
    serverSelectionTimeoutMS: 10000,
    appName: 'meeting-capacity-migration',
  });
  try {
    await client.connect();
    const report = await migrateMeetingCapacity(client.db(MEETING_DATABASE), {
      apply: ['apply', 'rollback'].includes(options.mode),
      rollback: ['rollback-plan', 'rollback'].includes(options.mode),
      writesPaused: true,
      mediaRoomsDrained,
      expectedReportSha256: options.expectedReportSha256,
      targetFingerprint: options.target.targetFingerprint,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.clean) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runCli().catch(() => {
    // Driver errors may contain credentials; keep CLI output credential-free.
    process.stderr.write(
      'Meet capacity migration failed; preserve data and review target/preflight.\n',
    );
    process.exitCode = 1;
  });
}
