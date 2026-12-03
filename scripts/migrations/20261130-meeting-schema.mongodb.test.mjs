import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  MEETING_COLLECTION,
  MEETING_DATABASE,
  MEETING_INDEXES,
  MEETING_VALIDATOR,
} from './20261130-meeting-schema.plan.mjs';
import {
  inspectMeetingSchema,
  migrateMeetingSchema,
  rollbackMeetingSchema,
} from './20261130-meeting-schema.mjs';

function meeting(overrides = {}) {
  const id = new Types.ObjectId();
  return {
    _id: id,
    organizationId: new Types.ObjectId(),
    projectId: new Types.ObjectId(),
    title: 'Họp kiểm chứng Meet',
    createdBy: new Types.ObjectId(),
    createdByName: 'Nguyễn An',
    status: 'OPEN',
    createdAt: new Date(),
    endedAt: null,
    maxParticipants: 6,
    roomName: `meeting-${id.toHexString()}`,
    version: 1,
    operationOwner: null,
    operationUntil: new Date(0),
    javisState: 'ABSENT',
    javisSessionId: null,
    javisLeaseUntil: null,
    reservations: [],
    ...overrides,
  };
}

async function apply(db) {
  const report = await inspectMeetingSchema(db);
  return migrateMeetingSchema(db, {
    apply: true,
    writesPaused: true,
    expectedReportSha256: report.reportSha256,
  });
}

