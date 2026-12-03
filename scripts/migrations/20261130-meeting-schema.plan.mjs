import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const MEETING_MIGRATION = '20261130-meeting-schema';
export const MEETING_DATABASE = 'continuum_meeting';
export const MEETING_COLLECTION = 'meetings';

export const MEETING_VALIDATOR = {
  $and: [
    {
      $jsonSchema: {
        bsonType: 'object',
        additionalProperties: false,
        required: [
          '_id',
          'organizationId',
          'projectId',
          'title',
          'createdBy',
          'createdByName',
          'status',
          'createdAt',
          'endedAt',
          'maxParticipants',
          'roomName',
          'version',
          'operationOwner',
          'operationUntil',
          'javisState',
          'javisSessionId',
          'javisLeaseUntil',
          'reservations',
        ],
        properties: {
          _id: { bsonType: 'objectId' },
          organizationId: { bsonType: 'objectId' },
          projectId: { bsonType: 'objectId' },
          title: {
            bsonType: 'string',
            minLength: 1,
            maxLength: 120,
            pattern: '\\S',
          },
          createdBy: { bsonType: 'objectId' },
          createdByName: { bsonType: 'string', minLength: 1, maxLength: 200 },
          status: { enum: ['OPEN', 'ENDED'] },
          createdAt: { bsonType: 'date' },
          endedAt: { bsonType: ['date', 'null'] },
          maxParticipants: { bsonType: 'int', enum: [6] },
          roomName: { bsonType: 'string', minLength: 1, maxLength: 200 },
          version: { bsonType: ['int', 'long'], minimum: 1 },
          operationOwner: {
            bsonType: ['string', 'null'],
            minLength: 1,
            maxLength: 200,
          },
          operationUntil: { bsonType: 'date' },
          javisState: { enum: ['ABSENT', 'CONNECTING', 'CONNECTED', 'ERROR'] },
          javisSessionId: {
            bsonType: ['string', 'null'],
            minLength: 1,
            maxLength: 200,
          },
          javisLeaseUntil: { bsonType: ['date', 'null'] },
          reservations: {
            bsonType: 'array',
            maxItems: 6,
            items: {
              bsonType: 'object',
              additionalProperties: false,
              required: ['identity', 'userId', 'expiresAt'],
              properties: {
                identity: { bsonType: 'string', minLength: 1, maxLength: 200 },
                userId: { bsonType: 'objectId' },
                expiresAt: { bsonType: 'date' },
              },
            },
          },
        },
      },
    },
    {
      $or: [
        { status: 'OPEN', endedAt: null },
        { status: 'ENDED', endedAt: { $type: 'date' } },
      ],
    },
  ],
};

export const MEETING_INDEXES = [
  {
    name: 'meetings_org_project_cursor',
    key: { organizationId: 1, projectId: 1, _id: -1 },
  },
  { name: 'meetings_room_name_unique', key: { roomName: 1 }, unique: true },
  {
    name: 'meetings_javis_lease',
    key: { status: 1, javisState: 1, javisLeaseUntil: 1 },
  },
  { name: 'meetings_ended_cleanup', key: { status: 1, endedAt: 1 } },
];

const optionKeys = [
  'unique',
  'sparse',
  'expireAfterSeconds',
  'partialFilterExpression',
  'collation',
  'hidden',
];
export function sameIndexKey(left, right) {
  // Compound index key order is significant; do not sort the field names.
  return isDeepStrictEqual(
    Object.entries(left ?? {}),
    Object.entries(right ?? {}),
  );
}

export function exactMeetingIndex(existing, desired) {
  return (
    existing.name === desired.name &&
    sameIndexKey(existing.key, desired.key) &&
    optionKeys.every((key) => {
      if (['unique', 'sparse', 'hidden'].includes(key))
        return Boolean(existing[key]) === Boolean(desired[key]);
      return isDeepStrictEqual(existing[key], desired[key]);
    })
  );
}

