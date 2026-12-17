import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

import { Types } from 'mongoose';
import type { AiChatRequestHeaders } from '../../integrations/ai-engine/ai-chat.types';
import type {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiObservabilityService,
  AiResolvedContext,
} from '../../integrations/ai-engine/shared-ai';
import type {
  KnowledgeGapDataCollector,
  CollectedKnowledgeGapBundle,
} from './knowledge-gap-data.collector';

import { KnowledgeGapExplanationService } from './knowledge-gap-explanation.service';
import {
  MongoKnowledgeGapRepository,
  type CreateDatn413GapInput,
  type FindingUpsertBatchStats,
  type KnowledgeGapAuditInput,
  type KnowledgeGapRepositoryPort,
  type ResolveDatn413GapInput,
  type UpdateDatn413GapInput,
} from './knowledge-gap.repository';
import type { EvaluatedGapCandidate } from './knowledge-gap.rules';
/* eslint-disable @typescript-eslint/require-await */
import { KnowledgeGapService } from './knowledge-gap.service';
import type {
  Datn413GapStatus,
  KnowledgeGapEvaluationStatus,
  KnowledgeGapFilterParams,
  KnowledgeGapRuleFamily,
  KnowledgeGapRunRecord,
  StoredDatn413GapRecord,
  StoredKnowledgeGapFinding,
} from './knowledge-gap.types';

const ORG_ID = '507f1f77bcf86cd799439011';
const PROJ_ID = '507f1f77bcf86cd799439012';
const HANDOVER_ID = '507f1f77bcf86cd799439020';
const TASK_ID = '507f1f77bcf86cd799439031';
const DOC_ID = '507f1f77bcf86cd799439041';
const LEADER_ID = '507f1f77bcf86cd799439081';
const MEMBER_ID = '507f1f77bcf86cd799439082';
const HEADERS: AiChatRequestHeaders = {
  authorization: 'Bearer test-token',
  requestId: 'req-g09-1',
};

class InMemoryKnowledgeGapRepository implements KnowledgeGapRepositoryPort {
  findings = new Map<string, StoredKnowledgeGapFinding>();
  runs = new Map<string, KnowledgeGapRunRecord>();
  records = new Map<string, StoredDatn413GapRecord>();
  audits: KnowledgeGapAuditInput[] = [];

