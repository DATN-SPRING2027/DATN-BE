import {
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Job as BullMqJob } from 'bullmq';
import type { Request } from 'express';
import { Types, type Connection } from 'mongoose';
import type { AuditService } from '../infrastructure/audit/audit.service';
import type {
  KnowledgeOutboxConsumer,
  SagKnowledgeSyncTransport,
} from '../infrastructure/outbox/knowledge-outbox.consumer';
import type { OutboxService } from '../infrastructure/outbox/outbox.service';
import { KnowledgeIngestionProcessor } from '../infrastructure/queues/knowledge-ingestion.processor';
import type {
  QueueJobData,
  QueueRuntime,
} from '../infrastructure/queues/queue-runtime';
import { QUEUE_NAMES } from '../infrastructure/queues/queue.names';
import { buildKnowledgeIngestionJobId } from '../infrastructure/queues/queue.policy';
import { WorkNotesController } from '../controllers/work-notes.controller';
import type { WorkNotesAuthorizationService } from './work-notes-authorization.service';
import { WorkNotesService } from './work-notes.service';
import type { WorkNotesActor } from './work-notes.types';
import { validateWorkReportsListFilters } from './work-notes.validation';

describe('Wave 2 G04 & G07 — Capture Knowledge Availability, AuthZ, Version-Awareness, BullMQ Retry & Filters', () => {
  const orgId = '111111111111111111111111';
  const projectId = '222222222222222222222222';
  const docId = '333333333333333333333333';
  const noteId = '444444444444444444444444';
  const reportId = '555555555555555555555555';
  const peerReportId = '555555555555555555555556';
  const taskId = '666666666666666666666666';
  const leaderId = '777777777777777777777777';
  const memberId = '888888888888888888888888';
  const peerMemberId = '888888888888888888888889';
  const managerId = '999999999999999999999999';

  const makeActor = (
    overrides: Partial<WorkNotesActor> = {},
  ): WorkNotesActor => ({
    userId: leaderId,
    userName: 'Leo Leader',
    organizationId: orgId,
    projectId,
    canReview: true,
    canConfigure: true,
    isLeader: true,
    isManager: false,
    isProjectMember: true,
    joinedAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  });

  const memberActor = makeActor({
    userId: memberId,
    userName: 'Mina Member',
    canReview: false,
    canConfigure: false,
    isLeader: false,
    isManager: false,
  });

  const managerActor = makeActor({
    userId: managerId,
    userName: 'Mona Manager',
    canReview: true,
    canConfigure: true,
    isLeader: false,
    isManager: true,
  });

  function makeConnection(
    collections: Record<string, Record<string, unknown>>,
  ): Connection {
    return {
      db: {
        collection: (name: string) => {
          if (collections[name]) return collections[name];
          return {
            findOne: jest.fn().mockResolvedValue(null),
            find: jest.fn(() => ({
              sort: jest.fn(() => ({
                skip: jest.fn(() => ({
                  limit: jest.fn(() => ({
                    toArray: jest.fn().mockResolvedValue([]),
                  })),
                })),
                limit: jest.fn(() => ({
                  next: jest.fn().mockResolvedValue(null),
                  toArray: jest.fn().mockResolvedValue([]),
                })),
                toArray: jest.fn().mockResolvedValue([]),
              })),
              toArray: jest.fn().mockResolvedValue([]),
            })),
            aggregate: jest.fn(() => ({
              toArray: jest.fn().mockResolvedValue([]),
            })),
            countDocuments: jest.fn().mockResolvedValue(0),
            updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
            updateMany: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
            insertOne: jest
              .fn()
              .mockResolvedValue({ insertedId: new Types.ObjectId() }),
          };
        },
      },
      startSession: () =>
        Promise.resolve({
          withTransaction: async <T>(fn: () => Promise<T>) => fn(),
          endSession: () => Promise.resolve(undefined),
        }),
    } as unknown as Connection;
  }

  describe('G04 P0 AuthZ & Revocation Denial on knowledge-sync & knowledge-control', () => {
    it('denies ordinary MEMBER (403) on syncDocumentToSag, syncTaskNoteToSag, and syncWorkReportToSag even when APPROVED', async () => {
      const approvedDoc = {
        _id: new Types.ObjectId(docId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        status: 'APPROVED',
        currentVersionNumber: 1,
        latestApprovedVersionNumber: 1,
        createdByUserId: new Types.ObjectId(memberId),
      };
      const approvedNote = {
        _id: new Types.ObjectId(noteId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        taskId: new Types.ObjectId(taskId),
        authorUserId: new Types.ObjectId(memberId),
        type: 'TASK_NOTE',
        status: 'CONFIRMED',
        currentVersionNumber: 1,
        provenance: { review: { status: 'APPROVED' } },
      };
      const approvedReport = {
        _id: new Types.ObjectId(reportId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberId),
        reportScope: 'MEMBER',
        status: 'APPROVED',
        currentVersionNumber: 1,
        provenance: {},
      };

      const uploadSpy = jest.fn();
      const service = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(memberActor),
          resolveTask: jest.fn().mockResolvedValue(memberActor),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_documents: {
            findOne: jest.fn().mockResolvedValue(approvedDoc),
          },
          work_notes: { findOne: jest.fn().mockResolvedValue(approvedNote) },
          work_reports: {
            findOne: jest.fn().mockResolvedValue(approvedReport),
          },
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        {
          uploadProjectDocument: uploadSpy,
          revokeProjectDocument: jest.fn(),
        },
      );

      await expect(
        service.syncDocumentToSag({}, projectId, docId),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        service.syncTaskNoteToSag({}, projectId, noteId),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        service.syncWorkReportToSag({}, projectId, reportId),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(uploadSpy).not.toHaveBeenCalled();
    });

    it('denies Leader (403) from syncing an APPROVED LEADER-scope Work Report (Manager-only tier)', async () => {
      const approvedLeaderReport = {
        _id: new Types.ObjectId(reportId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(leaderId),
        reportScope: 'LEADER',
        status: 'APPROVED',
        currentVersionNumber: 1,
        provenance: {},
      };
      const service = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(makeActor()),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          work_reports: {
            findOne: jest.fn().mockResolvedValue(approvedLeaderReport),
          },
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        {
          uploadProjectDocument: jest.fn(),
          revokeProjectDocument: jest.fn(),
        },
      );

      await expect(
        service.syncWorkReportToSag({}, projectId, reportId),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('explicitly denies (409 KNOWLEDGE_SOURCE_REVOKED) sync and REPROCESS on REVOKED Document, Task Note, and Work Report', async () => {
      const revokedSync = {
        documentId: docId,
        version: 1,
        sagDocumentId: 'sag-revoked-1',
        sagVersionNo: 1,
        status: 'REVOKED',
        searchStatus: 'REVOKED',
        knowledgeStatus: 'REVOKED',
        searchReady: false,
        knowledgeReady: false,
      };
      const uploadSpy = jest.fn();
      const controlSpy = jest.fn();
      const service = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(makeActor()),
          resolveTask: jest.fn().mockResolvedValue(makeActor()),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_documents: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(docId),
              organizationId: new Types.ObjectId(orgId),
              projectId: new Types.ObjectId(projectId),
              status: 'APPROVED',
              currentVersionNumber: 1,
              latestApprovedVersionNumber: 1,
              createdByUserId: new Types.ObjectId(leaderId),
              knowledgeSync: revokedSync,
            }),
          },
          project_document_versions: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(),
              documentId: new Types.ObjectId(docId),
              versionNumber: 1,
              status: 'APPROVED',
              title: 'Revoked Doc',
              content: 'Revoked content',
              knowledgeSync: revokedSync,
            }),
          },
          work_notes: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(noteId),
              organizationId: new Types.ObjectId(orgId),
              projectId: new Types.ObjectId(projectId),
              taskId: new Types.ObjectId(taskId),
              authorUserId: new Types.ObjectId(memberId),
              type: 'TASK_NOTE',
              status: 'CONFIRMED',
              currentVersionNumber: 1,
              provenance: {
                review: { status: 'APPROVED' },
                knowledgeSync: { ...revokedSync, documentId: noteId },
              },
            }),
          },
          work_reports: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(reportId),
              organizationId: new Types.ObjectId(orgId),
              projectId: new Types.ObjectId(projectId),
              memberUserId: new Types.ObjectId(memberId),
              reportScope: 'MEMBER',
              status: 'APPROVED',
              currentVersionNumber: 1,
              provenance: {
                knowledgeSync: { ...revokedSync, documentId: reportId },
              },
            }),
          },
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        {
          uploadProjectDocument: uploadSpy,
          revokeProjectDocument: jest.fn(),
          controlProjectDocument: controlSpy,
        },
      );

      for (const call of [
        () => service.syncDocumentToSag({}, projectId, docId),
        () => service.syncTaskNoteToSag({}, projectId, noteId),
        () => service.syncWorkReportToSag({}, projectId, reportId),
        () =>
          service.controlDocumentKnowledge({}, projectId, docId, 'REPROCESS'),
        () => service.controlDocumentKnowledge({}, projectId, docId, 'RESUME'),
        () =>
          service.controlTaskNoteKnowledge({}, projectId, noteId, 'REPROCESS'),
        () =>
          service.controlWorkReportKnowledge(
            {},
            projectId,
            reportId,
            'REPROCESS',
          ),
      ]) {
        await expect(call()).rejects.toMatchObject({
          status: 409,
          response: { code: 'KNOWLEDGE_SOURCE_REVOKED' },
        });
      }
      expect(uploadSpy).not.toHaveBeenCalled();
      expect(controlSpy).not.toHaveBeenCalled();
    });

    it('blocks MEMBER author (403) from revoking live approved v1 while editing v2 DRAFT', async () => {
      const revokeSpy = jest.fn();
      const docWithApprovedV1AndDraftV2 = {
        _id: new Types.ObjectId(docId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        status: 'DRAFT',
        currentVersionNumber: 2,
        latestApprovedVersionNumber: 1,
        createdByUserId: new Types.ObjectId(memberId),
        title: 'Runbook v2 Draft',
        documentType: 'ARCHITECTURE',
        createdAt: new Date('2026-12-01T00:00:00Z'),
        updatedAt: new Date('2026-12-02T00:00:00Z'),
      };
      const service = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(memberActor),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_documents: {
            findOne: jest.fn().mockResolvedValue(docWithApprovedV1AndDraftV2),
          },
          project_document_versions: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(),
              documentId: new Types.ObjectId(docId),
              versionNumber: 1,
              status: 'APPROVED',
              knowledgeSync: {
                documentId: docId,
                version: 1,
                sagDocumentId: 'sag-v1',
                sagVersionNo: 1,
                status: 'SEARCH_READY',
                searchStatus: 'SEARCH_READY',
                searchReady: true,
                progress: 100,
              },
            }),
          },
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        {
          uploadProjectDocument: jest.fn(),
          revokeProjectDocument: revokeSpy,
        },
      );

      await expect(
        service.controlDocumentKnowledge({}, projectId, docId, 'REVOKE'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(revokeSpy).not.toHaveBeenCalled();
    });
  });

  describe('G04 Authorized Retry, Idempotency, Sanitized Errors & Version-Awareness', () => {
    it('allows authorized reviewer retry on FAILED approved doc, records audit event, settles outbox, and keeps duplicate retries idempotent', async () => {
      const failedSyncedAt = '2026-12-08T09:00:00.000Z';
      const failedSync = {
        documentId: docId,
        version: 1,
        status: 'FAILED',
        searchStatus: 'FAILED',
        knowledgeStatus: 'FAILED',
        searchReady: false,
        knowledgeReady: false,
        progress: 0,
        syncedAt: failedSyncedAt,
        error: {
          code: 'SAG_UNAVAILABLE',
          message: 'Knowledge processing service is temporarily unavailable.',
        },
      };
      const uploadCalls: Array<{ idempotencyKey: string }> = [];
      const auditAppend = jest.fn().mockResolvedValue(undefined);
      const outboxUpdateMany = jest
        .fn()
        .mockResolvedValue({ modifiedCount: 1 });

      const service = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(managerActor),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_documents: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(docId),
              organizationId: new Types.ObjectId(orgId),
              projectId: new Types.ObjectId(projectId),
              status: 'APPROVED',
              documentType: 'ARCHITECTURE',
              title: 'Gateway Design',
              currentVersionNumber: 1,
              latestApprovedVersionNumber: 1,
              createdByUserId: new Types.ObjectId(memberId),
              knowledgeSync: failedSync,
            }),
            updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
          },
          project_document_versions: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(),
              documentId: new Types.ObjectId(docId),
              versionNumber: 1,
              status: 'APPROVED',
              title: 'Gateway Design',
              content: '# Gateway Design\nDeterministic retry content.',
              knowledgeSync: failedSync,
            }),
            updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
          },
          outbox_events: {
            updateMany: outboxUpdateMany,
          },
        }),
        undefined,
        { append: auditAppend } as unknown as AuditService,
        undefined,
        undefined,
        {
          uploadProjectDocument: jest.fn((input) => {
            uploadCalls.push({ idempotencyKey: input.idempotencyKey });
            return Promise.resolve({
              documentId: 'sag-doc-retry-1',
              versionId: 'sag-ver-retry-1',
              versionNo: 1,
              status: 'SEARCH_READY',
              searchStatus: 'SEARCH_READY',
              knowledgeStatus: 'DATA_READY',
              searchReady: true,
              isDuplicate: uploadCalls.length > 1,
            });
          }),
          revokeProjectDocument: jest.fn(),
        },
      );

      const first = await service.syncDocumentToSag({}, projectId, docId);
      const second = await service.syncDocumentToSag({}, projectId, docId);

      expect(first.knowledgeAvailability).toMatchObject({
        reviewVerdict: 'APPROVED',
        indexState: 'INDEXED',
        activeIndexedVersion: 1,
        pendingVersion: null,
        sanitizedErrorCode: null,
      });
      // Duplicate retries against the same failed state MUST produce identical deterministic idempotencyKey!
      expect(uploadCalls).toHaveLength(2);
      expect(uploadCalls[0].idempotencyKey).toBe(uploadCalls[1].idempotencyKey);
      expect(uploadCalls[0].idempotencyKey).toContain(':retry:');
      expect(outboxUpdateMany).toHaveBeenCalled();
      expect(auditAppend).toHaveBeenCalledTimes(2);
      const auditPayload = (
        auditAppend.mock.calls[0] as [
          { action?: string; metadata?: Record<string, unknown> },
          unknown,
        ]
      )[0];
      expect(auditPayload.action).toBe('DOCUMENT_KNOWLEDGE_SYNCED');
      expect(auditPayload.metadata).toMatchObject({
        isRetry: true,
        action: 'RETRY',
      });
      expect(second.isDuplicate).toBe(true);
    });

    it('sanitizes raw pendingOutbox.lastError and raw SAG live.error so stack traces/secrets never leak', async () => {
      const updateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
      const secretUrl =
        'SAG_UPLOAD_FAILED_503: ECONNREFUSED http://internal-sag:8000 Bearer secret-token-xyz';
      const service = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(memberActor),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_documents: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(docId),
              organizationId: new Types.ObjectId(orgId),
              projectId: new Types.ObjectId(projectId),
              status: 'APPROVED',
              currentVersionNumber: 1,
              latestApprovedVersionNumber: 1,
              createdByUserId: new Types.ObjectId(memberId),
              knowledgeSync: {
                documentId: docId,
                version: 1,
                status: 'QUEUED_OUTBOX',
                searchStatus: 'PENDING',
                knowledgeStatus: 'NOT_STARTED',
                searchReady: false,
                knowledgeReady: false,
                progress: 5,
              },
            }),
            updateOne,
          },
          project_document_versions: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(),
              documentId: new Types.ObjectId(docId),
              versionNumber: 1,
              status: 'APPROVED',
              knowledgeSync: {
                documentId: docId,
                version: 1,
                status: 'QUEUED_OUTBOX',
                searchStatus: 'PENDING',
                knowledgeStatus: 'NOT_STARTED',
                searchReady: false,
                knowledgeReady: false,
                progress: 5,
              },
            }),
            updateOne,
          },
          outbox_events: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(),
              status: 'FAILED',
              lastError: secretUrl,
              updatedAt: new Date('2026-12-08T10:00:00Z'),
              payload: { version: 1, delivery: { attemptCount: 5 } },
            }),
          },
        }),
      );

      const status = await service.getDocumentKnowledgeStatus(
        {},
        projectId,
        docId,
      );
      expect(updateOne).not.toHaveBeenCalled();
      expect(status.error).toEqual({
        code: 'SAG_UNAVAILABLE',
        message: 'Knowledge processing service is temporarily unavailable.',
      });
      expect(JSON.stringify(status)).not.toContain('secret-token-xyz');
      expect(JSON.stringify(status)).not.toContain('internal-sag');
      expect(status.knowledgeAvailability).toMatchObject({
        indexState: 'FAILED',
        sanitizedErrorCode: 'SAG_UNAVAILABLE',
        attemptCount: 5,
        outboxStatus: 'FAILED',
        canRetry: false, // MEMBER cannot retry!
      });
    });

    it('accurately separates v1 Indexed from v2 Draft on getDocumentKnowledgeStatus and readDocument without erasing v1 or marking v2 indexed', async () => {
      const v1Sync = {
        documentId: docId,
        version: 1,
        sagDocumentId: 'sag-v1',
        sagVersionNo: 1,
        status: 'SEARCH_READY',
        searchStatus: 'SEARCH_READY',
        knowledgeStatus: 'DATA_READY',
        searchReady: true,
        knowledgeReady: true,
        progress: 100,
        syncedAt: '2026-12-08T08:00:00.000Z',
      };
      const docRow = {
        _id: new Types.ObjectId(docId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        title: 'API Contract v2 Draft',
        documentType: 'API_SPECIFICATION',
        status: 'DRAFT',
        currentVersionNumber: 2,
        latestApprovedVersionNumber: 1,
        createdByUserId: new Types.ObjectId(memberId),
        createdAt: new Date('2026-12-01T00:00:00Z'),
        updatedAt: new Date('2026-12-08T09:00:00Z'),
        knowledgeSync: v1Sync,
      };
      const v1Row = {
        _id: new Types.ObjectId(),
        documentId: new Types.ObjectId(docId),
        versionNumber: 1,
        title: 'API Contract v1',
        documentType: 'API_SPECIFICATION',
        content: 'v1 approved content',
        status: 'APPROVED',
        editedByUserId: new Types.ObjectId(memberId),
        reviewHistory: [],
        createdAt: new Date('2026-12-01T00:00:00Z'),
        knowledgeSync: v1Sync,
      };
      const v2Row = {
        _id: new Types.ObjectId(),
        documentId: new Types.ObjectId(docId),
        versionNumber: 2,
        title: 'API Contract v2 Draft',
        documentType: 'API_SPECIFICATION',
        content: 'v2 draft content',
        status: 'DRAFT',
        editedByUserId: new Types.ObjectId(memberId),
        reviewHistory: [],
        createdAt: new Date('2026-12-08T09:00:00Z'),
      };

      const service = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(memberActor),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_documents: {
            findOne: jest.fn().mockResolvedValue(docRow),
          },
          project_document_versions: {
            findOne: jest.fn((filter: Record<string, unknown>) =>
              Promise.resolve(filter.versionNumber === 1 ? v1Row : v2Row),
            ),
            find: jest.fn(() => ({
              sort: jest.fn(() => ({
                toArray: jest.fn().mockResolvedValue([v1Row, v2Row]),
              })),
              toArray: jest.fn().mockResolvedValue([v1Row, v2Row]),
            })),
          },
        }),
      );

      const status = await service.getDocumentKnowledgeStatus(
        {},
        projectId,
        docId,
      );
      expect(status.version).toBe(2);
      expect(status.status).toBe('NOT_SYNCED');
      expect(status.searchReady).toBe(false);
      expect(status.approvedVersion).toBe(1);
      expect(status.activeApprovedKnowledgeSync).toMatchObject({
        version: 1,
        status: 'SEARCH_READY',
        searchReady: true,
      });
      expect(status.knowledgeAvailability).toMatchObject({
        reviewVerdict: 'DRAFT',
        indexState: 'INDEXED',
        currentVersion: 2,
        approvedVersion: 1,
        activeIndexedVersion: 1,
        pendingVersion: 2,
        canRetry: false,
        canRevoke: false, // MEMBER cannot revoke live v1!
      });

      const docDetail = await service.getDocument({}, projectId, docId);
      expect(docDetail.approvedVersion).toBe(1);
      expect(docDetail.permissions.canControlKnowledge).toBe(false);
      expect(docDetail.activeApprovedKnowledgeSync).toMatchObject({
        version: 1,
        searchReady: true,
      });
      expect(docDetail.knowledgeAvailability).toMatchObject({
        currentVersion: 2,
        approvedVersion: 1,
        activeIndexedVersion: 1,
        pendingVersion: 2,
      });
    });

    it('preserves stored REVOKED state in listAiChatProjectSources even when SAG /readiness returns NOT_FOUND', async () => {
      const revokedDocObjId = new Types.ObjectId(docId);
      const getProjectDocumentReadinessBatch = jest.fn().mockResolvedValue({
        items: [
          {
            documentId: 'sag-doc-revoked',
            versionNo: 1,
            found: false,
            status: 'NOT_FOUND',
            searchStatus: 'NOT_FOUND',
            searchReady: false,
            chunkCount: 0,
          },
        ],
        verifiedAt: new Date().toISOString(),
      });
      const revokedDocRow = {
        _id: revokedDocObjId,
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        title: 'Manually Revoked Spec',
        documentType: 'ARCHITECTURE',
        status: 'APPROVED',
        currentVersionNumber: 1,
        latestApprovedVersionNumber: 1,
        knowledgeSync: {
          version: 1,
          sagDocumentId: 'sag-doc-revoked',
          sagVersionNo: 1,
          status: 'REVOKED',
          searchStatus: 'REVOKED',
          searchReady: false,
        },
        updatedAt: new Date('2026-12-08T00:00:00Z'),
      };
      const service = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(makeActor()),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_documents: {
            find: jest.fn(() => ({
              sort: jest.fn(() => ({
                skip: jest.fn(() => ({
                  limit: jest.fn(() => ({
                    toArray: jest.fn().mockResolvedValue([revokedDocRow]),
                  })),
                })),
              })),
              toArray: jest.fn().mockResolvedValue([revokedDocRow]),
            })),
            countDocuments: jest.fn().mockResolvedValue(1),
          },
          project_document_versions: {
            find: jest.fn(() => ({
              project: jest.fn(() => ({
                toArray: jest.fn().mockResolvedValue([
                  {
                    documentId: revokedDocObjId,
                    versionNumber: 1,
                    knowledgeSync: revokedDocRow.knowledgeSync,
                  },
                ]),
              })),
            })),
          },
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        {
          getProjectDocumentReadinessBatch,
        } as unknown as SagKnowledgeSyncTransport,
      );

      const sources = await service.listAiChatProjectSources(
        {},
        projectId,
        1,
        20,
      );
      expect(sources.data[0]?.readinessStatus).toBe('REVOKED');
      expect(getProjectDocumentReadinessBatch).not.toHaveBeenCalled();
    });

    it('marks knowledgeSync as REVOKED inside archiveDocument transaction and dispatches real revokedVersion', async () => {
      const docUpdateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
      const verUpdateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
      const outboxAppend = jest.fn().mockResolvedValue(undefined);
      const queueAdd = jest.fn().mockResolvedValue({ id: 'job-revoke' });
      const archivedDoc = {
        _id: new Types.ObjectId(docId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        title: 'Old Policy',
        documentType: 'REQUIREMENT',
        status: 'APPROVED',
        currentVersionNumber: 2,
        latestApprovedVersionNumber: 2,
        createdByUserId: new Types.ObjectId(leaderId),
        createdAt: new Date('2026-12-01T00:00:00Z'),
        updatedAt: new Date('2026-12-08T00:00:00Z'),
      };
      const v2Doc = {
        _id: new Types.ObjectId(),
        documentId: new Types.ObjectId(docId),
        versionNumber: 2,
        title: 'Old Policy',
        documentType: 'REQUIREMENT',
        content: 'Policy text',
        status: 'APPROVED',
        editedByUserId: new Types.ObjectId(leaderId),
        reviewHistory: [],
        createdAt: new Date('2026-12-01T00:00:00Z'),
      };

      const service = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(makeActor()),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_documents: {
            findOne: jest.fn().mockResolvedValue(archivedDoc),
            updateOne: docUpdateOne,
          },
          project_document_versions: {
            find: jest.fn(() => ({
              sort: jest.fn(() => ({
                limit: jest.fn(() => ({
                  next: jest.fn().mockResolvedValue(v2Doc),
                })),
                toArray: jest.fn().mockResolvedValue([v2Doc]),
              })),
              toArray: jest.fn().mockResolvedValue([v2Doc]),
            })),
            updateOne: verUpdateOne,
          },
        }),
        { append: outboxAppend } as unknown as OutboxService,
        {
          append: jest.fn().mockResolvedValue(undefined),
        } as unknown as AuditService,
        undefined,
        undefined,
        undefined,
        { add: queueAdd },
      );

      await service.archiveDocument({}, projectId, docId);
      const docSet = (
        docUpdateOne.mock.calls[0] as [
          unknown,
          {
            $set?: { status?: string; knowledgeSync?: Record<string, unknown> };
          },
        ]
      )[1].$set;
      expect(docSet?.status).toBe('ARCHIVED');
      expect(docSet?.knowledgeSync).toMatchObject({
        status: 'REVOKED',
        searchStatus: 'REVOKED',
        searchReady: false,
        version: 2,
      });
      const verFilter = (
        verUpdateOne.mock.calls[0] as [
          { versionNumber?: number },
          { $set?: { knowledgeSync?: Record<string, unknown> } },
        ]
      )[0];
      const verSet = (
        verUpdateOne.mock.calls[0] as [
          unknown,
          { $set?: { knowledgeSync?: Record<string, unknown> } },
        ]
      )[1].$set;
      expect(verFilter.versionNumber).toBe(2);
      expect(verSet?.knowledgeSync).toMatchObject({ status: 'REVOKED' });
      const queueCall = queueAdd.mock.calls[0] as [
        string,
        string,
        unknown,
        { jobId?: string },
      ];
      expect(queueCall[0]).toBe(QUEUE_NAMES.ingestion);
      expect(queueCall[1]).toBe('knowledge-outbox-sync');
      expect(queueCall[3].jobId).toBe(
        `knowledge-${docId}-KNOWLEDGE_SOURCE_REVOKED-v2`,
      );
      expect(queueCall[3].jobId).not.toContain(':');
    });
  });

  describe('G04 Outbox/BullMQ Delayed Retry Scheduling', () => {
    it('enqueues a delayed BullMQ follow-up job matching nextAttemptAt with outboxId & attempt-scoped jobId when outbox returns RETRY', async () => {
      const nextAttemptAt = new Date(Date.now() + 18_000);
      const outboxId = '700000000000000000000099';
      const consumer = {
        processDocumentEvents: jest.fn().mockResolvedValue(['RETRY']),
        getPendingRetrySchedule: jest.fn().mockResolvedValue({
          outboxId,
          nextAttemptAt,
          attemptCount: 2,
          eventName: 'KNOWLEDGE_SOURCE_APPROVED',
          version: 3,
        }),
      } as unknown as KnowledgeOutboxConsumer;
      const queueAdd = jest.fn<
        Promise<{ id: string }>,
        [
          string,
          string,
          QueueJobData,
          { jobId?: string; delay?: number; attempts?: number },
        ]
      >(() => Promise.resolve({ id: 'delayed-retry-job' }));
      const queueRuntime = { add: queueAdd } as unknown as QueueRuntime;

      const processor = new KnowledgeIngestionProcessor(consumer, queueRuntime);
      const result = await processor.process({
        id: `knowledge-${docId}-KNOWLEDGE_SOURCE_APPROVED-v3`,
        data: {
          event: 'KNOWLEDGE_SOURCE_APPROVED',
          payload: { projectId, documentId: docId, version: 3 },
          requestId: 'req-123',
        },
      } as unknown as BullMqJob<QueueJobData>);

      expect(result).toEqual({ documentId: docId, outcomes: ['RETRY'] });
      expect(queueAdd).toHaveBeenCalledTimes(1);
      const [queueName, jobName, jobData, jobOpts] = queueAdd.mock.calls[0];
      expect(queueName).toBe(QUEUE_NAMES.ingestion);
      expect(jobName).toBe('knowledge-outbox-sync');
      expect(jobData.event).toBe('KNOWLEDGE_SOURCE_APPROVED');
      expect(jobData.requestId).toBe('req-123');
      expect(jobData.payload).toMatchObject({
        documentId: docId,
        version: 3,
        retryAttempt: 2,
      });
      expect(jobOpts.jobId).toBe(
        `knowledge-${docId}-KNOWLEDGE_SOURCE_APPROVED-v3-${outboxId}-retry-2`,
      );
      expect(jobOpts.jobId).not.toContain(':');
      expect(jobOpts.delay).toBeGreaterThanOrEqual(17_000);
      expect(jobOpts.attempts).toBe(1);
    });

    it('generates custom BullMQ jobIds accepted by the real installed bullmq Job validator (zero colons)', () => {
      const mockQueue = {
        opts: {},
        prefix: 'bull',
        name: QUEUE_NAMES.ingestion,
        keys: {
          wait: `bull:${QUEUE_NAMES.ingestion}:wait`,
          delayed: `bull:${QUEUE_NAMES.ingestion}:delayed`,
          active: `bull:${QUEUE_NAMES.ingestion}:active`,
        },
        toKey: (key: string) => `bull:${QUEUE_NAMES.ingestion}:${key}`,
      };
      const outboxId = '700000000000000000000099';
      const validIds = [
        buildKnowledgeIngestionJobId({
          documentId: docId,
          event: 'KNOWLEDGE_SOURCE_APPROVED',
          version: 1,
        }),
        buildKnowledgeIngestionJobId({
          documentId: docId,
          event: 'KNOWLEDGE_SOURCE_REVOKED',
          version: 2,
          outboxId,
        }),
        buildKnowledgeIngestionJobId({
          documentId: docId,
          event: 'KNOWLEDGE_SOURCE_APPROVED',
          version: 3,
          outboxId,
          retryAttempt: 2,
        }),
        buildKnowledgeIngestionJobId({
          documentId: reportId,
          event: 'KNOWLEDGE_SOURCE_REPLACED',
          version: 4,
          extraSegment: 'report-123',
        }),
      ];

      for (const jobId of validIds) {
        expect(jobId).not.toContain(':');
        const job = new BullMqJob(
          mockQueue as never,
          'knowledge-outbox-sync',
          { event: 'KNOWLEDGE_SOURCE_APPROVED' },
          { jobId },
        );
        expect(() =>
          (
            job as unknown as {
              validateOptions: (jobData: unknown) => void;
            }
          ).validateOptions(job.asJSON()),
        ).not.toThrow();
      }

      // Contrast check: confirm the real bullmq validator rejects the legacy colon-delimited retry jobId.
      const legacyRetryJob = new BullMqJob(
        mockQueue as never,
        'knowledge-outbox-sync',
        { event: 'KNOWLEDGE_SOURCE_APPROVED' },
        {
          jobId: `knowledge:${docId}:KNOWLEDGE_SOURCE_APPROVED:v3:${outboxId}:retry:2`,
        },
      );
      expect(() =>
        (
          legacyRetryJob as unknown as {
            validateOptions: (jobData: unknown) => void;
          }
        ).validateOptions(legacyRetryJob.asJSON()),
      ).toThrow('Custom Id cannot contain :');
    });

    it('attaches outbox failure telemetry on listTaskNotes & listProjectTaskNotes so FAILED approved notes show canRetry for reviewers', async () => {
      const queuedApprovedNote = {
        _id: new Types.ObjectId(noteId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        taskId: new Types.ObjectId(taskId),
        authorUserId: new Types.ObjectId(memberId),
        authorName: 'Mina Member',
        type: 'TASK_NOTE',
        status: 'CONFIRMED',
        title: 'Retryable Task Note',
        whatDone: 'Fixed worker race',
        howSolved: 'Scoped jobId',
        whyThisWay: 'Prevent drops',
        currentVersionNumber: 1,
        provenance: {
          review: { status: 'APPROVED', reviewedBy: leaderId },
          knowledgeSync: {
            documentId: noteId,
            version: 1,
            status: 'QUEUED_OUTBOX',
            searchStatus: 'PENDING',
            searchReady: false,
            progress: 5,
          },
        },
        createdAt: new Date('2026-12-08T08:00:00Z'),
        updatedAt: new Date('2026-12-08T08:05:00Z'),
      };
      const service = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(makeActor()),
          resolveTask: jest.fn().mockResolvedValue(makeActor()),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          work_notes: {
            find: jest.fn(() => ({
              sort: jest.fn(() => ({
                skip: jest.fn(() => ({
                  limit: jest.fn(() => ({
                    toArray: jest.fn().mockResolvedValue([queuedApprovedNote]),
                  })),
                })),
              })),
            })),
            countDocuments: jest.fn().mockResolvedValue(1),
          },
          outbox_events: {
            find: jest.fn(() => ({
              toArray: jest.fn().mockResolvedValue([
                {
                  _id: new Types.ObjectId(),
                  aggregateType: 'WORK_NOTE',
                  aggregateId: noteId,
                  eventName: 'KNOWLEDGE_SOURCE_APPROVED',
                  status: 'FAILED',
                  lastError: 'SAG_UPLOAD_FAILED_503: down',
                  updatedAt: new Date('2026-12-08T08:10:00Z'),
                  payload: { version: 1, delivery: { attemptCount: 5 } },
                },
              ]),
            })),
          },
        }),
      );

      const byTask = await service.listTaskNotes({}, projectId, taskId, 1, 20);
      expect(byTask.data[0]?.knowledgeAvailability).toMatchObject({
        indexState: 'FAILED',
        outboxStatus: 'FAILED',
        attemptCount: 5,
        sanitizedErrorCode: 'SAG_UNAVAILABLE',
        canRetry: true,
      });

      const byProjectTask = await service.listProjectTaskNotes(
        {},
        projectId,
        1,
        20,
        { taskId },
      );
      expect(byProjectTask.data[0]?.knowledgeAvailability).toMatchObject({
        indexState: 'FAILED',
        outboxStatus: 'FAILED',
        sanitizedErrorCode: 'SAG_UNAVAILABLE',
        canRetry: true,
      });
    });
  });

  describe('G07 Work Reports documentId/taskId Filters & ACL + Continuum Source Resolver', () => {
    it('validates documentId and taskId query params strictly and forwards them from WorkNotesController', () => {
      expect(
        validateWorkReportsListFilters({
          documentId: docId.toUpperCase(),
          taskId: taskId.toUpperCase(),
        }),
      ).toEqual({
        documentId: docId,
        taskId,
      });

      expect(() =>
        validateWorkReportsListFilters({ documentId: 'not-an-object-id' }),
      ).toThrow(UnprocessableEntityException);
      expect(() =>
        validateWorkReportsListFilters({ taskId: '../bad' }),
      ).toThrow(UnprocessableEntityException);

      const listWorkReports = jest.fn().mockResolvedValue({ data: [] });
      const controller = new WorkNotesController({
        listWorkReports,
      } as unknown as WorkNotesService);
      const req = { headers: {} } as unknown as Request;
      void controller.listWorkReports(req, projectId, {
        documentId: docId,
        taskId,
      });
      expect(listWorkReports).toHaveBeenCalledWith(
        expect.anything(),
        projectId,
        1,
        20,
        undefined,
        'MEMBER',
        { documentId: docId, taskId },
      );
    });

    it('enforces canViewWorkReportRow ACL and filters by documentIds & verifiedTaskIds on listWorkReports', async () => {
      const ownReport = {
        _id: new Types.ObjectId(reportId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberId),
        reportScope: 'MEMBER',
        frequency: 'WEEKLY',
        periodStart: new Date('2026-12-07T00:00:00Z'),
        periodEnd: new Date('2026-12-14T00:00:00Z'),
        dueAt: new Date('2026-12-14T00:00:00Z'),
        status: 'APPROVED',
        accomplishments: 'Done',
        approach: 'Clean',
        reason: 'Safe',
        documentIds: [docId],
        provenance: {
          aiVerification: { verifiedTaskIds: [taskId] },
        },
        reviewHistory: [],
        createdAt: new Date('2026-12-07T00:00:00Z'),
        updatedAt: new Date('2026-12-08T00:00:00Z'),
      };
      const peerReport = {
        ...ownReport,
        _id: new Types.ObjectId(peerReportId),
        memberUserId: new Types.ObjectId(peerMemberId),
      };

      const findSpy = jest.fn(() => ({
        sort: jest.fn(() => ({
          skip: jest.fn(() => ({
            limit: jest.fn(() => ({
              // Even if storage returns a peer row, defensive ACL filter must drop it!
              toArray: jest.fn().mockResolvedValue([ownReport, peerReport]),
            })),
          })),
        })),
        toArray: jest.fn().mockResolvedValue([ownReport]),
      }));

      const service = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(memberActor),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          work_report_settings: {
            find: jest.fn(() => ({
              sort: jest.fn(() => ({
                toArray: jest.fn().mockResolvedValue([
                  {
                    frequency: 'WEEKLY',
                    effectiveAt: new Date('2026-10-01T00:00:00Z'),
                    updatedByUserId: new Types.ObjectId(leaderId),
                  },
                ]),
              })),
            })),
          },
          work_reports: {
            find: findSpy,
            countDocuments: jest.fn().mockResolvedValue(1),
            aggregate: jest.fn(() => ({
              toArray: jest
                .fn()
                .mockResolvedValue([{ _id: 'APPROVED', count: 1 }]),
            })),
          },
        }),
      );

      const page = await service.listWorkReports(
        {},
        projectId,
        1,
        20,
        undefined,
        'MEMBER',
        { documentId: docId, taskId },
      );

      // Verify Mongo query intersected baseVisibilityFilter (memberUserId === memberActor) + documentIds + verifiedTaskIds
      const firstFilter = (
        findSpy.mock.calls[0] as unknown[] | undefined
      )?.[0] as { $and?: unknown[] } | undefined;
      expect(JSON.stringify(firstFilter)).toContain(memberId);
      expect(JSON.stringify(firstFilter)).toContain('documentIds');
      expect(JSON.stringify(firstFilter)).toContain(
        'provenance.aiVerification.verifiedTaskIds',
      );
      // Defensive ACL drop ensures ONLY memberActor's own report is returned, and permissions.canControlKnowledge is false!
      expect(page.data).toHaveLength(1);
      expect(page.data[0].id).toBe(reportId);
      expect(page.data[0].permissions.canControlKnowledge).toBe(false);
      expect(page.data[0].knowledgeAvailability).toBeDefined();
    });

    it('resolves continuumSource strictly within (orgId, projectId) + live viewer ACL and hides unauthorized peer reports', async () => {
      const service = new WorkNotesService(
        {} as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_document_versions: {
            findOne: jest.fn((filter: Record<string, unknown>) => {
              if (filter['knowledgeSync.sagDocumentId'] === 'sag-doc-ok') {
                return Promise.resolve({
                  documentId: new Types.ObjectId(docId),
                  versionNumber: 2,
                  title: 'Architecture Spec v2',
                  knowledgeSync: {
                    sagDocumentId: 'sag-doc-ok',
                    status: 'SEARCH_READY',
                  },
                });
              }
              return Promise.resolve(null);
            }),
          },
          project_documents: {
            findOne: jest.fn((filter: Record<string, unknown>) => {
              if (String(filter._id) === docId) {
                return Promise.resolve({
                  _id: new Types.ObjectId(docId),
                  title: 'Architecture Spec',
                  status: 'APPROVED',
                });
              }
              return Promise.resolve(null);
            }),
          },
          work_notes: {
            findOne: jest.fn((filter: Record<string, unknown>) => {
              if (
                filter['provenance.knowledgeSync.sagDocumentId'] ===
                'sag-note-1'
              ) {
                return Promise.resolve({
                  _id: new Types.ObjectId(noteId),
                  taskId: new Types.ObjectId(taskId),
                  title: 'Redis Cache Note',
                  status: 'CONFIRMED',
                  currentVersionNumber: 1,
                  provenance: {
                    review: { status: 'APPROVED' },
                    knowledgeSync: {
                      sagDocumentId: 'sag-note-1',
                      status: 'SEARCH_READY',
                    },
                  },
                });
              }
              return Promise.resolve(null);
            }),
          },
          work_reports: {
            findOne: jest.fn((filter: Record<string, unknown>) => {
              if (
                filter['provenance.knowledgeSync.sagDocumentId'] ===
                'sag-report-peer'
              ) {
                return Promise.resolve({
                  _id: new Types.ObjectId(peerReportId),
                  memberUserId: new Types.ObjectId(peerMemberId),
                  reportScope: 'MEMBER',
                  title: 'Peer Secret Report',
                  status: 'APPROVED',
                  currentVersionNumber: 1,
                  provenance: {
                    knowledgeSync: {
                      sagDocumentId: 'sag-report-peer',
                      status: 'SEARCH_READY',
                    },
                  },
                });
              }
              return Promise.resolve(null);
            }),
          },
        }),
      );

      const resolvedDoc = await service.resolveContinuumSourceBySagDocumentId({
        organizationId: orgId,
        projectId,
        sagDocumentId: 'sag-doc-ok',
        viewer: {
          userId: memberId,
          isLeader: false,
          isManager: false,
          isProjectMember: true,
        },
      });
      expect(resolvedDoc).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'PROJECT_DOCUMENT',
          id: docId,
          version: 2,
          title: 'Architecture Spec v2',
          status: 'APPROVED',
          isRevoked: false,
        },
      });

      const resolvedNote = await service.resolveContinuumSourceBySagDocumentId({
        organizationId: orgId,
        projectId,
        sagDocumentId: 'sag-note-1',
        viewer: {
          userId: memberId,
          isLeader: false,
          isManager: false,
          isProjectMember: true,
        },
      });
      expect(resolvedNote).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'WORK_NOTE',
          id: noteId,
          version: 1,
          title: 'Redis Cache Note',
          taskId,
          status: 'APPROVED',
          isRevoked: false,
        },
      });

      // Regular MEMBER cannot see another member's Work Report -> explicit DENIED outcome!
      const blockedPeerReport =
        await service.resolveContinuumSourceBySagDocumentId({
          organizationId: orgId,
          projectId,
          sagDocumentId: 'sag-report-peer',
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(blockedPeerReport).toEqual({ outcome: 'DENIED' });

      // Unknown external SAG document -> explicit NOT_CONTINUUM_SOURCE outcome (distinct from DENIED!)
      const externalSource =
        await service.resolveContinuumSourceBySagDocumentId({
          organizationId: orgId,
          projectId,
          sagDocumentId: 'sag-external-unmapped-doc',
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(externalSource).toEqual({ outcome: 'NOT_CONTINUUM_SOURCE' });

      // Leader CAN see Member's Work Report!
      const leaderVisibleReport =
        await service.resolveContinuumSourceBySagDocumentId({
          organizationId: orgId,
          projectId,
          sagDocumentId: 'sag-report-peer',
          viewer: {
            userId: leaderId,
            isLeader: true,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(leaderVisibleReport).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'WORK_REPORT',
          id: peerReportId,
          version: 1,
          title: 'Peer Secret Report',
          status: 'APPROVED',
          isRevoked: false,
        },
      });
    });

    it('Round 2 P1 #1: resolveContinuumSourcesBySagDocumentIds resolves a batch in bounded $in queries without N+1 and enforces Work Report ACL', async () => {
      const docVerFind = jest.fn(() => ({
        toArray: jest.fn().mockResolvedValue([
          {
            documentId: new Types.ObjectId(docId),
            versionNumber: 2,
            status: 'APPROVED',
            title: 'Architecture Spec v2',
            knowledgeSync: {
              sagDocumentId: 'sag-doc-ok',
              sagVersionNo: 2,
              status: 'SEARCH_READY',
            },
          },
        ]),
      }));
      const docFind = jest.fn(() => ({
        toArray: jest.fn().mockResolvedValue([
          {
            _id: new Types.ObjectId(docId),
            title: 'Architecture Spec',
            status: 'APPROVED',
          },
        ]),
      }));
      const noteFind = jest.fn(() => ({
        toArray: jest.fn().mockResolvedValue([
          {
            _id: new Types.ObjectId(noteId),
            organizationId: new Types.ObjectId(orgId),
            projectId: new Types.ObjectId(projectId),
            taskId: new Types.ObjectId(taskId),
            title: 'Edited Pending Note',
            status: 'CONFIRMED',
            currentVersionNumber: 2,
            provenance: {
              review: { status: 'PENDING_REVIEW' },
              previousSagDocumentIds: ['sag-note-edited-pending'],
            },
          },
        ]),
      }));
      const reportFind = jest.fn(() => ({
        toArray: jest.fn().mockResolvedValue([
          {
            _id: new Types.ObjectId(reportId),
            memberUserId: new Types.ObjectId(memberId),
            reportScope: 'MEMBER',
            title: 'Own Report',
            status: 'APPROVED',
            currentVersionNumber: 1,
            provenance: {
              knowledgeSync: {
                sagDocumentId: 'sag-report-own',
                status: 'SEARCH_READY',
              },
            },
          },
          {
            _id: new Types.ObjectId(peerReportId),
            memberUserId: new Types.ObjectId(peerMemberId),
            reportScope: 'MEMBER',
            title: 'Peer Secret Report',
            status: 'APPROVED',
            currentVersionNumber: 1,
            provenance: {
              knowledgeSync: {
                sagDocumentId: 'sag-report-peer',
                status: 'SEARCH_READY',
              },
            },
          },
        ]),
      }));

      const service = new WorkNotesService(
        {} as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_document_versions: { find: docVerFind },
          project_documents: { find: docFind },
          work_notes: { find: noteFind },
          work_reports: { find: reportFind },
        }),
      );

      const batch = await service.resolveContinuumSourcesBySagDocumentIds({
        organizationId: orgId,
        projectId,
        sagDocumentIds: [
          'sag-doc-ok',
          'sag-note-edited-pending',
          'sag-report-own',
          'sag-report-peer',
          'sag-external-unmapped',
        ],
        viewer: {
          userId: memberId,
          isLeader: false,
          isManager: false,
          isProjectMember: true,
        },
      });

      // Bounded batched $in queries (NEVER per-unit N+1)
      expect(docVerFind).toHaveBeenCalledTimes(1);
      expect(docFind).toHaveBeenCalledTimes(1);
      expect(noteFind).toHaveBeenCalledTimes(1);
      expect(reportFind).toHaveBeenCalledTimes(1);

      expect(batch.get('sag-doc-ok')).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'PROJECT_DOCUMENT',
          id: docId,
          version: 2,
          title: 'Architecture Spec v2',
          status: 'APPROVED',
          isRevoked: false,
        },
      });
      expect(batch.get('sag-note-edited-pending')).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'WORK_NOTE',
          id: noteId,
          version: 2,
          taskId,
          status: 'REVOKED',
          isRevoked: true,
        },
      });
      expect(batch.get('sag-report-own')).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'WORK_REPORT',
          id: reportId,
          version: 1,
          title: 'Own Report',
          status: 'APPROVED',
          isRevoked: false,
        },
      });
      expect(batch.get('sag-report-peer')).toEqual({ outcome: 'DENIED' });
      expect(batch.get('sag-external-unmapped')).toEqual({
        outcome: 'NOT_CONTINUUM_SOURCE',
      });
    });

    it('Round 2 P1 #2: updateTaskNote preserves previousSagDocumentIds & outbox sagDocumentId so pending-reapproval notes resolve as isRevoked: true (NEVER NOT_CONTINUUM_SOURCE), plus work_note_versions / work_report_versions / outbox fallbacks', async () => {
      const updatedAt = new Date('2026-12-08T10:00:00.000Z');
      let storedNote: Record<string, unknown> = {
        _id: new Types.ObjectId(noteId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        taskId: new Types.ObjectId(taskId),
        authorUserId: new Types.ObjectId(memberId),
        authorName: 'Mina Member',
        type: 'TASK_NOTE',
        status: 'CONFIRMED',
        title: 'Original Approved Note',
        whatDone: 'Done v1',
        howSolved: 'Solved v1',
        whyThisWay: 'Reason v1',
        currentVersionNumber: 1,
        provenance: {
          review: { status: 'APPROVED', history: [] },
          knowledgeSync: {
            documentId: noteId,
            version: 1,
            sagDocumentId: 'sag-note-v1-live',
            sagVersionNo: 1,
            status: 'SEARCH_READY',
            searchStatus: 'SEARCH_READY',
            searchReady: true,
          },
        },
        createdAt: updatedAt,
        updatedAt,
      };
      const outboxEvents: Array<Record<string, unknown>> = [];
      const versionUpdates: Array<unknown[]> = [];

      const service = new WorkNotesService(
        {
          resolveTask: jest.fn().mockResolvedValue(memberActor),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          work_notes: {
            findOne: jest.fn((filter: Record<string, unknown>) => {
              const prov = storedNote.provenance as Record<string, unknown>;
              const sync = prov?.knowledgeSync as
                { sagDocumentId?: string } | undefined;
              const prevIds = (prov?.previousSagDocumentIds ?? []) as string[];
              if (
                filter._id instanceof Types.ObjectId &&
                filter._id.toHexString() === noteId
              ) {
                return Promise.resolve(storedNote);
              }
              if (
                filter['provenance.knowledgeSync.sagDocumentId'] &&
                sync?.sagDocumentId ===
                  filter['provenance.knowledgeSync.sagDocumentId']
              ) {
                return Promise.resolve(storedNote);
              }
              if (
                typeof filter['provenance.previousSagDocumentIds'] ===
                  'string' &&
                prevIds.includes(filter['provenance.previousSagDocumentIds'])
              ) {
                return Promise.resolve(storedNote);
              }
              return Promise.resolve(null);
            }),
            findOneAndUpdate: jest.fn(
              (_filter: unknown, update: { $set: Record<string, unknown> }) => {
                storedNote = { ...storedNote, ...update.$set };
                return Promise.resolve(storedNote);
              },
            ),
            find: jest.fn(() => ({
              toArray: jest.fn().mockImplementation(() => {
                return Promise.resolve([storedNote]);
              }),
            })),
          },
          work_note_versions: {
            updateOne: jest.fn((...args: unknown[]) => {
              versionUpdates.push(args);
              return Promise.resolve({ modifiedCount: 1 });
            }),
            findOne: jest.fn((filter: Record<string, unknown>) => {
              if (
                filter['provenance.knowledgeSync.sagDocumentId'] ===
                'sag-legacy-version-only'
              ) {
                return Promise.resolve({
                  workNoteId: new Types.ObjectId(noteId),
                  versionNumber: 1,
                  provenance: {
                    knowledgeSync: {
                      sagDocumentId: 'sag-legacy-version-only',
                      status: 'SEARCH_READY',
                    },
                  },
                });
              }
              return Promise.resolve(null);
            }),
            find: jest.fn(() => ({
              toArray: jest.fn().mockResolvedValue([]),
            })),
          },
          work_report_versions: {
            findOne: jest.fn((filter: Record<string, unknown>) => {
              if (
                filter['provenance.knowledgeSync.sagDocumentId'] ===
                'sag-peer-report-v1-reopened'
              ) {
                return Promise.resolve({
                  reportId: new Types.ObjectId(peerReportId),
                  versionNumber: 1,
                  provenance: {
                    knowledgeSync: {
                      sagDocumentId: 'sag-peer-report-v1-reopened',
                      status: 'REVOKED',
                    },
                  },
                });
              }
              return Promise.resolve(null);
            }),
            find: jest.fn(() => ({
              toArray: jest.fn().mockResolvedValue([]),
            })),
          },
          work_reports: {
            findOne: jest.fn((filter: Record<string, unknown>) => {
              if (
                filter._id instanceof Types.ObjectId &&
                filter._id.toHexString() === peerReportId
              ) {
                return Promise.resolve({
                  _id: new Types.ObjectId(peerReportId),
                  organizationId: new Types.ObjectId(orgId),
                  projectId: new Types.ObjectId(projectId),
                  memberUserId: new Types.ObjectId(peerMemberId),
                  reportScope: 'MEMBER',
                  status: 'CHANGES_REQUESTED',
                  currentVersionNumber: 1,
                  provenance: {},
                });
              }
              return Promise.resolve(null);
            }),
            find: jest.fn(() => ({
              toArray: jest.fn().mockResolvedValue([]),
            })),
          },
          outbox_events: {
            findOne: jest.fn((filter: Record<string, unknown>) => {
              const orClauses = (filter.$or ?? []) as Array<
                Record<string, unknown>
              >;
              if (
                orClauses.some(
                  (c) => c['payload.sagDocumentId'] === 'sag-deleted-doc-v1',
                )
              ) {
                return Promise.resolve({
                  eventName: 'KNOWLEDGE_SOURCE_REVOKED',
                  aggregateType: 'PROJECT_DOCUMENT',
                  aggregateId: docId,
                  payload: {
                    organizationId: orgId,
                    projectId,
                    version: 1,
                    sagDocumentId: 'sag-deleted-doc-v1',
                  },
                });
              }
              return Promise.resolve(null);
            }),
            find: jest.fn(() => ({
              toArray: jest.fn().mockResolvedValue([]),
            })),
          },
        }),
        {
          append: jest.fn((ev: Record<string, unknown>) => {
            outboxEvents.push(ev);
            return Promise.resolve(undefined);
          }),
        } as unknown as OutboxService,
      );

      // 1. Edit approved Task Note back to PENDING_REVIEW
      await service.updateTaskNote(
        { ifMatch: `"${updatedAt.toISOString()}"` },
        projectId,
        taskId,
        noteId,
        {
          title: 'Edited Pending Title',
          accomplishments: 'Done v2',
          approach: 'Solved v2',
          reason: 'Reason v2',
        },
      );

      // Verify previousSagDocumentIds preserved on work_notes AND sagDocumentId recorded on outbox
      const nextProv = storedNote.provenance as Record<string, unknown>;
      expect(nextProv.knowledgeSync).toBeUndefined();
      expect(nextProv.previousSagDocumentIds).toEqual(['sag-note-v1-live']);
      const revokeEvent = outboxEvents.find(
        (ev) => ev.eventName === 'KNOWLEDGE_SOURCE_REVOKED',
      );
      expect(revokeEvent?.payload).toMatchObject({
        sagDocumentId: 'sag-note-v1-live',
        version: 1,
        reason: 'UPDATED_PENDING_REAPPROVAL',
      });
      expect(versionUpdates.length).toBeGreaterThanOrEqual(1);

      // 2. Single-ID resolver sees the edited pending-review note as isRevoked: true (NEVER NOT_CONTINUUM_SOURCE!)
      const resolvedPending =
        await service.resolveContinuumSourceBySagDocumentId({
          organizationId: orgId,
          projectId,
          sagDocumentId: 'sag-note-v1-live',
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(resolvedPending).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'WORK_NOTE',
          id: noteId,
          version: 2,
          taskId,
          status: 'REVOKED',
          isRevoked: true,
        },
      });

      // 3. Batch resolver also sees it as isRevoked: true
      const resolvedBatch =
        await service.resolveContinuumSourcesBySagDocumentIds({
          organizationId: orgId,
          projectId,
          sagDocumentIds: ['sag-note-v1-live'],
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(resolvedBatch.get('sag-note-v1-live')).toEqual(resolvedPending);

      // 4. Historical work_note_versions fallback also resolves as isRevoked: true
      const resolvedLegacyVersion =
        await service.resolveContinuumSourceBySagDocumentId({
          organizationId: orgId,
          projectId,
          sagDocumentId: 'sag-legacy-version-only',
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(resolvedLegacyVersion).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'WORK_NOTE',
          id: noteId,
          version: 1,
          taskId,
          status: 'REVOKED',
          isRevoked: true,
        },
      });

      // 5. Reopened peer Work Report in work_report_versions returns DENIED for non-owner Member and isRevoked: true for Leader!
      const peerMemberRes = await service.resolveContinuumSourceBySagDocumentId(
        {
          organizationId: orgId,
          projectId,
          sagDocumentId: 'sag-peer-report-v1-reopened',
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        },
      );
      expect(peerMemberRes).toEqual({ outcome: 'DENIED' });

      const leaderReportRes =
        await service.resolveContinuumSourceBySagDocumentId({
          organizationId: orgId,
          projectId,
          sagDocumentId: 'sag-peer-report-v1-reopened',
          viewer: {
            userId: leaderId,
            isLeader: true,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(leaderReportRes).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'WORK_REPORT',
          id: peerReportId,
          version: 1,
          status: 'REVOKED',
          isRevoked: true,
        },
      });

      // 6. Pending KNOWLEDGE_SOURCE_REVOKED outbox fallback for hard-deleted Project Document resolves as isRevoked: true
      const deletedDocOutboxRes =
        await service.resolveContinuumSourceBySagDocumentId({
          organizationId: orgId,
          projectId,
          sagDocumentId: 'sag-deleted-doc-v1',
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(deletedDocOutboxRes).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'PROJECT_DOCUMENT',
          id: docId,
          version: 1,
          status: 'REVOKED',
          isRevoked: true,
        },
      });
    });

    it('Round 2 P1 #3: manual REVOKE of v1 on Document, Task Note, and Work Report guards parent update atomically by version so concurrent v2 approval is NEVER overwritten', async () => {
      // Minimal MongoDB predicate evaluator for atomic $and/$or/$lte/$exists/$ne guards
      const getByPath = (doc: Record<string, unknown>, path: string): unknown =>
        path.split('.').reduce<unknown>((acc, key) => {
          if (acc && typeof acc === 'object' && !Array.isArray(acc)) {
            return (acc as Record<string, unknown>)[key];
          }
          return undefined;
        }, doc);

      const matchesFilter = (
        doc: Record<string, unknown>,
        filter: Record<string, unknown>,
      ): boolean => {
        for (const [key, cond] of Object.entries(filter)) {
          if (key === '$and') {
            if (
              !(cond as Array<Record<string, unknown>>).every((c) =>
                matchesFilter(doc, c),
              )
            ) {
              return false;
            }
            continue;
          }
          if (key === '$or') {
            if (
              !(cond as Array<Record<string, unknown>>).some((c) =>
                matchesFilter(doc, c),
              )
            ) {
              return false;
            }
            continue;
          }
          const actual = getByPath(doc, key);
          if (
            cond &&
            typeof cond === 'object' &&
            !Array.isArray(cond) &&
            !(cond instanceof Types.ObjectId)
          ) {
            const ops = cond as Record<string, unknown>;
            if ('$exists' in ops && (actual !== undefined) !== ops.$exists) {
              return false;
            }
            if (
              '$lte' in ops &&
              (typeof actual !== 'number' || actual > Number(ops.$lte))
            ) {
              return false;
            }
            if ('$ne' in ops && actual === ops.$ne) {
              return false;
            }
          } else if (cond instanceof Types.ObjectId) {
            if (String(actual) !== String(cond)) return false;
          } else if (actual !== cond) {
            return false;
          }
        }
        return true;
      };

      const v1DocSync = {
        documentId: docId,
        version: 1,
        sagDocumentId: 'sag-doc-v1',
        status: 'SEARCH_READY',
        searchStatus: 'SEARCH_READY',
        searchReady: true,
      };
      const v2DocSync = {
        documentId: docId,
        version: 2,
        sagDocumentId: 'sag-doc-v2',
        status: 'SEARCH_READY',
        searchStatus: 'SEARCH_READY',
        searchReady: true,
      };

      const liveParentDoc: Record<string, unknown> = {
        _id: new Types.ObjectId(docId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        status: 'APPROVED',
        currentVersionNumber: 1,
        latestApprovedVersionNumber: 1,
        createdByUserId: new Types.ObjectId(memberId),
        knowledgeSync: v1DocSync,
      };
      const v1DocVerRow: Record<string, unknown> = {
        _id: new Types.ObjectId(),
        documentId: new Types.ObjectId(docId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        versionNumber: 1,
        status: 'APPROVED',
        knowledgeSync: v1DocSync,
      };

      const liveParentNote: Record<string, unknown> = {
        _id: new Types.ObjectId(noteId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        taskId: new Types.ObjectId(taskId),
        authorUserId: new Types.ObjectId(memberId),
        type: 'TASK_NOTE',
        status: 'CONFIRMED',
        currentVersionNumber: 1,
        provenance: {
          review: { status: 'APPROVED' },
          knowledgeSync: { ...v1DocSync, documentId: noteId },
        },
      };
      const v1NoteVerRow: Record<string, unknown> = {
        workNoteId: new Types.ObjectId(noteId),
        versionNumber: 1,
        provenance: {
          knowledgeSync: { ...v1DocSync, documentId: noteId },
        },
      };

      const liveParentReport: Record<string, unknown> = {
        _id: new Types.ObjectId(reportId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberId),
        reportScope: 'MEMBER',
        status: 'APPROVED',
        currentVersionNumber: 1,
        provenance: {
          knowledgeSync: { ...v1DocSync, documentId: reportId },
        },
      };
      const v1ReportVerRow: Record<string, unknown> = {
        reportId: new Types.ObjectId(reportId),
        versionNumber: 1,
        provenance: {
          knowledgeSync: { ...v1DocSync, documentId: reportId },
        },
      };

      const sagTransport: SagKnowledgeSyncTransport = {
        uploadProjectDocument: jest.fn(),
        revokeProjectDocument: jest.fn((input) => {
          // Simulate concurrent v2 approval landing in MongoDB WHILE v1 revoke awaits SAG!
          if (input.documentId === docId) {
            liveParentDoc.currentVersionNumber = 2;
            liveParentDoc.latestApprovedVersionNumber = 2;
            liveParentDoc.knowledgeSync = v2DocSync;
          } else if (input.documentId === noteId) {
            liveParentNote.currentVersionNumber = 2;
            liveParentNote.provenance = {
              review: { status: 'APPROVED' },
              knowledgeSync: { ...v2DocSync, documentId: noteId },
            };
          } else if (input.documentId === reportId) {
            liveParentReport.currentVersionNumber = 2;
            liveParentReport.provenance = {
              knowledgeSync: { ...v2DocSync, documentId: reportId },
            };
          }
          return Promise.resolve({
            status: 'REVOKED' as const,
            documentId: 'sag-revoked-v1',
          });
        }),
      };

      const service = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(makeActor()),
          resolveTask: jest.fn().mockResolvedValue(makeActor()),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_documents: {
            findOne: jest.fn().mockResolvedValue({ ...liveParentDoc }),
            updateOne: jest.fn(
              (
                filter: Record<string, unknown>,
                update: { $set?: Record<string, unknown> },
              ) => {
                if (!matchesFilter(liveParentDoc, filter)) {
                  return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
                }
                Object.assign(liveParentDoc, update.$set ?? {});
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
              },
            ),
          },
          project_document_versions: {
            findOne: jest.fn().mockResolvedValue(v1DocVerRow),
            updateOne: jest.fn(
              (
                _filter: Record<string, unknown>,
                update: { $set?: Record<string, unknown> },
              ) => {
                Object.assign(v1DocVerRow, update.$set ?? {});
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
              },
            ),
          },
          work_notes: {
            findOne: jest.fn().mockResolvedValue({ ...liveParentNote }),
            updateOne: jest.fn(
              (
                filter: Record<string, unknown>,
                update: { $set?: Record<string, unknown> },
              ) => {
                if (!matchesFilter(liveParentNote, filter)) {
                  return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
                }
                if (update.$set?.['provenance.knowledgeSync']) {
                  (
                    liveParentNote.provenance as Record<string, unknown>
                  ).knowledgeSync = update.$set['provenance.knowledgeSync'];
                }
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
              },
            ),
          },
          work_note_versions: {
            updateOne: jest.fn(
              (
                _filter: Record<string, unknown>,
                update: { $set?: Record<string, unknown> },
              ) => {
                if (update.$set?.['provenance.knowledgeSync']) {
                  (
                    v1NoteVerRow.provenance as Record<string, unknown>
                  ).knowledgeSync = update.$set['provenance.knowledgeSync'];
                }
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
              },
            ),
          },
          work_reports: {
            findOne: jest.fn().mockResolvedValue({ ...liveParentReport }),
            updateOne: jest.fn(
              (
                filter: Record<string, unknown>,
                update: { $set?: Record<string, unknown> },
              ) => {
                if (!matchesFilter(liveParentReport, filter)) {
                  return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
                }
                if (update.$set?.['provenance.knowledgeSync']) {
                  (
                    liveParentReport.provenance as Record<string, unknown>
                  ).knowledgeSync = update.$set['provenance.knowledgeSync'];
                }
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
              },
            ),
          },
          work_report_versions: {
            updateOne: jest.fn(
              (
                _filter: Record<string, unknown>,
                update: { $set?: Record<string, unknown> },
              ) => {
                if (update.$set?.['provenance.knowledgeSync']) {
                  (
                    v1ReportVerRow.provenance as Record<string, unknown>
                  ).knowledgeSync = update.$set['provenance.knowledgeSync'];
                }
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
              },
            ),
          },
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        sagTransport,
      );

      // 1. Project Document manual revoke v1 vs concurrent v2 approval
      await service.controlDocumentKnowledge({}, projectId, docId, 'REVOKE');
      expect((v1DocVerRow.knowledgeSync as { status: string }).status).toBe(
        'REVOKED',
      );
      expect(liveParentDoc.knowledgeSync).toEqual(v2DocSync);

      // 2. Task Note manual revoke v1 vs concurrent v2 approval
      await service.controlTaskNoteKnowledge({}, projectId, noteId, 'REVOKE');
      expect(
        (
          (v1NoteVerRow.provenance as Record<string, unknown>)
            .knowledgeSync as {
            status: string;
          }
        ).status,
      ).toBe('REVOKED');
      expect(
        (liveParentNote.provenance as Record<string, unknown>).knowledgeSync,
      ).toEqual({ ...v2DocSync, documentId: noteId });

      // 3. Work Report manual revoke v1 vs concurrent v2 approval
      await service.controlWorkReportKnowledge(
        {},
        projectId,
        reportId,
        'REVOKE',
      );
      expect(
        (
          (v1ReportVerRow.provenance as Record<string, unknown>)
            .knowledgeSync as { status: string }
        ).status,
      ).toBe('REVOKED');
      expect(
        (liveParentReport.provenance as Record<string, unknown>).knowledgeSync,
      ).toEqual({ ...v2DocSync, documentId: reportId });
    });

    it('Round 2 Review Findings #2, #3, #4, #5b: version DESC precedence, revoked v2 blocking stale v1, live-status atomic guards on non-revoke writes, deleteDocument PUBLISHED tombstone, and orphaned work_note_versions DENIED', async () => {
      // 2a: v1 REVOKED + v2 APPROVED under SAME sagDocumentId -> single resolver sorts DESC and returns v2 isRevoked: false
      const v1RevokedRow = {
        documentId: new Types.ObjectId(docId),
        versionNumber: 1,
        status: 'APPROVED',
        title: 'Spec v1',
        knowledgeSync: {
          sagDocumentId: 'sag-shared-doc',
          sagVersionNo: 1,
          status: 'REVOKED',
          searchStatus: 'REVOKED',
        },
      };
      const v2ActiveRow = {
        documentId: new Types.ObjectId(docId),
        versionNumber: 2,
        status: 'APPROVED',
        title: 'Spec v2',
        knowledgeSync: {
          sagDocumentId: 'sag-shared-doc',
          sagVersionNo: 2,
          status: 'SEARCH_READY',
          searchStatus: 'SEARCH_READY',
        },
      };
      const v1ActiveBeforeV2Revoke = {
        documentId: new Types.ObjectId(docId),
        versionNumber: 1,
        status: 'APPROVED',
        title: 'Revoked Doc v1',
        knowledgeSync: {
          sagDocumentId: 'sag-revoked-v2-doc',
          sagVersionNo: 1,
          status: 'SEARCH_READY',
          searchStatus: 'SEARCH_READY',
        },
      };

      const makeDocVerCursor = (rows: Array<Record<string, unknown>>) => ({
        sort: jest.fn((sortSpec: { versionNumber?: number }) => {
          const sorted = [...rows].sort((a, b) =>
            sortSpec.versionNumber === -1
              ? Number(b.versionNumber) - Number(a.versionNumber)
              : Number(a.versionNumber) - Number(b.versionNumber),
          );
          return {
            limit: jest.fn((n: number) => ({
              toArray: jest.fn().mockResolvedValue(sorted.slice(0, n)),
            })),
            toArray: jest.fn().mockResolvedValue(sorted),
          };
        }),
        toArray: jest.fn().mockResolvedValue(rows),
      });

      let currentParentDocFor2: Record<string, unknown> = {
        _id: new Types.ObjectId(docId),
        status: 'APPROVED',
        title: 'Spec v2',
        knowledgeSync: {
          version: 2,
          sagDocumentId: 'sag-shared-doc',
          status: 'SEARCH_READY',
        },
      };

      const resolverService = new WorkNotesService(
        {} as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_document_versions: {
            find: jest.fn((filter: Record<string, unknown>) => {
              const sagFilter = filter['knowledgeSync.sagDocumentId'];
              const matchesShared =
                sagFilter === 'sag-shared-doc' ||
                (typeof sagFilter === 'object' &&
                  sagFilter !== null &&
                  ((sagFilter as { $in?: string[] }).$in ?? []).includes(
                    'sag-shared-doc',
                  ));
              const matchesRevokedV2 =
                sagFilter === 'sag-revoked-v2-doc' ||
                (typeof sagFilter === 'object' &&
                  sagFilter !== null &&
                  ((sagFilter as { $in?: string[] }).$in ?? []).includes(
                    'sag-revoked-v2-doc',
                  ));
              const out: Array<Record<string, unknown>> = [];
              if (matchesShared) out.push(v1RevokedRow, v2ActiveRow);
              if (matchesRevokedV2) out.push(v1ActiveBeforeV2Revoke);
              return makeDocVerCursor(out);
            }),
          },
          project_documents: {
            findOne: jest.fn((filter: Record<string, unknown>) => {
              if (
                filter._id instanceof Types.ObjectId &&
                filter._id.toHexString() === docId
              ) {
                return Promise.resolve(currentParentDocFor2);
              }
              const syncSagId = (
                currentParentDocFor2.knowledgeSync as
                  { sagDocumentId?: string } | undefined
              )?.sagDocumentId;
              if (
                filter['knowledgeSync.sagDocumentId'] &&
                filter['knowledgeSync.sagDocumentId'] === syncSagId
              ) {
                return Promise.resolve(currentParentDocFor2);
              }
              return Promise.resolve(null);
            }),
            find: jest.fn((filter: Record<string, unknown>) => {
              const syncSagId = (
                currentParentDocFor2.knowledgeSync as
                  { sagDocumentId?: string } | undefined
              )?.sagDocumentId;
              const inIds =
                (
                  filter['knowledgeSync.sagDocumentId'] as
                    { $in?: string[] } | undefined
                )?.$in ?? [];
              const inObjIds =
                (filter._id as { $in?: Types.ObjectId[] } | undefined)?.$in ??
                [];
              const matched =
                (syncSagId && inIds.includes(syncSagId)) ||
                inObjIds.some((oidVal) => oidVal.toHexString() === docId);
              return {
                toArray: jest
                  .fn()
                  .mockResolvedValue(matched ? [currentParentDocFor2] : []),
              };
            }),
          },
          work_note_versions: {
            findOne: jest.fn((filter: Record<string, unknown>) => {
              if (
                filter['provenance.knowledgeSync.sagDocumentId'] ===
                'sag-orphaned-note-ver'
              ) {
                return Promise.resolve({
                  workNoteId: new Types.ObjectId(noteId),
                  versionNumber: 1,
                  provenance: {
                    knowledgeSync: {
                      sagDocumentId: 'sag-orphaned-note-ver',
                      status: 'SEARCH_READY',
                    },
                  },
                });
              }
              return Promise.resolve(null);
            }),
            find: jest.fn((filter: Record<string, unknown>) => {
              const inList =
                (
                  filter['provenance.knowledgeSync.sagDocumentId'] as
                    { $in?: string[] } | undefined
                )?.$in ?? [];
              if (inList.includes('sag-orphaned-note-ver')) {
                return {
                  toArray: jest.fn().mockResolvedValue([
                    {
                      workNoteId: new Types.ObjectId(noteId),
                      versionNumber: 1,
                      provenance: {
                        knowledgeSync: {
                          sagDocumentId: 'sag-orphaned-note-ver',
                          status: 'SEARCH_READY',
                        },
                      },
                    },
                  ]),
                };
              }
              return { toArray: jest.fn().mockResolvedValue([]) };
            }),
          },
          work_notes: {
            findOne: jest.fn().mockResolvedValue(null),
            find: jest.fn(() => ({ toArray: jest.fn().mockResolvedValue([]) })),
          },
        }),
      );

      const activeV2Single =
        await resolverService.resolveContinuumSourceBySagDocumentId({
          organizationId: orgId,
          projectId,
          sagDocumentId: 'sag-shared-doc',
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(activeV2Single).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'PROJECT_DOCUMENT',
          id: docId,
          version: 2,
          title: 'Spec v2',
          status: 'APPROVED',
          isRevoked: false,
        },
      });

      // 2b: Parent v2 REVOKED -> stale SAG v1 citation MUST resolve as isRevoked: true in BOTH single and batch resolvers
      currentParentDocFor2 = {
        _id: new Types.ObjectId(docId),
        status: 'APPROVED',
        title: 'Revoked Doc v2',
        knowledgeSync: {
          version: 2,
          sagDocumentId: 'sag-revoked-v2-doc',
          status: 'REVOKED',
          searchStatus: 'REVOKED',
        },
      };
      const staleV1Single =
        await resolverService.resolveContinuumSourceBySagDocumentId({
          organizationId: orgId,
          projectId,
          sagDocumentId: 'sag-revoked-v2-doc',
          sagVersionNo: 1,
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(staleV1Single).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'PROJECT_DOCUMENT',
          id: docId,
          version: 1,
          status: 'REVOKED',
          isRevoked: true,
        },
      });
      const staleV1Batch =
        await resolverService.resolveContinuumSourcesBySagDocumentIds({
          organizationId: orgId,
          projectId,
          sagDocumentIds: ['sag-revoked-v2-doc', 'sag-orphaned-note-ver'],
          sagVersionNosByDocumentId: new Map([['sag-revoked-v2-doc', 1]]),
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(staleV1Batch.get('sag-revoked-v2-doc')).toEqual(staleV1Single);

      // 5b: Orphaned work_note_versions without verified parentNote -> DENIED in BOTH single and batch resolvers
      const orphanSingle =
        await resolverService.resolveContinuumSourceBySagDocumentId({
          organizationId: orgId,
          projectId,
          sagDocumentId: 'sag-orphaned-note-ver',
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(orphanSingle).toEqual({ outcome: 'DENIED' });
      expect(staleV1Batch.get('sag-orphaned-note-ver')).toEqual({
        outcome: 'DENIED',
      });

      // 4: deleteDocument with sagRevoked: true persists a PUBLISHED tombstone so resolver returns isRevoked: true
      const insertedOutboxRows: Array<Record<string, unknown>> = [];
      let hardDeleted = false;
      const deleteService = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(makeActor()),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          project_documents: {
            findOne: jest.fn(() =>
              Promise.resolve(
                hardDeleted
                  ? null
                  : {
                      _id: new Types.ObjectId(docId),
                      organizationId: new Types.ObjectId(orgId),
                      projectId: new Types.ObjectId(projectId),
                      status: 'APPROVED',
                      currentVersionNumber: 1,
                      createdByUserId: new Types.ObjectId(memberId),
                      knowledgeSync: { sagDocumentId: 'sag-deleted-happy-v1' },
                    },
              ),
            ),
            deleteOne: jest.fn(() => {
              hardDeleted = true;
              return Promise.resolve({ deletedCount: 1 });
            }),
            find: jest.fn(() => ({ toArray: jest.fn().mockResolvedValue([]) })),
          },
          project_document_versions: {
            findOne: jest.fn().mockResolvedValue(null),
            find: jest.fn(() => ({
              sort: jest.fn(() => ({
                limit: jest.fn(() => ({
                  toArray: jest.fn().mockResolvedValue([]),
                })),
                toArray: jest.fn().mockResolvedValue([]),
              })),
              toArray: jest.fn().mockImplementation(() =>
                Promise.resolve(
                  hardDeleted
                    ? []
                    : [
                        {
                          documentId: new Types.ObjectId(docId),
                          versionNumber: 1,
                          knowledgeSync: {
                            sagDocumentId: 'sag-deleted-happy-v1',
                          },
                        },
                      ],
                ),
              ),
            })),
            deleteMany: jest.fn().mockResolvedValue({ deletedCount: 1 }),
          },
          outbox_events: {
            deleteMany: jest.fn().mockResolvedValue({ deletedCount: 0 }),
            insertOne: jest.fn((row: Record<string, unknown>) => {
              insertedOutboxRows.push(row);
              return Promise.resolve({ insertedId: new Types.ObjectId() });
            }),
            findOne: jest.fn(() =>
              Promise.resolve(insertedOutboxRows[0] ?? null),
            ),
            find: jest.fn(() => ({
              toArray: jest.fn().mockResolvedValue(insertedOutboxRows),
            })),
          },
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        {
          uploadProjectDocument: jest.fn(),
          revokeProjectDocument: jest.fn().mockResolvedValue({
            status: 'REVOKED',
            documentId: 'sag-deleted-happy-v1',
          }),
        },
      );

      const delResult = await deleteService.deleteDocument(
        {},
        projectId,
        docId,
      );
      expect(delResult.sagRevoked).toBe(true);
      expect(insertedOutboxRows).toHaveLength(1);
      expect(insertedOutboxRows[0]).toMatchObject({
        eventName: 'KNOWLEDGE_SOURCE_REVOKED',
        aggregateType: 'PROJECT_DOCUMENT',
        aggregateId: docId,
        status: 'PUBLISHED',
        payload: expect.objectContaining({
          sagDocumentId: 'sag-deleted-happy-v1',
          sagDocumentIds: ['sag-deleted-happy-v1'],
          reason: 'DOCUMENT_DELETED',
        }) as unknown,
      });

      // Resolve after hard delete -> must find PUBLISHED tombstone and return isRevoked: true (both single & batch!)
      const postDeleteSingle =
        await deleteService.resolveContinuumSourceBySagDocumentId({
          organizationId: orgId,
          projectId,
          sagDocumentId: 'sag-deleted-happy-v1',
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(postDeleteSingle).toEqual({
        outcome: 'AUTHORIZED',
        source: {
          kind: 'PROJECT_DOCUMENT',
          id: docId,
          version: 1,
          status: 'REVOKED',
          isRevoked: true,
        },
      });
      const postDeleteBatch =
        await deleteService.resolveContinuumSourcesBySagDocumentIds({
          organizationId: orgId,
          projectId,
          sagDocumentIds: ['sag-deleted-happy-v1'],
          viewer: {
            userId: memberId,
            isLeader: false,
            isManager: false,
            isProjectMember: true,
          },
        });
      expect(postDeleteBatch.get('sag-deleted-happy-v1')).toEqual(
        postDeleteSingle,
      );

      // 3: Non-revoke sync/REPROCESS atomic live-status guards prevent overwriting reopened/archived entities
      const noteUpdateFilters: Array<Record<string, unknown>> = [];
      const reportUpdateFilters: Array<Record<string, unknown>> = [];
      const docUpdateFilters: Array<Record<string, unknown>> = [];
      const guardService = new WorkNotesService(
        {
          resolveProject: jest.fn().mockResolvedValue(makeActor()),
          resolveTask: jest.fn().mockResolvedValue(makeActor()),
        } as unknown as WorkNotesAuthorizationService,
        makeConnection({
          work_notes: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(noteId),
              organizationId: new Types.ObjectId(orgId),
              projectId: new Types.ObjectId(projectId),
              taskId: new Types.ObjectId(taskId),
              authorUserId: new Types.ObjectId(memberId),
              type: 'TASK_NOTE',
              status: 'CONFIRMED',
              title: 'Note v1',
              whatDone: 'x',
              howSolved: 'y',
              whyThisWay: 'z',
              currentVersionNumber: 1,
              provenance: {
                review: { status: 'APPROVED' },
                knowledgeSync: {
                  version: 1,
                  sagDocumentId: 'sag-n1',
                  status: 'SEARCH_READY',
                },
              },
            }),
            updateOne: jest.fn((filter: Record<string, unknown>) => {
              noteUpdateFilters.push(filter);
              return Promise.resolve({ modifiedCount: 0 });
            }),
          },
          work_reports: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(reportId),
              organizationId: new Types.ObjectId(orgId),
              projectId: new Types.ObjectId(projectId),
              memberUserId: new Types.ObjectId(memberId),
              reportScope: 'MEMBER',
              status: 'APPROVED',
              title: 'Report v1',
              accomplishments: 'a',
              approach: 'b',
              reason: 'c',
              currentVersionNumber: 1,
              provenance: {
                knowledgeSync: {
                  version: 1,
                  sagDocumentId: 'sag-r1',
                  status: 'SEARCH_READY',
                },
              },
            }),
            updateOne: jest.fn((filter: Record<string, unknown>) => {
              reportUpdateFilters.push(filter);
              return Promise.resolve({ modifiedCount: 0 });
            }),
          },
          project_documents: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(docId),
              organizationId: new Types.ObjectId(orgId),
              projectId: new Types.ObjectId(projectId),
              status: 'DRAFT',
              currentVersionNumber: 2,
              latestApprovedVersionNumber: 1,
              createdByUserId: new Types.ObjectId(memberId),
              knowledgeSync: {
                version: 1,
                sagDocumentId: 'sag-d1',
                status: 'SEARCH_READY',
              },
            }),
            updateOne: jest.fn((filter: Record<string, unknown>) => {
              docUpdateFilters.push(filter);
              return Promise.resolve({ modifiedCount: 1 });
            }),
          },
          project_document_versions: {
            findOne: jest.fn().mockResolvedValue({
              _id: new Types.ObjectId(),
              documentId: new Types.ObjectId(docId),
              versionNumber: 1,
              status: 'APPROVED',
              knowledgeSync: {
                version: 1,
                sagDocumentId: 'sag-d1',
                status: 'SEARCH_READY',
              },
            }),
            updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
          },
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        {
          uploadProjectDocument: jest.fn(),
          revokeProjectDocument: jest.fn(),
          controlProjectDocument: jest.fn().mockResolvedValue({
            jobId: 'job-1',
            status: 'queued',
            type: 'reprocess',
          }),
        },
      );

      await guardService.controlTaskNoteKnowledge(
        {},
        projectId,
        noteId,
        'REPROCESS',
      );
      expect(noteUpdateFilters[0]).toMatchObject({
        status: 'CONFIRMED',
        'provenance.review.status': 'APPROVED',
      });
      expect(JSON.stringify(noteUpdateFilters[0])).toContain('deletedAt');

      await guardService.controlWorkReportKnowledge(
        {},
        projectId,
        reportId,
        'REPROCESS',
      );
      expect(reportUpdateFilters[0]).toMatchObject({
        status: 'APPROVED',
      });

      // REPROCESS approved v1 while v2 is DRAFT MUST update project_documents with status !== ARCHIVED guard
      await guardService.controlDocumentKnowledge(
        {},
        projectId,
        docId,
        'REPROCESS',
      );
      expect(docUpdateFilters).toHaveLength(1);
      expect(docUpdateFilters[0]).toMatchObject({
        status: { $ne: 'ARCHIVED' },
      });
    });
  });
});
