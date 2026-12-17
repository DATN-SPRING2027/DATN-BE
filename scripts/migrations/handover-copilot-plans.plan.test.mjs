import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COPILOT_COLLECTIONS,
  DATABASE,
  planHandoverCopilotPlans,
  validateTarget,
} from './handover-copilot-plans.plan.mjs';

test('validateTarget accepts loopback mongodb URI and blocks non-loopback without explicit flag', () => {
  const ok = validateTarget('mongodb://127.0.0.1:27021/continuum_handover');
  assert.equal(ok.databaseName, DATABASE);
  assert.equal(ok.loopback, true);

  assert.throws(
    () => validateTarget('mongodb+srv://cluster.example.net/continuum_handover'),
    /Non-loopback target/,
  );
  assert.throws(
    () => validateTarget('mongodb://127.0.0.1:27021/wrong_db'),
    /Target path must be continuum_handover/,
  );
});

test('planHandoverCopilotPlans creates 2 additive collections and 5 indexes on empty DB and is idempotent', () => {
  const freshPlan = planHandoverCopilotPlans({
    databaseName: DATABASE,
    inventory: {},
  });
  assert.equal(freshPlan.ready, true);
  assert.deepEqual(
    freshPlan.collections.map((c) => [c.collection, c.action]),
    [
      ['handover_copilot_plans', 'CREATE_COLLECTION'],
      ['handover_copilot_reading_progress', 'CREATE_COLLECTION'],
    ],
  );
  assert.equal(
    freshPlan.indexes.filter((i) => i.action === 'CREATE_INDEX').length,
    5,
  );

  const populatedInventory = Object.fromEntries(
    Object.entries(COPILOT_COLLECTIONS).map(([name, def]) => [
      name,
      {
        exists: true,
        indexes: def.indexes.map((idx) => ({
          name: idx.name,
          key: idx.key,
          ...idx.options,
        })),
      },
    ]),
  );
  const rerunPlan = planHandoverCopilotPlans({
    databaseName: DATABASE,
    inventory: populatedInventory,
  });
  assert.equal(rerunPlan.ready, true);
  assert.equal(
    rerunPlan.collections.every((c) => c.action === 'NOOP'),
    true,
  );
  assert.equal(
    rerunPlan.indexes.every((i) => i.action === 'NOOP'),
    true,
  );
});

test('planHandoverCopilotPlans blocks on conflicting existing index definition', () => {
  const plan = planHandoverCopilotPlans({
    databaseName: DATABASE,
    inventory: {
      handover_copilot_plans: {
        exists: true,
        indexes: [
          {
            name: 'copilot_plan_idempotency_idx',
            key: { organizationId: 1, idempotencyKey: 1 },
            unique: false,
          },
        ],
      },
    },
  });
  assert.equal(plan.ready, false);
  assert.equal(plan.blockers.length, 1);
  assert.equal(plan.blockers[0].code, 'INDEX_DEFINITION_CONFLICT');
});
