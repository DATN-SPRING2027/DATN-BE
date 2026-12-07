import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Types, type Connection } from 'mongoose';
import {
  KnowledgeOutboxConsumer,
  WORK_REPORT_VERIFIED_TASK_LINKS_REASON,
  buildSagKnowledgeUploadMetadata,
  extractVerifiedTaskIdsForVersion,
  type SagKnowledgeSyncTransport,
} from '../../infrastructure/outbox/knowledge-outbox.consumer';
import type { ProjectDocumentStorage } from '../../infrastructure/storage/project-document.storage';
import type { WorkNotesAuthorizationService } from '../work-notes-authorization.service';
import type { WorkNotesActor } from '../work-notes.types';
import { WorkReportAiService } from './work-report-ai.service';
import { WorkReportDraftSynthesizer } from './work-report-draft.synthesizer';
import { WorkReportDriftVerifier } from './work-report-drift.verifier';
import { WorkReportEmbeddingClient } from './work-report-embedding.client';
import { WorkReportEvidenceCollector } from './work-report-evidence.collector';
import { WorkReportLlmClient } from './work-report-llm.client';
import { WorkReportPeriodPulseService } from './work-report-period-pulse.service';
import type { WorkReportCollectedEvidence } from './work-report-ai.types';

function mockConfig(values: Record<string, unknown>): ConfigService {
  return {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
}

function getNested(obj: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object' && !Array.isArray(acc)) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, obj);
}

function setNested(obj: Record<string, unknown>, path: string, val: unknown) {
  const parts = path.split('.');
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (!cur[key] || typeof cur[key] !== 'object' || Array.isArray(cur[key])) {
      cur[key] = {};
    }
    cur = cur[key] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = val;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Types.ObjectId && b instanceof Types.ObjectId) {
    return a.toHexString() === b.toHexString();
  }
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  return a === b;
}

function matchesFilter(
  doc: Record<string, unknown>,
  filter: Record<string, unknown>,
): boolean {
  for (const [key, expected] of Object.entries(filter)) {
    if (key === '$and' && Array.isArray(expected)) {
      if (
        !expected.every((sub) =>
          matchesFilter(doc, sub as Record<string, unknown>),
        )
      ) {
        return false;
      }
      continue;
    }
    if (key === '$or' && Array.isArray(expected)) {
      if (
        !expected.some((sub) =>
          matchesFilter(doc, sub as Record<string, unknown>),
        )
      ) {
        return false;
      }
      continue;
    }
    const actual = getNested(doc, key);
    if (
      expected &&
      typeof expected === 'object' &&
      !(expected instanceof Types.ObjectId) &&
      !(expected instanceof Date) &&
      !Array.isArray(expected)
    ) {
      const ops = expected as Record<string, unknown>;
      if ('$exists' in ops) {
        const exists = actual !== undefined;
        if (Boolean(ops.$exists) !== exists) return false;
      }
      if ('$lte' in ops) {
        if (typeof actual !== 'number' || actual > Number(ops.$lte)) {
          return false;
        }
      }
      if ('$in' in ops && Array.isArray(ops.$in)) {
        if (!ops.$in.some((item) => sameValue(actual, item))) return false;
      }
      continue;
    }
    if (!sameValue(actual, expected)) return false;
  }
  return true;
}

