import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  MEETING_DATABASE,
  MEETING_COLLECTION,
  MEETING_VALIDATOR,
} from './20261130-meeting-schema.plan.mjs';
import {
  inspectMeetingSchema,
  migrateMeetingSchema,
} from './20261130-meeting-schema.mjs';
import {
  CAPACITY_VALIDATOR,
  inspectMeetingCapacity,
  migrateMeetingCapacity,
} from './20261201-meeting-capacity.mjs';

const { ObjectId } = mongoose.Types;
function meeting(overrides = {}) {
  const _id = new ObjectId();
  return {
    _id,
    organizationId: new ObjectId(),
    projectId: new ObjectId(),
    title: 'Capacity upgrade',
    createdBy: new ObjectId(),
    createdByName: 'Host',
    status: 'OPEN',
    createdAt: new Date(),
    endedAt: null,
    maxParticipants: 6,
    roomName: `meet-${_id}`,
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
function reservations(count) {
  return Array.from({ length: count }, () => {
    const userId = new ObjectId();
    return {
      userId,
      identity: `user:${userId}`,
      expiresAt: new Date(Date.now() + 95_000),
    };
  });
}
async function apply(db, rollback = false) {
  const report = await inspectMeetingCapacity(db, { rollback });
  return migrateMeetingCapacity(db, {
    apply: true,
    rollback,
    writesPaused: true,
    mediaRoomsDrained: true,
    expectedReportSha256: report.reportSha256,
  });
}

test(
  '50-human capacity upgrade on isolated MongoDB 7',
  { timeout: 180000 },
  async (t) => {
    const server = await MongoMemoryServer.create({
      binary: { version: '7.0.24' },
    });
    const client = new mongoose.mongo.MongoClient(server.getUri());
    await client.connect();
    const db = client.db(MEETING_DATABASE);
    const collection = db.collection(MEETING_COLLECTION);
    try {
      const initial = await inspectMeetingSchema(db);
      await migrateMeetingSchema(db, {
        apply: true,
        writesPaused: true,
        expectedReportSha256: initial.reportSha256,
      });
      const open = meeting({ reservations: reservations(6) });
      const ended = meeting({ status: 'ENDED', endedAt: new Date() });
      await collection.insertMany([open, ended]);
      await collection.createIndex(
        { createdBy: 1 },
        { name: 'operator_index' },
      );
      const beforeIndexes = await collection.indexes();

      await t.test(
        'dry-run preserves data; mutations require both reviewed hash and drain assertions',
        async () => {
          const report = await inspectMeetingCapacity(db);
          assert.equal(report.upgradeCount, 1);
          assert.equal(report.clean, true);
          await assert.rejects(
            () =>
              migrateMeetingCapacity(db, {
                apply: true,
                writesPaused: true,
                expectedReportSha256: report.reportSha256,
              }),
            /media-rooms-drained/,
          );
          await assert.rejects(
            () =>
              migrateMeetingCapacity(db, {
                apply: true,
                writesPaused: true,
                mediaRoomsDrained: true,
                expectedReportSha256: 'a'.repeat(64),
              }),
            /reviewed hash/,
          );
          assert.deepEqual(await collection.findOne({ _id: open._id }), open);
          await assert.rejects(
            () => inspectMeetingCapacity(client.db('continuum_iam')),
            /Expected database/,
          );
        },
      );

      await t.test(
        'upgrade changes only OPEN capacity/version; ended legacy rows and indexes are retained',
        async () => {
          const report = await apply(db);
          assert.equal(report.modifiedCount, 1);
          assert.deepEqual(await collection.findOne({ _id: open._id }), {
            ...open,
            maxParticipants: 50,
            version: 2,
          });
          assert.deepEqual(await collection.findOne({ _id: ended._id }), ended);
          assert.deepEqual(await collection.indexes(), beforeIndexes);
          assert.deepEqual(report.validator, CAPACITY_VALIDATOR);
          assert.equal((await apply(db)).modifiedCount, 0);
        },
      );

      await t.test(
        'strict validator accepts fifty reservations but rejects fifty-one, unknown fields, and oversized legacy arrays',
        async () => {
          await collection.updateOne(
            { _id: open._id },
            { $set: { reservations: reservations(50) } },
          );
          for (const bad of [
            meeting({ maxParticipants: 50, reservations: reservations(51) }),
            meeting({ maxParticipants: 51 }),
            meeting({ reservations: reservations(7) }),
            meeting({ maxParticipants: 50, audio: 'forbidden' }),
          ])
            await assert.rejects(
              () => collection.insertOne(bad),
              (error) => error.code === 121,
            );
          const rollback = await inspectMeetingCapacity(db, { rollback: true });
          assert.equal(rollback.clean, false);
          await assert.rejects(() => apply(db, true), /preflight/);
          assert.equal(
            (await collection.findOne({ _id: open._id })).reservations.length,
            50,
          );
          await collection.updateOne(
            { _id: open._id },
            { $set: { reservations: open.reservations } },
          );
        },
      );

      await t.test(
        'a live operation lease blocks upgrade and rollback',
        async () => {
          await collection.updateOne(
            { _id: open._id },
            {
              $set: {
                operationOwner: 'active',
                operationUntil: new Date(Date.now() + 60000),
              },
            },
          );
          await assert.rejects(() => apply(db), /preflight/);
          await assert.rejects(() => apply(db, true), /preflight/);
          await collection.updateOne(
            { _id: open._id },
            { $set: { operationOwner: null, operationUntil: new Date(0) } },
          );
        },
      );

      await t.test(
        'rollback restores six-capacity policy without truncating reservations or removing data/indexes',
        async () => {
          const report = await apply(db, true);
          assert.equal(report.modifiedCount, 1);
          assert.deepEqual(report.validator, MEETING_VALIDATOR);
          assert.deepEqual(await collection.findOne({ _id: open._id }), {
            ...open,
            version: 3,
          });
          assert.deepEqual(await collection.findOne({ _id: ended._id }), ended);
          assert.deepEqual(await collection.indexes(), beforeIndexes);
          await assert.rejects(
            () => collection.insertOne(meeting({ maxParticipants: 50 })),
            (error) => error.code === 121,
          );
          assert.equal((await apply(db, true)).modifiedCount, 0);
          assert.equal((await apply(db)).modifiedCount, 1);
        },
      );

      await t.test(
        'unknown validators and invalid data fail closed without silent validator replacement',
        async () => {
          await db.command({
            collMod: MEETING_COLLECTION,
            validator: { $jsonSchema: { bsonType: 'object' } },
          });
          await collection.insertOne({
            _id: new ObjectId(),
            unrecognized: true,
          });
          const before = await collection.find().toArray();
          await assert.rejects(() => apply(db), /preflight/);
          await assert.rejects(() => apply(db, true), /preflight/);
          assert.deepEqual(await collection.find().toArray(), before);
          assert.equal((await inspectMeetingCapacity(db)).invalidCount, 1);
        },
      );
    } finally {
      await client.close();
      await server.stop();
    }
  },
);
