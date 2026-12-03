import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MEETING_COLLECTION,
  MEETING_DATABASE,
  MEETING_INDEXES,
  MEETING_VALIDATOR,
  parseMeetingMigrationArgs,
  planMeetingMigration,
} from './20261130-meeting-schema.plan.mjs';

const missing = {
  exists: false,
  objectType: null,
  documentCount: 0,
  invalidDocumentCount: 0,
  indexes: [],
  validator: {},
};
const ready = () => ({
  exists: true,
  objectType: 'collection',
  documentCount: 2,
  invalidDocumentCount: 0,
  indexes: [
    { name: '_id_', key: { _id: 1 }, unique: true },
    ...MEETING_INDEXES,
  ],
  validator: MEETING_VALIDATOR,
  validationLevel: 'strict',
  validationAction: 'error',
});
const plan = (inventory = missing, overrides = {}) =>
  planMeetingMigration({
    databaseName: MEETING_DATABASE,
    targetFingerprint: 'test-target',
    inventory,
    ...overrides,
  });

test('new meeting database plans only its own collection and indexes', () => {
  const result = plan();
  assert.equal(result.clean, true);
  assert.equal(result.collection.name, MEETING_COLLECTION);
  assert.equal(result.collection.action, 'CREATE');
  assert.equal(result.indexes.length, 4);
  assert.ok(result.indexes.every((i) => i.action === 'CREATE'));
  assert.match(result.reportSha256, /^[a-f0-9]{64}$/);
});

test('exact migrated schema is an idempotent no-op and unrelated indexes survive', () => {
  const inventory = ready();
  inventory.indexes.push({
    name: 'operator_custom_index',
    key: { createdBy: 1 },
  });
  const result = plan(inventory);
  assert.equal(result.clean, true);
  assert.equal(result.collection.action, 'NOOP');
  assert.ok(result.indexes.every((i) => i.action === 'NOOP'));
  assert.equal(result.documentCount, 2);
});

test('schema plan fails closed for wrong scope, views, invalid documents and unknown validators', () => {
  for (const result of [
    plan(missing, { databaseName: 'continuum_iam' }),
    plan({ ...ready(), objectType: 'view' }),
    plan({ ...ready(), invalidDocumentCount: 1 }),
    plan({
      ...ready(),
      validator: { $jsonSchema: { required: ['operatorManaged'] } },
    }),
  ]) {
    assert.equal(result.clean, false);
    assert.equal(result.collection.action, 'BLOCK');
  }
});

test('same-name key changes and same-key option changes block without dropping indexes', () => {
  for (const index of [
    { ...MEETING_INDEXES[0], key: { title: 1 } },
    { ...MEETING_INDEXES[1], unique: false },
    { ...MEETING_INDEXES[0], name: 'legacy_equivalent_index' },
    { ...MEETING_INDEXES[0], sparse: true },
    { ...MEETING_INDEXES[0], collation: { locale: 'en' } },
  ]) {
    const result = plan({ ...ready(), indexes: [index] });
    assert.equal(result.clean, false);
    assert.ok(result.issues.some((i) => i.code === 'INDEX_CONFLICT'));
  }
});

test('existing valid unvalidated data gets strict validation without rewriting documents', () => {
  const result = plan({
    ...ready(),
    validator: {},
    validationLevel: undefined,
    validationAction: undefined,
  });
  assert.equal(result.clean, true);
  assert.equal(result.collection.action, 'VALIDATE');
  assert.equal(result.documentCount, 2);
});

test('hash binds target, exact key order and source inventory', () => {
  const baseline = plan(ready());
  assert.notEqual(
    baseline.reportSha256,
    plan(ready(), { targetFingerprint: 'different-target' }).reportSha256,
  );
  assert.notEqual(
    baseline.reportSha256,
    plan({ ...ready(), documentCount: 3 }).reportSha256,
  );
  const reversed = ready();
  reversed.indexes[1] = {
    ...MEETING_INDEXES[0],
    key: { _id: -1, projectId: 1, organizationId: 1 },
  };
  assert.equal(plan(reversed).clean, false);
});

test('rollback preserves documents and collection, dropping only exact migration indexes', () => {
  const result = plan(ready(), { rollback: true });
  assert.equal(result.clean, true);
  assert.equal(result.collection.action, 'CLEAR_VALIDATOR');
  assert.ok(result.indexes.every((i) => i.action === 'DROP'));
  assert.equal(result.documentCount, 2);
  assert.equal(plan(missing, { rollback: true }).collection.action, 'NOOP');
});

test('CLI requires explicit scope, reviewed hash, paused writers and remote confirmation', () => {
  const env = {
    MEETING_MONGODB_URI: 'mongodb://127.0.0.1:27130/continuum_meeting',
  };
  assert.equal(parseMeetingMigrationArgs([], env).mode, 'dry-run');
  const hash = 'a'.repeat(64);
  assert.equal(
    parseMeetingMigrationArgs(
      ['--apply', '--writes-paused', `--expected-report-sha256=${hash}`],
      env,
    ).mode,
    'apply',
  );
  for (const args of [
    ['--apply'],
    ['--apply', `--expected-report-sha256=${hash}`],
    ['--apply', '--rollback'],
    ['--wat'],
    ['--writes-paused', '--writes-paused'],
  ]) {
    assert.throws(() => parseMeetingMigrationArgs(args, env));
  }
  assert.throws(() => parseMeetingMigrationArgs([], {}));
  assert.throws(() =>
    parseMeetingMigrationArgs([], {
      MEETING_MONGODB_URI: 'mongodb://localhost/continuum_iam',
    }),
  );
  assert.throws(() =>
    parseMeetingMigrationArgs([], { MEETING_MONGODB_URI: 'mongodb://0.0.0.0' }),
  );
  const remote = {
    MEETING_MONGODB_URI: 'mongodb://db.example.test/continuum_meeting',
  };
  assert.throws(() =>
    parseMeetingMigrationArgs(
      ['--apply', '--writes-paused', `--expected-report-sha256=${hash}`],
      remote,
    ),
  );
  assert.equal(
    parseMeetingMigrationArgs(
      [
        '--apply',
        '--writes-paused',
        '--allow-shared-database',
        `--expected-report-sha256=${hash}`,
      ],
      { ...remote, MEETING_MIGRATION_CONFIRM_DATABASE: MEETING_DATABASE },
    ).mode,
    'apply',
  );
  assert.doesNotMatch(
    JSON.stringify(
      parseMeetingMigrationArgs([], {
        MEETING_MONGODB_URI:
          'mongodb://user:password@127.0.0.1/continuum_meeting',
      }).target,
    ),
    /password|user:/,
  );
});
