import { ConfigService } from '@nestjs/config';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { Types } from 'mongoose';
import type { Connection } from 'mongoose';
import type { ProjectDocumentStorage } from '../storage/project-document.storage';
import {
  buildSagKnowledgeUploadMetadata,
  deriveAuthoritativeKnowledgeEligible,
  HttpSagKnowledgeSyncTransport,
  isTransientKnowledgeOutboxError,
  KnowledgeOutboxConsumer,
  type SagKnowledgeSyncTransport,
  type SagProjectDocumentRevokeInput,
  type SagProjectDocumentUploadInput,
  type SagProjectDocumentUploadReceipt,
  type SagProjectDocumentVersionStatusInput,
  type SagProjectDocumentVersionStatusReceipt,
} from './knowledge-outbox.consumer';

const organizationId = new Types.ObjectId('6ad76c7d938f3bf53df7335e');
const projectId = new Types.ObjectId('6ad7758334bd88b3f2cc844c');
const documentId = new Types.ObjectId('6bd7758334bd88b3f2cc9001');
const secondDocumentId = new Types.ObjectId('6bd7758334bd88b3f2cc9002');
const reviewerUserId = new Types.ObjectId('6ad76c7d938f3bf53df73351');

interface MockOutboxEvent {
  _id: Types.ObjectId;
  eventName:
    | 'KNOWLEDGE_SOURCE_APPROVED'
    | 'KNOWLEDGE_SOURCE_REPLACED'
    | 'KNOWLEDGE_SOURCE_REVOKED';
  aggregateType: 'PROJECT_DOCUMENT' | 'WORK_REPORT' | 'WORK_NOTE';
  aggregateId: string;
  payload: Record<string, unknown>;
  status: 'PENDING' | 'PUBLISHED' | 'FAILED';
  occurredAt: Date;
  publishedAt?: Date;
  lastError?: string | null;
}

interface MockHarnessOptions {
  events: MockOutboxEvent[];
  liveDocument: Record<string, unknown> | null;
  liveDocumentsById?: Record<string, Record<string, unknown>>;
  liveVersions: Array<Record<string, unknown>>;
  fileBytesByKey?: Record<string, Buffer>;
  uploadImpl?: (
    input: SagProjectDocumentUploadInput,
  ) => Promise<SagProjectDocumentUploadReceipt>;
  statusImpl?: (
    input: SagProjectDocumentVersionStatusInput,
  ) => Promise<SagProjectDocumentVersionStatusReceipt>;
  revokeImpl?: (input: SagProjectDocumentRevokeInput) => Promise<{
    status: 'REVOKED' | 'ALREADY_REVOKED' | 'NOT_FOUND';
    documentId: string | null;
  }>;
}

function cloneEvent(event: MockOutboxEvent): MockOutboxEvent {
  return {
    ...event,
    _id: new Types.ObjectId(String(event._id)),
    occurredAt: new Date(event.occurredAt.getTime()),
    ...(event.publishedAt
      ? { publishedAt: new Date(event.publishedAt.getTime()) }
      : {}),
    payload: structuredClone(event.payload),
  };
}

function createHarness(options: MockHarnessOptions) {
  const events = options.events.map((event) => cloneEvent(event));
  const uploads: SagProjectDocumentUploadInput[] = [];
  const statusCalls: SagProjectDocumentVersionStatusInput[] = [];
  const revokes: SagProjectDocumentRevokeInput[] = [];

  const outboxCollection = {
    find: jest.fn((filter: Record<string, unknown>) => {
      const matched = events
        .filter((e) => matchesFilter(e, filter))
        .sort(compareEvents)
        .map((e) => cloneEvent(e));
      return {
        sort: jest.fn(() => ({
          toArray: jest.fn(() => Promise.resolve(matched)),
        })),
        toArray: jest.fn(() => Promise.resolve(matched)),
      };
    }),
    findOne: jest.fn((filter: Record<string, unknown>) => {
      const candidates = events
        .filter((e) => matchesFilter(e, filter))
        .sort(compareEvents);
      return Promise.resolve(candidates[0] ? cloneEvent(candidates[0]) : null);
    }),
    findOneAndUpdate: jest.fn(
      (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        const candidates = events
          .filter((e) => matchesFilter(e, filter))
          .sort(compareEvents);
        const target = candidates[0];
        if (!target) return Promise.resolve(null);
        applyUpdate(target, update);
        return Promise.resolve(cloneEvent(target));
      },
    ),
    updateOne: jest.fn(
      (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        const target = events.find((e) => matchesFilter(e, filter));
        if (!target)
          return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
        applyUpdate(target, update);
        return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
      },
    ),
  };

  const documentsCollection = {
    findOne: jest.fn((filter: Record<string, unknown>) => {
      const idHex =
        filter._id instanceof Types.ObjectId
          ? filter._id.toHexString()
          : typeof filter._id === 'string'
            ? filter._id
            : '';
      if (options.liveDocumentsById && idHex in options.liveDocumentsById) {
        return Promise.resolve({ ...options.liveDocumentsById[idHex] });
      }
      if (!options.liveDocument) return Promise.resolve(null);
      if (filter._id && !sameValue(filter._id, options.liveDocument._id)) {
        return Promise.resolve(null);
      }
      return Promise.resolve({ ...options.liveDocument });
    }),
  };

  const versionsCollection = {
    findOne: jest.fn((filter: Record<string, unknown>) => {
      const found = options.liveVersions.find(
        (v) =>
          sameValue(v.documentId, filter.documentId) &&
          (filter.versionNumber === undefined ||
            Number(v.versionNumber) === Number(filter.versionNumber)) &&
          (filter.status === undefined || v.status === filter.status),
      );
      return Promise.resolve(found ? { ...found } : null);
    }),
  };

  const collections: Record<string, unknown> = {
    outbox_events: outboxCollection,
    project_documents: documentsCollection,
    project_document_versions: versionsCollection,
  };

  const connection = {
    collection: jest.fn((name: string) => collections[name]),
  } as unknown as Connection;

  const storage = {
    get: jest.fn((key: string) => {
      const bytes = options.fileBytesByKey?.[key];
      if (!bytes)
        return Promise.reject(new Error(`Missing storage key: ${key}`));
      return Promise.resolve(bytes);
    }),
  } as unknown as ProjectDocumentStorage;

  const transport: SagKnowledgeSyncTransport = {
    async uploadProjectDocument(input) {
      uploads.push(input);
      if (options.uploadImpl) {
        return options.uploadImpl(input);
      }
      return {
        documentId: 'sag-doc-1',
        versionId: `sag-ver-${input.version}`,
        versionNo: input.version,
        runId: `run-${input.version}`,
        status: 'RECEIVED',
        searchStatus: 'PENDING',
        knowledgeStatus: 'NOT_STARTED',
        isDuplicate: false,
      };
    },
    async getProjectDocumentVersionStatus(input) {
      statusCalls.push(input);
      if (options.statusImpl) {
        return options.statusImpl(input);
      }
      return {
        documentId: input.sagDocumentId,
        versionNo: input.versionNo,
        status: 'SEARCH_READY',
        searchStatus: 'SEARCH_READY',
        knowledgeStatus: 'NOT_STARTED',
        searchReady: true,
        knowledgeReady: false,
      };
    },
    async revokeProjectDocument(input) {
      revokes.push(input);
      if (options.revokeImpl) {
        return options.revokeImpl(input);
      }
      return {
        status: 'REVOKED',
        documentId: 'sag-doc-1',
      };
    },
  };

  const config = new ConfigService({
    KNOWLEDGE_OUTBOX_CONSUMER_ENABLED: 'false',
    KNOWLEDGE_OUTBOX_SEARCH_READY_POLL_MS: 5,
    KNOWLEDGE_OUTBOX_SEARCH_READY_TIMEOUT_MS: 100,
  });

  const consumer = new KnowledgeOutboxConsumer(
    connection,
    config,
    storage,
    transport,
  );

  const createPeerConsumer = () =>
    new KnowledgeOutboxConsumer(connection, config, storage, transport);

  return {
    consumer,
    createPeerConsumer,
    events,
    uploads,
    statusCalls,
    revokes,
    outboxCollection,
  };
}

function compareEvents(a: MockOutboxEvent, b: MockOutboxEvent): number {
  const timeDiff = a.occurredAt.getTime() - b.occurredAt.getTime();
  if (timeDiff !== 0) return timeDiff;
  return a._id.toHexString().localeCompare(b._id.toHexString());
}

function getNested(obj: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (
      acc &&
      typeof acc === 'object' &&
      key in (acc as Record<string, unknown>)
    ) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, obj);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Types.ObjectId && b instanceof Types.ObjectId) {
    return a.equals(b);
  }
  if (a instanceof Types.ObjectId && typeof b === 'string') {
    return a.toHexString() === b;
  }
  if (typeof a === 'string' && b instanceof Types.ObjectId) {
    return a === b.toHexString();
  }
  return a === b;
}

function setNested(
  obj: Record<string, unknown>,
  path: string,
  value: unknown,
): void {
  const parts = path.split('.');
  let current: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!part) continue;
    if (typeof current[part] !== 'object' || current[part] === null) {
      current[part] = {};
    }
    current = current[part] as Record<string, unknown>;
  }
  const lastPart = parts[parts.length - 1];
  if (lastPart) current[lastPart] = value;
}

function unsetNested(obj: Record<string, unknown>, path: string): void {
  const parts = path.split('.');
  let current: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!part) return;
    if (typeof current[part] !== 'object' || current[part] === null) return;
    current = current[part] as Record<string, unknown>;
  }
  const lastPart = parts[parts.length - 1];
  if (lastPart) delete current[lastPart];
}

function matchesFilter(
  event: MockOutboxEvent,
  filter: Record<string, unknown>,
): boolean {
  for (const [key, expected] of Object.entries(filter)) {
    if (key === '$or' && Array.isArray(expected)) {
      if (
        !expected.some((sub) =>
          matchesFilter(event, sub as Record<string, unknown>),
        )
      ) {
        return false;
      }
      continue;
    }
    if (key === '$and' && Array.isArray(expected)) {
      if (
        !expected.every((sub) =>
          matchesFilter(event, sub as Record<string, unknown>),
        )
      ) {
        return false;
      }
      continue;
    }
    const actual = key.includes('.')
      ? getNested(event as unknown as Record<string, unknown>, key)
      : (event as unknown as Record<string, unknown>)[key];
    if (
      expected &&
      typeof expected === 'object' &&
      !(expected instanceof Types.ObjectId) &&
      !(expected instanceof Date)
    ) {
      const ops = expected as Record<string, unknown>;
      if ('$in' in ops && Array.isArray(ops.$in)) {
        if (!ops.$in.some((item) => String(item) === String(actual)))
          return false;
        continue;
      }
      if ('$nin' in ops && Array.isArray(ops.$nin)) {
        if (ops.$nin.some((item) => String(item) === String(actual)))
          return false;
        continue;
      }
      if ('$ne' in ops) {
        if (sameValue(actual, ops.$ne)) return false;
        continue;
      }
      if ('$exists' in ops) {
        const exists = actual !== undefined;
        if (Boolean(ops.$exists) !== exists) return false;
        continue;
      }
      if ('$lte' in ops) {
        if (ops.$lte instanceof Date) {
          if (
            !(actual instanceof Date) ||
            actual.getTime() > ops.$lte.getTime()
          ) {
            return false;
          }
          continue;
        }
        if (typeof ops.$lte === 'number') {
          if (typeof actual !== 'number' || actual > ops.$lte) {
            return false;
          }
          continue;
        }
      }
      if ('$lt' in ops) {
        if (ops.$lt instanceof Date) {
          if (
            !(actual instanceof Date) ||
            actual.getTime() >= ops.$lt.getTime()
          ) {
            return false;
          }
          continue;
        }
        if (
          ops.$lt instanceof Types.ObjectId &&
          actual instanceof Types.ObjectId
        ) {
          if (actual.toHexString().localeCompare(ops.$lt.toHexString()) >= 0) {
            return false;
          }
          continue;
        }
      }
      if ('$gt' in ops && ops.$gt instanceof Date) {
        if (
          !(actual instanceof Date) ||
          actual.getTime() <= ops.$gt.getTime()
        ) {
          return false;
        }
        continue;
      }
    }
    if (
      expected instanceof Types.ObjectId &&
      actual instanceof Types.ObjectId
    ) {
      if (!expected.equals(actual)) return false;
      continue;
    }
    if (expected instanceof Date && actual instanceof Date) {
      if (expected.getTime() !== actual.getTime()) return false;
      continue;
    }
    if (actual !== expected) return false;
  }
  return true;
}