  async acquireDetectionLease(input: {
    organizationId: string;
    projectId: string;
    handoverId: string | null;
    triggeredByUserId: string;
    startedAt: string;
  }): Promise<KnowledgeGapRunRecord> {
    const id = new Types.ObjectId().toHexString();
    const run: KnowledgeGapRunRecord = {
      id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      handoverId: input.handoverId,
      leaseKey: input.handoverId ? `handover:${input.handoverId}` : 'project',
      triggeredByUserId: input.triggeredByUserId,
      state: 'RUNNING',
      evaluationStatus: 'UNAVAILABLE',
      sourceAvailability: {
        HANDOVER: 'UNAVAILABLE',
        CAPTURE: 'UNAVAILABLE',
        CONFLICTS: 'UNAVAILABLE',
      },
      startedAt: input.startedAt,
      completedAt: null,
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    this.runs.set(id, run);
    return run;
  }

  async completeDetectionRun(input: {
    runId: string;
    state: 'COMPLETED' | 'FAILED';
    evaluationStatus: KnowledgeGapEvaluationStatus;
    sourceAvailability: Record<
      KnowledgeGapRuleFamily,
      'AVAILABLE' | 'UNAVAILABLE'
    >;
    completedAt: string;
  }): Promise<void> {
    const existing = this.runs.get(input.runId);
    if (!existing) return;
    this.runs.set(input.runId, {
      ...existing,
      state: input.state,
      evaluationStatus: input.evaluationStatus,
      sourceAvailability: input.sourceAvailability,
      completedAt: input.completedAt,
    });
  }

  async getLatestRun(
    organizationId: string,
    projectId: string,
  ): Promise<KnowledgeGapRunRecord | null> {
    const completed = [...this.runs.values()].filter(
      (r) =>
        r.organizationId === organizationId &&
        r.projectId === projectId &&
        r.state === 'COMPLETED',
    );
    return completed[completed.length - 1] ?? null;
  }

  async syncEvaluatedFindings(input: {
    organizationId: string;
    projectId: string;
    scopedHandoverId: string | null;
    runId: string;
    evaluatedAt: string;
    candidates: readonly EvaluatedGapCandidate[];
    evaluatedRuleFamilies: readonly KnowledgeGapRuleFamily[];
  }): Promise<FindingUpsertBatchStats> {
    let created = 0;
    let updated = 0;
    let reopened = 0;
    let cleared = 0;
    let unchanged = 0;

    const activeKeys = new Set<string>();
    const byKey = new Map<string, StoredKnowledgeGapFinding>();
    for (const f of this.findings.values()) {
      if (
        f.organizationId === input.organizationId &&
        f.projectId === input.projectId
      ) {
        byKey.set(f.findingKey, f);
      }
    }

    for (const cand of input.candidates) {
      activeKeys.add(cand.findingKey);
      const existing = byKey.get(cand.findingKey);
      if (!existing) {
        const id = new Types.ObjectId().toHexString();
        this.findings.set(id, {
          id,
          findingKey: cand.findingKey,
          organizationId: input.organizationId,
          projectId: input.projectId,
          handoverId: cand.handoverId,
          ruleId: cand.ruleId,
          ruleVersion: cand.ruleVersion,
          ruleFamily: cand.ruleFamily,
          category: cand.category,
          entityType: cand.entityType,
          entityId: cand.entityId,
          discriminator: cand.discriminator,
          statusClass: cand.statusClass,
          severity: cand.severity,
          severityReasonCode: cand.severityReasonCode,
          lifecycleState: 'ACTIVE',
          triggeringFacts: cand.triggeringFacts,
          evidenceRefs: cand.evidenceRefs.map((ref) => ({
            kind: ref.kind,
            id: ref.id,
            ...(ref.version !== undefined ? { version: ref.version } : {}),
            ...(ref.currentVersion !== undefined
              ? { currentVersion: ref.currentVersion }
              : {}),
            ...(ref.status !== undefined ? { status: ref.status } : {}),
            ...(ref.available !== undefined
              ? { available: ref.available }
              : {}),
          })),
          explanationCode: cand.explanationCode,
          explanationParams: cand.explanationParams,
          explanation: cand.explanation,
          recommendedRemediationCode: cand.recommendedRemediationCode,
          recommendedRemediation: cand.recommendedRemediation,
          firstDetectedAt: input.evaluatedAt,
          lastDetectedAt: input.evaluatedAt,
          clearedAt: null,
          reopenedAt: null,
          occurrenceCount: 1,
          lastEvaluationRunId: input.runId,
          version: 1,
          createdAt: input.evaluatedAt,
          updatedAt: input.evaluatedAt,
        });
        created += 1;
      } else if (existing.lifecycleState === 'CLEARED') {
        this.findings.set(existing.id, {
          ...existing,
          lifecycleState: 'REOPENED',
          reopenedAt: input.evaluatedAt,
          clearedAt: null,
          lastDetectedAt: input.evaluatedAt,
          occurrenceCount: existing.occurrenceCount + 1,
          version: existing.version + 1,
          updatedAt: input.evaluatedAt,
        });
        reopened += 1;
      } else {
        const changed =
          existing.severity !== cand.severity ||
          existing.statusClass !== cand.statusClass;
        this.findings.set(existing.id, {
          ...existing,
          severity: cand.severity,
          statusClass: cand.statusClass,
          triggeringFacts: cand.triggeringFacts,
          lastDetectedAt: input.evaluatedAt,
          version: changed ? existing.version + 1 : existing.version,
          updatedAt: input.evaluatedAt,
        });
        if (changed) updated += 1;
        else unchanged += 1;
      }
    }

    const familySet = new Set(input.evaluatedRuleFamilies);
    for (const existing of byKey.values()) {
      if (existing.lifecycleState === 'CLEARED') continue;
      if (activeKeys.has(existing.findingKey)) continue;
      if (!familySet.has(existing.ruleFamily)) {
        unchanged += 1;
        continue;
      }
      this.findings.set(existing.id, {
        ...existing,
        lifecycleState: 'CLEARED',
        clearedAt: input.evaluatedAt,
        version: existing.version + 1,
        updatedAt: input.evaluatedAt,
      });
      cleared += 1;
    }

    return { created, updated, reopened, cleared, unchanged };
  }

  async listFindings(
    organizationId: string,
    projectId: string,
    filters?: KnowledgeGapFilterParams,
  ): Promise<StoredKnowledgeGapFinding[]> {
    return [...this.findings.values()].filter((f) => {
      if (f.organizationId !== organizationId || f.projectId !== projectId) {
        return false;
      }
      if (filters?.handoverId && f.handoverId !== filters.handoverId) {
        return false;
      }
      if (filters?.ruleId && f.ruleId !== filters.ruleId) return false;
      if (filters?.severity && f.severity !== filters.severity) return false;
      if (filters?.statusClass && f.statusClass !== filters.statusClass) {
        return false;
      }
      if (
        filters?.lifecycleState &&
        filters.lifecycleState !== 'ALL' &&
        f.lifecycleState !== filters.lifecycleState
      ) {
        return false;
      }
      return true;
    });
  }

  async findFindingById(
    organizationId: string,
    projectId: string,
    findingId: string,
  ): Promise<StoredKnowledgeGapFinding | null> {
    const f = this.findings.get(findingId);
    if (
      !f ||
      f.organizationId !== organizationId ||
      f.projectId !== projectId
    ) {
      return null;
    }
    return f;
  }

  async updateFindingAfterRecheck(input: {
    organizationId: string;
    projectId: string;
    findingId: string;
    expectedVersion: number;
    candidate: EvaluatedGapCandidate | null;
    checkedAt: string;
  }): Promise<StoredKnowledgeGapFinding> {
    const existing = await this.findFindingById(
      input.organizationId,
      input.projectId,
      input.findingId,
    );
    if (!existing) throw new NotFoundException();
    if (existing.version !== input.expectedVersion) {
      throw new ConflictException({ code: 'STALE_CONTEXT' });
    }
    const next: StoredKnowledgeGapFinding = !input.candidate
      ? {
          ...existing,
          lifecycleState: 'CLEARED',
          clearedAt: input.checkedAt,
          version: existing.version + 1,
          updatedAt: input.checkedAt,
        }
      : {
          ...existing,
          lifecycleState:
            existing.lifecycleState === 'CLEARED'
              ? 'REOPENED'
              : existing.lifecycleState,
          reopenedAt:
            existing.lifecycleState === 'CLEARED'
              ? input.checkedAt
              : existing.reopenedAt,
          clearedAt:
            existing.lifecycleState === 'CLEARED' ? null : existing.clearedAt,
          occurrenceCount:
            existing.lifecycleState === 'CLEARED'
              ? existing.occurrenceCount + 1
              : existing.occurrenceCount,
          lastDetectedAt: input.checkedAt,
          version: existing.version + 1,
          updatedAt: input.checkedAt,
        };
    this.findings.set(existing.id, next);
    return next;
  }

  async bumpFindingVersionCas(input: {
    organizationId: string;
    projectId: string;
    findingId: string;
    expectedVersion: number;
  }): Promise<StoredKnowledgeGapFinding> {
    const existing = await this.findFindingById(
      input.organizationId,
      input.projectId,
      input.findingId,
    );
    if (!existing || existing.version !== input.expectedVersion) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message: 'Concurrent modification detected.',
      });
    }
    const next = { ...existing, version: existing.version + 1 };
    this.findings.set(existing.id, next);
    return next;
  }

  async createGapRecord(
    input: CreateDatn413GapInput,
  ): Promise<{ record: StoredDatn413GapRecord; replayed: boolean }> {
    if (input.idempotencyKey) {
      const replay = [...this.records.values()].find(
        (r) =>
          r.organizationId === input.organizationId &&
          r.projectId === input.projectId &&
          r.reportedByUserId === input.reportedByUserId &&
          r.idempotencyKey === input.idempotencyKey,
      );
      if (replay) return { record: replay, replayed: true };
    }
    const now = new Date().toISOString();
    const id = new Types.ObjectId().toHexString();
    const rec: StoredDatn413GapRecord = {
      id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      teamId: input.teamId ?? null,
      title: input.title,
      description: input.description,
      severity: input.severity,
      status: 'OPEN',
      reason: input.reason,
      sourceKind: input.sourceKind,
      sourceFindingId: input.sourceFindingId ?? null,
      reportedByUserId: input.reportedByUserId,
      assignedToUserId: input.assignedToUserId ?? null,
      references: input.references,
      resolutionOutcome: null,
      resolutionNote: null,
      resolvedByUserId: null,
      resolvedAt: null,
      resolutionReferences: [],
      retentionExpiresAt: null,
      idempotencyKey: input.idempotencyKey ?? null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(id, rec);
    return { record: rec, replayed: false };
  }

  async listGapRecords(
    organizationId: string,
    projectId: string,
    filters?: { status?: Datn413GapStatus; sourceFindingId?: string },
  ): Promise<StoredDatn413GapRecord[]> {
    return [...this.records.values()].filter((r) => {
      if (r.organizationId !== organizationId || r.projectId !== projectId) {
        return false;
      }
      if (filters?.status && r.status !== filters.status) return false;
      if (
        filters?.sourceFindingId &&
        r.sourceFindingId !== filters.sourceFindingId
      ) {
        return false;
      }
      return true;
    });
  }

  async findGapRecordById(
    organizationId: string,
    projectId: string,
    recordId: string,
  ): Promise<StoredDatn413GapRecord | null> {
    const rec = this.records.get(recordId);
    if (
      !rec ||
      rec.organizationId !== organizationId ||
      rec.projectId !== projectId
    ) {
      return null;
    }
    return rec;
  }

  async updateGapRecord(
    input: UpdateDatn413GapInput,
  ): Promise<StoredDatn413GapRecord> {
    const rec = await this.findGapRecordById(
      input.organizationId,
      input.projectId,
      input.recordId,
    );
    if (
      !rec ||
      rec.status === 'RESOLVED' ||
      rec.version !== input.expectedVersion
    ) {
      throw new ConflictException({ code: 'STALE_CONTEXT' });
    }
    const next: StoredDatn413GapRecord = {
      ...rec,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.assignedToUserId !== undefined
        ? { assignedToUserId: input.assignedToUserId }
        : {}),
      version: rec.version + 1,
      updatedAt: new Date().toISOString(),
    };
    this.records.set(rec.id, next);
    return next;
  }

  async resolveGapRecord(
    input: ResolveDatn413GapInput,
  ): Promise<StoredDatn413GapRecord> {
    const rec = await this.findGapRecordById(
      input.organizationId,
      input.projectId,
      input.recordId,
    );
    if (
      !rec ||
      rec.status === 'RESOLVED' ||
      rec.version !== input.expectedVersion
    ) {
      throw new ConflictException({ code: 'STALE_CONTEXT' });
    }
    const next: StoredDatn413GapRecord = {
      ...rec,
      status: 'RESOLVED',
      resolutionOutcome: 'RESOLVED',
      resolutionNote: input.resolutionNote,
      resolvedByUserId: input.resolvedByUserId,
      resolvedAt: input.resolvedAt,
      resolutionReferences: input.resolutionReferences,
      version: rec.version + 1,
      updatedAt: input.resolvedAt,
    };
    this.records.set(rec.id, next);
    return next;
  }

  async appendAudit(event: KnowledgeGapAuditInput): Promise<void> {
    this.audits.push(event);
  }
}

