import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DATABASE, contract } from './handover-v2.plan.mjs';

export const COLLECTION = 'follow_up_tasks';
/** Installed by 20261028-handover-v2: one follow-up per item, resolved or not. */
export const OLD_INDEX = {
  name: 'handover_v2_followup_item_unique',
  key: { handoverId: 1, revisionId: 1, itemId: 1 },
  unique: true,
  partialFilterExpression: { schemaVersion: 2 },
};
export const NEW_INDEXES = contract.collections[COLLECTION].indexes.filter(
  ({ name }) =>
    [
      'handover_v2_followup_open_item_unique',
      'handover_v2_followup_revision',
    ].includes(name),
);

const sameDefinition = (left, right) =>
  JSON.stringify(left.key) === JSON.stringify(right.key) &&
  Boolean(left.unique) === Boolean(right.unique) &&
  isDeepStrictEqual(
    left.partialFilterExpression ?? null,
    right.partialFilterExpression ?? null,
  );

/** Creates come before drops, so a uniqueness rule is in force at every step. */
export function planFollowupOpenUnique(
  {
    databaseName,
    targetFingerprint,
    exists,
    indexes = [],
    itemsWithManyOpen = 0,
    itemsWithMany = 0,
  },
  { rollback = false } = {},
) {
  const blockers = [];
  if (databaseName !== DATABASE) blockers.push('WRONG_DATABASE');
  if (!exists) blockers.push('COLLECTION_MISSING');
  if (!rollback && itemsWithManyOpen) blockers.push('MULTIPLE_OPEN_FOLLOW_UPS');
  // The old rule cannot hold once an item has a second question. Never delete history.
  if (rollback && itemsWithMany) blockers.push('REPEATED_FOLLOW_UPS_EXIST');

  const wanted = rollback ? [OLD_INDEX] : NEW_INDEXES;
  const unwanted = rollback ? NEW_INDEXES : [OLD_INDEX];
  const create = [];
  for (const index of wanted) {
    const named = indexes.find((entry) => entry.name === index.name);
    if (named) {
      if (!sameDefinition(named, index))
        blockers.push(`INDEX_CONFLICT:${index.name}`);
    } else if (!indexes.some((entry) => sameDefinition(entry, index)))
      create.push(index);
  }
  const drop = [];
  for (const index of unwanted) {
    const named = indexes.find((entry) => entry.name === index.name);
    if (named && !sameDefinition(named, index))
      blockers.push(`INDEX_CONFLICT:${index.name}`);
    // 20261028 accepts an equivalent index under another name, so match by rule.
    const installed = indexes.find((entry) => sameDefinition(entry, index));
    if (installed) drop.push(installed.name);
  }

  const report = {
    databaseName,
    targetFingerprint,
    mode: rollback ? 'rollback' : 'apply',
    itemsWithManyOpen,
    itemsWithMany,
    blockers,
    create,
    drop,
  };
  return {
    ...report,
    reportSha256: createHash('sha256')
      .update(JSON.stringify(report))
      .digest('hex'),
  };
}
