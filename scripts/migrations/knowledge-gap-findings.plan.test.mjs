import test from 'node:test';
import assert from 'node:assert/strict';
import { planKnowledgeGapFindingsMigration } from './knowledge-gap-findings.plan.mjs';

test('plans creation of findings, runs, and additive gap indexes on fresh lifecycle DB', () => {
  const plan = planKnowledgeGapFindingsMigration({
    databaseName: 'continuum_lifecycle',
    targetFingerprint: 'fp-test',
    collections: {
      knowledge_gap_findings: { objectType: null, documentCount: 0, indexes: [] },
      knowledge_gap_runs: { objectType: null, documentCount: 0, indexes: [] },
      knowledge_gaps: {
        objectType: 'collection',
        documentCount: 0,
        indexes: [
          { name: '_id_', key: { _id: 1 } },
          {
            name: 'organizationId_1_projectId_1_status_1_severity_1',
            key: { organizationId: 1, projectId: 1, status: 1, severity: 1 },
          },
        ],
      },
    },
  });

  assert.equal(plan.clean, true);
  assert.equal(plan.mode, 'apply');
  assert.equal(plan.collections.length, 3);
  const findings = plan.collections.find(
    (c) => c.collectionName === 'knowledge_gap_findings',
  );
  assert.equal(findings.createCollection, true);
  assert.equal(findings.desiredIndexes.length, 4);
  assert.ok(findings.desiredIndexes.every((i) => i.action === 'CREATE'));

  const gaps = plan.collections.find((c) => c.collectionName === 'knowledge_gaps');
  assert.equal(gaps.createCollection, false);
  assert.equal(gaps.desiredIndexes.length, 2);
  assert.ok(gaps.desiredIndexes.every((i) => i.action === 'CREATE'));
});

test('plans KEEP on idempotent re-run and DROP on non-destructive rollback', () => {
  const installedSnapshot = {
    databaseName: 'continuum_lifecycle',
    targetFingerprint: 'fp-test',
    collections: {
      knowledge_gap_findings: {
        objectType: 'collection',
        documentCount: 3,
        indexes: [
          { name: '_id_', key: { _id: 1 } },
          {
            name: 'uq_kgf_org_project_finding_key',
            key: { organizationId: 1, projectId: 1, findingKey: 1 },
          },
          {
            name: 'idx_kgf_org_project_state_severity',
            key: {
              organizationId: 1,
              projectId: 1,
              lifecycleState: 1,
              severity: 1,
              lastDetectedAt: -1,
            },
          },
          {
            name: 'idx_kgf_org_project_handover_state',
            key: {
              organizationId: 1,
              projectId: 1,
              handoverId: 1,
              lifecycleState: 1,
            },
          },
          {
            name: 'idx_kgf_org_project_entity',
            key: { organizationId: 1, projectId: 1, entityType: 1, entityId: 1 },
          },
        ],
      },
      knowledge_gap_runs: {
        objectType: 'collection',
        documentCount: 1,
        indexes: [
          { name: '_id_', key: { _id: 1 } },
          {
            name: 'uq_kgr_org_project_active_lease',
            key: { organizationId: 1, projectId: 1, leaseKey: 1 },
          },
          {
            name: 'idx_kgr_org_project_started',
            key: { organizationId: 1, projectId: 1, startedAt: -1 },
          },
        ],
      },
      knowledge_gaps: {
        objectType: 'collection',
        documentCount: 2,
        indexes: [
          { name: '_id_', key: { _id: 1 } },
          {
            name: 'idx_kg_org_project_finding',
            key: {
              organizationId: 1,
              projectId: 1,
              sourceFindingId: 1,
              status: 1,
            },
          },
          {
            name: 'uq_kg_org_project_actor_idempotency',
            key: {
              organizationId: 1,
              projectId: 1,
              reportedByUserId: 1,
              idempotencyKey: 1,
            },
          },
        ],
      },
    },
  };

  const applyAgain = planKnowledgeGapFindingsMigration(installedSnapshot);
  assert.equal(applyAgain.clean, true);
  assert.ok(
    applyAgain.collections.every((c) =>
      c.desiredIndexes.every((i) => i.action === 'KEEP'),
    ),
  );

  const rollbackPlan = planKnowledgeGapFindingsMigration(installedSnapshot, {
    rollback: true,
  });
  assert.equal(rollbackPlan.clean, true);
  assert.equal(rollbackPlan.mode, 'rollback');
  assert.ok(
    rollbackPlan.collections.every((c) =>
      c.desiredIndexes.every((i) => i.action === 'DROP'),
    ),
  );
});