function applyUpdate(
  event: MockOutboxEvent,
  update: Record<string, Record<string, unknown>>,
): void {
  const target = event as unknown as Record<string, unknown>;
  if (update.$set) {
    for (const [key, value] of Object.entries(update.$set)) {
      setNested(target, key, value);
    }
  }
  if (update.$inc) {
    for (const [key, delta] of Object.entries(update.$inc)) {
      const current = Number(getNested(target, key) ?? 0);
      setNested(target, key, current + Number(delta));
    }
  }
  if (update.$unset) {
    for (const key of Object.keys(update.$unset)) {
      unsetNested(target, key);
    }
  }
}

describe('KnowledgeOutboxConsumer', () => {
  it('uploads an APPROVED document version to SAG, verifies SEARCH_READY, and transitions PENDING -> PUBLISHED', async () => {
    const storageKey = `work-notes/${organizationId.toHexString()}/${projectId.toHexString()}/${documentId.toHexString()}/11111111-2222-4333-8444-555555555555`;
    const fileBytes = Buffer.from('# SAG Architecture Spec v1\n', 'utf-8');
    const eventId = new Types.ObjectId('700000000000000000000001');
    let pollAttempt = 0;

    const { consumer, events, uploads, statusCalls } = createHarness({
      events: [
        {
          _id: eventId,
          eventName: 'KNOWLEDGE_SOURCE_APPROVED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: documentId.toHexString(),
          payload: {
            sourceType: 'PROJECT_DOCUMENT',
            sourceId: documentId.toHexString(),
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
            approvedAt: '2026-10-25T10:00:00.000Z',
          },
          status: 'PENDING',
          occurredAt: new Date('2026-10-25T10:00:00.000Z'),
        },
      ],
      liveDocument: {
        _id: documentId,
        organizationId,
        projectId,
        title: 'SAG Architecture Spec',
        status: 'APPROVED',
        currentVersionNumber: 1,
        latestApprovedVersionNumber: 1,
        createdByUserId: reviewerUserId,
        updatedByUserId: reviewerUserId,
      },
      liveVersions: [
        {
          _id: new Types.ObjectId(),
          organizationId,
          projectId,
          documentId,
          versionNumber: 1,
          title: 'SAG Architecture Spec',
          status: 'APPROVED',
          reviewedByUserId: reviewerUserId,
          file: {
            key: storageKey,
            name: 'sag-architecture.md',
            contentType: 'text/markdown',
            size: fileBytes.length,
          },
        },
      ],
      fileBytesByKey: { [storageKey]: fileBytes },
      statusImpl: (input) => {
        pollAttempt += 1;
        return Promise.resolve({
          documentId: input.sagDocumentId,
          versionNo: input.versionNo,
          status: pollAttempt >= 2 ? 'SEARCH_READY' : 'RECEIVED',
          searchStatus: pollAttempt >= 2 ? 'SEARCH_READY' : 'PENDING',
          knowledgeStatus: 'NOT_STARTED',
          searchReady: pollAttempt >= 2,
          knowledgeReady: false,
        });
      },
    });

    await expect(consumer.runOnce()).resolves.toBe('PUBLISHED');

    expect(uploads).toHaveLength(1);
    expect(statusCalls).toHaveLength(2);
    expect(uploads[0]).toMatchObject({
      organizationId: organizationId.toHexString(),
      projectId: projectId.toHexString(),
      documentId: documentId.toHexString(),
      version: 1,
      logicalSourceId: `continuum:project_document:${documentId.toHexString()}`,
      idempotencyKey: `continuum:project_document:${documentId.toHexString()}:v1`,
      fileName: 'sag-architecture.md',
      contentType: 'text/markdown',
    });
    expect(uploads[0]?.bytes.equals(fileBytes)).toBe(true);
    expect(events[0]?.status).toBe('PUBLISHED');
    expect(events[0]?.publishedAt).toBeInstanceOf(Date);
    const delivery = (events[0]?.payload.delivery ?? {}) as Record<
      string,
      unknown
    >;
    expect(delivery.receipt).toMatchObject({
      documentId: 'sag-doc-1',
      versionId: 'sag-ver-1',
      versionNo: 1,
      searchStatus: 'SEARCH_READY',
      searchReady: true,
    });
  });

  it('schedules RETRY (never PUBLISHED) when SAG indexing reports INDEX_FAILED after upload', async () => {
    const eventId = new Types.ObjectId('700000000000000000000009');
    const { consumer, events } = createHarness({
      events: [
        {
          _id: eventId,
          eventName: 'KNOWLEDGE_SOURCE_APPROVED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: documentId.toHexString(),
          payload: {
            sourceType: 'PROJECT_DOCUMENT',
            sourceId: documentId.toHexString(),
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
            approvedAt: '2026-10-25T10:00:00.000Z',
          },
          status: 'PENDING',
          occurredAt: new Date('2026-10-25T10:00:00.000Z'),
        },
      ],
      liveDocument: {
        _id: documentId,
        organizationId,
        projectId,
        title: 'Index Failure Spec',
        status: 'APPROVED',
        currentVersionNumber: 1,
        latestApprovedVersionNumber: 1,
        createdByUserId: reviewerUserId,
        updatedByUserId: reviewerUserId,
      },
      liveVersions: [
        {
          _id: new Types.ObjectId(),
          organizationId,
          projectId,
          documentId,
          versionNumber: 1,
          title: 'Index Failure Spec',
          status: 'APPROVED',
          reviewedByUserId: reviewerUserId,
          content: '# Index Failure Spec\n\nBody text.',
        },
      ],
      statusImpl: (input) =>
        Promise.resolve({
          documentId: input.sagDocumentId,
          versionNo: input.versionNo,
          status: 'FAILED',
          searchStatus: 'INDEX_FAILED',
          knowledgeStatus: 'NOT_STARTED',
          searchReady: false,
          knowledgeReady: false,
          error: { code: 'STORE_PERSIST_FAILED' },
        }),
    });

    await expect(consumer.runOnce()).resolves.toBe('RETRY');
    expect(events[0]?.status).toBe('PENDING');
    expect(events[0]?.lastError).toBe('SAG_INDEX_FAILED:STORE_PERSIST_FAILED');
  });

  it('skips a stale KNOWLEDGE_SOURCE_APPROVED event when live document is ARCHIVED (after REVOKED) so it never revives in SAG', async () => {
    const eventId = new Types.ObjectId('700000000000000000000002');
    const { consumer, events, uploads, revokes } = createHarness({
      events: [
        {
          _id: eventId,
          eventName: 'KNOWLEDGE_SOURCE_APPROVED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: documentId.toHexString(),
          payload: {
            sourceType: 'PROJECT_DOCUMENT',
            sourceId: documentId.toHexString(),
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
            approvedAt: '2026-10-25T10:00:00.000Z',
          },
          status: 'PENDING',
          occurredAt: new Date('2026-10-25T10:00:00.000Z'),
        },
      ],
      liveDocument: {
        _id: documentId,
        organizationId,
        projectId,
        title: 'Revoked Spec',
        status: 'ARCHIVED',
        currentVersionNumber: 1,
        latestApprovedVersionNumber: 1,
        createdByUserId: reviewerUserId,
        updatedByUserId: reviewerUserId,
      },
      liveVersions: [
        {
          _id: new Types.ObjectId(),
          organizationId,
          projectId,
          documentId,
          versionNumber: 1,
          title: 'Revoked Spec',
          status: 'APPROVED',
          reviewedByUserId: reviewerUserId,
          content: '# Should never be uploaded after archive',
        },
      ],
    });

    await expect(consumer.runOnce()).resolves.toBe('SKIPPED');

    expect(uploads).toHaveLength(0);
    expect(revokes).toHaveLength(0);
    expect(events[0]?.status).toBe('PUBLISHED');
    const delivery = (events[0]?.payload.delivery ?? {}) as Record<
      string,
      unknown
    >;
    expect(delivery.skippedReason).toBe('DOCUMENT_REVOKED_OR_ARCHIVED');
  });

  it('skips a stale APPROVED(v1) event when v2 is already approved, and processes REPLACED + APPROVED(v2) sequentially', async () => {
    const storageKeyV2 = `work-notes/${organizationId.toHexString()}/${projectId.toHexString()}/${documentId.toHexString()}/22222222-2222-4333-8444-555555555555`;
    const bytesV2 = Buffer.from('# SAG Spec v2 (Current)\n', 'utf-8');

    const { consumer, events, uploads } = createHarness({
      events: [
        {
          _id: new Types.ObjectId('700000000000000000000010'),
          eventName: 'KNOWLEDGE_SOURCE_APPROVED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: documentId.toHexString(),
          payload: {
            sourceType: 'PROJECT_DOCUMENT',
            sourceId: documentId.toHexString(),
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
            approvedAt: '2026-10-25T10:00:00.000Z',
          },
          status: 'PENDING',
          occurredAt: new Date('2026-10-25T10:00:00.000Z'),
        },
        {
          _id: new Types.ObjectId('700000000000000000000011'),
          eventName: 'KNOWLEDGE_SOURCE_REPLACED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: documentId.toHexString(),
          payload: {
            sourceType: 'PROJECT_DOCUMENT',
            sourceId: documentId.toHexString(),
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            previousVersion: 1,
            version: 2,
          },
          status: 'PENDING',
          occurredAt: new Date('2026-10-25T10:05:00.000Z'),
        },
        {
          _id: new Types.ObjectId('700000000000000000000012'),
          eventName: 'KNOWLEDGE_SOURCE_APPROVED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: documentId.toHexString(),
          payload: {
            sourceType: 'PROJECT_DOCUMENT',
            sourceId: documentId.toHexString(),
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 2,
            approvedAt: '2026-10-25T10:05:00.000Z',
          },
          status: 'PENDING',
          occurredAt: new Date('2026-10-25T10:05:00.000Z'),
        },
      ],
      liveDocument: {
        _id: documentId,
        organizationId,
        projectId,
        title: 'SAG Spec',
        status: 'APPROVED',
        currentVersionNumber: 2,
        latestApprovedVersionNumber: 2,
        createdByUserId: reviewerUserId,
        updatedByUserId: reviewerUserId,
      },
      liveVersions: [
        {
          _id: new Types.ObjectId(),
          organizationId,
          projectId,
          documentId,
          versionNumber: 1,
          title: 'SAG Spec v1',
          status: 'APPROVED',
          reviewedByUserId: reviewerUserId,
          content: '# SAG Spec v1',
        },
        {
          _id: new Types.ObjectId(),
          organizationId,
          projectId,
          documentId,
          versionNumber: 2,
          title: 'SAG Spec v2',
          status: 'APPROVED',
          reviewedByUserId: reviewerUserId,
          file: {
            key: storageKeyV2,
            name: 'sag-spec-v2.md',
            contentType: 'text/markdown',
            size: bytesV2.length,
          },
        },
      ],
      fileBytesByKey: { [storageKeyV2]: bytesV2 },
    });

    const results = await consumer.processDocumentEvents(
      documentId.toHexString(),
    );
    expect(results).toEqual(['SKIPPED', 'PUBLISHED', 'PUBLISHED']);

    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.version).toBe(2);
    expect(uploads[0]?.idempotencyKey).toBe(
      `continuum:project_document:${documentId.toHexString()}:v2`,
    );
    expect(events.every((e) => e.status === 'PUBLISHED')).toBe(true);
  });

  it('executes KNOWLEDGE_SOURCE_REVOKED against SAG and marks the event PUBLISHED', async () => {
    const { consumer, events, revokes } = createHarness({
      events: [
        {
          _id: new Types.ObjectId('700000000000000000000020'),
          eventName: 'KNOWLEDGE_SOURCE_REVOKED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: documentId.toHexString(),
          payload: {
            sourceType: 'PROJECT_DOCUMENT',
            sourceId: documentId.toHexString(),
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
            reason: 'ARCHIVED',
          },
          status: 'PENDING',
          occurredAt: new Date('2026-10-25T11:00:00.000Z'),
        },
      ],
      liveDocument: {
        _id: documentId,
        organizationId,
        projectId,
        title: 'Archived Doc',
        status: 'ARCHIVED',
        currentVersionNumber: 1,
        latestApprovedVersionNumber: 1,
        createdByUserId: reviewerUserId,
        updatedByUserId: reviewerUserId,
      },
      liveVersions: [],
    });

    await expect(consumer.runOnce()).resolves.toBe('PUBLISHED');
    expect(revokes).toHaveLength(1);
    expect(revokes[0]).toMatchObject({
      organizationId: organizationId.toHexString(),
      projectId: projectId.toHexString(),
      documentId: documentId.toHexString(),
      version: 1,
      logicalSourceId: `continuum:project_document:${documentId.toHexString()}`,
      reason: 'ARCHIVED',
    });
    expect(events[0]?.status).toBe('PUBLISHED');
  });

  it('transitions event to RETRY then FAILED when SAG transport repeatedly fails', async () => {
    const { consumer, events } = createHarness({
      events: [
        {
          _id: new Types.ObjectId('700000000000000000000030'),
          eventName: 'KNOWLEDGE_SOURCE_REVOKED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: documentId.toHexString(),
          payload: {
            sourceType: 'PROJECT_DOCUMENT',
            sourceId: documentId.toHexString(),
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
            reason: 'ARCHIVED',
            delivery: { attemptCount: 4 },
          },
          status: 'PENDING',
          occurredAt: new Date('2026-10-25T11:00:00.000Z'),
        },
      ],
      liveDocument: {
        _id: documentId,
        organizationId,
        projectId,
        status: 'ARCHIVED',
        currentVersionNumber: 1,
        latestApprovedVersionNumber: 1,
        createdByUserId: reviewerUserId,
        updatedByUserId: reviewerUserId,
      },
      liveVersions: [],
      revokeImpl: () => Promise.reject(new Error('SAG_HTTP_503_UNAVAILABLE')),
    });

    await expect(consumer.runOnce()).resolves.toBe('FAILED');
    expect(events[0]?.status).toBe('FAILED');
    expect(events[0]?.lastError).toBe('SAG_HTTP_503_UNAVAILABLE');
  });

  it('enforces multi-instance per-documentId FIFO and prevents out-of-order execution when an older event is leased or in retry backoff', async () => {
    const futureRetry = new Date(Date.now() + 60_000);
    const { consumer, createPeerConsumer, events, uploads, revokes } =
      createHarness({
        events: [
          {
            _id: new Types.ObjectId('700000000000000000000040'),
            eventName: 'KNOWLEDGE_SOURCE_APPROVED',
            aggregateType: 'PROJECT_DOCUMENT',
            aggregateId: documentId.toHexString(),
            payload: {
              sourceType: 'PROJECT_DOCUMENT',
              sourceId: documentId.toHexString(),
              organizationId: organizationId.toHexString(),
              projectId: projectId.toHexString(),
              version: 1,
              approvedAt: '2026-10-25T10:00:00.000Z',
              delivery: {
                attemptCount: 1,
                nextAttemptAt: futureRetry,
              },
            },
            status: 'PENDING',
            occurredAt: new Date('2026-10-25T10:00:00.000Z'),
          },
          {
            _id: new Types.ObjectId('700000000000000000000041'),
            eventName: 'KNOWLEDGE_SOURCE_REVOKED',
            aggregateType: 'PROJECT_DOCUMENT',
            aggregateId: documentId.toHexString(),
            payload: {
              sourceType: 'PROJECT_DOCUMENT',
              sourceId: documentId.toHexString(),
              organizationId: organizationId.toHexString(),
              projectId: projectId.toHexString(),
              version: 1,
              reason: 'ARCHIVED',
            },
            status: 'PENDING',
            occurredAt: new Date('2026-10-25T10:01:00.000Z'),
          },
          {
            _id: new Types.ObjectId('700000000000000000000042'),
            eventName: 'KNOWLEDGE_SOURCE_APPROVED',
            aggregateType: 'PROJECT_DOCUMENT',
            aggregateId: secondDocumentId.toHexString(),
            payload: {
              sourceType: 'PROJECT_DOCUMENT',
              sourceId: secondDocumentId.toHexString(),
              organizationId: organizationId.toHexString(),
              projectId: projectId.toHexString(),
              version: 1,
              approvedAt: '2026-10-25T10:02:00.000Z',
            },
            status: 'PENDING',
            occurredAt: new Date('2026-10-25T10:02:00.000Z'),
          },
        ],
        liveDocument: null,
        liveDocumentsById: {
          [documentId.toHexString()]: {
            _id: documentId,
            organizationId,
            projectId,
            title: 'Doc 1',
            status: 'ARCHIVED',
            currentVersionNumber: 1,
            latestApprovedVersionNumber: 1,
            createdByUserId: reviewerUserId,
            updatedByUserId: reviewerUserId,
          },
          [secondDocumentId.toHexString()]: {
            _id: secondDocumentId,
            organizationId,
            projectId,
            title: 'Doc 2',
            status: 'APPROVED',
            currentVersionNumber: 1,
            latestApprovedVersionNumber: 1,
            createdByUserId: reviewerUserId,
            updatedByUserId: reviewerUserId,
          },
        },
        liveVersions: [
          {
            _id: new Types.ObjectId(),
            organizationId,
            projectId,
            documentId: secondDocumentId,
            versionNumber: 1,
            title: 'Doc 2',
            status: 'APPROVED',
            reviewedByUserId: reviewerUserId,
            content: '# Doc 2 Content',
          },
        ],
      });

    const peerConsumer = createPeerConsumer();

    // 1. Scoped run on Doc 1 returns IDLE because its head-of-line event (40) is in retry backoff,
    //    and event (41) is blocked behind event (40) with attemptCount rolled back to 0!
    await expect(peerConsumer.runOnce(documentId.toHexString())).resolves.toBe(
      'IDLE',
    );
    expect(revokes).toHaveLength(0);
    expect(
      (events[1]?.payload.delivery as Record<string, unknown> | undefined)
        ?.attemptCount ?? 0,
    ).toBe(0);

    // 2. Unscoped runOnce skips blocked Doc 1 and processes ready Doc 2 without starvation!
    await expect(consumer.runOnce()).resolves.toBe('PUBLISHED');
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.documentId).toBe(secondDocumentId.toHexString());
    expect(events[2]?.status).toBe('PUBLISHED');
  });

  it('supports scoped Pilot inspection and execution via inspectPendingEvents and runScopedBatch', async () => {
    const { consumer, uploads } = createHarness({
      events: [
        {
          _id: new Types.ObjectId('700000000000000000000050'),
          eventName: 'KNOWLEDGE_SOURCE_APPROVED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: documentId.toHexString(),
          payload: {
            sourceType: 'PROJECT_DOCUMENT',
            sourceId: documentId.toHexString(),
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
          },
          status: 'PENDING',
          occurredAt: new Date('2026-10-25T10:00:00.000Z'),
        },
        {
          _id: new Types.ObjectId('700000000000000000000051'),
          eventName: 'KNOWLEDGE_SOURCE_APPROVED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: secondDocumentId.toHexString(),
          payload: {
            sourceType: 'PROJECT_DOCUMENT',
            sourceId: secondDocumentId.toHexString(),
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
          },
          status: 'PENDING',
          occurredAt: new Date('2026-10-25T10:01:00.000Z'),
        },
      ],
      liveDocument: null,
      liveDocumentsById: {
        [documentId.toHexString()]: {
          _id: documentId,
          organizationId,
          projectId,
          title: 'Pilot Doc 1',
          status: 'APPROVED',
          currentVersionNumber: 1,
          latestApprovedVersionNumber: 1,
          createdByUserId: reviewerUserId,
          updatedByUserId: reviewerUserId,
        },
      },
      liveVersions: [
        {
          _id: new Types.ObjectId(),
          organizationId,
          projectId,
          documentId,
          versionNumber: 1,
          title: 'Pilot Doc 1',
          status: 'APPROVED',
          reviewedByUserId: reviewerUserId,
          content: '# Pilot Doc 1 Content',
        },
      ],
    });

    await expect(consumer.runScopedBatch({ documentIds: [] })).rejects.toThrow(
      'SCOPED_BATCH_DOCUMENT_IDS_REQUIRED',
    );

    const dryRunRes = await consumer.runScopedBatch({
      documentIds: [documentId.toHexString()],
      dryRun: true,
    });
    expect(dryRunRes.candidateEvents).toHaveLength(1);
    expect(dryRunRes.candidateEvents[0]?.documentId).toBe(
      documentId.toHexString(),
    );
    expect(uploads).toHaveLength(0);

    const execRes = await consumer.runScopedBatch({
      documentIds: [documentId.toHexString()],
    });
    expect(execRes.outcomesByDocument[documentId.toHexString()]).toEqual([
      'PUBLISHED',
    ]);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.documentId).toBe(documentId.toHexString());

    // Second document outside the Pilot allowlist remains untouched in PENDING
    const remaining = await consumer.inspectPendingEvents();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.documentId).toBe(secondDocumentId.toHexString());
  });

  it('does not regress higher live progress back to 10% RECEIVE when persisting an async outbox receipt for an already-advancing version', async () => {
    const versionObjId = new Types.ObjectId();
    const persistedDocUpdates: Array<Record<string, unknown>> = [];
    const persistedVerUpdates: Array<Record<string, unknown>> = [];

    const existingSync = {
      documentId: documentId.toHexString(),
      version: 1,
      sagDocumentId: 'sag-doc-1',
      sagVersionId: 'sag-ver-1',
      sagVersionNo: 1,
      status: 'RECEIVED',
      searchStatus: 'PENDING',
      knowledgeStatus: 'NOT_STARTED',
      searchReady: false,
      knowledgeReady: false,
      currentStage: 'DEDUP_TEMPORAL',
      documentStatus: 'extracting',
      progress: 65,
    };

    const outboxEvent: MockOutboxEvent = {
      _id: new Types.ObjectId('700000000000000000000088'),
      eventName: 'KNOWLEDGE_SOURCE_APPROVED',
      aggregateType: 'PROJECT_DOCUMENT',
      aggregateId: documentId.toHexString(),
      payload: {
        sourceType: 'PROJECT_DOCUMENT',
        sourceId: documentId.toHexString(),
        organizationId: organizationId.toHexString(),
        projectId: projectId.toHexString(),
        version: 1,
      },
      status: 'PENDING',
      occurredAt: new Date('2026-11-02T08:00:00.000Z'),
    };

    let leased = false;
    const connection = {
      collection: jest.fn((name: string) => {
        if (name === 'outbox_events') {
          return {
            findOneAndUpdate: jest.fn(() => {
              if (leased || outboxEvent.status !== 'PENDING')
                return Promise.resolve(null);
              leased = true;
              outboxEvent.payload.delivery = {
                leaseId: 'lease-1',
                attemptCount: 1,
              };
              return Promise.resolve({
                ...outboxEvent,
                payload: {
                  ...outboxEvent.payload,
                  delivery: { leaseId: 'lease-1', attemptCount: 1 },
                },
              });
            }),
            findOne: jest.fn(() => Promise.resolve(null)),
            updateOne: jest.fn(() => {
              outboxEvent.status = 'PUBLISHED';
              return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
            }),
          };
        }
        if (name === 'project_documents') {
          return {
            findOne: jest.fn(() =>
              Promise.resolve({
                _id: documentId,
                organizationId,
                projectId,
                title: 'Advancing Doc',
                status: 'APPROVED',
                currentVersionNumber: 1,
                latestApprovedVersionNumber: 1,
                createdByUserId: reviewerUserId,
                updatedByUserId: reviewerUserId,
                knowledgeSync: existingSync,
              }),
            ),
            updateOne: jest.fn(
              (
                _f: unknown,
                u: { $set?: { knowledgeSync?: Record<string, unknown> } },
              ) => {
                if (u.$set?.knowledgeSync) {
                  persistedDocUpdates.push(u.$set.knowledgeSync);
                }
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
              },
            ),
          };
        }
        if (name === 'project_document_versions') {
          return {
            findOne: jest.fn(() =>
              Promise.resolve({
                _id: versionObjId,
                organizationId,
                projectId,
                documentId,
                versionNumber: 1,
                title: 'Advancing Doc',
                status: 'APPROVED',
                reviewedByUserId: reviewerUserId,
                content: '# Content',
                knowledgeSync: existingSync,
              }),
            ),
            updateOne: jest.fn(
              (
                _f: unknown,
                u: { $set?: { knowledgeSync?: Record<string, unknown> } },
              ) => {
                if (u.$set?.knowledgeSync) {
                  persistedVerUpdates.push(u.$set.knowledgeSync);
                }
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
              },
            ),
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      }),
    } as unknown as Connection;

    const consumer = new KnowledgeOutboxConsumer(
      connection,
      new ConfigService({
        KNOWLEDGE_OUTBOX_CONSUMER_ENABLED: 'false',
        KNOWLEDGE_OUTBOX_ASYNC_HANDOFF: 'true',
      }),
      { get: jest.fn() } as unknown as ProjectDocumentStorage,
      {
        uploadProjectDocument: jest.fn().mockResolvedValue({
          documentId: 'sag-doc-1',
          versionId: 'sag-ver-1',
          versionNo: 1,
          status: 'RECEIVED',
          searchStatus: 'PENDING',
          knowledgeStatus: 'DATA_READY',
          isDuplicate: false,
        }),
        revokeProjectDocument: jest.fn(),
      },
    );

    await expect(consumer.runOnce()).resolves.toBe('PUBLISHED');
    expect(persistedVerUpdates).toHaveLength(1);
    expect(persistedVerUpdates[0]).toMatchObject({
      progress: 65,
      currentStage: 'DEDUP_TEMPORAL',
      knowledgeReady: true,
    });
    expect(persistedDocUpdates[0]).toMatchObject({
      progress: 65,
      currentStage: 'DEDUP_TEMPORAL',
      knowledgeReady: true,
    });
  });

  it('skips unapproved WORK_REPORT with 0 R2 puts, and materializes .md to R2 + syncs SAG when WORK_REPORT is APPROVED', async () => {
    const reportId = new Types.ObjectId('6cd7758334bd88b3f2cc9101');
    const storagePuts: Array<{
      key: string;
      bytes: Buffer;
      contentType: string;
    }> = [];
    const reportUpdates: Array<Record<string, unknown>> = [];
    let liveReportStatus = 'PENDING_REVIEW';

    const outboxEvents: MockOutboxEvent[] = [
      {
        _id: new Types.ObjectId('700000000000000000000091'),
        eventName: 'KNOWLEDGE_SOURCE_APPROVED',
        aggregateType: 'WORK_REPORT',
        aggregateId: reportId.toHexString(),
        payload: {
          sourceType: 'WORK_REPORT',
          sourceId: reportId.toHexString(),
          organizationId: organizationId.toHexString(),
          projectId: projectId.toHexString(),
          version: 1,
        },
        status: 'PENDING',
        occurredAt: new Date('2026-11-02T09:00:00.000Z'),
      },
      {
        _id: new Types.ObjectId('700000000000000000000092'),
        eventName: 'KNOWLEDGE_SOURCE_APPROVED',
        aggregateType: 'WORK_REPORT',
        aggregateId: reportId.toHexString(),
        payload: {
          sourceType: 'WORK_REPORT',
          sourceId: reportId.toHexString(),
          organizationId: organizationId.toHexString(),
          projectId: projectId.toHexString(),
          version: 1,
        },
        status: 'PENDING',
        occurredAt: new Date('2026-11-02T09:05:00.000Z'),
      },
    ];

    const connection = {
      collection: jest.fn((name: string) => {
        if (name === 'outbox_events') {
          return {
            findOneAndUpdate: jest.fn((filter: Record<string, unknown>) => {
              const target = outboxEvents.find((e) => matchesFilter(e, filter));
              if (!target) return Promise.resolve(null);
              target.payload.delivery = {
                leaseId: 'lease-wr',
                attemptCount: 1,
              };
              return Promise.resolve(cloneEvent(target));
            }),
            findOne: jest.fn((filter: Record<string, unknown>) => {
              const target = outboxEvents.find((e) => matchesFilter(e, filter));
              return Promise.resolve(target ? cloneEvent(target) : null);
            }),
            updateOne: jest.fn(
              (
                filter: Record<string, unknown>,
                update: Record<string, Record<string, unknown>>,
              ) => {
                const target = outboxEvents.find((e) =>
                  matchesFilter(e, filter),
                );
                if (target) applyUpdate(target, update);
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
              },
            ),
          };
        }
        if (name === 'work_reports') {
          return {
            findOne: jest.fn((filter: Record<string, unknown>) => {
              if ('provenance.fileSha256' in filter) {
                return Promise.resolve(null);
              }
              return Promise.resolve({
                _id: reportId,
                organizationId,
                projectId,
                memberUserId: reviewerUserId,
                reviewedByUserId: reviewerUserId,
                reportScope: 'MEMBER',
                frequency: 'WEEKLY',
                periodStart: new Date('2026-10-26T00:00:00.000Z'),
                periodEnd: new Date('2026-11-01T23:59:59.000Z'),
                title: 'Weekly Sprint Report',
                contentMarkdown: '## Completed\n- Shipped outbox consumer',
                currentVersionNumber: 1,
                status: liveReportStatus,
                provenance: {},
              });
            }),
            updateOne: jest.fn(
              (_f: unknown, u: { $set?: Record<string, unknown> }) => {
                if (u.$set) reportUpdates.push(u.$set);
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
              },
            ),
          };
        }
        return {
          findOne: jest.fn(() => Promise.resolve(null)),
          updateOne: jest.fn(() => Promise.resolve({})),
        };
      }),
    } as unknown as Connection;

    const uploads: SagProjectDocumentUploadInput[] = [];
    const consumer = new KnowledgeOutboxConsumer(
      connection,
      new ConfigService({
        KNOWLEDGE_OUTBOX_CONSUMER_ENABLED: 'false',
        KNOWLEDGE_OUTBOX_ASYNC_HANDOFF: 'true',
      }),
      {
        put: jest.fn((key: string, bytes: Buffer, contentType: string) => {
          storagePuts.push({ key, bytes, contentType });
          return Promise.resolve();
        }),
        get: jest.fn(),
      } as unknown as ProjectDocumentStorage,
      {
        uploadProjectDocument: jest.fn(
          (input: SagProjectDocumentUploadInput) => {
            uploads.push(input);
            return Promise.resolve({
              documentId: 'sag-wr-1',
              versionId: 'sag-wr-ver-1',
              versionNo: 1,
              status: 'RECEIVED',
              searchStatus: 'SEARCH_READY',
              knowledgeStatus: 'NOT_STARTED',
              searchReady: true,
            });
          },
        ),
        revokeProjectDocument: jest.fn(),
      },
    );

    // 1. While PENDING_REVIEW -> SKIPPED, 0 R2 puts, 0 SAG uploads
    await expect(consumer.runOnce()).resolves.toBe('SKIPPED');
    expect(storagePuts).toHaveLength(0);
    expect(uploads).toHaveLength(0);

    // 2. Once APPROVED -> materializes .md into work-reports/... on R2 and syncs SAG
    liveReportStatus = 'APPROVED';
    await expect(consumer.runOnce()).resolves.toBe('PUBLISHED');
    expect(storagePuts).toHaveLength(1);
    expect(storagePuts[0]?.key).toMatch(
      new RegExp(
        `^work-reports/${organizationId.toHexString()}/${projectId.toHexString()}/${reportId.toHexString()}/`,
      ),
    );
    expect(storagePuts[0]?.contentType).toBe('text/markdown');
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.logicalSourceId).toBe(
      `continuum:work_report:${reportId.toHexString()}`,
    );
    expect(reportUpdates.some((u) => Boolean(u.file))).toBe(true);
  });

  it('skips unapproved WORK_NOTE with 0 R2 puts, and materializes .md to R2 + syncs SAG when WORK_NOTE is APPROVED', async () => {
    const noteId = new Types.ObjectId('6dd7758334bd88b3f2cc9201');
    const taskId = new Types.ObjectId('6dd7758334bd88b3f2cc9202');
    const storagePuts: Array<{
      key: string;
      bytes: Buffer;
      contentType: string;
    }> = [];
    const noteUpdates: Array<Record<string, unknown>> = [];
    let reviewStatus = 'PENDING_REVIEW';

    const outboxEvents: MockOutboxEvent[] = [
      {
        _id: new Types.ObjectId('700000000000000000000093'),
        eventName: 'KNOWLEDGE_SOURCE_APPROVED',
        aggregateType: 'WORK_NOTE',
        aggregateId: noteId.toHexString(),
        payload: {
          sourceType: 'WORK_NOTE',
          sourceId: noteId.toHexString(),
          organizationId: organizationId.toHexString(),
          projectId: projectId.toHexString(),
          version: 1,
        },
        status: 'PENDING',
        occurredAt: new Date('2026-11-02T09:10:00.000Z'),
      },
      {
        _id: new Types.ObjectId('700000000000000000000094'),
        eventName: 'KNOWLEDGE_SOURCE_APPROVED',
        aggregateType: 'WORK_NOTE',
        aggregateId: noteId.toHexString(),
        payload: {
          sourceType: 'WORK_NOTE',
          sourceId: noteId.toHexString(),
          organizationId: organizationId.toHexString(),
          projectId: projectId.toHexString(),
          version: 1,
        },
        status: 'PENDING',
        occurredAt: new Date('2026-11-02T09:15:00.000Z'),
      },
    ];

    const connection = {
      collection: jest.fn((name: string) => {
        if (name === 'outbox_events') {
          return {
            findOneAndUpdate: jest.fn((filter: Record<string, unknown>) => {
              const target = outboxEvents.find((e) => matchesFilter(e, filter));
              if (!target) return Promise.resolve(null);
              target.payload.delivery = {
                leaseId: 'lease-wn',
                attemptCount: 1,
              };
              return Promise.resolve(cloneEvent(target));
            }),
            findOne: jest.fn((filter: Record<string, unknown>) => {
              const target = outboxEvents.find((e) => matchesFilter(e, filter));
              return Promise.resolve(target ? cloneEvent(target) : null);
            }),
            updateOne: jest.fn(
              (
                filter: Record<string, unknown>,
                update: Record<string, Record<string, unknown>>,
              ) => {
                const target = outboxEvents.find((e) =>
                  matchesFilter(e, filter),
                );
                if (target) applyUpdate(target, update);
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
              },
            ),
          };
        }
        if (name === 'work_notes') {
          return {
            findOne: jest.fn((filter: Record<string, unknown>) => {
              if ('provenance.mdFile.sha256' in filter) {
                return Promise.resolve(null);
              }
              return Promise.resolve({
                _id: noteId,
                organizationId,
                projectId,
                taskId,
                taskKey: 'DATN-42',
                authorUserId: reviewerUserId,
                authorName: 'Member One',
                title: 'Root Cause Analysis',
                contentMarkdown: 'Fixed stale outbox filter for WORK_NOTE.',
                currentVersionNumber: 1,
                status: 'CONFIRMED',
                provenance: {
                  review: {
                    status: reviewStatus,
                    reviewedBy: reviewerUserId.toHexString(),
                    reviewedAt: '2026-11-02T09:15:00.000Z',
                  },
                },
              });
            }),
            updateOne: jest.fn(
              (_f: unknown, u: { $set?: Record<string, unknown> }) => {
                if (u.$set) noteUpdates.push(u.$set);
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
              },
            ),
          };
        }
        return {
          findOne: jest.fn(() => Promise.resolve(null)),
          updateOne: jest.fn(() => Promise.resolve({})),
        };
      }),
    } as unknown as Connection;

    const uploads: SagProjectDocumentUploadInput[] = [];
    const consumer = new KnowledgeOutboxConsumer(
      connection,
      new ConfigService({
        KNOWLEDGE_OUTBOX_CONSUMER_ENABLED: 'false',
        KNOWLEDGE_OUTBOX_ASYNC_HANDOFF: 'true',
      }),
      {
        put: jest.fn((key: string, bytes: Buffer, contentType: string) => {
          storagePuts.push({ key, bytes, contentType });
          return Promise.resolve();
        }),
        get: jest.fn(),
      } as unknown as ProjectDocumentStorage,
      {
        uploadProjectDocument: jest.fn(
          (input: SagProjectDocumentUploadInput) => {
            uploads.push(input);
            return Promise.resolve({
              documentId: 'sag-wn-1',
              versionId: 'sag-wn-ver-1',
              versionNo: 1,
              status: 'RECEIVED',
              searchStatus: 'SEARCH_READY',
              knowledgeStatus: 'NOT_STARTED',
              searchReady: true,
            });
          },
        ),
        revokeProjectDocument: jest.fn(),
      },
    );

    // 1. While PENDING_REVIEW -> SKIPPED, 0 R2 puts, 0 SAG uploads
    await expect(consumer.runOnce()).resolves.toBe('SKIPPED');
    expect(storagePuts).toHaveLength(0);
    expect(uploads).toHaveLength(0);

    // 2. Once APPROVED -> materializes .md into work-notes/... on R2 and syncs SAG
    reviewStatus = 'APPROVED';
    await expect(consumer.runOnce()).resolves.toBe('PUBLISHED');
    expect(storagePuts).toHaveLength(1);
    expect(storagePuts[0]?.key).toMatch(
      new RegExp(
        `^work-notes/${organizationId.toHexString()}/${projectId.toHexString()}/${noteId.toHexString()}/`,
      ),
    );
    expect(storagePuts[0]?.contentType).toBe('text/markdown');
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.logicalSourceId).toBe(
      `continuum:work_note:${noteId.toHexString()}`,
    );
    expect(
      noteUpdates.some((u) =>
        Boolean((u.provenance as { mdFile?: unknown } | undefined)?.mdFile),
      ),
    ).toBe(true);
  });
});