describe('WorkReportAiService (ACL, Standalone Task Evidence, Version Consistency, Retry & SAG)', () => {
  const orgId = '650000000000000000000001';
  const projectId = '650000000000000000000011';
  const memberAId = '650000000000000000000101';
  const memberBId = '650000000000000000000102';
  const leaderAId = '650000000000000000000201';
  const leaderBId = '650000000000000000000202';
  const managerId = '650000000000000000000301';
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

  const memberBActor: WorkNotesActor = {
    ...memberAActor,
    userId: memberBId,
    userName: 'Member B',
  };

  const leaderAActor: WorkNotesActor = {
    userId: leaderAId,
    userName: 'Leader A',
    organizationId: orgId,
    projectId,
    canReview: true,
    canConfigure: true,
    isManager: false,
    isLeader: true,
    isProjectMember: true,
  };

  const leaderBActor: WorkNotesActor = {
    ...leaderAActor,
    userId: leaderBId,
    userName: 'Leader B',
  };

  const managerActor: WorkNotesActor = {
    userId: managerId,
    userName: 'Manager M',
    organizationId: orgId,
    projectId,
    canReview: true,
    canConfigure: true,
    isManager: true,
    isLeader: false,
    isProjectMember: false,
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
    taskEvidenceStatus: { available: true, source: 'MONOLITH_CONTRACT' },
  };

  function createHarness(options: {
    actor?: WorkNotesActor;
    authError?: Error;
    reportDoc?: Record<string, unknown> | null;
    reportDocs?: Record<string, unknown>[];
    initialVerifications?: Record<string, unknown>[];
    evidenceCollector?: WorkReportEvidenceCollector;
    aggregateCoverageResult?: Array<Record<string, unknown>>;
    retryOptions?: { maxAttempts?: number; baseDelayMs?: number };
  }) {
    const reportsStore: Record<string, unknown>[] = options.reportDocs
      ? options.reportDocs
      : options.reportDoc
        ? [options.reportDoc]
        : [];
    const verificationsStore: Record<string, unknown>[] = [
      ...(options.initialVerifications ?? []),
    ];
    const outboxStore: Record<string, unknown>[] = [];
    const reportUpdates: Array<{
      filter: unknown;
      update: unknown;
      matchedCount: number;
    }> = [];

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

    const evidenceCollector =
      options.evidenceCollector ??
      ({
        collectForPeriod: jest.fn().mockResolvedValue(sampleEvidence),
      } as unknown as WorkReportEvidenceCollector);

    const cfg = mockConfig({
      WORK_REPORT_AI_ENABLED: false,
      WORKNOTE_SECURITY_GATEWAY_MODE: 'enforce',
    });
    const embeddings = new WorkReportEmbeddingClient(cfg);
    const llm = new WorkReportLlmClient(cfg);

    const toSortKey = (val: unknown): string | number => {
      if (val instanceof Date) return val.getTime();
      if (val instanceof Types.ObjectId) return val.toHexString();
      if (typeof val === 'number') return val;
      if (typeof val === 'string') return val;
      return '';
    };
    const sortRows = (
      rows: Record<string, unknown>[],
      sortSpec?: Record<string, number>,
    ) => {
      if (!sortSpec) return [...rows];
      return [...rows].sort((a, b) => {
        for (const [field, dir] of Object.entries(sortSpec)) {
          const an = toSortKey(a[field]);
          const bn = toSortKey(b[field]);
          if (an !== bn) {
            return an < bn ? -dir : dir;
          }
        }
        return 0;
      });
    };

    const db = {
      collection: (name: string) => {
        if (name === 'work_reports') {
          return {
            findOne: jest
              .fn()
              .mockImplementation(
                (
                  filter: Record<string, unknown>,
                  opts?: { sort?: Record<string, number> },
                ) => {
                  const matched = sortRows(
                    reportsStore.filter((r) => matchesFilter(r, filter)),
                    opts?.sort,
                  );
                  return Promise.resolve(matched[0] ?? null);
                },
              ),
            updateOne: jest
              .fn()
              .mockImplementation(
                (
                  filter: Record<string, unknown>,
                  update: { $set?: Record<string, unknown> },
                ) => {
                  const target = reportsStore.find((r) =>
                    matchesFilter(r, filter),
                  );
                  if (!target) {
                    reportUpdates.push({ filter, update, matchedCount: 0 });
                    return Promise.resolve({
                      matchedCount: 0,
                      modifiedCount: 0,
                    });
                  }
                  if (update.$set) {
                    for (const [k, v] of Object.entries(update.$set)) {
                      setNested(target, k, v);
                    }
                  }
                  reportUpdates.push({ filter, update, matchedCount: 1 });
                  return Promise.resolve({
                    matchedCount: 1,
                    modifiedCount: 1,
                  });
                },
              ),
            find: jest
              .fn()
              .mockImplementation((filter: Record<string, unknown>) => {
                const matched = reportsStore.filter((r) =>
                  matchesFilter(r, filter),
                );
                return {
                  sort: (sortSpec: Record<string, number>) => {
                    const sorted = sortRows(matched, sortSpec);
                    return {
                      limit: (n: number) => ({
                        toArray: () => Promise.resolve(sorted.slice(0, n)),
                      }),
                      toArray: () => Promise.resolve(sorted),
                    };
                  },
                };
              }),
            aggregate: jest.fn().mockImplementation(() => ({
              toArray: () => {
                if (options.aggregateCoverageResult) {
                  return Promise.resolve(options.aggregateCoverageResult);
                }
                const memberDocs = reportsStore.filter(
                  (r) => (r.reportScope ?? 'MEMBER') === 'MEMBER',
                );
                const approvedCount = memberDocs.filter(
                  (r) => r.status === 'APPROVED',
                ).length;
                const pendingReviewCount = memberDocs.filter(
                  (r) => r.status === 'PENDING_REVIEW',
                ).length;
                const verifiedReportsCount = memberDocs.filter((r) => {
                  const aiVer = getNested(r, 'provenance.aiVerification') as
                    Record<string, unknown> | undefined;
                  const ver = Number(r.currentVersionNumber ?? 1);
                  return (
                    aiVer?.status === 'COMPLETED' &&
                    Number(aiVer?.reportVersion ?? 1) === ver
                  );
                }).length;
                return Promise.resolve([
                  {
                    totalReports: memberDocs.length,
                    approvedCount,
                    pendingReviewCount,
                    verifiedReportsCount,
                  },
                ]);
              },
            })),
          };
        }
        if (name === 'outbox_events') {
          return {
            findOne: jest
              .fn()
              .mockImplementation((filter: Record<string, unknown>) => {
                const matched = outboxStore.find((r) =>
                  matchesFilter(r, filter),
                );
                return Promise.resolve(matched ?? null);
              }),
            insertOne: jest
              .fn()
              .mockImplementation((doc: Record<string, unknown>) => {
                const stored = { _id: new Types.ObjectId(), ...doc };
                outboxStore.push(stored);
                return Promise.resolve({ insertedId: stored._id });
              }),
          };
        }
        return {
          insertOne: jest
            .fn()
            .mockImplementation((doc: Record<string, unknown>) => {
              verificationsStore.push({ ...doc });
              return Promise.resolve({ insertedId: doc._id });
            }),
          updateOne: jest
            .fn()
            .mockImplementation(
              (
                filter: Record<string, unknown>,
                update: { $set?: Record<string, unknown> },
                opts?: { upsert?: boolean },
              ) => {
                const idx = verificationsStore.findIndex((r) =>
                  matchesFilter(r, filter),
                );
                if (idx >= 0) {
                  verificationsStore[idx] = {
                    ...verificationsStore[idx],
                    ...(update.$set ?? {}),
                  };
                  return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
                }
                if (opts?.upsert) {
                  verificationsStore.push({
                    _id: filter._id,
                    ...(update.$set ?? {}),
                  });
                  return Promise.resolve({
                    matchedCount: 0,
                    modifiedCount: 0,
                    upsertedCount: 1,
                  });
                }
                return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
              },
            ),
          findOne: jest
            .fn()
            .mockImplementation(
              (
                filter: Record<string, unknown>,
                opts?: { sort?: Record<string, number> },
              ) => {
                const matched = sortRows(
                  verificationsStore.filter((r) => matchesFilter(r, filter)),
                  opts?.sort,
                );
                return Promise.resolve(matched[0] ?? null);
              },
            ),
          find: jest
            .fn()
            .mockImplementation((filter: Record<string, unknown>) => {
              const matched = verificationsStore.filter((r) =>
                matchesFilter(r, filter),
              );
              return {
                sort: (sortSpec: Record<string, number>) => ({
                  toArray: () => Promise.resolve(sortRows(matched, sortSpec)),
                }),
              };
            }),
        };
      },
    };

    const queueRuntime = {
      add: jest.fn().mockResolvedValue(undefined),
    };

    const service = new WorkReportAiService(
      auth,
      evidenceCollector,
      new WorkReportDraftSynthesizer(llm),
      new WorkReportDriftVerifier(embeddings, llm),
      new WorkReportPeriodPulseService(embeddings, llm),
      { db } as unknown as Connection,
      queueRuntime,
      options.retryOptions ?? { maxAttempts: 3, baseDelayMs: 0 },
    );

    return {
      service,
      db,
      reportsStore,
      insertedVerifications: verificationsStore,
      outboxStore,
      reportUpdates,
      queueRuntime,
    };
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
      actor: memberBActor,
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

  describe('Verification read & re-run ACL matrix (aligned with WorkNotesService)', () => {
    const makeReport = (scope: 'MEMBER' | 'LEADER', ownerId: string) => ({
      _id: new Types.ObjectId(reportId),
      organizationId: new Types.ObjectId(orgId),
      projectId: new Types.ObjectId(projectId),
      memberUserId: new Types.ObjectId(ownerId),
      reportScope: scope,
      status: 'PENDING_REVIEW',
      currentVersionNumber: 1,
      title: `${scope} Report`,
      contentMarkdown: '## Completed\n- Done [CNT-1].',
      periodStart: new Date('2026-12-01T00:00:00.000Z'),
      periodEnd: new Date('2026-12-07T23:59:59.000Z'),
    });

    it.each([
      ['MEMBER', memberAId, 'Author Member', memberAActor, true],
      ['MEMBER', memberAId, 'Other Member', memberBActor, false],
      ['MEMBER', memberAId, 'Leader', leaderAActor, true],
      ['MEMBER', memberAId, 'Manager', managerActor, true],
      ['LEADER', leaderAId, 'Author Leader', leaderAActor, true],
      ['LEADER', leaderAId, 'Other Leader', leaderBActor, false],
      ['LEADER', leaderAId, 'Member', memberAActor, false],
      ['LEADER', leaderAId, 'Manager', managerActor, true],
    ] as const)(
      'scope=%s: %s allowed=%s for getVerification and runVerification',
      async (scope, ownerId, _label, actor, allowed) => {
        const { service } = createHarness({
          actor,
          reportDoc: makeReport(scope, ownerId),
        });

        if (allowed) {
          await expect(
            service.getVerification({}, projectId, reportId),
          ).resolves.toBeNull();
          const record = await service.runVerification({}, projectId, reportId);
          expect(record.status).toBe('COMPLETED');
        } else {
          await expect(
            service.getVerification({}, projectId, reportId),
          ).rejects.toThrow(NotFoundException);
          await expect(
            service.runVerification({}, projectId, reportId),
          ).rejects.toThrow(NotFoundException);
        }
      },
    );
  });

  describe('Standalone microservice TASK_SERVICE_URL & EVIDENCE_UNAVAILABLE handling', () => {
    it('configures TASK_SERVICE_URL for capture in docker-compose.microservices.yml and Helm chart', () => {
      const repoRoot = join(__dirname, '..', '..', '..', '..', '..');
      const compose = readFileSync(
        join(repoRoot, 'docker-compose.microservices.yml'),
        'utf8',
      );
      const captureSection = compose
        .split('  capture:')[1]
        ?.split('  jira:')[0];
      expect(captureSection).toContain('TASK_SERVICE_URL: http://iam:3001');

      const helmTemplate = readFileSync(
        join(
          repoRoot,
          'charts',
          'continuum-ai',
          'templates',
          'domain-services.yaml',
        ),
        'utf8',
      );
      expect(helmTemplate).toContain('if eq $name "capture"');
      expect(helmTemplate).toContain('name: TASK_SERVICE_URL');
    });

    it('collects evidence via TASK_SERVICE_URL HTTP contract in standalone mode', async () => {
      const fetchMock = jest.fn<
        Promise<{ ok: boolean; json: () => Promise<unknown> }>,
        [unknown, unknown?]
      >(() =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve(sampleEvidence.taskSnapshot),
        }),
      );
      const collector = new WorkReportEvidenceCollector(
        mockConfig({ TASK_SERVICE_URL: 'http://iam:3001' }),
        undefined,
        undefined,
        undefined,
        fetchMock as unknown as typeof fetch,
      );

      const { service } = createHarness({
        actor: memberAActor,
        evidenceCollector: collector,
        reportDoc: {
          _id: new Types.ObjectId(reportId),
          organizationId: new Types.ObjectId(orgId),
          projectId: new Types.ObjectId(projectId),
          memberUserId: new Types.ObjectId(memberAId),
          status: 'PENDING_REVIEW',
          currentVersionNumber: 1,
          title: 'Báo cáo tuần',
          contentMarkdown: '## Hoàn thành\n- Đã hoàn thành [CNT-1].',
          periodStart: new Date('2026-12-01T00:00:00.000Z'),
          periodEnd: new Date('2026-12-07T23:59:59.000Z'),
        },
      });

      const record = await service.runVerification(
        { authorization: 'Bearer test-jwt' },
        projectId,
        reportId,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const calledUrl = fetchMock.mock.calls[0]?.[0];
      expect(String(calledUrl)).toContain(
        `http://iam:3001/internal/tasks/projects/${projectId}/work-report-evidence`,
      );
      expect(record.status).toBe('COMPLETED');
      expect(record.verifiedTaskIds).toEqual([taskId1]);
    });

    it('returns EVIDENCE_UNAVAILABLE (not COMPLETED) when TASK_SERVICE_URL is missing in standalone mode', async () => {
      const collector = new WorkReportEvidenceCollector(
        mockConfig({}),
        undefined,
        undefined,
        undefined,
        jest.fn() as typeof fetch,
      );

      const { service } = createHarness({
        actor: memberAActor,
        evidenceCollector: collector,
        reportDoc: {
          _id: new Types.ObjectId(reportId),
          organizationId: new Types.ObjectId(orgId),
          projectId: new Types.ObjectId(projectId),
          memberUserId: new Types.ObjectId(memberAId),
          status: 'PENDING_REVIEW',
          currentVersionNumber: 1,
          title: 'Báo cáo tuần',
          contentMarkdown: '## Hoàn thành\n- Đã hoàn thành [CNT-1].',
          periodStart: new Date('2026-12-01T00:00:00.000Z'),
          periodEnd: new Date('2026-12-07T23:59:59.000Z'),
        },
      });

      const record = await service.runVerification(
        { authorization: 'Bearer test-jwt' },
        projectId,
        reportId,
      );
      expect(record.status).toBe('EVIDENCE_UNAVAILABLE');
      expect(record.errorCode).toBe('TASK_SERVICE_URL_NOT_CONFIGURED');
      expect(record.verifiedTaskIds).toEqual([]);
    });

    it('returns EVIDENCE_UNAVAILABLE when standalone Task HTTP API returns 503', async () => {
      const fetchMock = jest.fn().mockResolvedValue({
        ok: false,
        status: 503,
        body: { cancel: jest.fn().mockResolvedValue(undefined) },
      });
      const collector = new WorkReportEvidenceCollector(
        mockConfig({ TASK_SERVICE_URL: 'http://iam:3001' }),
        undefined,
        undefined,
        undefined,
        fetchMock as typeof fetch,
      );

      const { service } = createHarness({
        actor: memberAActor,
        evidenceCollector: collector,
        reportDoc: {
          _id: new Types.ObjectId(reportId),
          organizationId: new Types.ObjectId(orgId),
          projectId: new Types.ObjectId(projectId),
          memberUserId: new Types.ObjectId(memberAId),
          status: 'PENDING_REVIEW',
          currentVersionNumber: 1,
          title: 'Báo cáo tuần',
          contentMarkdown: '## Hoàn thành\n- Đã hoàn thành [CNT-1].',
          periodStart: new Date('2026-12-01T00:00:00.000Z'),
          periodEnd: new Date('2026-12-07T23:59:59.000Z'),
        },
      });

      const record = await service.runVerification(
        { authorization: 'Bearer test-jwt' },
        projectId,
        reportId,
      );
      expect(record.status).toBe('EVIDENCE_UNAVAILABLE');
      expect(record.errorCode).toBe('TASK_EVIDENCE_HTTP_503');
      expect(record.verifiedTaskIds).toEqual([]);
    });
  });

  describe('Async submit decoupling, retry, and never-stuck-in-PENDING guarantees', () => {
    it('returns from triggerAsyncVerificationOnSubmit immediately before slow evidence collection resolves', async () => {
      let releaseEvidence!: (val: WorkReportCollectedEvidence) => void;
      const slowEvidence = new Promise<WorkReportCollectedEvidence>(
        (resolve) => {
          releaseEvidence = resolve;
        },
      );
      const collector = {
        collectForPeriod: jest.fn().mockReturnValue(slowEvidence),
      } as unknown as WorkReportEvidenceCollector;

      const reportDoc: Record<string, unknown> = {
        _id: new Types.ObjectId(reportId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberAId),
        status: 'PENDING_REVIEW',
        currentVersionNumber: 1,
        title: 'Báo cáo tuần',
        contentMarkdown: '## Hoàn thành\n- Đã hoàn thành [CNT-1].',
        periodStart: new Date('2026-12-01T00:00:00.000Z'),
        periodEnd: new Date('2026-12-07T23:59:59.000Z'),
      };

      const { service, insertedVerifications } = createHarness({
        actor: memberAActor,
        evidenceCollector: collector,
        reportDoc,
      });

      // Must resolve immediately without waiting for slowEvidence!
      await service.triggerAsyncVerificationOnSubmit({
        actor: memberAActor,
        headers: {},
        projectId,
        reportId,
      });
      expect(
        (
          (reportDoc.provenance as Record<string, unknown>)
            ?.aiVerification as Record<string, unknown>
        )?.status,
      ).toBe('PENDING');

      releaseEvidence(sampleEvidence);
      await service.waitForPendingVerifications();

      expect(insertedVerifications).toHaveLength(1);
      expect(insertedVerifications[0]?.status).toBe('COMPLETED');
      expect(insertedVerifications[0]?.verifiedTaskIds).toEqual([taskId1]);
    });

    it('retries transient evidence collection error and succeeds on retry', async () => {
      const collectMock = jest
        .fn()
        .mockRejectedValueOnce(new Error('Transient MongoDB timeout'))
        .mockResolvedValueOnce(sampleEvidence);

      const { service, insertedVerifications } = createHarness({
        actor: memberAActor,
        evidenceCollector: {
          collectForPeriod: collectMock,
        } as unknown as WorkReportEvidenceCollector,
        reportDoc: {
          _id: new Types.ObjectId(reportId),
          organizationId: new Types.ObjectId(orgId),
          projectId: new Types.ObjectId(projectId),
          memberUserId: new Types.ObjectId(memberAId),
          status: 'PENDING_REVIEW',
          currentVersionNumber: 1,
          title: 'Báo cáo tuần',
          contentMarkdown: '## Hoàn thành\n- Đã hoàn thành [CNT-1].',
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

      expect(collectMock).toHaveBeenCalledTimes(2);
      expect(insertedVerifications).toHaveLength(1);
      expect(insertedVerifications[0]?.status).toBe('COMPLETED');
    });

    it('transitions exact run out of PENDING into FAILED when evidence collection permanently fails', async () => {
      const collectMock = jest
        .fn()
        .mockRejectedValue(new Error('work_notes query failed'));

      const reportDoc: Record<string, unknown> = {
        _id: new Types.ObjectId(reportId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberAId),
        status: 'PENDING_REVIEW',
        currentVersionNumber: 1,
        title: 'Báo cáo tuần',
        contentMarkdown: '## Hoàn thành\n- Đã hoàn thành [CNT-1].',
        periodStart: new Date('2026-12-01T00:00:00.000Z'),
        periodEnd: new Date('2026-12-07T23:59:59.000Z'),
      };

      const { service, insertedVerifications } = createHarness({
        actor: memberAActor,
        evidenceCollector: {
          collectForPeriod: collectMock,
        } as unknown as WorkReportEvidenceCollector,
        reportDoc,
        retryOptions: { maxAttempts: 2, baseDelayMs: 0 },
      });

      await service.triggerAsyncVerificationOnSubmit({
        actor: memberAActor,
        headers: {},
        projectId,
        reportId,
      });
      await service.waitForPendingVerifications();

      expect(collectMock).toHaveBeenCalledTimes(2);
      expect(insertedVerifications).toHaveLength(1);
      expect(insertedVerifications[0]?.status).toBe('FAILED');
      expect(insertedVerifications[0]?.errorCode).toBe(
        'EVIDENCE_COLLECTION_FAILED',
      );
      const summary = (reportDoc.provenance as Record<string, unknown>)
        ?.aiVerification as Record<string, unknown>;
      expect(summary?.status).toBe('FAILED');
      expect(summary?.errorCode).toBe('EVIDENCE_COLLECTION_FAILED');
    });
  });

  describe('Version + verificationId consistency & idempotent late-arrival SAG sync', () => {
    it('prevents an older slow run from overwriting a newer run summary and binds GET to active run/version', async () => {
      let releaseFirst!: (val: WorkReportCollectedEvidence) => void;
      const firstPromise = new Promise<WorkReportCollectedEvidence>((res) => {
        releaseFirst = res;
      });
      const collectMock = jest
        .fn()
        .mockReturnValueOnce(firstPromise)
        .mockResolvedValueOnce(sampleEvidence);

      const reportDoc: Record<string, unknown> = {
        _id: new Types.ObjectId(reportId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberAId),
        status: 'PENDING_REVIEW',
        currentVersionNumber: 1,
        title: 'Báo cáo tuần',
        contentMarkdown: '## Hoàn thành\n- Đã hoàn thành [CNT-1].',
        periodStart: new Date('2026-12-01T00:00:00.000Z'),
        periodEnd: new Date('2026-12-07T23:59:59.000Z'),
      };

      const { service } = createHarness({
        actor: memberAActor,
        evidenceCollector: {
          collectForPeriod: collectMock,
        } as unknown as WorkReportEvidenceCollector,
        reportDoc,
      });

      // Start Run 1 (slow)
      await service.triggerAsyncVerificationOnSubmit({
        actor: memberAActor,
        headers: {},
        projectId,
        reportId,
      });
      // Start & complete Run 2 (fast)
      const run2 = await service.runVerification({}, projectId, reportId);
      expect(run2.status).toBe('COMPLETED');

      // Now finish Run 1 with FAILED/empty evidence AFTER Run 2 already completed
      releaseFirst({
        ...sampleEvidence,
        taskEvidenceStatus: {
          available: false,
          source: 'UNAVAILABLE',
          errorCode: 'TASK_EVIDENCE_HTTP_503',
          retryable: false,
        },
      });
      await service.waitForPendingVerifications();

      // Summary MUST still point to Run 2 (COMPLETED), NOT overwritten by Run 1!
      const summary = (reportDoc.provenance as Record<string, unknown>)
        ?.aiVerification as Record<string, unknown>;
      expect(summary?.verificationId).toBe(run2.verificationId);
      expect(summary?.status).toBe('COMPLETED');

      // GET verification MUST return Run 2, NOT Run 1!
      const fetched = await service.getVerification({}, projectId, reportId);
      expect(fetched?.verificationId).toBe(run2.verificationId);
      expect(fetched?.status).toBe('COMPLETED');

      // If report advances to v2, GET returns null (does not leak v1 verification)
      reportDoc.currentVersionNumber = 2;
      const fetchedV2 = await service.getVerification({}, projectId, reportId);
      expect(fetchedV2).toBeNull();
    });

    it('extractVerifiedTaskIdsForVersion rejects mismatched version or non-COMPLETED status', () => {
      expect(
        extractVerifiedTaskIdsForVersion(
          {
            aiVerification: {
              reportVersion: 1,
              status: 'COMPLETED',
              verifiedTaskIds: [taskId1],
            },
          },
          2,
        ),
      ).toBeUndefined();

      expect(
        extractVerifiedTaskIdsForVersion(
          {
            aiVerification: {
              reportVersion: 2,
              status: 'EVIDENCE_UNAVAILABLE',
              verifiedTaskIds: [taskId1],
            },
          },
          2,
        ),
      ).toBeUndefined();

      expect(
        extractVerifiedTaskIdsForVersion(
          {
            aiVerification: {
              reportVersion: 2,
              status: 'COMPLETED',
              verifiedTaskIds: [taskId2, taskId1],
            },
          },
          2,
        ),
      ).toEqual([taskId1, taskId2]);
    });

    it('enqueues idempotent late SAG enrichment when verification completes AFTER approval, and consumer skips duplicate syncs', async () => {
      const reportDoc: Record<string, unknown> = {
        _id: new Types.ObjectId(reportId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberAId),
        reviewedByUserId: new Types.ObjectId(leaderAId),
        reportScope: 'MEMBER',
        frequency: 'WEEKLY',
        status: 'APPROVED',
        currentVersionNumber: 1,
        title: 'Báo cáo tuần đã duyệt',
        contentMarkdown: '## Hoàn thành\n- Đã hoàn thành [CNT-1].',
        periodStart: new Date('2026-12-01T00:00:00.000Z'),
        periodEnd: new Date('2026-12-07T23:59:59.000Z'),
        reviewedAt: new Date('2026-12-07T10:00:00.000Z'),
        provenance: {
          knowledgeSync: {
            documentId: reportId,
            version: 1,
            status: 'INDEXED',
            verifiedTaskLinksHash: '',
          },
        },
      };

      const { service, outboxStore, queueRuntime } = createHarness({
        actor: leaderAActor,
        reportDoc,
      });

      const rec = await service.runVerification({}, projectId, reportId);
      expect(rec.status).toBe('COMPLETED');
      expect(rec.verifiedTaskIds).toEqual([taskId1]);
      expect(outboxStore).toHaveLength(1);
      expect(outboxStore[0]?.eventName).toBe('KNOWLEDGE_SOURCE_REPLACED');
      expect((outboxStore[0]?.payload as Record<string, unknown>)?.reason).toBe(
        WORK_REPORT_VERIFIED_TASK_LINKS_REASON,
      );
      expect(queueRuntime.add).toHaveBeenCalledTimes(1);

      // Re-running verification with the same verifiedTaskIds is idempotent (no duplicate outbox event!)
      await service.runVerification({}, projectId, reportId);
      expect(outboxStore).toHaveLength(1);

      // Now verify KnowledgeOutboxConsumer uploads ATTACHED_TO_TASK links with links-scoped idempotencyKey
      const uploadProjectDocument = jest.fn<
        Promise<{
          documentId: string;
          versionId: string;
          versionNo: number;
          status: string;
          searchStatus: string;
          knowledgeStatus: string;
          searchReady: boolean;
        }>,
        [
          {
            idempotencyKey: string;
            typedLinks?: Array<{ edgeType: string; targetRefId: string }>;
          },
        ]
      >(() =>
        Promise.resolve({
          documentId: 'sag-doc-1',
          versionId: 'sag-ver-1',
          versionNo: 2,
          status: 'RECEIVED',
          searchStatus: 'SEARCH_READY',
          knowledgeStatus: 'INDEXED',
          searchReady: true,
        }),
      );
      const transport: SagKnowledgeSyncTransport = {
        uploadProjectDocument,
        revokeProjectDocument: jest.fn(),
      };
      const storage = {
        put: jest.fn().mockResolvedValue(undefined),
        get: jest.fn(),
      } as unknown as ProjectDocumentStorage;

      const outboxEvents: Record<string, unknown>[] = [
        {
          _id: new Types.ObjectId(),
          eventName: 'KNOWLEDGE_SOURCE_APPROVED',
          aggregateType: 'WORK_REPORT',
          aggregateId: reportId,
          payload: { version: 1 },
          status: 'PUBLISHED',
          occurredAt: new Date('2026-12-07T10:00:00.000Z'),
        },
        ...outboxStore,
      ];

      const consumerConn = {
        collection: (name: string) => {
          if (name === 'work_reports') {
            return {
              findOne: jest.fn().mockResolvedValue(reportDoc),
              updateOne: jest
                .fn()
                .mockImplementation(
                  (
                    _filter: Record<string, unknown>,
                    update: { $set?: Record<string, unknown> },
                  ) => {
                    if (update.$set) {
                      for (const [k, v] of Object.entries(update.$set)) {
                        setNested(reportDoc, k, v);
                      }
                    }
                    return Promise.resolve({ modifiedCount: 1 });
                  },
                ),
            };
          }
          if (name === 'outbox_events') {
            return {
              findOne: jest
                .fn()
                .mockImplementation((filter: Record<string, unknown>) =>
                  Promise.resolve(
                    outboxEvents.find((e) => matchesFilter(e, filter)) ?? null,
                  ),
                ),
              updateOne: jest
                .fn()
                .mockImplementation(
                  (
                    filter: Record<string, unknown>,
                    update: { $set?: Record<string, unknown> },
                  ) => {
                    const row = outboxEvents.find((e) =>
                      matchesFilter(e, filter),
                    );
                    if (row && update.$set) {
                      for (const [k, v] of Object.entries(update.$set)) {
                        setNested(row, k, v);
                      }
                    }
                    return Promise.resolve({ modifiedCount: row ? 1 : 0 });
                  },
                ),
            };
          }
          return {
            findOne: jest.fn().mockResolvedValue(null),
            updateOne: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
          };
        },
      } as unknown as Connection;

      const consumer = new KnowledgeOutboxConsumer(
        consumerConn,
        mockConfig({}),
        storage,
        transport,
      );

      const firstOutcome = await (
        consumer as unknown as {
          executeWorkReportEvent: (
            event: Record<string, unknown>,
            leaseId: string,
            reportId: string,
            organizationId: string,
            projectId: string,
            version: number,
          ) => Promise<string>;
        }
      ).executeWorkReportEvent(
        outboxStore[0],
        'lease-1',
        reportId,
        orgId,
        projectId,
        1,
      );
      expect(firstOutcome).toBe('PUBLISHED');
      expect(uploadProjectDocument).toHaveBeenCalledTimes(1);
      const uploadedArg = uploadProjectDocument.mock.calls[0]?.[0];
      expect(uploadedArg?.idempotencyKey).toContain(
        `continuum:work_report:${reportId}:v1:links:`,
      );
      expect(uploadedArg?.typedLinks).toEqual([
        expect.objectContaining({
          edgeType: 'ATTACHED_TO_TASK',
          targetRefId: taskId1,
        }),
      ]);

      // Re-processing the same enrichment event skips idempotently because verifiedTaskLinksHash already matches!
      const secondOutcome = await (
        consumer as unknown as {
          executeWorkReportEvent: (
            event: Record<string, unknown>,
            leaseId: string,
            reportId: string,
            organizationId: string,
            projectId: string,
            version: number,
          ) => Promise<string>;
        }
      ).executeWorkReportEvent(
        outboxStore[0],
        'lease-2',
        reportId,
        orgId,
        projectId,
        1,
      );
      expect(secondOutcome).toBe('SKIPPED');
      expect(uploadProjectDocument).toHaveBeenCalledTimes(1);
    });
  });

  it('aggregates full-period coverage in MongoDB beyond the 100-report AI slice limit', async () => {
    const { service } = createHarness({
      actor: leaderAActor,
      reportDoc: {
        _id: new Types.ObjectId(reportId),
        organizationId: new Types.ObjectId(orgId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberAId),
        reportScope: 'MEMBER',
        status: 'PENDING_REVIEW',
        currentVersionNumber: 1,
        title: 'Báo cáo tuần',
        contentMarkdown:
          '## Vướng mắc\n- Bị nghẽn xử lý lỗi đồng bộ Redis cluster [CNT-2].',
        periodStart: new Date('2026-12-01T00:00:00.000Z'),
        periodEnd: new Date('2026-12-07T23:59:59.000Z'),
      },
      aggregateCoverageResult: [
        {
          totalReports: 135,
          approvedCount: 90,
          pendingReviewCount: 30,
          verifiedReportsCount: 80,
        },
      ],
    });

    const pulse = await service.getPeriodPulse({}, projectId);
    expect(pulse.coverage).toEqual({
      totalReports: 135,
      submittedCount: 120,
      approvedCount: 90,
      pendingReviewCount: 30,
      overdueOrDraftCount: 15,
      verifiedReportsCount: 80,
    });
    expect(pulse.blockerClusters).toHaveLength(1);
    expect(pulse.summaryMarkdown).toContain('120/135');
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