function makeResolvedContext(overrides: {
  userId?: string;
  isLeader?: boolean;
  isManager?: boolean;
}): AiResolvedContext {
  return {
    feature: 'KNOWLEDGE_GAP',
    requestId: 'req-g09-1',
    principal: {
      userId: overrides.userId ?? LEADER_ID,
      organizationId: ORG_ID,
      isProjectMember: true,
      isLeader: overrides.isLeader ?? true,
      isManager: overrides.isManager ?? false,
    },
    organizationId: ORG_ID,
    projectId: PROJ_ID,
    contextType: 'PROJECT',
    contextId: null,
    contextRevision: null,
    assignmentVersion: null,
    sourceScope: {
      level: 'PROJECT',
      projectIds: [PROJ_ID],
      preferTaskId: null,
      explicitSources: [],
    },
    resolvedAt: '2026-12-16T08:00:00.000Z',
  };
}

describe('KnowledgeGapService (G09 lifecycle, security, DATN-413, LLM fallback)', () => {
  let repo: InMemoryKnowledgeGapRepository;
  let gapEnabled: boolean;
  let explainEnabled: boolean;
  let currentContext: AiResolvedContext;
  let collectedBundle: CollectedKnowledgeGapBundle;
  let readableHandoverIdsForMember: Set<string>;
  let conflictAuthOutcome: 'AUTHORIZED' | 'DENIED';
  let groundedAnswerImpl: jest.Mock;
  let createTaskMock: jest.Mock;
  let syncDocMock: jest.Mock;
  let service: KnowledgeGapService;

  beforeEach(() => {
    repo = new InMemoryKnowledgeGapRepository();
    gapEnabled = true;
    explainEnabled = true;
    currentContext = makeResolvedContext({ userId: LEADER_ID, isLeader: true });
    readableHandoverIdsForMember = new Set<string>();
    conflictAuthOutcome = 'AUTHORIZED';

    collectedBundle = {
      input: {
        organizationId: ORG_ID,
        projectId: PROJ_ID,
        scopedHandoverId: null,
        evaluatedAt: '2026-12-16T08:00:00.000Z',
        sourceAvailability: {
          HANDOVER: 'AVAILABLE',
          CAPTURE: 'AVAILABLE',
          CONFLICTS: 'AVAILABLE',
        },
        handovers: [
          {
            handoverId: HANDOVER_ID,
            status: 'OPEN',
            departingUserId: 'user-a',
            successorUserId: 'user-b',
            assignedLeaderId: LEADER_ID,
            publishedRevisionId: null,
            publishedRevisionNumber: null,
            canComplete: false,
            selectedTasks: [
              {
                taskId: TASK_ID,
                key: 'DEV-10',
                status: 'IN_PROGRESS',
                priority: 'HIGH',
                confirmedNoteCount: 0,
                assigneeId: 'user-a',
              },
            ],
            items: [],
            pinnedSources: [],
            followUps: [],
            blockers: [],
          },
        ],
        captureSources: [],
        pendingTaskNotes: [],
        conflicts: [
          {
            id: 'conflict-1',
            status: 'PENDING_REVIEW',
            conflictSubtype: 'DIRECT_CONTRADICTION',
            sideADocumentId: 'sag-doc-secret',
            sideAVersionNo: 1,
            sideBDocumentId: 'sag-doc-open',
            sideBVersionNo: 1,
            updatedAt: '2026-12-16T08:00:00.000Z',
          },
        ],
      },
      metadata: {
        taskLabels: new Map([[TASK_ID, 'DEV-10 — Auth migration']]),
        handoverTitles: new Map([[HANDOVER_ID, 'Q4 Auth Handover']]),
        documentTitles: new Map([[DOC_ID, 'Architecture Doc']]),
        reportTitles: new Map(),
        canRetryBySourceKey: new Map(),
        readableHandoverIds: new Set([HANDOVER_ID]),
      },
    };

    const featureFlags = {
      isEnabled: (feature: string) =>
        feature === 'KNOWLEDGE_GAP'
          ? gapEnabled
          : feature === 'KNOWLEDGE_GAP_EXPLANATION'
            ? explainEnabled
            : false,
      assertEnabled: (feature: string) => {
        if (feature === 'KNOWLEDGE_GAP' && !gapEnabled) {
          throw new NotFoundException({ code: 'AI_FEATURE_DISABLED' });
        }
      },
    } as unknown as AiFeatureFlagsService;

    const contextResolver = {
      resolve: jest.fn(async () => currentContext),
    } as unknown as AiContextResolver;

    const collector = {
      collectForProject: jest.fn(async () => collectedBundle),
    } as unknown as KnowledgeGapDataCollector;

    groundedAnswerImpl = jest.fn(async () => ({
      answer: 'This task needs a Work Note before handover transfer.',
      disposition: 'answered',
      citations: [],
      evidence: [],
      reasonCode: null,
      degraded: false,
      revokedBySecurityGuard: false,
      authzFilteredCount: 0,
      timings: { retrievalMs: 10, modelMs: 20, e2eMs: 30 },
      usage: {
        inputTokens: 40,
        outputTokens: 15,
        cachedTokens: 0,
        requests: 1,
      },
      modelConfig: 'mock-llm',
    }));

    const evidenceService = {
      groundedAnswer: groundedAnswerImpl,
    } as unknown as AiEvidenceService;

    const observability = {
      startTimer: () => () => 5,
      record: jest.fn(),
    } as unknown as AiObservabilityService;

    const explanationService = new KnowledgeGapExplanationService(
      featureFlags,
      evidenceService,
      observability,
    );

    const handoverWorkflow = {
      listHandovers: jest.fn(async () => ({
        body: {
          data: currentContext.principal.isLeader
            ? [{ id: HANDOVER_ID, title: 'Q4 Auth Handover' }]
            : [...readableHandoverIdsForMember].map((id) => ({
                id,
                title: 'Q4 Auth Handover',
              })),
          nextCursor: null,
        },
      })),
      getHandover: jest.fn(async (_p: string, hId: string) => ({
        body: { handover: { id: hId, title: 'Q4 Auth Handover' } },
      })),
    };

    syncDocMock = jest.fn(async () => ({
      status: 'QUEUED',
      knowledgeAvailability: { indexState: 'QUEUED' },
    }));

    const workNotes = {
      getDocument: jest.fn(async (_h: unknown, _p: string, id: string) => ({
        id,
        title: 'Architecture Doc',
        knowledgeAvailability: {
          indexState: 'FAILED',
          canRetry: currentContext.principal.isLeader,
        },
      })),
      resolveContinuumSourcesBySagDocumentIds: jest.fn(async () => {
        const map = new Map();
        map.set(
          'sag-doc-secret',
          conflictAuthOutcome === 'AUTHORIZED'
            ? {
                outcome: 'AUTHORIZED',
                source: {
                  kind: 'PROJECT_DOCUMENT',
                  id: DOC_ID,
                  title: 'Secret Doc',
                  isRevoked: false,
                },
              }
            : { outcome: 'DENIED' },
        );
        map.set('sag-doc-open', {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'PROJECT_DOCUMENT',
            id: DOC_ID,
            title: 'Open Doc',
            isRevoked: false,
          },
        });
        return map;
      }),
      syncDocumentToSag: syncDocMock,
    };

    createTaskMock = jest.fn(async () => ({
      statusCode: 201,
      body: {
        id: '507f1f77bcf86cd799439091',
        key: 'DEV-99',
        title: 'Remediation Task',
        status: 'TODO',
      },
    }));

    const taskWorkspace = {
      getProjectTask: jest.fn(async () => ({
        statusCode: 200,
        body: { id: TASK_ID, key: 'DEV-10', title: 'Auth migration' },
      })),
      createProjectTask: createTaskMock,
    };

    const iamScope = {
      assertEligibleActiveProjectMember: jest.fn(async () => undefined),
    };

    service = new KnowledgeGapService(
      featureFlags,
      contextResolver,
      repo,
      collector,
      explanationService,
      observability,
      handoverWorkflow as never,
      workNotes as never,
      undefined,
      undefined,
      taskWorkspace as never,
      iamScope as never,
    );
  });

  it('rejects all endpoints with 404 AI_FEATURE_DISABLED when flag is off', async () => {
    gapEnabled = false;
    await expect(service.listFindings(HEADERS, PROJ_ID, {})).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.runDetection(HEADERS, PROJ_ID, {})).rejects.toThrow(
      NotFoundException,
    );
  });

  it('C-07 & C-10: idempotent duplicate detection, live recheck clear after note added, and reopen on recurrence', async () => {
    const run1 = await service.runDetection(HEADERS, PROJ_ID, {});
    expect(run1.generationCalls).toBe(0);
    expect(run1.stats.created).toBe(2); // GAP-01 + GAP-07
    expect(repo.findings.size).toBe(2);
    // Must NOT auto-create formal DATN-413 gap records (OD-G09-01)
    expect(repo.records.size).toBe(0);

    const gap01First = run1.list.findings.find((f) => f.ruleId === 'GAP-01')!;
    expect(gap01First.lifecycleState).toBe('ACTIVE');

    // Duplicate run -> exact same stable id & zero duplicates
    const run2 = await service.runDetection(HEADERS, PROJ_ID, {});
    expect(run2.stats.created).toBe(0);
    expect(run2.stats.unchanged).toBe(2);
    expect(repo.findings.size).toBe(2);
    const gap01Second = run2.list.findings.find((f) => f.ruleId === 'GAP-01')!;
    expect(gap01Second.id).toBe(gap01First.id);
    expect(gap01Second.findingKey).toBe(gap01First.findingKey);

    // Knowledge added (confirmedNoteCount becomes 1) -> recheck clears finding
    collectedBundle = {
      ...collectedBundle,
      input: {
        ...collectedBundle.input,
        handovers: [
          {
            ...collectedBundle.input.handovers[0],
            selectedTasks: [
              {
                ...collectedBundle.input.handovers[0].selectedTasks[0],
                confirmedNoteCount: 1,
              },
            ],
          },
        ],
      },
    };
    const rechecked = await service.recheckFinding(
      HEADERS,
      PROJ_ID,
      gap01First.id,
    );
    expect(rechecked.conditionStillPresent).toBe(false);
    expect(rechecked.previousState).toBe('ACTIVE');
    expect(rechecked.currentState).toBe('CLEARED');

    // Condition recurs (note deleted -> count back to 0) -> finding reopens with same ID!
    collectedBundle = {
      ...collectedBundle,
      input: {
        ...collectedBundle.input,
        handovers: [
          {
            ...collectedBundle.input.handovers[0],
            selectedTasks: [
              {
                ...collectedBundle.input.handovers[0].selectedTasks[0],
                confirmedNoteCount: 0,
              },
            ],
          },
        ],
      },
    };
    const run3 = await service.runDetection(HEADERS, PROJ_ID, {});
    expect(run3.stats.reopened).toBe(1);
    const reopened = run3.list.findings.find((f) => f.id === gap01First.id)!;
    expect(reopened.lifecycleState).toBe('REOPENED');
    expect(reopened.occurrenceCount).toBe(2);
  });

  it('C-11b: does NOT clear existing findings when Capture/Conflicts service becomes unavailable', async () => {
    await service.runDetection(HEADERS, PROJ_ID, {});
    collectedBundle = {
      ...collectedBundle,
      input: {
        ...collectedBundle.input,
        sourceAvailability: {
          HANDOVER: 'AVAILABLE',
          CAPTURE: 'AVAILABLE',
          CONFLICTS: 'UNAVAILABLE',
        },
        conflicts: [],
      },
    };
    const outageRun = await service.runDetection(HEADERS, PROJ_ID, {});
    expect(outageRun.evaluationStatus).toBe('PARTIAL_UNAVAILABLE');
    const existingConflict = outageRun.list.findings.find(
      (f) => f.entityType === 'CONFLICT',
    );
    const outageNotice = outageRun.list.findings.find(
      (f) => f.statusClass === 'EVALUATION_UNAVAILABLE',
    );
    expect(existingConflict?.lifecycleState).toBe('ACTIVE'); // preserved!
    expect(outageNotice?.ruleId).toBe('GAP-07');
  });

  it('C-09 & C-12: blocks Member from POST /detect (403), hides unauthorized Handover/Conflict findings (404 on detail), and sets projectSummary=null', async () => {
    const run = await service.runDetection(HEADERS, PROJ_ID, {});
    const handoverFinding = run.list.findings.find(
      (f) => f.ruleId === 'GAP-01',
    )!;
    const conflictFinding = run.list.findings.find(
      (f) => f.ruleId === 'GAP-07',
    )!;

    // Switch to regular Project Member with NO Handover access and DENIED conflict source
    currentContext = makeResolvedContext({
      userId: MEMBER_ID,
      isLeader: false,
    });
    readableHandoverIdsForMember = new Set();
    conflictAuthOutcome = 'DENIED';

    // Member cannot trigger detection (OD-G09-03)
    await expect(service.runDetection(HEADERS, PROJ_ID, {})).rejects.toThrow(
      ForbiddenException,
    );

    // Member list sees 0 unauthorized findings and NEVER receives project-wide totals
    const memberList = await service.listFindings(HEADERS, PROJ_ID, {});
    expect(memberList.scopeLevel).toBe('ENTITY_SCOPED');
    expect(memberList.projectSummary).toBeNull();
    expect(memberList.canRunDetection).toBe(false);
    expect(memberList.findings).toHaveLength(0);

    // Direct detail/recheck on unreadable findings returns uniform 404 (no IDOR oracle)
    await expect(
      service.getFindingDetail(HEADERS, PROJ_ID, handoverFinding.id),
    ).rejects.toThrow(NotFoundException);
    await expect(
      service.getFindingDetail(HEADERS, PROJ_ID, conflictFinding.id),
    ).rejects.toThrow(NotFoundException);
    await expect(
      service.recheckFinding(HEADERS, PROJ_ID, handoverFinding.id),
    ).rejects.toThrow(NotFoundException);
  });

  it('C-08, C-08b, C-09: enforces explicit remediation CAS 409 STALE_CONTEXT, Leader-only remediation task, and DATN-413 strict lifecycle (no IGNORED, no reopen)', async () => {
    const run = await service.runDetection(HEADERS, PROJ_ID, {});
    const gap01 = run.list.findings.find((f) => f.ruleId === 'GAP-01')!;

    // First confirm succeeds -> creates formal DATN-413 record
    const rem1 = await service.remediateFinding(
      HEADERS,
      PROJ_ID,
      gap01.id,
      {
        action: 'CREATE_GAP_RECORD',
        expectedVersion: gap01.version,
        title: 'Document auth migration task',
        description: 'Add confirmed Work Note before transfer.',
      },
      'idem-key-1',
    );
    expect(rem1.outcome).toBe('CREATED');
    expect(rem1.createdGapRecord?.status).toBe('OPEN');
    const recordId = rem1.createdGapRecord!.id;

    // Concurrent second confirm with stale expectedVersion -> 409 STALE_CONTEXT (C-08b)
    await expect(
      service.remediateFinding(HEADERS, PROJ_ID, gap01.id, {
        action: 'CREATE_GAP_RECORD',
        expectedVersion: gap01.version,
      }),
    ).rejects.toThrow(ConflictException);

    // DATN-413 rejects IGNORED status
    await expect(
      service.updateGapRecord(HEADERS, PROJ_ID, recordId, {
        expectedVersion: 1,
        status: 'IGNORED',
      }),
    ).rejects.toThrow(BadRequestException);

    // Assign & progress OPEN -> IN_PROGRESS
    const updated = await service.updateGapRecord(HEADERS, PROJ_ID, recordId, {
      expectedVersion: 1,
      status: 'IN_PROGRESS',
      assignedToUserId: MEMBER_ID,
    });
    expect(updated.status).toBe('IN_PROGRESS');
    expect(updated.version).toBe(2);

    // Resolve requires note + valid ref (or >=15-char explanation)
    await expect(
      service.resolveGapRecord(HEADERS, PROJ_ID, recordId, {
        expectedVersion: 2,
        resolutionNote: 'Fixed',
        references: [],
      }),
    ).rejects.toThrow(BadRequestException);

    const resolved = await service.resolveGapRecord(
      HEADERS,
      PROJ_ID,
      recordId,
      {
        expectedVersion: 2,
        resolutionNote:
          'Confirmed task note added and verified by Team Leader.',
        references: [{ kind: 'TASK', id: TASK_ID }],
      },
    );
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.resolutionOutcome).toBe('RESOLVED');
    expect(resolved.resolvedByUserId).toBe(LEADER_ID);

    // Concurrent resolve or reopen attempt rejected (409)
    await expect(
      service.resolveGapRecord(HEADERS, PROJ_ID, recordId, {
        expectedVersion: 2,
        resolutionNote: 'Duplicate resolve attempt with stale version.',
        references: [{ kind: 'TASK', id: TASK_ID }],
      }),
    ).rejects.toThrow(ConflictException);
    await expect(
      service.updateGapRecord(HEADERS, PROJ_ID, recordId, {
        expectedVersion: resolved.version,
        status: 'OPEN',
      }),
    ).rejects.toThrow(ConflictException);

    // Member cannot create remediation task (403)
    currentContext = makeResolvedContext({
      userId: MEMBER_ID,
      isLeader: false,
    });
    readableHandoverIdsForMember = new Set([HANDOVER_ID]);
    const refreshedGap01 = await service.getFindingDetail(
      HEADERS,
      PROJ_ID,
      gap01.id,
    );
    await expect(
      service.remediateFinding(HEADERS, PROJ_ID, gap01.id, {
        action: 'CREATE_REMEDIATION_TASK',
        expectedVersion: refreshedGap01.version,
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(createTaskMock).not.toHaveBeenCalled();
  });

  it('C-11: degrades gracefully when LLM provider throws or flag is off without mutating finding state', async () => {
    const run = await service.runDetection(HEADERS, PROJ_ID, {});
    const gap01 = run.list.findings.find((f) => f.ruleId === 'GAP-01')!;

    groundedAnswerImpl.mockRejectedValueOnce(
      new Error('LLM connection refused'),
    );
    const expDown = await service.explainFinding(HEADERS, PROJ_ID, gap01.id);
    expect(expDown.aiExplanationAvailable).toBe(false);
    expect(expDown.reasonCode).toBe('AI_MODEL_UNAVAILABLE');
    expect(expDown.deterministicExplanation).toBe(gap01.explanation);
    expect(expDown.statusClass).toBe('CONFIRMED_VIOLATION');
    expect(expDown.severity).toBe('HIGH');

    explainEnabled = false;
    const expDisabled = await service.explainFinding(
      HEADERS,
      PROJ_ID,
      gap01.id,
    );
    expect(expDisabled.aiExplanationAvailable).toBe(false);
    expect(expDisabled.reasonCode).toBe('AI_FEATURE_DISABLED');
    expect(expDisabled.deterministicExplanation).toBe(gap01.explanation);
  });

  it('provides single-source-of-truth HandoverKnowledgeGapsSnapshot for G10 Copilot', async () => {
    await service.runDetection(HEADERS, PROJ_ID, {});
    const snap = await service.getFindingsForHandover(
      HEADERS,
      PROJ_ID,
      HANDOVER_ID,
    );
    expect(snap.featureEnabled).toBe(true);
    expect(snap.handoverId).toBe(HANDOVER_ID);
    expect(snap.findings).toHaveLength(1);
    expect(snap.findings[0].ruleId).toBe('GAP-01');
    expect(snap.counts.confirmedViolation).toBe(1);

    gapEnabled = false;
    const disabledSnap = await service.getFindingsForHandover(
      HEADERS,
      PROJ_ID,
      HANDOVER_ID,
    );
    expect(disabledSnap.featureEnabled).toBe(false);
    expect(disabledSnap.findings).toHaveLength(0);
  });

  it('B03: blocks unauthorized read-only member and empty/version-only PATCH without mutating version, updatedAt, or audit', async () => {
    const created = await service.createGapRecord(
      HEADERS,
      PROJ_ID,
      {
        title: 'Unmodified gap summary',
        description: 'Needs documentation before successor onboarding.',
        severity: 'MEDIUM',
        reason: 'REQUIRED_KNOWLEDGE_MISSING',
      },
      'b03-create-key',
    );
    const recordId = created.record.id;
    const beforeUpdatedAt = created.record.updatedAt;
    const auditBefore = repo.audits.length;

    // 1. Read-only Member (neither leader, creator, nor assignee) sending
    //    empty or version-only PATCH must get 403 KNOWLEDGE_GAP_UPDATE_FORBIDDEN
    //    and MUST NOT mutate version, updatedAt, or append an ALLOW audit.
    currentContext = makeResolvedContext({
      userId: MEMBER_ID,
      isLeader: false,
    });
    await expect(
      service.updateGapRecord(HEADERS, PROJ_ID, recordId, {
        expectedVersion: 1,
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(repo.records.get(recordId)?.version).toBe(1);
    expect(repo.records.get(recordId)?.updatedAt).toBe(beforeUpdatedAt);
    expect(repo.audits).toHaveLength(auditBefore);

    // 2. Authorized Leader sending empty/version-only PATCH must get 400
    //    VALIDATION_FAILED and preserve version, updatedAt, and audit log.
    currentContext = makeResolvedContext({
      userId: LEADER_ID,
      isLeader: true,
    });
    await expect(
      service.updateGapRecord(HEADERS, PROJ_ID, recordId, {
        expectedVersion: 1,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(repo.records.get(recordId)?.version).toBe(1);
    expect(repo.records.get(recordId)?.updatedAt).toBe(beforeUpdatedAt);
    expect(repo.audits).toHaveLength(auditBefore);

    // 3. Direct repository defense-in-depth guard also rejects no-op PATCH
    //    without incrementing version or touching updatedAt.
    const repoGuard = new MongoKnowledgeGapRepository(undefined, undefined);
    await expect(
      repoGuard.updateGapRecord({
        organizationId: ORG_ID,
        projectId: PROJ_ID,
        recordId,
        expectedVersion: 1,
      }),
    ).rejects.toThrow(BadRequestException);
  });
});