export function planMeetingMigration({
  databaseName,
  targetFingerprint = 'offline',
  inventory = {},
  rollback = false,
}) {
  const issues = [];
  const exists = inventory.exists === true;
  const validator = inventory.validator ?? {};
  const hasValidator = Object.keys(validator).length > 0;
  const matchesValidator = isDeepStrictEqual(validator, MEETING_VALIDATOR);
  if (databaseName !== MEETING_DATABASE)
    issues.push({ code: 'DATABASE_MISMATCH' });
  if (exists && inventory.objectType !== 'collection')
    issues.push({ code: 'NOT_A_COLLECTION' });
  if (!rollback && (inventory.invalidDocumentCount ?? 0) > 0)
    issues.push({
      code: 'INVALID_DOCUMENTS',
      count: inventory.invalidDocumentCount,
    });
  if (!rollback && (inventory.duplicateRoomNameCount ?? 0) > 0)
    issues.push({
      code: 'DUPLICATE_ROOM_NAMES',
      count: inventory.duplicateRoomNameCount,
    });
  if (hasValidator && !matchesValidator)
    issues.push({ code: 'VALIDATOR_CONFLICT' });
  const indexes = MEETING_INDEXES.map((desired) => {
    const relevant = (inventory.indexes ?? []).filter(
      (existing) =>
        existing.name === desired.name ||
        sameIndexKey(existing.key, desired.key),
    );
    const conflict = relevant.some(
      (existing) => !exactMeetingIndex(existing, desired),
    );
    if (conflict) issues.push({ code: 'INDEX_CONFLICT', index: desired.name });
    const present = relevant.some((existing) =>
      exactMeetingIndex(existing, desired),
    );
    return {
      ...desired,
      action: conflict
        ? 'BLOCK'
        : rollback
          ? present
            ? 'DROP'
            : 'NOOP'
          : present
            ? 'NOOP'
            : 'CREATE',
    };
  });
  const validationExact =
    matchesValidator &&
    inventory.validationLevel === 'strict' &&
    inventory.validationAction === 'error';
  const collectionAction = !exists
    ? rollback
      ? 'NOOP'
      : 'CREATE'
    : rollback
      ? hasValidator
        ? 'CLEAR_VALIDATOR'
        : 'NOOP'
      : validationExact
        ? 'NOOP'
        : 'VALIDATE';
  const report = {
    migration: MEETING_MIGRATION,
    mode: rollback ? 'rollback-plan' : 'dry-run',
    databaseName,
    targetFingerprint,
    clean: issues.length === 0,
    documentCount: inventory.documentCount ?? 0,
    collection: {
      name: MEETING_COLLECTION,
      action: issues.length ? 'BLOCK' : collectionAction,
    },
    indexes,
    issues,
    desiredValidation: {
      validator: MEETING_VALIDATOR,
      validationLevel: 'strict',
      validationAction: 'error',
    },
    // Bind the reviewed plan to observed schema/index state without disclosing documents.
    observed: {
      exists,
      objectType: inventory.objectType ?? null,
      invalidDocumentCount: inventory.invalidDocumentCount ?? 0,
      duplicateRoomNameCount: inventory.duplicateRoomNameCount ?? 0,
      validator,
      validationLevel: inventory.validationLevel ?? null,
      validationAction: inventory.validationAction ?? null,
      indexes: (inventory.indexes ?? [])
        .map((index) => ({
          name: index.name,
          key: Object.entries(index.key ?? {}),
          options: Object.fromEntries(
            optionKeys
              .filter((key) => index[key] !== undefined)
              .map((key) => [key, index[key]]),
          ),
        }))
        .sort((left, right) => left.name.localeCompare(right.name)),
    },
  };
  return {
    ...report,
    reportSha256: createHash('sha256')
      .update(JSON.stringify(report))
      .digest('hex'),
  };
}