describe('HttpSagKnowledgeSyncTransport (Real HTTP Contract)', () => {
  it('sends BFF service token + Continuum scope headers and parses version_id + version_no over HTTP', async () => {
    const receivedRequests: Array<{
      method: string;
      url: string;
      headers: IncomingMessage['headers'];
    }> = [];

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      receivedRequests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
      });

      if (
        req.method === 'POST' &&
        req.url ===
          `/api/v1/projects/${projectId.toHexString()}/documents/upload`
      ) {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            document_id: 'sag-doc-http-1',
            version_no: 2,
            version_id: 'sag-ver-http-2',
            run_id: 'run-http-2',
            file_hash: 'sha256-abc',
            status: 'RECEIVED',
            search_status: 'PENDING',
            knowledge_status: 'NOT_STARTED',
            is_duplicate: false,
          }),
        );
        return;
      }

      if (
        req.method === 'GET' &&
        req.url ===
          `/api/v1/projects/${projectId.toHexString()}/documents/sag-doc-http-1/versions/2/status`
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            document_id: 'sag-doc-http-1',
            version_no: 2,
            status: 'SEARCH_READY',
            search_status: 'SEARCH_READY',
            knowledge_status: 'NOT_STARTED',
            search_ready: true,
            knowledge_ready: false,
            current_stage: 'COMPLETE',
          }),
        );
        return;
      }

      if (
        req.method === 'POST' &&
        req.url ===
          `/api/v1/projects/${projectId.toHexString()}/documents/revoke`
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            document_id: 'sag-doc-http-1',
            project_id: projectId.toHexString(),
            logical_source_id: `continuum:project_document:${documentId.toHexString()}`,
            status: 'REVOKED',
            delete_job_id: 'job-del-1',
            revoked_version_count: 1,
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const transport = new HttpSagKnowledgeSyncTransport(
        new ConfigService({
          SAG_API_BASE_URL: `http://127.0.0.1:${port}`,
          SAG_BFF_SERVICE_TOKEN: 'bff-test-secret',
          CAPTURE_FILE_TIMEOUT_MS: 5_000,
        }),
      );

      const uploadReceipt = await transport.uploadProjectDocument({
        organizationId: organizationId.toHexString(),
        projectId: projectId.toHexString(),
        documentId: documentId.toHexString(),
        version: 2,
        logicalSourceId: `continuum:project_document:${documentId.toHexString()}`,
        idempotencyKey: `continuum:project_document:${documentId.toHexString()}:v2`,
        actorUserId: reviewerUserId.toHexString(),
        fileName: 'spec.md',
        contentType: 'text/markdown',
        bytes: Buffer.from('# HTTP Spec v2\n', 'utf-8'),
      });

      expect(uploadReceipt).toEqual({
        documentId: 'sag-doc-http-1',
        versionId: 'sag-ver-http-2',
        versionNo: 2,
        runId: 'run-http-2',
        fileHash: 'sha256-abc',
        status: 'RECEIVED',
        searchStatus: 'PENDING',
        knowledgeStatus: 'NOT_STARTED',
        isDuplicate: false,
        searchReady: false,
      });

      const statusReceipt = await transport.getProjectDocumentVersionStatus({
        organizationId: organizationId.toHexString(),
        projectId: projectId.toHexString(),
        sagDocumentId: 'sag-doc-http-1',
        versionNo: 2,
        actorUserId: reviewerUserId.toHexString(),
      });
      expect(statusReceipt.searchReady).toBe(true);
      expect(statusReceipt.searchStatus).toBe('SEARCH_READY');

      const revokeReceipt = await transport.revokeProjectDocument({
        organizationId: organizationId.toHexString(),
        projectId: projectId.toHexString(),
        documentId: documentId.toHexString(),
        version: 2,
        logicalSourceId: `continuum:project_document:${documentId.toHexString()}`,
        actorUserId: reviewerUserId.toHexString(),
        reason: 'ARCHIVED',
      });
      expect(revokeReceipt).toEqual({
        status: 'REVOKED',
        documentId: 'sag-doc-http-1',
      });

      expect(receivedRequests).toHaveLength(3);
      expect(receivedRequests[0]?.headers['x-sag-bff-service-token']).toBe(
        'bff-test-secret',
      );
      expect(receivedRequests[0]?.headers['x-continuum-organization-id']).toBe(
        organizationId.toHexString(),
      );
      expect(receivedRequests[0]?.headers['x-continuum-tenant-id']).toBe(
        organizationId.toHexString(),
      );
      expect(receivedRequests[0]?.headers['x-continuum-project-id']).toBe(
        projectId.toHexString(),
      );
      expect(
        receivedRequests[0]?.headers['x-continuum-security-partition'],
      ).toBe(projectId.toHexString());
      expect(receivedRequests[0]?.headers['idempotency-key']).toBe(
        `continuum:project_document:${documentId.toHexString()}:v2`,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('requests batched live Project document readiness with trusted scope headers', async () => {
    let requestBody = '';
    let requestHeaders: IncomingMessage['headers'] | undefined;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      requestHeaders = req.headers;
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        requestBody += chunk;
      });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            verified_at: '2026-11-04T00:00:00.000Z',
            items: [
              {
                document_id: 'sag-doc-1',
                version_no: 2,
                found: true,
                status: 'SEARCH_READY',
                search_status: 'SEARCH_READY',
                search_ready: true,
                document_status: 'ready',
                chunk_count: 4,
              },
            ],
          }),
        );
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const transport = new HttpSagKnowledgeSyncTransport(
        new ConfigService({
          SAG_API_BASE_URL: `http://127.0.0.1:${port}`,
          SAG_BFF_SERVICE_TOKEN: 'bff-test-secret',
          CAPTURE_FILE_TIMEOUT_MS: 5_000,
        }),
      );
      const receipt = await transport.getProjectDocumentReadinessBatch({
        organizationId: organizationId.toHexString(),
        projectId: projectId.toHexString(),
        actorUserId: reviewerUserId.toHexString(),
        documents: [{ documentId: 'sag-doc-1', versionNo: 2 }],
      });

      expect(receipt).toEqual({
        verifiedAt: '2026-11-04T00:00:00.000Z',
        items: [
          {
            documentId: 'sag-doc-1',
            versionNo: 2,
            found: true,
            status: 'SEARCH_READY',
            searchStatus: 'SEARCH_READY',
            searchReady: true,
            documentStatus: 'ready',
            chunkCount: 4,
          },
        ],
      });
      expect(requestHeaders?.['x-sag-bff-service-token']).toBe(
        'bff-test-secret',
      );
      expect(requestHeaders?.['x-continuum-user-id']).toBe(
        reviewerUserId.toHexString(),
      );
      expect(requestHeaders?.['x-continuum-organization-id']).toBe(
        organizationId.toHexString(),
      );
      expect(requestHeaders?.['x-continuum-project-id']).toBe(
        projectId.toHexString(),
      );
      expect(requestHeaders?.['x-continuum-security-partition']).toBe(
        projectId.toHexString(),
      );
      expect(requestBody).toBe(
        JSON.stringify({
          documents: [{ document_id: 'sag-doc-1', version_no: 2 }],
        }),
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('classifies transient SAG/network outbox errors without matching permanent 4xx errors', () => {
    expect(
      isTransientKnowledgeOutboxError('SAG_UPLOAD_FAILED_503:service down'),
    ).toBe(true);
    expect(
      isTransientKnowledgeOutboxError('SAG_UPLOAD_FAILED_429:rate limited'),
    ).toBe(true);
    expect(
      isTransientKnowledgeOutboxError(
        'SAG_SEARCH_READY_TIMEOUT:version did not settle',
      ),
    ).toBe(true);
    expect(
      isTransientKnowledgeOutboxError('TypeError: fetch failed (ECONNREFUSED)'),
    ).toBe(true);
    expect(
      isTransientKnowledgeOutboxError('getaddrinfo ENOTFOUND sag.internal'),
    ).toBe(true);
    expect(
      isTransientKnowledgeOutboxError(
        'SAG_UPLOAD_FAILED_400:upstream fetch failed validation',
      ),
    ).toBe(false);
    expect(
      isTransientKnowledgeOutboxError('SAG_UPLOAD_FAILED_422:invalid schema'),
    ).toBe(false);
    expect(isTransientKnowledgeOutboxError('DOCUMENT_FILE_MISSING')).toBe(
      false,
    );
  });

  it('builds SAG upload metadata & real typed_links accurately for PROJECT_DOCUMENT, WORK_REPORT, and WORK_NOTE', () => {
    const docMeta = buildSagKnowledgeUploadMetadata({
      kind: 'PROJECT_DOCUMENT',
      documentType: 'Architecture Spec',
      reviewedAt: new Date('2026-10-20T09:30:00.000Z'),
      updatedAt: new Date('2026-10-19T08:00:00.000Z'),
    });
    expect(docMeta).toEqual({
      authorityTier: 2,
      knowledgeEligible: true,
      effectiveFrom: '2026-10-20T09:30:00.000Z',
      scopeTags: ['project_document', 'architecture-spec'],
    });
    expect(docMeta.typedLinks).toBeUndefined();

    const earlyApprovedReportMeta = buildSagKnowledgeUploadMetadata({
      kind: 'WORK_REPORT',
      reportScope: 'MEMBER',
      frequency: 'WEEKLY',
      periodEnd: '2026-12-21T00:00:00.000Z',
      reviewedAt: new Date('2026-12-16T07:00:00.000Z'),
    });
    expect(earlyApprovedReportMeta.effectiveFrom).toBe(
      '2026-12-16T07:00:00.000Z',
    );

    const reportMeta = buildSagKnowledgeUploadMetadata({
      kind: 'WORK_REPORT',
      reportScope: 'LEADER',
      frequency: 'WEEKLY',
      periodEnd: '2026-10-24T17:00:00.000Z',
      documentIds: [
        documentId,
        documentId.toHexString(),
        secondDocumentId.toHexString(),
      ],
    });
    expect(reportMeta).toEqual({
      authorityTier: 3,
      knowledgeEligible: true,
      effectiveFrom: '2026-10-24T17:00:00.000Z',
      scopeTags: ['work_report', 'leader', 'weekly'],
      typedLinks: [
        {
          targetKind: 'LOGICAL_SOURCE',
          targetRefId: `continuum:project_document:${documentId.toHexString()}`,
          edgeType: 'REFERENCES_DOC',
          weight: 1,
          occurredAt: '2026-10-24T17:00:00.000Z',
        },
        {
          targetKind: 'LOGICAL_SOURCE',
          targetRefId: `continuum:project_document:${secondDocumentId.toHexString()}`,
          edgeType: 'REFERENCES_DOC',
          weight: 1,
          occurredAt: '2026-10-24T17:00:00.000Z',
        },
      ],
    });

    const clearedReportMeta = buildSagKnowledgeUploadMetadata({
      kind: 'WORK_REPORT',
      reportScope: 'MEMBER',
      documentIds: [],
    });
    expect(clearedReportMeta.typedLinks).toEqual([]);
    expect(clearedReportMeta.knowledgeEligible).toBe(true);

    const taskId = new Types.ObjectId('6cd7758334bd88b3f2cc7777');
    const noteMeta = buildSagKnowledgeUploadMetadata({
      kind: 'WORK_NOTE',
      taskId,
      jiraIssueKey: 'AUTH-42',
      approvedAt: '2026-10-25T11:00:00.000Z',
    });
    expect(noteMeta).toEqual({
      authorityTier: 4,
      knowledgeEligible: false,
      effectiveFrom: '2026-10-25T11:00:00.000Z',
      scopeTags: ['task_note', 'auth-42'],
      typedLinks: [
        {
          targetKind: 'TASK',
          targetRefId: taskId.toHexString(),
          edgeType: 'ATTACHED_TO_TASK',
          weight: 0.9,
          occurredAt: '2026-10-25T11:00:00.000Z',
        },
      ],
    });
  });

  it('encodes optional authority_tier, effective_from, scope_tags, and typed_links in multipart FormData only when present', async () => {
    const capturedBodies: string[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        body += chunk;
      });
      req.on('end', () => {
        capturedBodies.push(body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            document_id: 'sag-doc-meta-1',
            version_id: 'sag-ver-meta-1',
            version_no: 1,
            status: 'RECEIVED',
            search_status: 'PENDING',
            knowledge_status: 'NOT_STARTED',
          }),
        );
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const transport = new HttpSagKnowledgeSyncTransport(
        new ConfigService({
          SAG_API_BASE_URL: `http://127.0.0.1:${port}`,
          SAG_BFF_SERVICE_TOKEN: 'bff-test-secret',
          CAPTURE_FILE_TIMEOUT_MS: 5_000,
        }),
      );

      // 1) With full Wave 2 metadata + typedLinks
      await transport.uploadProjectDocument({
        organizationId: organizationId.toHexString(),
        projectId: projectId.toHexString(),
        documentId: documentId.toHexString(),
        version: 1,
        logicalSourceId: `continuum:work_report:${documentId.toHexString()}`,
        idempotencyKey: `continuum:work_report:${documentId.toHexString()}:v1`,
        actorUserId: reviewerUserId.toHexString(),
        fileName: 'report.md',
        contentType: 'text/markdown',
        bytes: Buffer.from('# Report\n', 'utf-8'),
        authorityTier: 3,
        effectiveFrom: '2026-10-24T17:00:00.000Z',
        scopeTags: ['work_report', 'member', 'weekly'],
        typedLinks: [
          {
            targetKind: 'LOGICAL_SOURCE',
            targetRefId: `continuum:project_document:${secondDocumentId.toHexString()}`,
            edgeType: 'REFERENCES_DOC',
            weight: 1.0,
            occurredAt: '2026-10-24T17:00:00.000Z',
          },
        ],
      });

      // 2) Legacy call without optional fields -> omitted from multipart body
      await transport.uploadProjectDocument({
        organizationId: organizationId.toHexString(),
        projectId: projectId.toHexString(),
        documentId: secondDocumentId.toHexString(),
        version: 1,
        logicalSourceId: `continuum:project_document:${secondDocumentId.toHexString()}`,
        idempotencyKey: `continuum:project_document:${secondDocumentId.toHexString()}:v1`,
        actorUserId: reviewerUserId.toHexString(),
        fileName: 'legacy.md',
        contentType: 'text/markdown',
        bytes: Buffer.from('# Legacy\n', 'utf-8'),
      });

      expect(capturedBodies).toHaveLength(2);
      const richBody = capturedBodies[0] ?? '';
      expect(richBody).toContain('name="authority_tier"');
      expect(richBody).toContain('3');
      expect(richBody).toContain('name="effective_from"');
      expect(richBody).toContain('2026-10-24T17:00:00.000Z');
      expect(richBody).toContain('name="scope_tags"');
      expect(richBody).toContain('["work_report","member","weekly"]');
      expect(richBody).toContain('name="typed_links"');
      expect(richBody).toContain(
        `"target_kind":"LOGICAL_SOURCE","target_ref_id":"continuum:project_document:${secondDocumentId.toHexString()}","edge_type":"REFERENCES_DOC"`,
      );

      const legacyBody = capturedBodies[1] ?? '';
      expect(legacyBody).not.toContain('name="authority_tier"');
      expect(legacyBody).not.toContain('name="effective_from"');
      expect(legacyBody).not.toContain('name="scope_tags"');
      expect(legacyBody).not.toContain('name="typed_links"');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('G04: prevents stale KNOWLEDGE_SOURCE_APPROVED worker events from un-revoking a REVOKED document and persists REVOKED on KNOWLEDGE_SOURCE_REVOKED', async () => {
    const docUpdateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
    const verUpdateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
    const liveDoc = {
      _id: documentId,
      organizationId,
      projectId,
      title: 'Revoked Runbook',
      status: 'APPROVED',
      currentVersionNumber: 1,
      latestApprovedVersionNumber: 1,
      createdByUserId: reviewerUserId,
      knowledgeSync: {
        documentId: documentId.toHexString(),
        version: 1,
        sagDocumentId: 'sag-doc-1',
        status: 'REVOKED',
        searchStatus: 'REVOKED',
        searchReady: false,
      },
    };
    const liveVer = {
      _id: new Types.ObjectId(),
      documentId,
      versionNumber: 1,
      title: 'Revoked Runbook',
      content: '# Revoked content',
      status: 'APPROVED',
      knowledgeSync: liveDoc.knowledgeSync,
    };

    const harness = createHarness({
      liveDocument: liveDoc,
      liveVersions: [liveVer],
      events: [
        {
          _id: new Types.ObjectId('700000000000000000000081'),
          eventName: 'KNOWLEDGE_SOURCE_APPROVED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: documentId.toHexString(),
          payload: {
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
          },
          status: 'PENDING',
          occurredAt: new Date('2026-12-08T09:00:00.000Z'),
        },
      ],
    });

    const outcome = await harness.consumer.runOnce(documentId.toHexString());
    expect(outcome).toBe('SKIPPED');
    expect(harness.uploads).toHaveLength(0);
    expect(harness.events[0]?.status).toBe('PUBLISHED');
    expect(
      (
        harness.events[0]?.payload.delivery as
          { skippedReason?: string } | undefined
      )?.skippedReason,
    ).toBe('DOCUMENT_REVOKED_OR_ARCHIVED');

    // Now verify KNOWLEDGE_SOURCE_REVOKED writes REVOKED back to Mongo knowledgeSync!
    const revokeHarnessEvents: MockOutboxEvent[] = [
      {
        _id: new Types.ObjectId('700000000000000000000082'),
        eventName: 'KNOWLEDGE_SOURCE_REVOKED',
        aggregateType: 'PROJECT_DOCUMENT',
        aggregateId: documentId.toHexString(),
        payload: {
          organizationId: organizationId.toHexString(),
          projectId: projectId.toHexString(),
          version: 1,
          reason: 'ARCHIVED',
        },
        status: 'PENDING',
        occurredAt: new Date('2026-12-08T09:05:00.000Z'),
      },
    ];
    const revokeHarness = createHarness({
      liveDocument: {
        ...liveDoc,
        status: 'ARCHIVED',
        knowledgeSync: undefined,
      },
      liveVersions: [{ ...liveVer, knowledgeSync: undefined }],
      events: revokeHarnessEvents,
    });
    const mockConn = (
      revokeHarness.consumer as unknown as {
        connection: { collection: jest.Mock };
      }
    ).connection;
    const origCol = mockConn.collection.getMockImplementation();
    mockConn.collection.mockImplementation((name: string) => {
      const col = origCol?.(name) as Record<string, unknown>;
      if (name === 'project_documents') {
        return { ...col, updateOne: docUpdateOne };
      }
      if (name === 'project_document_versions') {
        return { ...col, updateOne: verUpdateOne };
      }
      return col;
    });

    const revokeOutcome = await revokeHarness.consumer.runOnce(
      documentId.toHexString(),
    );
    expect(revokeOutcome).toBe('PUBLISHED');
    expect(revokeHarness.revokes).toHaveLength(1);
    const verRevokeSet = (
      verUpdateOne.mock.calls[0] as [
        unknown,
        { $set?: { knowledgeSync?: Record<string, unknown> } },
      ]
    )[1].$set;
    expect(verRevokeSet?.knowledgeSync).toMatchObject({
      status: 'REVOKED',
      searchStatus: 'REVOKED',
      searchReady: false,
    });
    const docRevokeSet = (
      docUpdateOne.mock.calls[0] as [
        unknown,
        { $set?: { knowledgeSync?: Record<string, unknown> } },
      ]
    )[1].$set;
    expect(docRevokeSet?.knowledgeSync).toMatchObject({
      status: 'REVOKED',
      searchStatus: 'REVOKED',
      searchReady: false,
    });
  });

  it('G04: exposes getPendingRetrySchedule after transient RETRY so BullMQ schedules delayed follow-up accurately', async () => {
    const harness = createHarness({
      liveDocument: {
        _id: documentId,
        organizationId,
        projectId,
        title: 'Retry Target',
        status: 'APPROVED',
        currentVersionNumber: 1,
        latestApprovedVersionNumber: 1,
        createdByUserId: reviewerUserId,
      },
      liveVersions: [
        {
          _id: new Types.ObjectId(),
          documentId,
          versionNumber: 1,
          title: 'Retry Target',
          content: '# Body',
          status: 'APPROVED',
        },
      ],
      events: [
        {
          _id: new Types.ObjectId('700000000000000000000083'),
          eventName: 'KNOWLEDGE_SOURCE_APPROVED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: documentId.toHexString(),
          payload: {
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
          },
          status: 'PENDING',
          occurredAt: new Date('2026-12-08T09:00:00.000Z'),
        },
      ],
      uploadImpl: () =>
        Promise.reject(new Error('SAG_UPLOAD_FAILED_503: down')),
    });

    const outcome = await harness.consumer.runOnce(documentId.toHexString());
    expect(outcome).toBe('RETRY');
    const schedule = await harness.consumer.getPendingRetrySchedule(
      documentId.toHexString(),
    );
    expect(schedule).not.toBeNull();
    expect(schedule?.outboxId).toBe('700000000000000000000083');
    expect(schedule?.attemptCount).toBe(1);
    expect(schedule?.eventName).toBe('KNOWLEDGE_SOURCE_APPROVED');
    expect(schedule?.version).toBe(1);
    expect(schedule?.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('BE-3: keeps parent v2 Project Document approval intact when an in-flight v1 revoke completes after concurrent v2 approval', async () => {
    const liveParent: Record<string, unknown> = {
      _id: documentId,
      organizationId,
      projectId,
      title: 'Architecture Spec',
      status: 'APPROVED',
      currentVersionNumber: 1,
      latestApprovedVersionNumber: 1,
      createdByUserId: reviewerUserId,
      knowledgeSync: {
        documentId: documentId.toHexString(),
        version: 1,
        sagDocumentId: 'sag-doc-v1',
        status: 'SEARCH_READY',
        searchStatus: 'SEARCH_READY',
        searchReady: true,
      },
    };
    const v1Record: Record<string, unknown> = {
      _id: new Types.ObjectId(),
      documentId,
      versionNumber: 1,
      title: 'Architecture Spec v1',
      status: 'APPROVED',
      knowledgeSync: {
        documentId: documentId.toHexString(),
        version: 1,
        sagDocumentId: 'sag-doc-v1',
        status: 'SEARCH_READY',
        searchStatus: 'SEARCH_READY',
        searchReady: true,
      },
    };

    const docUpdateOne = jest.fn(
      (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        if (!matchesFilter(liveParent as unknown as MockOutboxEvent, filter)) {
          return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
        }
        applyUpdate(liveParent as unknown as MockOutboxEvent, update);
        return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
      },
    );
    const verUpdateOne = jest.fn(
      (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        if (!matchesFilter(v1Record as unknown as MockOutboxEvent, filter)) {
          return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
        }
        applyUpdate(v1Record as unknown as MockOutboxEvent, update);
        return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
      },
    );

    const harness = createHarness({
      liveDocument: liveParent,
      liveVersions: [v1Record],
      events: [
        {
          _id: new Types.ObjectId('700000000000000000000091'),
          eventName: 'KNOWLEDGE_SOURCE_REVOKED',
          aggregateType: 'PROJECT_DOCUMENT',
          aggregateId: documentId.toHexString(),
          payload: {
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
            reason: 'MANUAL_REVOKE_V1',
          },
          status: 'PENDING',
          occurredAt: new Date('2026-12-08T09:00:00.000Z'),
        },
      ],
      revokeImpl: () => {
        // Simulate concurrent approval of v2 committing while v1 SAG revoke is in flight!
        liveParent.status = 'APPROVED';
        liveParent.currentVersionNumber = 2;
        liveParent.latestApprovedVersionNumber = 2;
        liveParent.knowledgeSync = {
          documentId: documentId.toHexString(),
          version: 2,
          sagDocumentId: 'sag-doc-v2',
          status: 'SEARCH_READY',
          searchStatus: 'SEARCH_READY',
          searchReady: true,
        };
        return Promise.resolve({
          status: 'REVOKED',
          documentId: 'sag-doc-v1',
        });
      },
    });

    const mockConn = (
      harness.consumer as unknown as {
        connection: { collection: jest.Mock };
      }
    ).connection;
    const origCol = mockConn.collection.getMockImplementation();
    mockConn.collection.mockImplementation((name: string) => {
      const col = origCol?.(name) as Record<string, unknown>;
      if (name === 'project_documents') {
        return { ...col, updateOne: docUpdateOne };
      }
      if (name === 'project_document_versions') {
        return { ...col, updateOne: verUpdateOne };
      }
      return col;
    });

    const outcome = await harness.consumer.runOnce(documentId.toHexString());
    expect(outcome).toBe('PUBLISHED');
    // v1 version record records REVOKED...
    expect(v1Record.knowledgeSync).toMatchObject({
      version: 1,
      status: 'REVOKED',
      searchReady: false,
    });
    // ...while parent v2 approval stays untouched!
    expect(liveParent.knowledgeSync).toMatchObject({
      version: 2,
      sagDocumentId: 'sag-doc-v2',
      status: 'SEARCH_READY',
      searchReady: true,
    });
  });

  it('BE-3: uses dot-path provenance.knowledgeSync and atomic version guard so an in-flight Task Note v1 revoke never reverts concurrent v2 approval', async () => {
    const noteObjId = new Types.ObjectId('6bd7758334bd88b3f2cc9091');
    const liveNote: Record<string, unknown> = {
      _id: noteObjId,
      organizationId,
      projectId,
      taskId: new Types.ObjectId(),
      authorUserId: reviewerUserId,
      type: 'TASK_NOTE',
      status: 'CONFIRMED',
      title: 'Concurrency Note',
      currentVersionNumber: 1,
      provenance: {
        review: { status: 'PENDING_REVIEW', version: 1 },
        knowledgeSync: {
          documentId: noteObjId.toHexString(),
          version: 1,
          sagDocumentId: 'sag-note-v1',
          status: 'SEARCH_READY',
        },
      },
    };
    const v1NoteVersion: Record<string, unknown> = {
      _id: new Types.ObjectId(),
      workNoteId: noteObjId,
      versionNumber: 1,
      provenance: {
        knowledgeSync: { version: 1, status: 'SEARCH_READY' },
      },
    };

    const noteUpdateOne = jest.fn(
      (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        if (!matchesFilter(liveNote as unknown as MockOutboxEvent, filter)) {
          return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
        }
        applyUpdate(liveNote as unknown as MockOutboxEvent, update);
        return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
      },
    );
    const noteVersionUpdateOne = jest.fn(
      (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        if (
          !matchesFilter(v1NoteVersion as unknown as MockOutboxEvent, filter)
        ) {
          return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
        }
        applyUpdate(v1NoteVersion as unknown as MockOutboxEvent, update);
        return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
      },
    );

    const harness = createHarness({
      liveDocument: null,
      liveVersions: [],
      events: [
        {
          _id: new Types.ObjectId('700000000000000000000092'),
          eventName: 'KNOWLEDGE_SOURCE_REVOKED',
          aggregateType: 'WORK_NOTE',
          aggregateId: noteObjId.toHexString(),
          payload: {
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
            reason: 'MANUAL_REVOKE_V1',
          },
          status: 'PENDING',
          occurredAt: new Date('2026-12-08T09:05:00.000Z'),
        },
      ],
      revokeImpl: () => {
        // Concurrent v2 approval commits while v1 SAG revoke is in flight!
        liveNote.currentVersionNumber = 2;
        liveNote.provenance = {
          review: {
            status: 'APPROVED',
            reviewedBy: reviewerUserId.toHexString(),
          },
          knowledgeSync: {
            documentId: noteObjId.toHexString(),
            version: 2,
            sagDocumentId: 'sag-note-v2',
            status: 'QUEUED_OUTBOX',
            searchStatus: 'PENDING',
          },
        };
        return Promise.resolve({
          status: 'REVOKED',
          documentId: 'sag-note-v1',
        });
      },
    });

    const mockConn = (
      harness.consumer as unknown as {
        connection: { collection: jest.Mock };
      }
    ).connection;
    const origCol = mockConn.collection.getMockImplementation();
    mockConn.collection.mockImplementation((name: string) => {
      if (name === 'work_notes') {
        return {
          findOne: jest.fn(() => Promise.resolve(structuredClone(liveNote))),
          updateOne: noteUpdateOne,
        };
      }
      if (name === 'work_note_versions') {
        return { updateOne: noteVersionUpdateOne };
      }
      return origCol?.(name) as Record<string, unknown> | undefined;
    });

    const outcome = await harness.consumer.runOnce(noteObjId.toHexString());
    expect(outcome).toBe('PUBLISHED');
    // Must use dot-path update, never replacing entire provenance object
    expect(noteUpdateOne).toHaveBeenCalledTimes(1);
    const updatePayload = (
      noteUpdateOne.mock.calls[0] as [
        Record<string, unknown>,
        { $set: Record<string, unknown> },
      ]
    )[1].$set;
    expect(updatePayload).toHaveProperty(['provenance.knowledgeSync']);
    expect(updatePayload).not.toHaveProperty('provenance');
    // v1 version doc records REVOKED...
    expect(
      (v1NoteVersion.provenance as { knowledgeSync?: Record<string, unknown> })
        .knowledgeSync,
    ).toMatchObject({ version: 1, status: 'REVOKED', searchReady: false });
    // ...while liveNote preserves BOTH v2 review APPROVED AND v2 knowledgeSync!
    expect(
      (liveNote.provenance as { review?: { status?: string } }).review?.status,
    ).toBe('APPROVED');
    expect(
      (liveNote.provenance as { knowledgeSync?: Record<string, unknown> })
        .knowledgeSync,
    ).toMatchObject({
      version: 2,
      sagDocumentId: 'sag-note-v2',
      status: 'QUEUED_OUTBOX',
    });
  });

  it('BE-3: atomic version guard protects Work Report v2 approval when an in-flight v1 revoke completes concurrently', async () => {
    const reportObjId = new Types.ObjectId('6bd7758334bd88b3f2cc9092');
    const liveReport: Record<string, unknown> = {
      _id: reportObjId,
      organizationId,
      projectId,
      memberUserId: reviewerUserId,
      status: 'SUBMITTED',
      title: 'Weekly Report',
      currentVersionNumber: 1,
      provenance: {
        knowledgeSync: {
          documentId: reportObjId.toHexString(),
          version: 1,
          sagDocumentId: 'sag-report-v1',
          status: 'SEARCH_READY',
        },
      },
    };
    const v1ReportVersion: Record<string, unknown> = {
      _id: new Types.ObjectId(),
      reportId: reportObjId,
      versionNumber: 1,
      provenance: {
        knowledgeSync: { version: 1, status: 'SEARCH_READY' },
      },
    };

    const reportUpdateOne = jest.fn(
      (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        if (!matchesFilter(liveReport as unknown as MockOutboxEvent, filter)) {
          return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
        }
        applyUpdate(liveReport as unknown as MockOutboxEvent, update);
        return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
      },
    );
    const reportVersionUpdateOne = jest.fn(
      (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        if (
          !matchesFilter(v1ReportVersion as unknown as MockOutboxEvent, filter)
        ) {
          return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
        }
        applyUpdate(v1ReportVersion as unknown as MockOutboxEvent, update);
        return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
      },
    );

    const harness = createHarness({
      liveDocument: null,
      liveVersions: [],
      events: [
        {
          _id: new Types.ObjectId('700000000000000000000093'),
          eventName: 'KNOWLEDGE_SOURCE_REVOKED',
          aggregateType: 'WORK_REPORT',
          aggregateId: reportObjId.toHexString(),
          payload: {
            organizationId: organizationId.toHexString(),
            projectId: projectId.toHexString(),
            version: 1,
            reason: 'MANUAL_REVOKE_V1',
          },
          status: 'PENDING',
          occurredAt: new Date('2026-12-08T09:10:00.000Z'),
        },
      ],
      revokeImpl: () => {
        liveReport.status = 'APPROVED';
        liveReport.currentVersionNumber = 2;
        liveReport.provenance = {
          knowledgeSync: {
            documentId: reportObjId.toHexString(),
            version: 2,
            sagDocumentId: 'sag-report-v2',
            status: 'SEARCH_READY',
          },
        };
        return Promise.resolve({
          status: 'REVOKED',
          documentId: 'sag-report-v1',
        });
      },
    });

    const mockConn = (
      harness.consumer as unknown as {
        connection: { collection: jest.Mock };
      }
    ).connection;
    const origCol = mockConn.collection.getMockImplementation();
    mockConn.collection.mockImplementation((name: string) => {
      if (name === 'work_reports') {
        return {
          findOne: jest.fn(() => Promise.resolve(structuredClone(liveReport))),
          updateOne: reportUpdateOne,
        };
      }
      if (name === 'work_report_versions') {
        return { updateOne: reportVersionUpdateOne };
      }
      return origCol?.(name) as Record<string, unknown> | undefined;
    });

    const outcome = await harness.consumer.runOnce(reportObjId.toHexString());
    expect(outcome).toBe('PUBLISHED');
    expect(
      (
        v1ReportVersion.provenance as {
          knowledgeSync?: Record<string, unknown>;
        }
      ).knowledgeSync,
    ).toMatchObject({ version: 1, status: 'REVOKED', searchReady: false });
    expect(liveReport.status).toBe('APPROVED');
    expect(
      (liveReport.provenance as { knowledgeSync?: Record<string, unknown> })
        .knowledgeSync,
    ).toMatchObject({
      version: 2,
      sagDocumentId: 'sag-report-v2',
      status: 'SEARCH_READY',
    });
  });

  describe('W35-01 Authoritative Knowledge Eligibility Gate', () => {
    it('derives knowledgeEligible=true ONLY for approved active PROJECT_DOCUMENT and WORK_REPORT, and false for WORK_NOTE/TASK_NOTE, drafts, pending/changes/rejected/archived/revoked, or unknown kinds', () => {
      // Eligible positive controls
      expect(
        deriveAuthoritativeKnowledgeEligible({
          kind: 'PROJECT_DOCUMENT',
          documentStatus: 'APPROVED',
          versionStatus: 'APPROVED',
        }),
      ).toBe(true);
      expect(
        deriveAuthoritativeKnowledgeEligible({
          kind: 'PROJECT_DOCUMENT',
          // Active v1 APPROVED while v2 draft is being edited on parent
          documentStatus: 'DRAFT',
          versionStatus: 'APPROVED',
        }),
      ).toBe(true);
      expect(
        deriveAuthoritativeKnowledgeEligible({
          kind: 'WORK_REPORT',
          reportStatus: 'APPROVED',
        }),
      ).toBe(true);

      // Ineligible PROJECT_DOCUMENT states
      for (const badStatus of [
        'DRAFT',
        'PENDING_REVIEW',
        'SUBMITTED',
        'CHANGES_REQUESTED',
        'REJECTED',
        'ARCHIVED',
        'REVOKED',
        'DELETED',
        '',
        undefined,
      ]) {
        expect(
          deriveAuthoritativeKnowledgeEligible({
            kind: 'PROJECT_DOCUMENT',
            documentStatus: badStatus,
          }),
        ).toBe(false);
      }
      expect(
        deriveAuthoritativeKnowledgeEligible({
          kind: 'PROJECT_DOCUMENT',
          documentStatus: 'ARCHIVED',
          versionStatus: 'APPROVED',
        }),
      ).toBe(false);
      expect(
        deriveAuthoritativeKnowledgeEligible({
          kind: 'PROJECT_DOCUMENT',
          documentStatus: 'APPROVED',
          versionStatus: 'DRAFT',
        }),
      ).toBe(false);
      expect(
        deriveAuthoritativeKnowledgeEligible({
          kind: 'PROJECT_DOCUMENT',
          documentStatus: 'APPROVED',
          versionStatus: 'APPROVED',
          isRevoked: true,
        }),
      ).toBe(false);
      expect(
        deriveAuthoritativeKnowledgeEligible({
          kind: 'PROJECT_DOCUMENT',
          documentStatus: 'APPROVED',
          versionStatus: 'APPROVED',
          deletedAt: new Date('2026-12-10T00:00:00.000Z'),
        }),
      ).toBe(false);
      expect(
        deriveAuthoritativeKnowledgeEligible({
          kind: 'PROJECT_DOCUMENT',
          documentStatus: 'APPROVED',
          versionStatus: 'APPROVED',
          versionKnowledgeSync: { status: 'REVOKED' },
        }),
      ).toBe(false);

      // Ineligible WORK_REPORT states
      for (const badStatus of [
        'DRAFT',
        'PENDING_REVIEW',
        'SUBMITTED',
        'CHANGES_REQUESTED',
        'REJECTED',
        'ARCHIVED',
        'REVOKED',
        undefined,
      ]) {
        expect(
          deriveAuthoritativeKnowledgeEligible({
            kind: 'WORK_REPORT',
            reportStatus: badStatus,
          }),
        ).toBe(false);
      }

      // WORK_NOTE / TASK_NOTE are ALWAYS ineligible even when CONFIRMED + APPROVED
      expect(
        deriveAuthoritativeKnowledgeEligible({
          kind: 'WORK_NOTE',
          noteStatus: 'CONFIRMED',
          reviewStatus: 'APPROVED',
        }),
      ).toBe(false);
      expect(
        deriveAuthoritativeKnowledgeEligible({
          kind: 'TASK_NOTE',
          noteStatus: 'CONFIRMED',
          reviewStatus: 'APPROVED',
        }),
      ).toBe(false);

      // Unknown / arbitrary kinds fail closed
      expect(
        deriveAuthoritativeKnowledgeEligible({
          kind: 'UNKNOWN_ARTIFACT',
          documentStatus: 'APPROVED',
          versionStatus: 'APPROVED',
        }),
      ).toBe(false);
      expect(
        deriveAuthoritativeKnowledgeEligible({
          kind: undefined,
          documentStatus: 'APPROVED',
        }),
      ).toBe(false);

      // Client-supplied flag tampering is NEVER trusted by buildSagKnowledgeUploadMetadata
      const tamperedDraft = buildSagKnowledgeUploadMetadata({
        kind: 'PROJECT_DOCUMENT',
        documentStatus: 'DRAFT',
        ...({ knowledgeEligible: true } as Record<string, unknown>),
      });
      expect(tamperedDraft.knowledgeEligible).toBe(false);

      const tamperedNote = buildSagKnowledgeUploadMetadata({
        kind: 'WORK_NOTE',
        noteStatus: 'CONFIRMED',
        reviewStatus: 'APPROVED',
        ...({ knowledgeEligible: true } as Record<string, unknown>),
      });
      expect(tamperedNote.knowledgeEligible).toBe(false);
      expect(tamperedNote.authorityTier).toBe(4);

      const unknownRuntimeKind = buildSagKnowledgeUploadMetadata({
        kind: 'MYSTERY_KIND',
      } as unknown as Parameters<typeof buildSagKnowledgeUploadMetadata>[0]);
      expect(unknownRuntimeKind).toEqual({
        authorityTier: 4,
        knowledgeEligible: false,
        scopeTags: ['ineligible'],
      });
    });

    it('appends knowledge_eligible multipart form field to SAG upload and enforces defense-in-depth clamp for Tier-4 / task_note / work_note', async () => {
      const capturedBodies: string[] = [];
      const server = createServer(
        (req: IncomingMessage, res: ServerResponse) => {
          let body = '';
          req.setEncoding('utf8');
          req.on('data', (chunk: string) => {
            body += chunk;
          });
          req.on('end', () => {
            capturedBodies.push(body);
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                document_id: 'sag-doc-w35-1',
                version_id: 'sag-ver-w35-1',
                version_no: 1,
                status: 'RECEIVED',
                search_status: 'PENDING',
                knowledge_status: 'NOT_STARTED',
              }),
            );
          });
        },
      );

      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;

      try {
        const transport = new HttpSagKnowledgeSyncTransport(
          new ConfigService({
            SAG_API_BASE_URL: `http://127.0.0.1:${port}`,
            SAG_BFF_SERVICE_TOKEN: 'bff-test-secret',
            CAPTURE_FILE_TIMEOUT_MS: 5_000,
          }),
        );

        // 1) Approved PROJECT_DOCUMENT -> knowledge_eligible="true"
        await transport.uploadProjectDocument({
          organizationId: organizationId.toHexString(),
          projectId: projectId.toHexString(),
          documentId: documentId.toHexString(),
          version: 1,
          logicalSourceId: `continuum:project_document:${documentId.toHexString()}`,
          idempotencyKey: `continuum:project_document:${documentId.toHexString()}:v1`,
          actorUserId: reviewerUserId.toHexString(),
          fileName: 'approved-spec.md',
          contentType: 'text/markdown',
          bytes: Buffer.from('# Approved Spec\n', 'utf-8'),
          authorityTier: 2,
          knowledgeEligible: true,
          scopeTags: ['project_document', 'architecture'],
        });

        // 2) WORK_NOTE -> knowledge_eligible="false"
        await transport.uploadProjectDocument({
          organizationId: organizationId.toHexString(),
          projectId: projectId.toHexString(),
          documentId: secondDocumentId.toHexString(),
          version: 1,
          logicalSourceId: `continuum:work_note:${secondDocumentId.toHexString()}`,
          idempotencyKey: `continuum:work_note:${secondDocumentId.toHexString()}:v1`,
          actorUserId: reviewerUserId.toHexString(),
          fileName: 'note.md',
          contentType: 'text/markdown',
          bytes: Buffer.from('# Task Note\n', 'utf-8'),
          authorityTier: 4,
          knowledgeEligible: false,
          scopeTags: ['task_note'],
        });

        // 3) Tampered caller passing knowledgeEligible=true for work_note/Tier-4 -> forced "false"!
        await transport.uploadProjectDocument({
          organizationId: organizationId.toHexString(),
          projectId: projectId.toHexString(),
          documentId: secondDocumentId.toHexString(),
          version: 2,
          logicalSourceId: `continuum:work_note:${secondDocumentId.toHexString()}`,
          idempotencyKey: `continuum:work_note:${secondDocumentId.toHexString()}:v2`,
          actorUserId: reviewerUserId.toHexString(),
          fileName: 'tampered-note.md',
          contentType: 'text/markdown',
          bytes: Buffer.from('# Tampered Note\n', 'utf-8'),
          authorityTier: 4,
          knowledgeEligible: true,
          scopeTags: ['task_note'],
        });

        expect(capturedBodies).toHaveLength(3);
        expect(capturedBodies[0]).toMatch(
          /name="knowledge_eligible"\r?\n\r?\ntrue\r?\n/,
        );
        expect(capturedBodies[1]).toMatch(
          /name="knowledge_eligible"\r?\n\r?\nfalse\r?\n/,
        );
        expect(capturedBodies[2]).toMatch(
          /name="knowledge_eligible"\r?\n\r?\nfalse\r?\n/,
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('consumer uploads approved PROJECT_DOCUMENT with knowledgeEligible=true, WORK_NOTE with knowledgeEligible=false, and skips stale out-of-order events for revoked/deleted records', async () => {
      // 1) Approved PROJECT_DOCUMENT -> knowledgeEligible: true
      const docHarness = createHarness({
        events: [
          {
            _id: new Types.ObjectId('700000000000000000000101'),
            eventName: 'KNOWLEDGE_SOURCE_APPROVED',
            aggregateType: 'PROJECT_DOCUMENT',
            aggregateId: documentId.toHexString(),
            payload: {
              organizationId: organizationId.toHexString(),
              projectId: projectId.toHexString(),
              version: 1,
            },
            status: 'PENDING',
            occurredAt: new Date('2026-12-10T08:00:00.000Z'),
          },
        ],
        liveDocument: {
          _id: documentId,
          organizationId,
          projectId,
          title: 'Eligible Spec',
          status: 'APPROVED',
          currentVersionNumber: 1,
          latestApprovedVersionNumber: 1,
          createdByUserId: reviewerUserId,
        },
        liveVersions: [
          {
            _id: new Types.ObjectId(),
            documentId,
            versionNumber: 1,
            title: 'Eligible Spec',
            content: '# Eligible Spec',
            status: 'APPROVED',
          },
        ],
      });
      await expect(
        docHarness.consumer.runOnce(documentId.toHexString()),
      ).resolves.toBe('PUBLISHED');
      expect(docHarness.uploads).toHaveLength(1);
      expect(docHarness.uploads[0]?.knowledgeEligible).toBe(true);

      // 2) Stale out-of-order APPROVED event when parent doc has a superseding REVOKED outbox event -> SKIPPED (0 uploads)
      const staleHarness = createHarness({
        events: [
          {
            _id: new Types.ObjectId('700000000000000000000102'),
            eventName: 'KNOWLEDGE_SOURCE_APPROVED',
            aggregateType: 'PROJECT_DOCUMENT',
            aggregateId: documentId.toHexString(),
            payload: {
              organizationId: organizationId.toHexString(),
              projectId: projectId.toHexString(),
              version: 1,
              knowledgeEligible: true,
            },
            status: 'PENDING',
            occurredAt: new Date('2026-12-10T08:00:00.000Z'),
          },
          {
            _id: new Types.ObjectId('700000000000000000000103'),
            eventName: 'KNOWLEDGE_SOURCE_REVOKED',
            aggregateType: 'PROJECT_DOCUMENT',
            aggregateId: documentId.toHexString(),
            payload: {
              organizationId: organizationId.toHexString(),
              projectId: projectId.toHexString(),
              version: 1,
              reason: 'REVOKED_BEFORE_UPLOAD',
            },
            status: 'PUBLISHED',
            occurredAt: new Date('2026-12-10T08:01:00.000Z'),
          },
        ],
        liveDocument: {
          _id: documentId,
          organizationId,
          projectId,
          title: 'Stale Revoked Spec',
          status: 'APPROVED',
          currentVersionNumber: 1,
          latestApprovedVersionNumber: 1,
          createdByUserId: reviewerUserId,
        },
        liveVersions: [
          {
            _id: new Types.ObjectId(),
            documentId,
            versionNumber: 1,
            title: 'Stale Revoked Spec',
            content: '# Should NEVER be uploaded',
            status: 'APPROVED',
          },
        ],
      });
      await expect(
        staleHarness.consumer.runOnce(documentId.toHexString()),
      ).resolves.toBe('SKIPPED');
      expect(staleHarness.uploads).toHaveLength(0);

      // 3) Approved WORK_NOTE with tampered payload.knowledgeEligible=true STILL uploads with knowledgeEligible=false
      const noteObjId = new Types.ObjectId('6bd7758334bd88b3f2cc9199');
      const noteHarness = createHarness({
        events: [
          {
            _id: new Types.ObjectId('700000000000000000000104'),
            eventName: 'KNOWLEDGE_SOURCE_APPROVED',
            aggregateType: 'WORK_NOTE',
            aggregateId: noteObjId.toHexString(),
            payload: {
              organizationId: organizationId.toHexString(),
              projectId: projectId.toHexString(),
              version: 1,
              knowledgeEligible: true,
            },
            status: 'PENDING',
            occurredAt: new Date('2026-12-10T08:05:00.000Z'),
          },
        ],
        liveDocument: null,
        liveVersions: [],
      });
      const mockConn = (
        noteHarness.consumer as unknown as {
          connection: { collection: jest.Mock };
        }
      ).connection;
      const origCol = mockConn.collection.getMockImplementation();
      mockConn.collection.mockImplementation((name: string) => {
        if (name === 'work_notes') {
          return {
            findOne: jest.fn().mockResolvedValue({
              _id: noteObjId,
              organizationId,
              projectId,
              taskId: new Types.ObjectId(),
              authorUserId: reviewerUserId,
              title: 'Informal Task Note',
              status: 'CONFIRMED',
              currentVersionNumber: 1,
              whatDone: 'Investigated cache key.',
              provenance: {
                review: {
                  status: 'APPROVED',
                  reviewedBy: reviewerUserId.toHexString(),
                  reviewedAt: '2026-12-10T08:04:00.000Z',
                },
              },
            }),
            updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
          };
        }
        return origCol?.(name) as Record<string, unknown> | undefined;
      });
      await expect(
        noteHarness.consumer.runOnce(noteObjId.toHexString()),
      ).resolves.toBe('PUBLISHED');
      expect(noteHarness.uploads).toHaveLength(1);
      expect(noteHarness.uploads[0]?.authorityTier).toBe(4);
      expect(noteHarness.uploads[0]?.knowledgeEligible).toBe(false);

      // 4) Approved WORK_REPORT uploads with knowledgeEligible=true; deleted/revoked WORK_REPORT is SKIPPED
      const reportObjId = new Types.ObjectId('6bd7758334bd88b3f2cc9200');
      const reportHarness = createHarness({
        events: [
          {
            _id: new Types.ObjectId('700000000000000000000105'),
            eventName: 'KNOWLEDGE_SOURCE_APPROVED',
            aggregateType: 'WORK_REPORT',
            aggregateId: reportObjId.toHexString(),
            payload: {
              organizationId: organizationId.toHexString(),
              projectId: projectId.toHexString(),
              version: 1,
            },
            status: 'PENDING',
            occurredAt: new Date('2026-12-10T08:06:00.000Z'),
          },
        ],
        liveDocument: null,
        liveVersions: [],
      });
      const reportMockConn = (
        reportHarness.consumer as unknown as {
          connection: { collection: jest.Mock };
        }
      ).connection;
      const reportOrigCol = reportMockConn.collection.getMockImplementation();
      reportMockConn.collection.mockImplementation((name: string) => {
        if (name === 'work_reports') {
          return {
            findOne: jest.fn().mockResolvedValue({
              _id: reportObjId,
              organizationId,
              projectId,
              memberUserId: reviewerUserId,
              reviewedByUserId: reviewerUserId,
              title: 'Sprint 1 Weekly Report',
              reportScope: 'MEMBER',
              frequency: 'WEEKLY',
              status: 'APPROVED',
              currentVersionNumber: 1,
              accomplishments: 'Completed W35-01 and W35-02.',
              provenance: {},
            }),
            updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
          };
        }
        return reportOrigCol?.(name) as Record<string, unknown> | undefined;
      });
      await expect(
        reportHarness.consumer.runOnce(reportObjId.toHexString()),
      ).resolves.toBe('PUBLISHED');
      expect(reportHarness.uploads).toHaveLength(1);
      expect(reportHarness.uploads[0]?.authorityTier).toBe(3);
      expect(reportHarness.uploads[0]?.knowledgeEligible).toBe(true);
    });
  });
});
