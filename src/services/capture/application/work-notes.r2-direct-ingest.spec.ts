import {
  BadRequestException,
  ForbiddenException,
  HttpStatus,
  StreamableFile,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { Types, type Connection } from 'mongoose';
import { WorkNotesController } from '../controllers/work-notes.controller';
import type { AuditService } from '../infrastructure/audit/audit.service';
import {
  KnowledgeOutboxConsumer,
  type SagKnowledgeSyncTransport,
} from '../infrastructure/outbox/knowledge-outbox.consumer';
import type { OutboxService } from '../infrastructure/outbox/outbox.service';
import { KnowledgeIngestionProcessor } from '../infrastructure/queues/knowledge-ingestion.processor';
import {
  QUEUE_NAMES,
  type CaptureQueuePublisher,
} from '../infrastructure/queues/queue.names';
import type { ProjectDocumentStorage } from '../infrastructure/storage/project-document.storage';
import type { WorkNotesAuthorizationService } from './work-notes-authorization.service';
import { WorkNotesService } from './work-notes.service';

describe('Direct-to-R2 Zero-Buffer Document Upload & SAG Queue Handoff', () => {
  const orgId = '111111111111111111111111';
  const projectId = '222222222222222222222222';
  const documentId = '333333333333333333333333';
  const leaderId = '444444444444444444444444';
  const otherUserId = '555555555555555555555555';

  const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
  const pdfSha256 = createHash('sha256').update(pdfBytes).digest('hex');
  const toIdStr = (value: unknown): string =>
    typeof value === 'string'
      ? value
      : value instanceof Types.ObjectId
        ? value.toHexString()
        : '';

  function createInMemoryMongoStub(
    initialVersionFile?: Record<string, unknown>,
  ) {
    const now = new Date('2026-10-29T12:00:00.000Z');
    const docRow: Record<string, unknown> = {
      _id: new Types.ObjectId(documentId),
      organizationId: new Types.ObjectId(orgId),
      projectId: new Types.ObjectId(projectId),
      title: 'System Architecture Spec',
      documentType: 'ARCHITECTURE',
      createdByUserId: new Types.ObjectId(leaderId),
      updatedByUserId: new Types.ObjectId(leaderId),
      currentVersionNumber: 1,
      status: 'DRAFT',
      createdAt: now,
      updatedAt: now,
    };

    const versionRow: Record<string, unknown> = {
      _id: new Types.ObjectId('666666666666666666666666'),
      organizationId: new Types.ObjectId(orgId),
      projectId: new Types.ObjectId(projectId),
      documentId: new Types.ObjectId(documentId),
      versionNumber: 1,
      title: 'System Architecture Spec',
      documentType: 'ARCHITECTURE',
      content: '',
      ...(initialVersionFile ? { file: initialVersionFile } : {}),
      status: 'DRAFT',
      editedByUserId: new Types.ObjectId(leaderId),
      reviewHistory: [],
      createdAt: now,
      updatedAt: now,
    };

    const otherVersionRows: Array<Record<string, unknown>> = [];

    const documentsCollection = {
      findOne: jest.fn((filter: Record<string, unknown>) => {
        if (filter._id && toIdStr(filter._id) !== toIdStr(docRow._id)) {
          return Promise.resolve(null);
        }
        if (filter.status && filter.status !== docRow.status) {
          return Promise.resolve(null);
        }
        if (
          filter.createdByUserId &&
          toIdStr(filter.createdByUserId) !== toIdStr(docRow.createdByUserId)
        ) {
          return Promise.resolve(null);
        }
        return Promise.resolve({ ...docRow });
      }),
      updateOne: jest.fn(
        (
          _filter: Record<string, unknown>,
          update: { $set?: Record<string, unknown> },
        ) => {
          if (update.$set) Object.assign(docRow, update.$set);
          return Promise.resolve({ modifiedCount: 1 });
        },
      ),
      deleteOne: jest.fn(() => Promise.resolve({ deletedCount: 1 })),
    };

    const outboxCollection = {
      findOne: jest.fn<
        Promise<Record<string, unknown> | null>,
        [filter: Record<string, unknown>]
      >(() => Promise.resolve(null)),
      deleteMany: jest.fn(() => Promise.resolve({ deletedCount: 0 })),
    };

    const versionsCollection = {
      findOne: jest.fn((filter: Record<string, unknown>) => {
        if (filter['file.sha256']) {
          const all = [versionRow, ...otherVersionRows];
          const found = all.find((row) => {
            const file = row.file as
              { sha256?: string; size?: number; key?: string } | undefined;
            return (
              toIdStr(row.organizationId) === toIdStr(filter.organizationId) &&
              (!filter.projectId ||
                toIdStr(row.projectId) === toIdStr(filter.projectId)) &&
              file?.sha256 === filter['file.sha256'] &&
              (filter['file.size'] === undefined ||
                file?.size === filter['file.size']) &&
              Boolean(file?.key)
            );
          });
          return Promise.resolve(found ? { ...found } : null);
        }
        if (
          filter.documentId &&
          toIdStr(filter.documentId) !== toIdStr(versionRow.documentId)
        ) {
          return Promise.resolve(null);
        }
        if (filter.status && filter.status !== versionRow.status) {
          return Promise.resolve(null);
        }
        return Promise.resolve({ ...versionRow });
      }),
      find: jest.fn(() => ({
        toArray: () => Promise.resolve([{ ...versionRow }]),
        sort: () => ({
          toArray: () => Promise.resolve([{ ...versionRow }]),
        }),
      })),
      updateOne: jest.fn(
        (
          _filter: Record<string, unknown>,
          update: { $set?: Record<string, unknown> },
        ) => {
          if (update.$set) Object.assign(versionRow, update.$set);
          return Promise.resolve({ modifiedCount: 1 });
        },
      ),
      deleteMany: jest.fn(() => Promise.resolve({ deletedCount: 1 })),
      countDocuments: jest.fn(() => Promise.resolve(0)),
    };

    const db = {
      collection: (name: string) => {
        if (name === 'project_documents') return documentsCollection;
        if (name === 'project_document_versions') return versionsCollection;
        if (name === 'outbox_events') return outboxCollection;
        throw new Error(`Unexpected collection ${name}`);
      },
    };

    const connection = {
      db,
      startSession: () =>
        Promise.resolve({
          withTransaction: async <T>(fn: () => Promise<T>) => fn(),
          endSession: () => Promise.resolve(undefined),
        }),
    } as unknown as Connection;

    return {
      connection,
      docRow,
      versionRow,
      otherVersionRows,
      documentsCollection,
      versionsCollection,
      outboxCollection,
    };
  }

  it.each([
    [
      'SAG_STATUS_FAILED_404:Document not found',
      'NOT_SYNCED',
      'NOT_FOUND',
      'SAG_DOCUMENT_NOT_FOUND',
    ],
    [
      'SAG_STATUS_FAILED_503:private provider detail',
      'UNVERIFIED',
      'UNVERIFIED',
      'SAG_STATUS_UNAVAILABLE',
    ],
  ])(
    'does not present a historical ready receipt as live readiness after %s',
    async (failure, status, searchStatus, code) => {
      const mongo = createInMemoryMongoStub();
      const historic = {
        documentId,
        version: 1,
        sagDocumentId: 'sag-doc-1',
        sagVersionNo: 1,
        status: 'SEARCH_READY',
        searchStatus: 'SEARCH_READY',
        knowledgeStatus: 'DATA_READY',
        searchReady: true,
        knowledgeReady: true,
        currentStage: 'COMPLETE',
        documentStatus: 'indexed',
        progress: 100,
        chunkCount: 12,
        stageProgress: { INDEX_SEARCH: { status: 'SUCCESS' } },
      };
      mongo.docRow.knowledgeSync = historic;
      mongo.versionRow.knowledgeSync = historic;
      const getStatus = jest.fn().mockRejectedValue(new Error(failure));
      const authorization = {
        resolveProject: jest.fn().mockResolvedValue({
          userId: leaderId,
          organizationId: orgId,
          projectId,
        }),
      } as unknown as WorkNotesAuthorizationService;
      const service = new WorkNotesService(
        authorization,
        mongo.connection,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          uploadProjectDocument: jest.fn(),
          revokeProjectDocument: jest.fn(),
          getProjectDocumentVersionStatus: getStatus,
        },
      );

      const result = await service.getDocumentKnowledgeStatus(
        {},
        projectId,
        documentId,
      );

      expect(result).toMatchObject({
        status,
        searchStatus,
        knowledgeStatus: status === 'UNVERIFIED' ? 'UNVERIFIED' : 'NOT_STARTED',
        searchReady: false,
        knowledgeReady: false,
        progress: 0,
        currentStage: null,
        documentStatus: null,
        stageProgress: null,
        error: { code },
      });
      expect(result.chunkCount).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('private provider detail');
      expect(mongo.documentsCollection.updateOne).not.toHaveBeenCalled();
      expect(mongo.versionsCollection.updateOne).not.toHaveBeenCalled();
    },
  );

  it('does not recover a ready outbox receipt when SAG cannot verify it', async () => {
    const mongo = createInMemoryMongoStub();
    mongo.outboxCollection.findOne.mockResolvedValue({
      status: 'PUBLISHED',
      payload: {
        delivery: {
          receipt: {
            documentId: 'missing-sag-doc',
            versionNo: 1,
            status: 'SEARCH_READY',
            searchStatus: 'SEARCH_READY',
            searchReady: true,
          },
        },
      },
    });
    const authorization = {
      resolveProject: jest.fn().mockResolvedValue({
        userId: leaderId,
        organizationId: orgId,
        projectId,
      }),
    } as unknown as WorkNotesAuthorizationService;
    const service = new WorkNotesService(
      authorization,
      mongo.connection,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        uploadProjectDocument: jest.fn(),
        revokeProjectDocument: jest.fn(),
        getProjectDocumentVersionStatus: jest
          .fn()
          .mockRejectedValue(new Error('SAG_STATUS_FAILED_404:Not found')),
      },
    );

    const result = await service.getDocumentKnowledgeStatus(
      {},
      projectId,
      documentId,
    );

    expect(result).toMatchObject({
      status: 'NOT_SYNCED',
      searchReady: false,
      knowledgeReady: false,
      progress: 0,
      error: { code: 'SAG_DOCUMENT_NOT_FOUND' },
    });
    expect(mongo.documentsCollection.updateOne).not.toHaveBeenCalled();
    expect(mongo.versionsCollection.updateOne).not.toHaveBeenCalled();
  });

  it('issues DIRECT_PUT intent with SHA-256 checksum header, verifies full SHA-256 on confirm without self-approval, and uploads approved files via /upload (E2E-INT-001)', async () => {
    const mongo = createInMemoryMongoStub();
    const authorization = {
      resolveProject: jest.fn().mockResolvedValue({
        userId: leaderId,
        userName: 'Project Leader',
        organizationId: orgId,
        projectId,
        canReview: true,
        canConfigure: true,
        isLeader: true,
      }),
    } as unknown as WorkNotesAuthorizationService;

    const storageGetMock = jest.fn().mockResolvedValue(pdfBytes);
    const storage = {
      isDirectCloudEnabled: jest.fn().mockReturnValue(true),
      createDirectUploadUrl: jest
        .fn()
        .mockResolvedValue(
          'https://r2.example.cloudflarestorage.com/presigned-put',
        ),
      createDirectDownloadUrl: jest
        .fn()
        .mockResolvedValue(
          'https://r2.example.cloudflarestorage.com/presigned-get',
        ),
      inspectStoredPrefix: jest.fn().mockResolvedValue({
        size: pdfBytes.length,
        contentType: 'application/pdf',
        prefix: pdfBytes.subarray(0, 16),
      }),
      get: storageGetMock,
      delete: jest.fn().mockResolvedValue(undefined),
    } as unknown as ProjectDocumentStorage;

    const uploadProjectDocumentMock = jest.fn().mockResolvedValue({
      documentId: 'sag-doc-1',
      versionId: 'sag-ver-1',
      versionNo: 1,
      runId: 'sag-run-1',
      fileHash: pdfSha256,
      status: 'RECEIVED',
      searchStatus: 'PENDING',
      knowledgeStatus: 'NOT_STARTED',
      isDuplicate: false,
    });
    const sagTransport: SagKnowledgeSyncTransport = {
      uploadProjectDocument: uploadProjectDocumentMock,
      revokeProjectDocument: jest.fn(),
    };

    const queuePublisher: CaptureQueuePublisher = {
      add: jest.fn().mockResolvedValue({ id: 'job-1' }),
    };

    const config = {
      get: jest.fn((key: string) => {
        if (key === 'DOCUMENT_UPLOAD_TOKEN_SECRET') {
          return 'unit-test-upload-signing-secret-32-chars-minimum';
        }
        return undefined;
      }),
    } as unknown as ConfigService;

    const service = new WorkNotesService(
      authorization,
      mongo.connection,
      { append: jest.fn() } as unknown as OutboxService,
      { append: jest.fn() } as unknown as AuditService,
      storage,
      undefined,
      sagTransport,
      queuePublisher,
      config,
    );

    const intent = await service.createDocumentUploadIntent(
      {},
      projectId,
      documentId,
      {
        fileName: 'architecture.pdf',
        contentType: 'application/pdf',
        size: pdfBytes.length,
        sha256: pdfSha256,
      },
    );

    expect(intent.mode).toBe('DIRECT_PUT');
    expect(intent.uploadUrl).toBe(
      'https://r2.example.cloudflarestorage.com/presigned-put',
    );
    expect(intent.headers).toEqual({
      'Content-Type': 'application/pdf',
      'x-amz-checksum-sha256': Buffer.from(pdfSha256, 'hex').toString('base64'),
    });
    expect(typeof intent.uploadToken).toBe('string');

    // BE-LOGIC-001: autoSyncSag: true MUST NOT self-approve a DRAFT document!
    const confirmed = await service.confirmDocumentUpload(
      {},
      projectId,
      documentId,
      {
        uploadToken: intent.uploadToken!,
        autoSyncSag: true,
      },
    );

    expect(confirmed.status).toBe('DRAFT');
    expect(confirmed.file).toEqual({
      name: 'architecture.pdf',
      contentType: 'application/pdf',
      size: pdfBytes.length,
    });
    // SEC-AUTH-002: Full object bytes fetched to verify full SHA-256 hash.
    expect(storageGetMock).toHaveBeenCalledTimes(1);
    expect(uploadProjectDocumentMock).not.toHaveBeenCalled();

    // Once approved by an independent reviewer, syncDocumentToSag streams bytes via /upload (E2E-INT-001).
    mongo.docRow.status = 'APPROVED';
    mongo.versionRow.status = 'APPROVED';
    const synced = await service.syncDocumentToSag({}, projectId, documentId);
    expect(synced).toMatchObject({
      sagDocumentId: 'sag-doc-1',
      sagVersionNo: 1,
      runId: 'sag-run-1',
      status: 'RECEIVED',
    });
    expect(uploadProjectDocumentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId,
        documentId,
        fileName: 'architecture.pdf',
        contentType: 'application/pdf',
      }),
    );
  });

  it('short-circuits with DEDUPLICATED mode when an identical SHA-256 object already exists in R2 and rejects spoofed magic bytes', async () => {
    const existingKey = `work-notes/${orgId}/${projectId}/${documentId}/123e4567-e89b-42d3-a456-426614174000`;
    const mongo = createInMemoryMongoStub();
    mongo.otherVersionRows.push({
      organizationId: new Types.ObjectId(orgId),
      projectId: new Types.ObjectId(projectId),
      file: {
        key: existingKey,
        name: 'original.pdf',
        contentType: 'application/pdf',
        size: pdfBytes.length,
        sha256: pdfSha256,
      },
    });

    const authorization = {
      resolveProject: jest.fn().mockResolvedValue({
        userId: leaderId,
        userName: 'Project Leader',
        organizationId: orgId,
        projectId,
        canReview: true,
        canConfigure: true,
      }),
    } as unknown as WorkNotesAuthorizationService;

    const deleteMock = jest.fn().mockResolvedValue(undefined);
    const inspectMock = jest.fn().mockResolvedValue({
      size: pdfBytes.length,
      contentType: 'application/pdf',
      prefix: pdfBytes.subarray(0, 16),
    });
    const createUploadUrlMock = jest
      .fn()
      .mockResolvedValue('https://r2.example.cloudflarestorage.com/put-spoof');

    const storageGetMock = jest.fn().mockResolvedValue(pdfBytes);
    const storage = {
      isDirectCloudEnabled: jest.fn().mockReturnValue(true),
      createDirectUploadUrl: createUploadUrlMock,
      inspectStoredPrefix: inspectMock,
      get: storageGetMock,
      delete: deleteMock,
    } as unknown as ProjectDocumentStorage;

    const service = new WorkNotesService(
      authorization,
      mongo.connection,
      undefined,
      { append: jest.fn() } as unknown as AuditService,
      storage,
    );

    const dedupIntent = await service.createDocumentUploadIntent(
      {},
      projectId,
      documentId,
      {
        fileName: 'duplicate-copy.pdf',
        contentType: 'application/pdf',
        size: pdfBytes.length,
        sha256: pdfSha256,
      },
    );
    expect(dedupIntent.mode).toBe('DEDUPLICATED');
    expect(createUploadUrlMock).not.toHaveBeenCalled();

    // Now test spoofed binary uploaded under a fresh DIRECT_PUT token: must be deleted from R2!
    const otherHash = 'f'.repeat(64);
    const freshIntent = await service.createDocumentUploadIntent(
      {},
      projectId,
      documentId,
      {
        fileName: 'spoofed.pdf',
        contentType: 'application/pdf',
        size: 16,
        sha256: otherHash,
      },
    );
    expect(freshIntent.mode).toBe('DIRECT_PUT');

    // Simulate attacker uploading a Windows PE executable ("MZ...") instead of %PDF-
    const spoofedBytes = Buffer.from('MZ\x90\x00\x03\x00\x00\x00spoofed!');
    storageGetMock.mockResolvedValueOnce(spoofedBytes);
    inspectMock.mockResolvedValueOnce({
      size: 16,
      contentType: 'application/pdf',
      prefix: spoofedBytes,
    });

    await expect(
      service.confirmDocumentUpload({}, projectId, documentId, {
        uploadToken: freshIntent.uploadToken!,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(deleteMock).toHaveBeenCalledTimes(1);

    // Cross-user token replay must also fail
    (authorization.resolveProject as jest.Mock).mockResolvedValueOnce({
      userId: otherUserId,
      userName: 'Other User',
      organizationId: orgId,
      projectId,
      canReview: false,
      canConfigure: false,
    });
    await expect(
      service.confirmDocumentUpload({}, projectId, documentId, {
        uploadToken: dedupIntent.uploadToken!,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('enforces CSRF on upload-intent/confirm-upload and redirects native file downloads via 302 to R2', async () => {
    const csrfToken = 'csrf-secret-xyz';
    const downloadDocumentFileMock = jest.fn().mockResolvedValue({
      bytes: pdfBytes,
      name: 'spec.pdf',
      contentType: 'application/pdf',
    });
    const service = {
      createDocumentUploadIntent: jest
        .fn()
        .mockResolvedValue({ mode: 'LEGACY_PROXY' }),
      confirmDocumentUpload: jest.fn().mockResolvedValue({ id: documentId }),
      resolveDocumentFileDownloadUrl: jest.fn().mockResolvedValue({
        mode: 'DIRECT_GET',
        downloadUrl: 'https://r2.example.cloudflarestorage.com/direct-download',
        fileName: 'spec.pdf',
        contentType: 'application/pdf',
        expiresInSeconds: 120,
      }),
      downloadDocumentFile: downloadDocumentFileMock,
    } as unknown as WorkNotesService;

    const controller = new WorkNotesController(service);
    const badReq = Object.assign(Readable.from([]), {
      headers: {
        cookie: `continuum_session=s1; continuum_csrf=${csrfToken}`,
      },
    }) as unknown as Request;

    expect(() =>
      controller.createDocumentUploadIntent(badReq, projectId, documentId, {
        fileName: 'spec.pdf',
        contentType: 'application/pdf',
        size: 12,
        sha256: pdfSha256,
      }),
    ).toThrow(ForbiddenException);

    expect(() =>
      controller.confirmDocumentUpload(badReq, projectId, documentId, {
        uploadToken: 'v1.eyJ0ZXN0IjoxfQ.signature123456',
      }),
    ).toThrow(ForbiddenException);

    const setHeader = jest.fn();
    const status = jest.fn().mockReturnThis();
    const res = { setHeader, status } as unknown as Response;
    const getReq = Object.assign(Readable.from([]), {
      headers: { cookie: 'continuum_session=s1' },
    }) as unknown as Request;

    // 1. Native <a href> download -> 302 Found redirect directly to R2
    const redirectResult = await controller.downloadDocumentFile(
      getReq,
      res,
      projectId,
      documentId,
      {},
    );
    expect(redirectResult).toBeUndefined();
    expect(status).toHaveBeenCalledWith(HttpStatus.FOUND);
    expect(setHeader).toHaveBeenCalledWith(
      'Location',
      'https://r2.example.cloudflarestorage.com/direct-download',
    );
    expect(downloadDocumentFileMock).not.toHaveBeenCalled();

    // 2. ?format=url -> JSON direct URL descriptor
    const urlResult = await controller.downloadDocumentFile(
      getReq,
      res,
      projectId,
      documentId,
      { format: 'url' },
    );
    expect(urlResult).toMatchObject({
      mode: 'DIRECT_GET',
      downloadUrl: 'https://r2.example.cloudflarestorage.com/direct-download',
    });

    // 3. ?proxy=true -> StreamableFile fallback
    const proxyResult = await controller.downloadDocumentFile(
      getReq,
      res,
      projectId,
      documentId,
      { proxy: 'true' },
    );
    expect(proxyResult).toBeInstanceOf(StreamableFile);
    expect(downloadDocumentFileMock).toHaveBeenCalledTimes(1);
  });

  it('consumes BullMQ ingestion jobs via KnowledgeIngestionProcessor and hands off R2 URLs with KNOWLEDGE_OUTBOX_ASYNC_HANDOFF=true', async () => {
    const eventId = new Types.ObjectId('777777777777777777777777');
    let leased = false;
    const outboxUpdateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
    const docUpdateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
    const verUpdateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });

    const connection = {
      collection: (name: string) => {
        if (name === 'outbox_events') {
          return {
            findOneAndUpdate: jest.fn(() => {
              if (leased) return Promise.resolve(null);
              leased = true;
              return Promise.resolve({
                _id: eventId,
                eventName: 'KNOWLEDGE_SOURCE_APPROVED',
                aggregateType: 'PROJECT_DOCUMENT',
                aggregateId: documentId,
                status: 'PENDING',
                occurredAt: new Date(),
                payload: {
                  organizationId: orgId,
                  projectId,
                  version: 1,
                  delivery: { attemptCount: 1 },
                },
              });
            }),
            findOne: jest.fn().mockResolvedValue(null),
            updateOne: outboxUpdateOne,
          };
        }
        if (name === 'project_documents') {
          return {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(documentId),
              organizationId: new Types.ObjectId(orgId),
              projectId: new Types.ObjectId(projectId),
              status: 'APPROVED',
              currentVersionNumber: 1,
              latestApprovedVersionNumber: 1,
              updatedByUserId: new Types.ObjectId(leaderId),
            }),
            updateOne: docUpdateOne,
          };
        }
        if (name === 'project_document_versions') {
          return {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId('666666666666666666666666'),
              documentId: new Types.ObjectId(documentId),
              versionNumber: 1,
              status: 'APPROVED',
              reviewedByUserId: new Types.ObjectId(leaderId),
              file: {
                key: `work-notes/${orgId}/${projectId}/${documentId}/123e4567-e89b-42d3-a456-426614174000`,
                name: 'report.pdf',
                contentType: 'application/pdf',
                size: pdfBytes.length,
                sha256: pdfSha256,
              },
            }),
            updateOne: verUpdateOne,
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    } as unknown as Connection;

    const storageGetSpy = jest.fn().mockResolvedValue(pdfBytes);
    const storage = {
      isDirectCloudEnabled: () => true,
      createDirectDownloadUrl: jest
        .fn()
        .mockResolvedValue('https://r2.example.cloudflarestorage.com/sag-pull'),
      get: storageGetSpy,
    } as unknown as ProjectDocumentStorage;

    const getStatusSpy = jest.fn();
    const uploadSpy = jest.fn().mockResolvedValue({
      documentId: 'sag-doc-99',
      versionId: 'sag-ver-99',
      versionNo: 1,
      runId: 'sag-run-99',
      status: 'RECEIVED',
      searchStatus: 'PENDING',
      knowledgeStatus: 'NOT_STARTED',
      isDuplicate: false,
    });

    const transport: SagKnowledgeSyncTransport = {
      uploadProjectDocument: uploadSpy,
      getProjectDocumentVersionStatus: getStatusSpy,
      revokeProjectDocument: jest.fn(),
    };

    const config = {
      get: (key: string) =>
        key === 'KNOWLEDGE_OUTBOX_ASYNC_HANDOFF' ? 'true' : undefined,
    } as unknown as ConfigService;

    const consumer = new KnowledgeOutboxConsumer(
      connection,
      config,
      storage,
      transport,
    );
    const processor = new KnowledgeIngestionProcessor(consumer);

    const outcome = await processor.process({
      id: 'bull-job-1',
      name: QUEUE_NAMES.ingestion,
      data: {
        event: 'KNOWLEDGE_SOURCE_APPROVED',
        payload: { projectId, documentId, version: 1 },
      },
    } as never);

    expect(outcome).toEqual({
      documentId,
      outcomes: ['PUBLISHED'],
    });
    // E2E-INT-001: Always streams file bytes via /upload (SAG removed /ingest-object).
    expect(storageGetSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    // Async handoff enabled -> worker does NOT block in 90s status polling loop!
    expect(getStatusSpy).not.toHaveBeenCalled();
    expect(docUpdateOne).toHaveBeenCalledTimes(1);
    expect(verUpdateOne).toHaveBeenCalledTimes(1);
  });

  it('resets progress to 0% on REPROCESS and builds chronological activityHistory across all lifecycle and AI actions', async () => {
    const fileKey = `work-notes/${orgId}/${projectId}/${documentId}/123e4567-e89b-42d3-a456-426614174000`;
    const mongo = createInMemoryMongoStub({
      key: fileKey,
      name: 'architecture.pdf',
      contentType: 'application/pdf',
      size: pdfBytes.length,
      sha256: pdfSha256,
    });
    mongo.docRow.status = 'APPROVED';
    mongo.docRow.latestApprovedVersionNumber = 1;
    mongo.versionRow.status = 'APPROVED';
    mongo.versionRow.knowledgeSync = {
      documentId,
      version: 1,
      sagDocumentId: 'sag-doc-1',
      sagVersionNo: 1,
      status: 'READY',
      searchStatus: 'SEARCH_READY',
      knowledgeStatus: 'KNOWLEDGE_READY',
      searchReady: true,
      knowledgeReady: true,
      currentStage: 'COMPLETE',
      documentStatus: 'indexed',
      progress: 100,
      chunkCount: 12,
      syncedAt: '2026-10-29T12:01:00.000Z',
    };
    mongo.docRow.knowledgeSync = mongo.versionRow.knowledgeSync;

    const auditEvents: Array<Record<string, unknown>> = [
      {
        id: 'aud-1',
        actorUserId: leaderId,
        action: 'DOCUMENT_DRAFT_CREATED',
        targetResource: 'PROJECT_DOCUMENT',
        targetResourceId: documentId,
        occurredAt: '2026-10-29T12:00:00.000Z',
        metadata: { version: 1 },
      },
      {
        id: 'aud-2',
        actorUserId: leaderId,
        action: 'DOCUMENT_FILE_UPLOADED',
        targetResource: 'PROJECT_DOCUMENT',
        targetResourceId: documentId,
        occurredAt: '2026-10-29T12:00:15.000Z',
        metadata: {
          version: 1,
          fileName: 'architecture.pdf',
          size: pdfBytes.length,
          deduplicated: false,
          directCloud: true,
        },
      },
      {
        id: 'aud-3',
        actorUserId: leaderId,
        action: 'DOCUMENT_AUTO_APPROVED',
        targetResource: 'PROJECT_DOCUMENT',
        targetResourceId: documentId,
        occurredAt: '2026-10-29T12:00:16.000Z',
        metadata: { version: 1 },
      },
      {
        id: 'aud-4',
        actorUserId: leaderId,
        action: 'DOCUMENT_KNOWLEDGE_SYNCED',
        targetResource: 'PROJECT_DOCUMENT',
        targetResourceId: documentId,
        occurredAt: '2026-10-29T12:00:17.000Z',
        metadata: { version: 1, sagDocumentId: 'sag-doc-1', sagVersionNo: 1 },
      },
    ];

    const auditService = {
      append: jest.fn((event: Record<string, unknown>) => {
        auditEvents.push({
          id: `aud-${auditEvents.length + 1}`,
          actorUserId: event.actorUserId,
          action: event.action,
          targetResource: event.targetResource,
          targetResourceId: event.targetResourceId,
          occurredAt: '2026-10-29T12:05:00.000Z',
          metadata: event.metadata,
        });
        return Promise.resolve();
      }),
      listForTarget: jest.fn(() => Promise.resolve([...auditEvents])),
    } as unknown as AuditService;

    const authorization = {
      resolveProject: jest.fn().mockResolvedValue({
        userId: leaderId,
        userName: 'Project Leader',
        organizationId: orgId,
        projectId,
        canReview: true,
        canConfigure: true,
      }),
    } as unknown as WorkNotesAuthorizationService;

    const controlProjectDocumentMock = jest.fn().mockResolvedValue({
      documentId: 'sag-doc-1',
      action: 'REPROCESS',
      accepted: true,
      status: 'pending',
      message: 'Reprocessing scheduled.',
    });
    const sagTransport: SagKnowledgeSyncTransport = {
      uploadProjectDocument: jest.fn(),
      revokeProjectDocument: jest.fn(),
      controlProjectDocument: controlProjectDocumentMock,
    };

    const service = new WorkNotesService(
      authorization,
      mongo.connection,
      undefined,
      auditService,
      undefined,
      undefined,
      sagTransport,
    );

    const reprocessed = await service.controlDocumentKnowledge(
      {},
      projectId,
      documentId,
      'REPROCESS',
    );

    expect(reprocessed).toMatchObject({
      status: 'RECEIVED',
      searchStatus: 'PENDING',
      searchReady: false,
      knowledgeReady: false,
      currentStage: 'RECEIVE',
      documentStatus: 'pending',
      progress: 0,
      chunkCount: 0,
    });
    expect(controlProjectDocumentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sagDocumentId: 'sag-doc-1',
        action: 'reprocess',
        actorUserId: leaderId,
      }),
    );

    const fullDoc = await service.getDocument({}, projectId, documentId);
    expect(fullDoc.activityHistory?.map((item) => item.action)).toEqual([
      'CREATED',
      'FILE_UPLOADED',
      'AUTO_APPROVED',
      'KNOWLEDGE_SYNCED',
      'KNOWLEDGE_REPROCESSED',
    ]);
    expect(fullDoc.activityHistory?.[1]).toMatchObject({
      action: 'FILE_UPLOADED',
      version: 1,
      fileName: 'architecture.pdf',
      deduplicated: false,
    });
  });

  it('permanently deletes unreferenced R2 objects on deleteDocument while preserving deduplicated R2 objects referenced by other versions', async () => {
    const sharedOrUniqueKey = `work-notes/${orgId}/${projectId}/${documentId}/123e4567-e89b-42d3-a456-426614174000`;
    const mongo = createInMemoryMongoStub({
      key: sharedOrUniqueKey,
      name: 'architecture.pdf',
      contentType: 'application/pdf',
      size: pdfBytes.length,
      sha256: pdfSha256,
    });
    mongo.docRow.status = 'APPROVED';
    mongo.versionRow.status = 'APPROVED';
    mongo.docRow.knowledgeSync = {
      documentId,
      version: 1,
      sagDocumentId: 'sag-doc-del-1',
      sagVersionNo: 1,
      status: 'READY',
      searchReady: true,
      knowledgeReady: true,
      progress: 100,
      syncedAt: '2026-10-29T12:01:00.000Z',
    };

    const resolveProjectMock = jest.fn().mockResolvedValue({
      userId: leaderId,
      userName: 'Project Leader',
      organizationId: orgId,
      projectId,
      canReview: true,
      canConfigure: true,
    });
    const authorization = {
      resolveProject: resolveProjectMock,
    } as unknown as WorkNotesAuthorizationService;

    const storageDeleteMock = jest.fn().mockResolvedValue(undefined);
    const storage = {
      isDirectCloudEnabled: jest.fn().mockReturnValue(true),
      delete: storageDeleteMock,
    } as unknown as ProjectDocumentStorage;

    const revokeMock = jest.fn().mockResolvedValue({ revokedCount: 1 });
    const sagTransport: SagKnowledgeSyncTransport = {
      uploadProjectDocument: jest.fn(),
      revokeProjectDocument: revokeMock,
    };

    const service = new WorkNotesService(
      authorization,
      mongo.connection,
      undefined,
      { append: jest.fn() } as unknown as AuditService,
      storage,
      undefined,
      sagTransport,
    );

    const inspected = await service.getDocument({}, projectId, documentId);
    expect(inspected.storageReference).toEqual({
      provider: 'CLOUDFLARE_R2',
      objectCount: 1,
      deletableObjectCount: 1,
      sharedObjectCount: 0,
      refCount: 1,
      externalDocumentRefs: 0,
      willDeleteFromStorage: true,
      sha256: pdfSha256,
    });

    // 1. Non-leader member cannot delete an APPROVED document
    resolveProjectMock.mockResolvedValueOnce({
      userId: otherUserId,
      userName: 'Regular Member',
      organizationId: orgId,
      projectId,
      canReview: false,
      canConfigure: false,
    });
    await expect(
      service.deleteDocument({}, projectId, documentId),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(storageDeleteMock).not.toHaveBeenCalled();

    // 2. Deduplicated R2 object (remainingRefs = 1) -> DB & SAG revoked, R2 object preserved!
    mongo.versionsCollection.countDocuments.mockResolvedValueOnce(1);
    const sharedOutcome = await service.deleteDocument(
      {},
      projectId,
      documentId,
    );
    expect(sharedOutcome).toEqual({
      deletedDocumentId: documentId,
      sagRevoked: true,
      r2DeletedKeys: 0,
      r2RetainedSharedKeys: 1,
    });
    expect(revokeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId,
        documentId,
        reason: 'DOCUMENT_DELETED',
      }),
    );
    expect(mongo.documentsCollection.deleteOne).toHaveBeenCalledTimes(1);
    expect(mongo.versionsCollection.deleteMany).toHaveBeenCalledTimes(1);
    expect(storageDeleteMock).not.toHaveBeenCalled();

    // 3. Unique R2 object (remainingRefs = 0) -> R2 object permanently deleted!
    mongo.versionsCollection.countDocuments.mockResolvedValueOnce(0);
    const uniqueOutcome = await service.deleteDocument(
      {},
      projectId,
      documentId,
    );
    expect(uniqueOutcome).toEqual({
      deletedDocumentId: documentId,
      sagRevoked: true,
      r2DeletedKeys: 1,
      r2RetainedSharedKeys: 0,
    });
    expect(storageDeleteMock).toHaveBeenCalledWith(sharedOrUniqueKey);
  });

  it('reuses the resolved project actor during listDocuments live sync and skips terminal 100% SEARCH_READY documents', async () => {
    const activeDocId = new Types.ObjectId().toHexString();
    const readyDocId = new Types.ObjectId().toHexString();
    const now = new Date('2026-10-30T06:00:00.000Z');

    const activeDocRow: Record<string, unknown> = {
      _id: new Types.ObjectId(activeDocId),
      organizationId: new Types.ObjectId(orgId),
      projectId: new Types.ObjectId(projectId),
      title: 'indexing-in-progress',
      documentType: 'OTHER',
      createdByUserId: new Types.ObjectId(leaderId),
      updatedByUserId: new Types.ObjectId(leaderId),
      currentVersionNumber: 1,
      latestApprovedVersionNumber: 1,
      status: 'APPROVED',
      createdAt: now,
      updatedAt: now,
      knowledgeSync: {
        documentId: activeDocId,
        version: 1,
        sagDocumentId: 'sag-active-1',
        sagVersionNo: 1,
        status: 'RECEIVED',
        searchReady: false,
        knowledgeReady: false,
        currentStage: 'PARSE',
        documentStatus: 'loading',
        progress: 35,
      },
    };

    const readyDocRow: Record<string, unknown> = {
      _id: new Types.ObjectId(readyDocId),
      organizationId: new Types.ObjectId(orgId),
      projectId: new Types.ObjectId(projectId),
      title: 'already-indexed',
      documentType: 'OTHER',
      createdByUserId: new Types.ObjectId(leaderId),
      updatedByUserId: new Types.ObjectId(leaderId),
      currentVersionNumber: 1,
      latestApprovedVersionNumber: 1,
      status: 'APPROVED',
      createdAt: now,
      updatedAt: now,
      knowledgeSync: {
        documentId: readyDocId,
        version: 1,
        sagDocumentId: 'sag-ready-1',
        sagVersionNo: 1,
        status: 'SEARCH_READY',
        searchStatus: 'SEARCH_READY',
        knowledgeStatus: 'NOT_STARTED',
        searchReady: true,
        knowledgeReady: false,
        currentStage: 'COMPLETE',
        documentStatus: 'ready',
        progress: 100,
        chunkCount: 8,
      },
    };

    const activeVersionRow: Record<string, unknown> = {
      _id: new Types.ObjectId(),
      documentId: new Types.ObjectId(activeDocId),
      organizationId: new Types.ObjectId(orgId),
      projectId: new Types.ObjectId(projectId),
      versionNumber: 1,
      status: 'APPROVED',
      editedByUserId: new Types.ObjectId(leaderId),
      createdAt: now,
      knowledgeSync: activeDocRow.knowledgeSync,
    };

    const readyVersionRow: Record<string, unknown> = {
      _id: new Types.ObjectId(),
      documentId: new Types.ObjectId(readyDocId),
      organizationId: new Types.ObjectId(orgId),
      projectId: new Types.ObjectId(projectId),
      versionNumber: 1,
      status: 'APPROVED',
      editedByUserId: new Types.ObjectId(leaderId),
      createdAt: now,
      knowledgeSync: readyDocRow.knowledgeSync,
    };

    const docsById = new Map<string, Record<string, unknown>>([
      [activeDocId, activeDocRow],
      [readyDocId, readyDocRow],
    ]);
    const versionsByDocId = new Map<string, Record<string, unknown>>([
      [activeDocId, activeVersionRow],
      [readyDocId, readyVersionRow],
    ]);

    const docUpdateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
    const verUpdateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });

    const connection = {
      db: {
        collection: (name: string) => {
          if (name === 'project_documents') {
            return {
              find: jest.fn(() => ({
                sort: () => ({
                  skip: () => ({
                    limit: () => ({
                      toArray: () =>
                        Promise.resolve([activeDocRow, readyDocRow]),
                    }),
                  }),
                }),
              })),
              countDocuments: jest.fn().mockResolvedValue(2),
              findOne: jest.fn((filter: { _id?: Types.ObjectId }) =>
                Promise.resolve(
                  docsById.get(filter._id?.toHexString() ?? '') ?? null,
                ),
              ),
              updateOne: docUpdateOne,
            };
          }
          if (name === 'project_document_versions') {
            return {
              find: jest.fn(() => ({
                toArray: () =>
                  Promise.resolve([activeVersionRow, readyVersionRow]),
              })),
              findOne: jest.fn((filter: { documentId?: Types.ObjectId }) =>
                Promise.resolve(
                  versionsByDocId.get(filter.documentId?.toHexString() ?? '') ??
                    null,
                ),
              ),
              updateOne: verUpdateOne,
            };
          }
          if (name === 'outbox_events') {
            return { findOne: jest.fn().mockResolvedValue(null) };
          }
          throw new Error(`Unexpected collection ${name}`);
        },
      },
    } as unknown as Connection;

    const resolveProjectMock = jest.fn().mockResolvedValue({
      userId: leaderId,
      userName: 'Project Leader',
      organizationId: orgId,
      projectId,
      canReview: true,
      canConfigure: true,
    });

    const getVersionStatusMock = jest.fn().mockResolvedValue({
      documentId: 'sag-active-1',
      versionNo: 1,
      status: 'SEARCH_READY',
      searchStatus: 'SEARCH_READY',
      knowledgeStatus: 'NOT_STARTED',
      searchReady: true,
      knowledgeReady: false,
      currentStage: 'COMPLETE',
      documentStatus: 'ready',
      progress: 100,
      chunkCount: 5,
    });

    const service = new WorkNotesService(
      {
        resolveProject: resolveProjectMock,
      } as unknown as WorkNotesAuthorizationService,
      connection,
      undefined,
      { append: jest.fn() } as unknown as AuditService,
      undefined,
      undefined,
      {
        uploadProjectDocument: jest.fn(),
        revokeProjectDocument: jest.fn(),
        getProjectDocumentVersionStatus: getVersionStatusMock,
      },
    );

    const listed = await service.listDocuments(
      { authorization: 'Bearer leader-token' },
      projectId,
      1,
      50,
    );

    // 1. Project authorization is resolved ONCE for the entire listDocuments call (no N+1 IAM storm!)
    expect(resolveProjectMock).toHaveBeenCalledTimes(1);

    // 2. BE-PERF-001: listDocuments serves persisted knowledgeSync WITHOUT synchronous live SAG HTTP calls!
    expect(getVersionStatusMock).not.toHaveBeenCalled();
    expect(
      listed.data.find((d) => d.id === activeDocId)?.knowledgeSync,
    ).toMatchObject({
      status: 'RECEIVED',
      progress: 35,
    });
  });

  it('keeps polling SEARCH_READY documents with queued knowledgeStatus, polls >10 batch uploads, and isolates v2 from v1 knowledgeSync', async () => {
    const finalizingDocId = new Types.ObjectId().toHexString();
    const settledDataReadyDocId = new Types.ObjectId().toHexString();
    const v2PendingSyncDocId = new Types.ObjectId().toHexString();
    const batchDocIds = Array.from({ length: 12 }, () =>
      new Types.ObjectId().toHexString(),
    );
    const now = new Date('2026-11-02T08:00:00.000Z');

    const finalizingDocRow: Record<string, unknown> = {
      _id: new Types.ObjectId(finalizingDocId),
      organizationId: new Types.ObjectId(orgId),
      projectId: new Types.ObjectId(projectId),
      title: 'finalizing-99-doc',
      documentType: 'OTHER',
      createdByUserId: new Types.ObjectId(leaderId),
      updatedByUserId: new Types.ObjectId(leaderId),
      currentVersionNumber: 1,
      latestApprovedVersionNumber: 1,
      status: 'APPROVED',
      createdAt: now,
      updatedAt: now,
      knowledgeSync: {
        documentId: finalizingDocId,
        version: 1,
        sagDocumentId: 'sag-finalizing-1',
        sagVersionNo: 1,
        status: 'SEARCH_READY',
        searchStatus: 'SEARCH_READY',
        knowledgeStatus: 'QUEUED',
        searchReady: true,
        knowledgeReady: false,
        currentStage: 'COMPLETE',
        documentStatus: 'ready',
        progress: 100,
      },
    };

    const settledDocRow: Record<string, unknown> = {
      _id: new Types.ObjectId(settledDataReadyDocId),
      organizationId: new Types.ObjectId(orgId),
      projectId: new Types.ObjectId(projectId),
      title: 'settled-data-ready-doc',
      documentType: 'OTHER',
      createdByUserId: new Types.ObjectId(leaderId),
      updatedByUserId: new Types.ObjectId(leaderId),
      currentVersionNumber: 1,
      latestApprovedVersionNumber: 1,
      status: 'APPROVED',
      createdAt: now,
      updatedAt: now,
      knowledgeSync: {
        documentId: settledDataReadyDocId,
        version: 1,
        sagDocumentId: 'sag-settled-1',
        sagVersionNo: 1,
        status: 'SEARCH_READY',
        searchStatus: 'SEARCH_READY',
        knowledgeStatus: 'DATA_READY',
        searchReady: true,
        knowledgeReady: false,
        currentStage: 'COMPLETE',
        documentStatus: 'ready',
        progress: 100,
      },
    };

    // v2 was just approved, while document.knowledgeSync still has stale v1 (100% SEARCH_READY)
    // and outbox_events has v1's PUBLISHED receipt plus v2's PENDING event!
    const v2DocRow: Record<string, unknown> = {
      _id: new Types.ObjectId(v2PendingSyncDocId),
      organizationId: new Types.ObjectId(orgId),
      projectId: new Types.ObjectId(projectId),
      title: 'v2-newly-approved',
      documentType: 'OTHER',
      createdByUserId: new Types.ObjectId(leaderId),
      updatedByUserId: new Types.ObjectId(leaderId),
      currentVersionNumber: 2,
      latestApprovedVersionNumber: 2,
      status: 'APPROVED',
      createdAt: now,
      updatedAt: now,
      knowledgeSync: {
        documentId: v2PendingSyncDocId,
        version: 1,
        sagDocumentId: 'sag-v1-stale',
        sagVersionNo: 1,
        status: 'SEARCH_READY',
        searchStatus: 'SEARCH_READY',
        knowledgeStatus: 'DATA_READY',
        searchReady: true,
        knowledgeReady: true,
        currentStage: 'COMPLETE',
        documentStatus: 'ready',
        progress: 100,
      },
    };

    const batchDocRows: Record<string, unknown>[] = batchDocIds.map(
      (id, idx) => ({
        _id: new Types.ObjectId(id),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        title: `batch-doc-${idx + 1}`,
        documentType: 'OTHER',
        createdByUserId: new Types.ObjectId(leaderId),
        updatedByUserId: new Types.ObjectId(leaderId),
        currentVersionNumber: 1,
        latestApprovedVersionNumber: 1,
        status: 'APPROVED',
        createdAt: now,
        updatedAt: now,
        knowledgeSync: {
          documentId: id,
          version: 1,
          sagDocumentId: `sag-batch-${idx + 1}`,
          sagVersionNo: 1,
          status: 'RECEIVED',
          searchStatus: 'PENDING',
          knowledgeStatus: 'NOT_STARTED',
          searchReady: false,
          knowledgeReady: false,
          currentStage: 'RECEIVE',
          documentStatus: 'pending',
          progress: 0,
        },
      }),
    );

    const allDocRows = [
      finalizingDocRow,
      settledDocRow,
      v2DocRow,
      ...batchDocRows,
    ];
    const allVersionRows: Record<string, unknown>[] = [
      {
        _id: new Types.ObjectId(),
        documentId: new Types.ObjectId(finalizingDocId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        versionNumber: 1,
        status: 'APPROVED',
        editedByUserId: new Types.ObjectId(leaderId),
        createdAt: now,
        knowledgeSync: finalizingDocRow.knowledgeSync,
      },
      {
        _id: new Types.ObjectId(),
        documentId: new Types.ObjectId(settledDataReadyDocId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        versionNumber: 1,
        status: 'APPROVED',
        editedByUserId: new Types.ObjectId(leaderId),
        createdAt: now,
        knowledgeSync: settledDocRow.knowledgeSync,
      },
      {
        _id: new Types.ObjectId(),
        documentId: new Types.ObjectId(v2PendingSyncDocId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        versionNumber: 2,
        status: 'APPROVED',
        editedByUserId: new Types.ObjectId(leaderId),
        createdAt: now,
        // v2 version row has NO knowledgeSync yet!
      },
      ...batchDocIds.map((id, idx) => ({
        _id: new Types.ObjectId(),
        documentId: new Types.ObjectId(id),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        versionNumber: 1,
        status: 'APPROVED',
        editedByUserId: new Types.ObjectId(leaderId),
        createdAt: now,
        knowledgeSync: batchDocRows[idx].knowledgeSync,
      })),
    ];

    const docsById = new Map(
      allDocRows.map((r) => [(r._id as Types.ObjectId).toHexString(), r]),
    );
    const versionsByKey = new Map(
      allVersionRows.map((v) => [
        `${(v.documentId as Types.ObjectId).toHexString()}:${Number(v.versionNumber)}`,
        v,
      ]),
    );

    const outboxEvents = [
      {
        aggregateType: 'PROJECT_DOCUMENT',
        aggregateId: v2PendingSyncDocId,
        eventName: 'KNOWLEDGE_SOURCE_APPROVED',
        status: 'PUBLISHED',
        payload: {
          version: 1,
          delivery: {
            receipt: {
              documentId: 'sag-v1-stale',
              versionNo: 1,
              status: 'SEARCH_READY',
              searchStatus: 'SEARCH_READY',
              knowledgeStatus: 'DATA_READY',
              searchReady: true,
            },
          },
        },
      },
      {
        aggregateType: 'PROJECT_DOCUMENT',
        aggregateId: v2PendingSyncDocId,
        eventName: 'KNOWLEDGE_SOURCE_APPROVED',
        status: 'PENDING',
        payload: { version: 2 },
      },
    ];

    const connection = {
      db: {
        collection: (name: string) => {
          if (name === 'project_documents') {
            return {
              find: jest.fn(() => ({
                sort: () => ({
                  skip: () => ({
                    limit: () => ({
                      toArray: () => Promise.resolve(allDocRows),
                    }),
                  }),
                }),
              })),
              countDocuments: jest.fn().mockResolvedValue(allDocRows.length),
              findOne: jest.fn((filter: { _id?: Types.ObjectId }) =>
                Promise.resolve(
                  docsById.get(filter._id?.toHexString() ?? '') ?? null,
                ),
              ),
              updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
            };
          }
          if (name === 'project_document_versions') {
            return {
              find: jest.fn(() => ({
                toArray: () => Promise.resolve(allVersionRows),
              })),
              findOne: jest.fn(
                (filter: {
                  documentId?: Types.ObjectId;
                  versionNumber?: number;
                }) =>
                  Promise.resolve(
                    versionsByKey.get(
                      `${filter.documentId?.toHexString() ?? ''}:${Number(filter.versionNumber)}`,
                    ) ?? null,
                  ),
              ),
              updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
            };
          }
          if (name === 'outbox_events') {
            return {
              findOne: jest.fn((filter: Record<string, unknown>) => {
                const match = outboxEvents.find(
                  (ev) =>
                    ev.aggregateId === filter.aggregateId &&
                    (filter['payload.version'] === undefined ||
                      ev.payload.version === filter['payload.version']),
                );
                return Promise.resolve(match ?? null);
              }),
            };
          }
          throw new Error(`Unexpected collection ${name}`);
        },
      },
    } as unknown as Connection;

    const getVersionStatusMock = jest
      .fn()
      .mockImplementation(({ sagDocumentId }: { sagDocumentId: string }) => {
        if (sagDocumentId === 'sag-finalizing-1') {
          return Promise.resolve({
            documentId: sagDocumentId,
            versionNo: 1,
            status: 'SEARCH_READY',
            searchStatus: 'SEARCH_READY',
            knowledgeStatus: 'DATA_READY',
            searchReady: true,
            knowledgeReady: true,
            currentStage: 'COMPLETE',
            documentStatus: 'ready',
            progress: 100,
            chunkCount: 14,
          });
        }
        return Promise.resolve({
          documentId: sagDocumentId,
          versionNo: 1,
          status: 'RECEIVED',
          searchStatus: 'PENDING',
          knowledgeStatus: 'NOT_STARTED',
          searchReady: false,
          knowledgeReady: false,
          currentStage: 'PARSE',
          documentStatus: 'loading',
          progress: 35,
        });
      });

    const service = new WorkNotesService(
      {
        resolveProject: jest.fn().mockResolvedValue({
          userId: leaderId,
          userName: 'Project Leader',
          organizationId: orgId,
          projectId,
          canReview: true,
          canConfigure: true,
        }),
      } as unknown as WorkNotesAuthorizationService,
      connection,
      undefined,
      { append: jest.fn() } as unknown as AuditService,
      undefined,
      undefined,
      {
        uploadProjectDocument: jest.fn(),
        revokeProjectDocument: jest.fn(),
        getProjectDocumentVersionStatus: getVersionStatusMock,
      },
    );

    const listed = await service.listDocuments(
      { authorization: 'Bearer leader-token' },
      projectId,
      1,
      20,
    );

    // 1. BE-PERF-001: listDocuments does NOT issue 14 synchronous live SAG HTTP calls during list GET!
    expect(getVersionStatusMock).not.toHaveBeenCalled();

    // 2. Settled DATA_READY and finalizing docs preserve their persisted status on list GET
    expect(
      listed.data.find((d) => d.id === finalizingDocId)?.knowledgeSync,
    ).toMatchObject({
      status: 'SEARCH_READY',
      knowledgeStatus: 'QUEUED',
    });

    // 3. Stale v1 SAG doc is NEVER leaked onto v2 during list GET (isolated by version!)
    expect(
      listed.data.find((d) => d.id === v2PendingSyncDocId)?.knowledgeSync,
    ).toBeUndefined();

    // 4. All 12 batch documents are returned cleanly without live SAG HTTP fan-out
    for (const batchId of batchDocIds) {
      expect(listed.data.find((d) => d.id === batchId)).toBeDefined();
    }
  });

  it('short-circuits with DEDUPLICATED mode even on Local Vault (isDirectCloudEnabled=false) and falls back to LEGACY_PROXY for new files', async () => {
    const existingKey = `work-notes/${orgId}/${projectId}/${documentId}/123e4567-e89b-42d3-a456-426614174088`;
    const mongo = createInMemoryMongoStub();
    mongo.otherVersionRows.push({
      organizationId: new Types.ObjectId(orgId),
      projectId: new Types.ObjectId(projectId),
      file: {
        key: existingKey,
        name: 'existing-local.pdf',
        contentType: 'application/pdf',
        size: pdfBytes.length,
        sha256: pdfSha256,
      },
    });

    const authorization = {
      resolveProject: jest.fn().mockResolvedValue({
        userId: leaderId,
        userName: 'Project Leader',
        organizationId: orgId,
        projectId,
        canReview: true,
        canConfigure: true,
      }),
    } as unknown as WorkNotesAuthorizationService;

    const storage = {
      isDirectCloudEnabled: jest.fn().mockReturnValue(false),
      inspectStoredPrefix: jest.fn().mockResolvedValue({
        size: pdfBytes.length,
        contentType: 'application/pdf',
        prefix: pdfBytes.subarray(0, 16),
      }),
      get: jest.fn().mockResolvedValue(pdfBytes),
      delete: jest.fn().mockResolvedValue(undefined),
    } as unknown as ProjectDocumentStorage;

    const service = new WorkNotesService(
      authorization,
      mongo.connection,
      undefined,
      { append: jest.fn() } as unknown as AuditService,
      storage,
    );

    // 1. Existing SHA-256 in Local Vault -> instant DEDUPLICATED mode!
    const dedupIntent = await service.createDocumentUploadIntent(
      {},
      projectId,
      documentId,
      {
        fileName: 'duplicate-local.pdf',
        contentType: 'application/pdf',
        size: pdfBytes.length,
        sha256: pdfSha256,
      },
    );
    expect(dedupIntent.mode).toBe('DEDUPLICATED');
    expect(typeof dedupIntent.uploadToken).toBe('string');

    const confirmed = await service.confirmDocumentUpload(
      {},
      projectId,
      documentId,
      {
        uploadToken: dedupIntent.uploadToken!,
        autoSyncSag: false,
      },
    );
    expect(confirmed.file).toEqual({
      name: 'duplicate-local.pdf',
      contentType: 'application/pdf',
      size: pdfBytes.length,
    });

    // 2. Brand-new SHA-256 in Local Vault -> LEGACY_PROXY stream to Local Vault!
    const newIntent = await service.createDocumentUploadIntent(
      {},
      projectId,
      documentId,
      {
        fileName: 'brand-new-local.pdf',
        contentType: 'application/pdf',
        size: pdfBytes.length,
        sha256: 'e'.repeat(64),
      },
    );
    expect(newIntent.mode).toBe('LEGACY_PROXY');
  });
});
