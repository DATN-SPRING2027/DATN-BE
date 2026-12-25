import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NEW_INDEXES,
  OLD_INDEX,
  planFollowupOpenUnique,
} from './handover-followup-open-unique.plan.mjs';
import { parseArguments } from './20261225-handover-followup-open-unique.mjs';

const base = {
  databaseName: 'continuum_handover',
  targetFingerprint: 'fp',
  exists: true,
  indexes: [OLD_INDEX],
};
const names = (indexes) => indexes.map(({ name }) => name);

test('replaces the per-item rule with an OPEN-only rule and is idempotent', () => {
  const plan = planFollowupOpenUnique(base);
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(names(plan.create), [
    'handover_v2_followup_open_item_unique',
    'handover_v2_followup_revision',
  ]);
  assert.deepEqual(plan.drop, [OLD_INDEX.name]);

  const again = planFollowupOpenUnique({ ...base, indexes: NEW_INDEXES });
  assert.deepEqual([again.create, again.drop, again.blockers], [[], [], []]);
});

test('resumes after a partial run', () => {
  const plan = planFollowupOpenUnique({
    ...base,
    indexes: [OLD_INDEX, NEW_INDEXES[0]],
  });
  assert.deepEqual(names(plan.create), ['handover_v2_followup_revision']);
  assert.deepEqual(plan.drop, [OLD_INDEX.name]);
});

test('recognises equivalent indexes installed under another name', () => {
  const renamed = (index) => ({ ...index, name: `legacy_${index.name}` });
  const plan = planFollowupOpenUnique({
    ...base,
    indexes: [renamed(OLD_INDEX), renamed(NEW_INDEXES[0])],
  });
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(names(plan.create), ['handover_v2_followup_revision']);
  assert.deepEqual(plan.drop, [`legacy_${OLD_INDEX.name}`]);
});

test('blocks on unsafe state instead of repairing it', () => {
  const codes = (snapshot, options) =>
    planFollowupOpenUnique({ ...base, ...snapshot }, options).blockers;
  assert.deepEqual(codes({ databaseName: 'other' }), ['WRONG_DATABASE']);
  assert.deepEqual(codes({ exists: false }), ['COLLECTION_MISSING']);
  assert.deepEqual(codes({ itemsWithManyOpen: 1 }), [
    'MULTIPLE_OPEN_FOLLOW_UPS',
  ]);
  assert.deepEqual(codes({ indexes: [{ ...OLD_INDEX, unique: false }] }), [
    `INDEX_CONFLICT:${OLD_INDEX.name}`,
  ]);
  assert.deepEqual(
    codes({ indexes: NEW_INDEXES, itemsWithMany: 1 }, { rollback: true }),
    ['REPEATED_FOLLOW_UPS_EXIST'],
  );
});

test('rollback restores the old rule and has its own report hash', () => {
  const snapshot = { ...base, indexes: NEW_INDEXES };
  const plan = planFollowupOpenUnique(snapshot, { rollback: true });
  assert.deepEqual(names(plan.create), [OLD_INDEX.name]);
  assert.deepEqual(plan.drop, names(NEW_INDEXES));
  assert.notEqual(
    plan.reportSha256,
    planFollowupOpenUnique(snapshot).reportSha256,
  );
});

test('CLI writes only with a reviewed report hash', () => {
  assert.equal(parseArguments([]).apply, false);
  assert.equal(parseArguments(['--rollback']).apply, false);
  assert.throws(() => parseArguments(['--apply']));
  assert.throws(() => parseArguments(['--unknown']));
});
