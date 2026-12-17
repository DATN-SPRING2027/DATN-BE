import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COPILOT_PLANS_COLLECTION,
  SINGLE_ACTIVE_INDEX_DEFINITION,
  planHandoverCopilotActiveUniqueMigration,
} from './handover-copilot-active-unique.plan.mjs';

test('plans CREATE of copilot_plan_single_active_idx when preflight inventory has zero duplicate ACTIVE scopes', () => {
  const plan = planHandoverCopilotActiveUniqueMigration({
    databaseName: 'continuum_handover',
    targetFingerprint: 'fp-b01',
    collection: {
      objectType: 'collection',
      documentCount: 4,
      indexes: [
        { name: '_id_', key: { _id: 1 } },
        {
          name: 'copilot_plan_idempotency_idx',
          key: {
            organizationId: 1,
            projectId: 1,
            handoverId: 1,
            generatedByUserId: 1,
            idempotencyKey: 1,
          },
          unique: true,
          partialFilterExpression: { idempotencyKey: { $type: 'string' } },
        },
      ],
      duplicateActiveScopes: [],
    },
  });

  assert.equal(plan.clean, true);
  assert.equal(plan.mode, 'apply');
  assert.equal(plan.collectionName, COPILOT_PLANS_COLLECTION);
  assert.equal(plan.index.name, SINGLE_ACTIVE_INDEX_DEFINITION.name);
  assert.equal(plan.index.action, 'CREATE');
  assert.equal(plan.index.options.unique, true);
  assert.deepEqual(plan.index.options.partialFilterExpression, {
    status: 'ACTIVE',
  });
});

test('blocks apply when duplicate ACTIVE plans exist without auto-deleting history', () => {
  const plan = planHandoverCopilotActiveUniqueMigration({
    databaseName: 'continuum_handover',
    targetFingerprint: 'fp-b01',
    collection: {
      objectType: 'collection',
      documentCount: 5,
      indexes: [{ name: '_id_', key: { _id: 1 } }],
      duplicateActiveScopes: [
        {
          organizationId: 'org1',
          projectId: 'proj1',
          handoverId: 'ho1',
          schemaVersion: 1,
          activeCount: 2,
          planIds: ['p1', 'p2'],
        },
      ],
    },
  });

  assert.equal(plan.clean, false);
  assert.ok(
    plan.issues.some((msg) => msg.includes('DUPLICATE_ACTIVE_PLANS_DETECTED')),
  );
  assert.equal(plan.duplicateActiveScopes.length, 1);
});

test('plans KEEP on idempotent re-run and DROP on rollback dry-run with distinct SHA-256', () => {
  const installedSnapshot = {
    databaseName: 'continuum_handover',
    targetFingerprint: 'fp-b01',
    collection: {
      objectType: 'collection',
      documentCount: 4,
      indexes: [
        { name: '_id_', key: { _id: 1 } },
        {
          name: SINGLE_ACTIVE_INDEX_DEFINITION.name,
          key: SINGLE_ACTIVE_INDEX_DEFINITION.key,
          unique: true,
          partialFilterExpression: { status: 'ACTIVE' },
        },
      ],
      duplicateActiveScopes: [],
    },
  };

  const applyPlan = planHandoverCopilotActiveUniqueMigration(installedSnapshot);
  assert.equal(applyPlan.clean, true);
  assert.equal(applyPlan.index.action, 'KEEP');

  const rollbackPlan = planHandoverCopilotActiveUniqueMigration(
    installedSnapshot,
    { rollback: true },
  );
  assert.equal(rollbackPlan.clean, true);
  assert.equal(rollbackPlan.mode, 'rollback');
  assert.equal(rollbackPlan.index.action, 'DROP');
  assert.notEqual(rollbackPlan.reportSha256, applyPlan.reportSha256);
});

test('detects conflicting index options on existing index name', () => {
  const plan = planHandoverCopilotActiveUniqueMigration({
    databaseName: 'continuum_handover',
    targetFingerprint: 'fp-b01',
    collection: {
      objectType: 'collection',
      documentCount: 1,
      indexes: [
        { name: '_id_', key: { _id: 1 } },
        {
          name: SINGLE_ACTIVE_INDEX_DEFINITION.name,
          key: SINGLE_ACTIVE_INDEX_DEFINITION.key,
          unique: false,
        },
      ],
      duplicateActiveScopes: [],
    },
  });

  assert.equal(plan.clean, false);
  assert.ok(plan.issues.some((msg) => msg.includes('INDEX_DEFINITION_CONFLICT')));
});