export function validateMeetingTarget(uri) {
  if (typeof uri !== 'string' || uri.trim() !== uri || !uri)
    throw new Error('MEETING_MONGODB_URI must be explicitly supplied');
  const match =
    /^(mongodb(?:\+srv)?:\/\/)([^/?#]+)(?:\/([^?#]*))?(?:\?([^#]*))?$/.exec(
      uri,
    );
  if (!match)
    throw new Error('MEETING_MONGODB_URI must be a valid MongoDB URI');
  if (match[3] && match[3] !== MEETING_DATABASE)
    throw new Error(`MEETING_MONGODB_URI may select only ${MEETING_DATABASE}`);
  const endpoint = match[2].slice(match[2].lastIndexOf('@') + 1).toLowerCase();
  const hosts = endpoint.split(',').map((hostPort) => {
    try {
      const parsed = new URL(`http://${hostPort}`);
      if (parsed.pathname !== '/' || parsed.username || parsed.password)
        throw new Error();
      return parsed.hostname.replace(/^\[|\]$/g, '');
    } catch {
      throw new Error('MEETING_MONGODB_URI contains an invalid host');
    }
  });
  if (hosts.some((host) => !host || ['0.0.0.0', '::'].includes(host)))
    throw new Error('MEETING_MONGODB_URI must not use an unspecified host');
  const parameters = new URLSearchParams(match[4] ?? '');
  const routingOptions = [...parameters]
    .filter(([key]) =>
      [
        'replicaset',
        'directconnection',
        'loadbalanced',
        'srvservicename',
      ].includes(key.toLowerCase()),
    )
    .map(([key, value]) => [key.toLowerCase(), value])
    .sort(([a], [b]) => a.localeCompare(b));
  return {
    databaseName: MEETING_DATABASE,
    loopback:
      match[1] === 'mongodb://' &&
      hosts.every((host) => ['127.0.0.1', 'localhost', '::1'].includes(host)),
    targetFingerprint: createHash('sha256')
      .update(
        `${match[1]}${endpoint}\u0000${MEETING_DATABASE}\u0000${JSON.stringify(routingOptions)}`,
      )
      .digest('hex'),
  };
}

export function parseMeetingMigrationArgs(args = [], env = {}) {
  if (new Set(args).size !== args.length)
    throw new Error('Duplicate migration arguments are not allowed');
  const allowed = new Set([
    '--apply',
    '--rollback',
    '--rollback-plan',
    '--writes-paused',
    '--allow-shared-database',
  ]);
  let expectedReportSha256;
  for (const arg of args) {
    if (arg.startsWith('--expected-report-sha256=')) {
      const digest = arg.slice('--expected-report-sha256='.length);
      if (expectedReportSha256 || !/^[a-f0-9]{64}$/.test(digest))
        throw new Error(
          '--expected-report-sha256 must be one lowercase SHA-256 digest',
        );
      expectedReportSha256 = digest;
    } else if (!allowed.has(arg))
      throw new Error(`Unknown migration argument: ${arg}`);
  }
  if (
    args.filter((arg) =>
      ['--apply', '--rollback', '--rollback-plan'].includes(arg),
    ).length > 1
  )
    throw new Error('Choose one migration mode');
  const mode = args.includes('--apply')
    ? 'apply'
    : args.includes('--rollback')
      ? 'rollback'
      : args.includes('--rollback-plan')
        ? 'rollback-plan'
        : 'dry-run';
  const mutation = mode === 'apply' || mode === 'rollback';
  if (mutation && (!args.includes('--writes-paused') || !expectedReportSha256))
    throw new Error(
      'Apply or rollback requires --writes-paused and --expected-report-sha256',
    );
  const uri = env.MEETING_MONGODB_URI;
  const target = validateMeetingTarget(uri);
  if (
    mutation &&
    !target.loopback &&
    (!args.includes('--allow-shared-database') ||
      env.MEETING_MIGRATION_CONFIRM_DATABASE !== MEETING_DATABASE)
  )
    throw new Error(
      'Mutating a non-loopback target requires explicit shared database confirmation',
    );
  return { mode, uri, target, expectedReportSha256 };
}
