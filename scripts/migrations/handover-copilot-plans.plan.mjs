import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const DATABASE = 'continuum_handover';

export const COPILOT_COLLECTIONS = {
  handover_copilot_plans: {
    indexes: [
      {
        name: 'copilot_plan_scope_lookup_idx',
        key: {
          organizationId: 1,
          projectId: 1,
          handoverId: 1,
          status: 1,
          createdAt: -1,
        },
        options: {},
      },
      {
        name: 'copilot_plan_binding_idx',
        key: {
          organizationId: 1,
          projectId: 1,
          handoverId: 1,
          revisionId: 1,
          assignmentVersion: 1,
          successorUserId: 1,
          status: 1,
        },
        options: {},
      },
      {
        name: 'copilot_plan_idempotency_idx',
        key: {
          organizationId: 1,
          projectId: 1,
          handoverId: 1,
          generatedByUserId: 1,
          idempotencyKey: 1,
        },
        options: {
          unique: true,
          partialFilterExpression: { idempotencyKey: { $type: 'string' } },
        },
      },
    ],
  },
  handover_copilot_reading_progress: {
    indexes: [
      {
        name: 'copilot_reading_progress_unique_idx',
        key: {
          organizationId: 1,
          projectId: 1,
          handoverId: 1,
          revisionId: 1,
          assignmentVersion: 1,
          userId: 1,
          stepId: 1,
        },
        options: { unique: true },
      },
      {
        name: 'copilot_reading_progress_user_epoch_idx',
        key: {
          organizationId: 1,
          projectId: 1,
          handoverId: 1,
          revisionId: 1,
          assignmentVersion: 1,
          userId: 1,
        },
        options: {},
      },
    ],
  },
};

export function validateTarget(uri, allowShared = false) {
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error('Invalid MongoDB target URI');
  }
  const authority = uri.slice(uri.indexOf('://') + 3).split(/[/?#]/, 1)[0];
  if (
    !['mongodb:', 'mongodb+srv:'].includes(parsed.protocol) ||
    !parsed.hostname ||
    authority.includes(',')
  ) {
    throw new Error('A single MongoDB host is required');
  }
  if (parsed.pathname && !['/', `/${DATABASE}`].includes(parsed.pathname)) {
    throw new Error(`Target path must be ${DATABASE}`);
  }
  const loopback =
    ['localhost', '127.0.0.1', '[::1]'].includes(
      parsed.hostname.toLowerCase(),
    ) && parsed.protocol === 'mongodb:';
  if (!loopback && !allowShared) {
    throw new Error('Non-loopback target requires explicit --allow-shared');
  }
  return {
    databaseName: DATABASE,
    loopback,
    targetFingerprint: createHash('sha256')
      .update(
        `${parsed.protocol}//${parsed.hostname.toLowerCase()}:${parsed.port || 'default'}/${DATABASE}`,
      )
      .digest('hex'),
  };
}

function keyEquals(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function optionsEqual(left, right) {
  return (
    Boolean(left.unique) === Boolean(right.unique) &&
    isDeepStrictEqual(
      left.partialFilterExpression ?? null,
      right.partialFilterExpression ?? null,
    )
  );
}

export function planHandoverCopilotPlans({
  databaseName,
  inventory,
  targetFingerprint = 'offline-plan',
}) {
  if (databaseName !== DATABASE) {
    throw new Error(`Expected database ${DATABASE}, got ${databaseName}`);
  }
  const collections = [];
  const indexes = [];
  const blockers = [];

  for (const [name, definition] of Object.entries(COPILOT_COLLECTIONS)) {
    const existing = inventory[name] ?? { exists: false, indexes: [] };
    collections.push({
      collection: name,
      action: existing.exists ? 'NOOP' : 'CREATE_COLLECTION',
    });

    const existingIndexes = existing.indexes ?? [];
    for (const desired of definition.indexes) {
      const byName = existingIndexes.find((idx) => idx.name === desired.name);
      const byKey = existingIndexes.find((idx) =>
        keyEquals(idx.key, desired.key),
      );
      if (byName) {
        if (
          keyEquals(byName.key, desired.key) &&
          optionsEqual(byName, desired.options)
        ) {
          indexes.push({
            collection: name,
            name: desired.name,
            action: 'NOOP',
          });
        } else {
          blockers.push({
            code: 'INDEX_DEFINITION_CONFLICT',
            collection: name,
            name: desired.name,
          });
        }
      } else if (byKey) {
        if (optionsEqual(byKey, desired.options)) {
          indexes.push({
            collection: name,
            name: desired.name,
            action: 'NOOP',
            matchedExistingName: byKey.name,
          });
        } else {
          blockers.push({
            code: 'INDEX_KEY_OPTION_CONFLICT',
            collection: name,
            name: desired.name,
            existingName: byKey.name,
          });
        }
      } else {
        indexes.push({
          collection: name,
          name: desired.name,
          key: desired.key,
          options: desired.options,
          action: 'CREATE_INDEX',
        });
      }
    }
  }

  return {
    databaseName,
    targetFingerprint,
    ready: blockers.length === 0,
    blockers,
    collections,
    indexes,
  };
}
