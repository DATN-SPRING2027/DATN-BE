import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const COPILOT_ACTIVE_UNIQUE_MIGRATION_ID =
  '20261217-handover-copilot-active-unique';
export const HANDOVER_DATABASE = 'continuum_handover';
export const COPILOT_PLANS_COLLECTION = 'handover_copilot_plans';

export const SINGLE_ACTIVE_INDEX_DEFINITION = {
  name: 'copilot_plan_single_active_idx',
  key: {
    organizationId: 1,
    projectId: 1,
    handoverId: 1,
    schemaVersion: 1,
  },
  options: {
    unique: true,
    partialFilterExpression: { status: 'ACTIVE' },
  },
};

function keySignature(key) {
  return JSON.stringify(Object.entries(key ?? {}));
}

function optionsEqual(existing, desired) {
  return (
    Boolean(existing.unique) === Boolean(desired.unique) &&
    isDeepStrictEqual(
      existing.partialFilterExpression ?? null,
      desired.partialFilterExpression ?? null,
    )
  );
}

/**
 * Pure planner for adding `copilot_plan_single_active_idx` after preflight
 * inventory confirms zero scopes currently have > 1 ACTIVE plan.
 * Never auto-deletes or mutates existing plan history.
 */
export function planHandoverCopilotActiveUniqueMigration(snapshot, opts = {}) {
  const rollback = Boolean(opts.rollback);
  const issues = [];

  if (snapshot.databaseName !== HANDOVER_DATABASE) {
    issues.push(
      `Expected database ${HANDOVER_DATABASE}, got ${snapshot.databaseName}`,
    );
  }

  const col = snapshot.collection ?? {
    objectType: null,
    documentCount: 0,
    indexes: [],
    duplicateActiveScopes: [],
  };

  if (col.objectType !== null && col.objectType !== 'collection') {
    issues.push(
      `Collection ${COPILOT_PLANS_COLLECTION} exists with unexpected type ${col.objectType}`,
    );
  }

  const duplicateActiveScopes = Array.isArray(col.duplicateActiveScopes)
    ? col.duplicateActiveScopes
    : [];

  if (!rollback && duplicateActiveScopes.length > 0) {
    issues.push(
      `DUPLICATE_ACTIVE_PLANS_DETECTED: ${duplicateActiveScopes.length} handover scope(s) currently have >1 ACTIVE plan. Manually reconcile history before applying unique partial index.`,
    );
  }

  const existingIndexes = Array.isArray(col.indexes) ? col.indexes : [];
  const byName = existingIndexes.find(
    (idx) => idx.name === SINGLE_ACTIVE_INDEX_DEFINITION.name,
  );
  const byKey = existingIndexes.find(
    (idx) => keySignature(idx.key) === keySignature(SINGLE_ACTIVE_INDEX_DEFINITION.key),
  );

  let indexAction;
  let matchedExistingName = null;

  if (rollback) {
    indexAction = byName ? 'DROP' : 'SKIP';
  } else if (byName) {
    if (
      keySignature(byName.key) !==
        keySignature(SINGLE_ACTIVE_INDEX_DEFINITION.key) ||
      !optionsEqual(byName, SINGLE_ACTIVE_INDEX_DEFINITION.options)
    ) {
      issues.push(
        `INDEX_DEFINITION_CONFLICT: ${COPILOT_PLANS_COLLECTION}.${SINGLE_ACTIVE_INDEX_DEFINITION.name} exists with different key/options.`,
      );
    }
    indexAction = 'KEEP';
  } else if (byKey) {
    if (!optionsEqual(byKey, SINGLE_ACTIVE_INDEX_DEFINITION.options)) {
      issues.push(
        `INDEX_KEY_OPTION_CONFLICT: ${COPILOT_PLANS_COLLECTION}.${byKey.name} uses the same key with different unique/partial options.`,
      );
    } else {
      matchedExistingName = byKey.name;
    }
    indexAction = 'KEEP';
  } else {
    indexAction = 'CREATE';
  }

  const core = {
    migrationId: COPILOT_ACTIVE_UNIQUE_MIGRATION_ID,
    databaseName: snapshot.databaseName,
    targetFingerprint: snapshot.targetFingerprint,
    mode: rollback ? 'rollback' : 'apply',
    clean: issues.length === 0,
    issues,
    collectionName: COPILOT_PLANS_COLLECTION,
    objectType: col.objectType,
    documentCount: col.documentCount ?? 0,
    createCollection: !rollback && col.objectType === null,
    duplicateActiveScopes,
    index: {
      name: SINGLE_ACTIVE_INDEX_DEFINITION.name,
      key: SINGLE_ACTIVE_INDEX_DEFINITION.key,
      options: SINGLE_ACTIVE_INDEX_DEFINITION.options,
      action: indexAction,
      ...(matchedExistingName ? { matchedExistingName } : {}),
    },
  };

  const reportSha256 = createHash('sha256')
    .update(JSON.stringify(core))
    .digest('hex');

  return {
    ...core,
    reportSha256,
  };
}
