import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Types, type Connection } from 'mongoose';
import { buildSagKnowledgeUploadMetadata } from '../../infrastructure/outbox/knowledge-outbox.consumer';
import type { WorkNotesAuthorizationService } from '../work-notes-authorization.service';
import type { WorkNotesActor } from '../work-notes.types';
import { WorkReportAiService } from './work-report-ai.service';
import { WorkReportDraftSynthesizer } from './work-report-draft.synthesizer';
import { WorkReportDriftVerifier } from './work-report-drift.verifier';
import { WorkReportEmbeddingClient } from './work-report-embedding.client';
import type { WorkReportEvidenceCollector } from './work-report-evidence.collector';
import { WorkReportLlmClient } from './work-report-llm.client';
import { WorkReportPeriodPulseService } from './work-report-period-pulse.service';
import type { WorkReportCollectedEvidence } from './work-report-ai.types';

function mockConfig(values: Record<string, unknown>): ConfigService {
  return {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
}

describe('WorkReportAiService (ACL, Async Submit Verification, SAG typed_links)', () => {
  const orgId = '650000000000000000000001';
  const projectId = '650000000000000000000011';
  const memberAId = '650000000000000000000101';
  const memberBId = '650000000000000000000102';
  const leaderId = '650000000000000000000201';
  const reportId = '650000000000000000009001';
  const taskId1 = '650000000000000000001001';
  const taskId2 = '650000000000000000001002';

  const memberAActor: WorkNotesActor = {
    userId: memberAId,
    userName: 'Member A',
    organizationId: orgId,
    projectId,
    canReview: false,
    canConfigure: false,
    isManager: false,
    isLeader: false,
    isProjectMember: true,
  };

  const leaderActor: WorkNotesActor = {
    userId: leaderId,
    userName: 'Leader X',
    organizationId: orgId,
    projectId,
    canReview: true,
    canConfigure: true,
    isManager: false,
    isLeader: true,
    isProjectMember: true,
  };

  const sampleEvidence: WorkReportCollectedEvidence = {
    taskSnapshot: {
      organizationId: orgId,
      projectId,
      authorUserId: memberAId,
      periodStart: '2026-12-01T00:00:00.000Z',
      periodEnd: '2026-12-07T23:59:59.000Z',
      capturedAt: '2026-12-07T12:00:00.000Z',
      tasks: [
        {
          id: taskId1,
          key: 'CNT-1',
          title: 'Hoàn thiện màn hình đăng ký tài khoản',
          descriptionExcerpt: null,
          status: 'DONE',
          priority: 'MEDIUM',
          type: 'TASK',
          assigneeId: memberAId,
          dueDate: null,
          completedAt: '2026-12-05T10:00:00.000Z',
          updatedAt: '2026-12-05T10:00:00.000Z',
          isOverdue: false,
          isBlocked: false,
        },
        {
          id: taskId2,
          key: 'CNT-2',
          title: 'Xử lý lỗi đồng bộ Redis cluster',
          descriptionExcerpt: null,
          status: 'BLOCKED',
          priority: 'HIGH',
          type: 'BUG',
          assigneeId: memberAId,
          dueDate: '2026-12-02T00:00:00.000Z',
          completedAt: null,
          updatedAt: '2026-12-03T10:00:00.000Z',
          isOverdue: true,
          isBlocked: true,
        },
      ],
      events: [],
      worklogs: [],
      totalLoggedMinutes: 0,
      overdueTasks: [],
      blockedTasks: [],
    },
    taskNotes: [],
  };

  function createHarness(options: {
    actor?: WorkNotesActor;
    authError?: Error;
    reportDoc?: Record<string, unknown> | null;
  }) {
    const insertedVerifications: Record<string, unknown>[] = [];
    const reportUpdates: Array<{ filter: unknown; update: unknown }> = [];

    const auth = {
      resolveProject: options.authError
        ? jest.fn().mockRejectedValue(options.authError)
        : jest.fn().mockResolvedValue(options.actor ?? memberAActor),
      listActiveRoster: jest.fn().mockResolvedValue({
        members: [
          {
            userId: memberAId,
            fullName: 'Member A',
            joinedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        leaders: [],
      }),
    } as unknown as WorkNotesAuthorizationService;

    const evidenceCollector = {
      collectForPeriod: jest.fn().mockResolvedValue(sampleEvidence),
    } as unknown as WorkReportEvidenceCollector;

    const cfg = mockConfig({
      WORK_REPORT_AI_ENABLED: false,
      WORKNOTE_SECURITY_GATEWAY_MODE: 'enforce',
    });
    const embeddings = new WorkReportEmbeddingClient(cfg);
    const llm = new WorkReportLlmClient(cfg);

    const db = {
      collection: (name: string) => {
        if (name === 'work_reports') {
          return {
            findOne: jest.fn().mockResolvedValue(options.reportDoc ?? null),
            updateOne: jest.fn().mockImplementation((filter, update) => {
              reportUpdates.push({ filter, update });
              return Promise.resolve({ modifiedCount: 1 });
            }),
            find: jest.fn().mockReturnValue({
              sort: () => ({
                limit: () => ({
                  toArray: () =>
                    Promise.resolve(
                      options.reportDoc ? [options.reportDoc] : [],
                    ),
                }),
              }),
            }),
          };
        }
        return {
          insertOne: jest.fn().mockImplementation((doc: { _id: unknown }) => {
            insertedVerifications.push(doc);
            return Promise.resolve({ insertedId: doc._id });
          }),
          findOne: jest
            .fn()
            .mockImplementation(() =>
              Promise.resolve(
                insertedVerifications[insertedVerifications.length - 1] ?? null,
              ),
            ),
          find: jest.fn().mockReturnValue({
            sort: () => ({
              toArray: () => Promise.resolve(insertedVerifications),
            }),
          }),
        };
      },
    };

    const service = new WorkReportAiService(
      auth,
      evidenceCollector,
      new WorkReportDraftSynthesizer(llm),
      new WorkReportDriftVerifier(embeddings, llm),
      new WorkReportPeriodPulseService(embeddings, llm),
      { db } as unknown as Connection,
    );

    return { service, insertedVerifications, reportUpdates };
  }

  it('denies cross-organization / cross-project access with 404 before collecting evidence', async () => {
    const { service } = createHarness({
      authError: new NotFoundException({ code: 'PROJECT_NOT_FOUND' }),
    });

    await expect(
      service.generateAutoDraft({}, projectId, reportId),
    ).rejects.toThrow(NotFoundException);
    await expect(service.getPeriodPulse({}, projectId)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('denies MEMBER from accessing Period Pulse (403 Forbidden)', async () => {
    const { service } = createHarness({ actor: memberAActor });

    await expect(service.getPeriodPulse({}, projectId)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('denies another user from generating Auto-Draft on someone else’s report (403)', async () => {
    const { service } = createHarness({
      actor: { ...memberAActor, userId: memberBId },
      reportDoc: {
        _id: new Types.ObjectId(reportId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberAId),
        status: 'DRAFT',
        periodStart: new Date('2026-12-01T00:00:00.000Z'),
        periodEnd: new Date('2026-12-07T23:59:59.000Z'),
      },
    });

    await expect(
      service.generateAutoDraft({}, projectId, reportId),
    ).rejects.toThrow(ForbiddenException);
  });

  it('runs async verification on submit, persists record & updates work_reports.provenance.aiVerification', async () => {
    const { service, insertedVerifications, reportUpdates } = createHarness({
      actor: memberAActor,
      reportDoc: {
        _id: new Types.ObjectId(reportId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberAId),
        status: 'PENDING_REVIEW',
        currentVersionNumber: 1,
        title: 'Báo cáo tuần',
        contentMarkdown:
          '## Hoàn thành\n- Đã hoàn thành màn hình đăng ký tài khoản [CNT-1].',
        periodStart: new Date('2026-12-01T00:00:00.000Z'),
        periodEnd: new Date('2026-12-07T23:59:59.000Z'),
      },
    });

    await service.triggerAsyncVerificationOnSubmit({
      actor: memberAActor,
      headers: {},
      projectId,
      reportId,
    });
    await service.waitForPendingVerifications();

    expect(insertedVerifications).toHaveLength(1);
    expect(insertedVerifications[0]?.status).toBe('COMPLETED');
    expect(insertedVerifications[0]?.verifiedTaskIds).toEqual([taskId1]);
    expect(
      (insertedVerifications[0]?.counts as Record<string, number>)
        ?.hiddenBlocker,
    ).toBe(1);
    // First update = PENDING, second update = COMPLETED summary
    expect(reportUpdates.length).toBeGreaterThanOrEqual(2);
  });

  it('allows Leader to fetch Period Pulse with semantic clusters and Leader Draft Seed', async () => {
    const { service } = createHarness({
      actor: leaderActor,
      reportDoc: {
        _id: new Types.ObjectId(reportId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberAId),
        reportScope: 'MEMBER',
        status: 'PENDING_REVIEW',
        title: 'Báo cáo tuần',
        contentMarkdown:
          '## Vướng mắc\n- Bị nghẽn xử lý lỗi đồng bộ Redis cluster [CNT-2].',
        periodStart: new Date('2026-12-01T00:00:00.000Z'),
        periodEnd: new Date('2026-12-07T23:59:59.000Z'),
      },
    });

    const pulse = await service.getPeriodPulse({}, projectId);
    expect(pulse.coverage.totalReports).toBe(1);
    expect(pulse.blockerClusters).toHaveLength(1);
    expect(pulse.leaderDraftSeed.contentMarkdown).toContain('CNT-1');
  });

  it('enriches SAG upload metadata with ATTACHED_TO_TASK typed_links alongside REFERENCES_DOC (deduped & <= 64)', () => {
    const docId = '650000000000000000007001';
    const meta = buildSagKnowledgeUploadMetadata({
      kind: 'WORK_REPORT',
      reportScope: 'MEMBER',
      frequency: 'WEEKLY',
      periodEnd: '2026-12-07T23:59:59.000Z',
      documentIds: [docId],
      verifiedTaskIds: [taskId1, taskId1.toUpperCase(), 'invalid-id', taskId2],
    });

    expect(meta.authorityTier).toBe(3);
    expect(meta.typedLinks).toEqual([
      {
        targetKind: 'LOGICAL_SOURCE',
        targetRefId: `continuum:project_document:${docId}`,
        edgeType: 'REFERENCES_DOC',
        weight: 1.0,
        occurredAt: '2026-12-07T23:59:59.000Z',
      },
      {
        targetKind: 'TASK',
        targetRefId: taskId1,
        edgeType: 'ATTACHED_TO_TASK',
        weight: 0.85,
        occurredAt: '2026-12-07T23:59:59.000Z',
      },
      {
        targetKind: 'TASK',
        targetRefId: taskId2,
        edgeType: 'ATTACHED_TO_TASK',
        weight: 0.85,
        occurredAt: '2026-12-07T23:59:59.000Z',
      },
    ]);
  });
});