test(
  'MongoDB 7 real schema migration, guards, idempotency and recovery',
  { timeout: 180000 },
  async (t) => {
    // A dedicated mongod is created here; no environment URI or existing database is used.
    const server = await MongoMemoryServer.create({
      binary: { version: '7.0.24' },
    });
    const client = new mongoose.mongo.MongoClient(server.getUri());
    await client.connect();
    const db = client.db(MEETING_DATABASE);
    const collection = db.collection(MEETING_COLLECTION);
    try {
      await t.test(
        'dry-run makes no collections; reviewed apply creates schema and rerun is no-op',
        async () => {
          const report = await migrateMeetingSchema(db);
          assert.equal(report.applied, false);
          assert.equal(report.collection.action, 'CREATE');
          assert.equal(await db.listCollections().hasNext(), false);
          await assert.rejects(
            () =>
              migrateMeetingSchema(db, {
                apply: true,
                expectedReportSha256: report.reportSha256,
              }),
            /writes-paused/,
          );
          await assert.rejects(
            () =>
              migrateMeetingSchema(db, {
                apply: true,
                writesPaused: true,
                expectedReportSha256: 'a'.repeat(64),
              }),
            /reviewed hash/,
          );
          assert.equal(await db.listCollections().hasNext(), false);
          assert.equal((await apply(db)).applied, true);
          const verified = await inspectMeetingSchema(db);
          assert.equal(verified.collection.action, 'NOOP');
          assert.ok(verified.indexes.every((index) => index.action === 'NOOP'));
          assert.equal((await apply(db)).applied, true);
        },
      );

      await t.test(
        'valid metadata persists; invalid tenant IDs, capacity, state, audio and AI fields rejected',
        async () => {
          const valid = meeting();
          await collection.insertOne(valid);
          for (const bad of [
            meeting({ organizationId: 'wrong-type' }),
            meeting({ maxParticipants: 7 }),
            meeting({ version: 0 }),
            meeting({ title: ' ' }),
            meeting({ status: 'ENDED', endedAt: null }),
            meeting({ status: 'OPEN', endedAt: new Date() }),
            meeting({ audio: Buffer.from('never-store-media') }),
            meeting({ brainPrompt: 'AI storage is out of scope' }),
            meeting({ javisState: 'LISTENING_AND_UNDERSTANDING' }),
            meeting({
              reservations: Array.from({ length: 7 }, (_, i) => ({
                identity: `user-${i}`,
                userId: new Types.ObjectId(),
                expiresAt: new Date(),
              })),
            }),
          ])
            await assert.rejects(
              () => collection.insertOne(bad),
              (error) => error.code === 121,
            );
          const read = await collection.findOne({ _id: valid._id });
          assert.equal(read.title, valid.title);
          assert.equal((await inspectMeetingSchema(db)).documentCount, 1);
          await assert.rejects(
            () => collection.insertOne(meeting({ roomName: valid.roomName })),
            (error) => error.code === 11000,
          );
          await collection.updateOne(
            { _id: valid._id },
            {
              $set: { status: 'ENDED', endedAt: new Date() },
              $inc: { version: 1 },
            },
          );
          assert.equal(
            (await collection.findOne({ _id: valid._id })).version,
            2,
          );
        },
      );

      await t.test(
        'reviewed hash becomes stale after inventory changes and no documents are rewritten',
        async () => {
          const report = await inspectMeetingSchema(db);
          await collection.insertOne(meeting());
          const before = await collection.find().sort({ _id: 1 }).toArray();
          await assert.rejects(
            () =>
              migrateMeetingSchema(db, {
                apply: true,
                writesPaused: true,
                expectedReportSha256: report.reportSha256,
              }),
            /reviewed hash/,
          );
          assert.deepEqual(
            await collection.find().sort({ _id: 1 }).toArray(),
            before,
          );
          assert.equal((await apply(db)).documentCount, before.length);
        },
      );

      await t.test(
        'rollback preserves every document and operator index; reapply restores constraints',
        async () => {
          await collection.createIndex(
            { createdBy: 1 },
            { name: 'operator_custom_index' },
          );
          const before = await collection.find().sort({ _id: 1 }).toArray();
          const report = await rollbackMeetingSchema(db);
          await assert.rejects(
            () =>
              rollbackMeetingSchema(db, {
                execute: true,
                expectedReportSha256: report.reportSha256,
              }),
            /writes-paused/,
          );
          const rolledBack = await rollbackMeetingSchema(db, {
            execute: true,
            writesPaused: true,
            expectedReportSha256: report.reportSha256,
          });
          assert.equal(rolledBack.rolledBack, true);
          assert.deepEqual(
            await collection.find().sort({ _id: 1 }).toArray(),
            before,
          );
          assert.deepEqual(
            (await collection.indexes()).map((index) => index.name).sort(),
            ['_id_', 'operator_custom_index'],
          );
          assert.deepEqual(
            (await db.listCollections({ name: MEETING_COLLECTION }).next())
              .options.validator ?? {},
            {},
          );
          assert.equal((await apply(db)).clean, true);
          assert.equal(
            (await collection.indexes()).length,
            MEETING_INDEXES.length + 2,
          );
        },
      );

      await t.test(
        'incompatible index and foreign validator fail closed, including rollback',
        async () => {
          await collection.dropIndex(MEETING_INDEXES[0].name);
          await collection.createIndex(
            { title: 1 },
            { name: MEETING_INDEXES[0].name },
          );
          let report = await inspectMeetingSchema(db);
          assert.equal(report.clean, false);
          assert.ok(
            report.issues.some((issue) => issue.code === 'INDEX_CONFLICT'),
          );
          await assert.rejects(
            () =>
              migrateMeetingSchema(db, {
                apply: true,
                writesPaused: true,
                expectedReportSha256: report.reportSha256,
              }),
            /preflight/,
          );
          await collection.dropIndex(MEETING_INDEXES[0].name);
          await db.command({
            collMod: MEETING_COLLECTION,
            validator: {
              $jsonSchema: { bsonType: 'object', required: ['_id'] },
            },
          });
          report = await inspectMeetingSchema(db);
          assert.equal(report.clean, false);
          const rollback = await rollbackMeetingSchema(db);
          assert.equal(rollback.clean, false);
          await assert.rejects(
            () =>
              rollbackMeetingSchema(db, {
                execute: true,
                writesPaused: true,
                expectedReportSha256: rollback.reportSha256,
              }),
            /preflight/,
          );
          await db.command({
            collMod: MEETING_COLLECTION,
            validator: MEETING_VALIDATOR,
          });
        },
      );

      await t.test(
        'existing duplicate rooms and invalid metadata block first-time unique/schema application',
        async () => {
          // Reset only this test-owned ephemeral database, never the development runtime.
          await db.dropDatabase();
          const first = meeting();
          await collection.insertMany([
            first,
            meeting({ roomName: first.roomName }),
            { _id: new Types.ObjectId(), title: 'legacy-invalid' },
          ]);
          const report = await inspectMeetingSchema(db);
          assert.equal(report.clean, false);
          assert.ok(
            report.issues.some(
              (issue) => issue.code === 'DUPLICATE_ROOM_NAMES',
            ),
          );
          assert.ok(
            report.issues.some((issue) => issue.code === 'INVALID_DOCUMENTS'),
          );
          await assert.rejects(
            () =>
              migrateMeetingSchema(db, {
                apply: true,
                writesPaused: true,
                expectedReportSha256: report.reportSha256,
              }),
            /preflight/,
          );
          assert.equal(await collection.countDocuments(), 3);
          assert.equal((await collection.indexes()).length, 1);
          await assert.rejects(
            () => inspectMeetingSchema(client.db('continuum_iam')),
            /Expected database/,
          );
        },
      );
    } finally {
      await client.close();
      await server.stop();
    }
  },
);
