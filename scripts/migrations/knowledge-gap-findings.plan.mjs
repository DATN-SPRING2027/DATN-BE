import { createHash } from 'node:crypto';

export const KNOWLEDGE_GAP_MIGRATION_ID = '20261216-knowledge-gap-findings';

export const DESIRED_KNOWLEDGE_GAP_COLLECTIONS = {
  knowledge_gap_findings: [
    {
      name: 'uq_kgf_org_project_finding_key',
      key: { organizationId: 1, projectId: 1, findingKey: 1 },
      options: { unique: true },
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
      options: {},
    },
    {
      name: 'idx_kgf_org_project_handover_state',
      key: {
        organizationId: 1,
        projectId: 1,
        handoverId: 1,
        lifecycleState: 1,
      },
      options: {},
    },
    {
      name: 'idx_kgf_org_project_entity',
      key: { organizationId: 1, projectId: 1, entityType: 1, entityId: 1 },
      options: {},
    },
  ],
  knowledge_gap_runs: [
    {
      name: 'uq_kgr_org_project_active_lease',
      key: { organizationId: 1, projectId: 1, leaseKey: 1 },
      options: {
        unique: true,
        partialFilterExpression: { state: 'RUNNING' },
      },
    },
    {
      name: 'idx_kgr_org_project_started',
      key: { organizationId: 1, projectId: 1, startedAt: -1 },
      options: {},
    },
  ],
  knowledge_gaps: [
    {
      name: 'idx_kg_org_project_finding',
      key: {
        organizationId: 1,
        projectId: 1,
        sourceFindingId: 1,
        status: 1,
      },
      options: {},
    },
    {
      name: 'uq_kg_org_project_actor_idempotency',
      key: {
        organizationId: 1,
        projectId: 1,
        reportedByUserId: 1,
        idempotencyKey: 1,
      },
      options: {
        unique: true,
        partialFilterExpression: { idempotencyKey: { $type: 'string' } },
      },
    },
  ],
};

function keySignature(key) {
  return JSON.stringify(Object.entries(key ?? {}));
}

export function planKnowledgeGapFindingsMigration(snapshot, opts = {}) {
  const rollback = Boolean(opts.rollback);
  const issues = [];
  const collections = [];

  for (const [collectionName, desiredIndexes] of Object.entries(
    DESIRED_KNOWLEDGE_GAP_COLLECTIONS,
  )) {
    const colSnap = snapshot.collections?.[collectionName] ?? {
      objectType: null,
      documentCount: 0,
      indexes: [],
    };
    if (colSnap.objectType !== null && colSnap.objectType !== 'collection') {
      issues.push(
        `Collection ${collectionName} exists with unexpected type ${colSnap.objectType}`,
      );
    }

    const existingByName = new Map(
      (colSnap.indexes ?? []).map((idx) => [idx.name, idx]),
    );
    const existingByKey = new Map(
      (colSnap.indexes ?? []).map((idx) => [keySignature(idx.key), idx]),
    );

    const plannedIndexes = desiredIndexes.map((desired) => {
      const byName = existingByName.get(desired.name);
      const byKey = existingByKey.get(keySignature(desired.key));
      const matched = byName ?? byKey ?? null;

      if (rollback) {
        if (byName) {
          return {
            name: desired.name,
            key: desired.key,
            options: desired.options,
            action: 'DROP',
          };
        }
        return {
          name: desired.name,
          key: desired.key,
          options: desired.options,
          action: 'SKIP',
        };
      }

      if (byName) {
        if (keySignature(byName.key) !== keySignature(desired.key)) {
          issues.push(
            `Index ${collectionName}.${desired.name} already exists with different key specification.`,
          );
        }
        return {
          name: desired.name,
          key: desired.key,
          options: desired.options,
          action: 'KEEP',
        };
      }

      if (matched) {
        return {
          name: desired.name,
          key: desired.key,
          options: desired.options,
          action: 'KEEP',
          matchedExistingName: matched.name,
        };
      }

      return {
        name: desired.name,
        key: desired.key,
        options: desired.options,
        action: 'CREATE',
      };
    });

    collections.push({
      collectionName,
      objectType: colSnap.objectType,
      documentCount: colSnap.documentCount ?? 0,
      createCollection: !rollback && colSnap.objectType === null,
      desiredIndexes: plannedIndexes,
    });
  }

  const core = {
    migrationId: KNOWLEDGE_GAP_MIGRATION_ID,
    databaseName: snapshot.databaseName,
    targetFingerprint: snapshot.targetFingerprint,
    mode: rollback ? 'rollback' : 'apply',
    clean: issues.length === 0,
    issues,
    collections,
  };

  const reportSha256 = createHash('sha256')
    .update(JSON.stringify(core))
    .digest('hex');

  return {
    ...core,
    reportSha256,
  };
}
