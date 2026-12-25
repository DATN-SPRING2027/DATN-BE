import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { DATABASE } from './handover-v2.plan.mjs';
import { inspectHandoverV2 } from './20261028-handover-v2.mjs';
import {
  COLLECTION,
  OLD_INDEX,
} from './handover-followup-open-unique.plan.mjs';
import { migrateFollowupIndexes } from './20261225-handover-followup-open-unique.mjs';

const id = () => new mongoose.Types.ObjectId();

test(
  'MongoDB 7: a second question is allowed only after the first is resolved; rollback keeps history',
  { timeout: 120_000 },
  async () => {
    const replSet = await MongoMemoryReplSet.create({
      binary: { version: '7.0.24' },
      replSet: { count: 1 },
    });
    const client = new mongoose.mongo.MongoClient(replSet.getUri());
    try {
      await client.connect();
      const db = client.db(DATABASE);
      const followUps = db.collection(COLLECTION);
      const { key, ...options } = OLD_INDEX;
      await followUps.createIndex(key, options);
      const question = {
        schemaVersion: 2,
        handoverId: id(),
        revisionId: id(),
        itemId: id(),
        status: 'RESOLVED',
      };
      const insert = (status) =>
        followUps.insertOne({ ...question, _id: id(), status });
      const run = async (rollback = false) => {
        const { reportSha256 } = await migrateFollowupIndexes(db, { rollback });
        return migrateFollowupIndexes(db, {
          apply: true,
          rollback,
          expectedReportSha256: reportSha256,
        });
      };

      await insert('RESOLVED');
      await assert.rejects(insert('OPEN'), { code: 11000 });
      await assert.rejects(
        migrateFollowupIndexes(db, {
          apply: true,
          expectedReportSha256: 'a'.repeat(64),
        }),
        /report changed/,
      );
      assert.equal((await run()).applied, true);
      assert.equal((await run()).applied, true);
      assert.ok(
        (await inspectHandoverV2(db)).blockers.every(
          (b) => b.code !== 'INDEX_CONFLICT',
        ),
      );

      await insert('OPEN');
      await assert.rejects(insert('OPEN'), { code: 11000 });
      await assert.rejects(run(true), /blocked by preflight/);
      assert.equal(await followUps.countDocuments(), 2);

      const explained = await followUps
        .find({
          schemaVersion: 2,
          handoverId: question.handoverId,
          revisionId: question.revisionId,
        })
        .explain('queryPlanner');
      assert.match(
        JSON.stringify(explained.queryPlanner.winningPlan),
        /handover_v2_followup_revision/,
      );

      await followUps.deleteOne({ ...question, status: 'OPEN' });
      assert.equal((await run(true)).applied, true);
      await assert.rejects(insert('OPEN'), { code: 11000 });
    } finally {
      await client.close();
      await replSet.stop();
    }
  },
);
