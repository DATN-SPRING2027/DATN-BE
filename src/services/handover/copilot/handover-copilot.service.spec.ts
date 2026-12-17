import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import type {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiObservabilityService,
  AiResolvedContext,
} from '../../../integrations/ai-engine/shared-ai';
import type {
  EvaluatedHandoverSource,
  HandoverCaptureSourceService,
} from '../../capture/application/handover-capture-source.service';
import type { HandoverIamScopeService } from '../../iam/application/projects/handover-iam-scope.service';
import type { HandoverLifecycleSourceService } from '../../lifecycle/application/handover-lifecycle-source.service';
import type { HandoverDetailDto } from '../application/handover.types';
import type { HandoverWorkflowService } from '../application/handover-workflow.service';
import type { HandoverCopilotRepository } from './handover-copilot.repository';
import { HandoverCopilotService } from './handover-copilot.service';
import type {
  HandoverCopilotGapReader,
  StoredCopilotPlanDoc,
} from './handover-copilot.types';

const ORG_ID = '651000000000000000000001';
const PROJ_ID = '652000000000000000000001';
const HO_ID = '653000000000000000000001';
const REV_1 = '654000000000000000000001';
const REV_2 = '654000000000000000000002';
const ITEM_1 = '655000000000000000000001';
const DOC_1 = '656000000000000000000001';
const DOC_REVOKED = '656000000000000000000002';
const TASK_1 = '657000000000000000000001';
const PLAN_1 = '658000000000000000000001';
const USER_A = '65900000000000000000000a';
const USER_B = '65900000000000000000000b';
const USER_B2 = '6590000000000000000000b2';
const USER_D = '65900000000000000000000d';
const USER_C = '65900000000000000000000c';

function makeResolvedContext(
  userId: string,
  isLeader = false,
): AiResolvedContext {
  return {
    feature: 'HANDOVER_COPILOT',
    requestId: 'req-1',
    principal: {
      userId,
      organizationId: ORG_ID,
      isProjectMember: true,
      isLeader,
      isManager: false,
    },
    organizationId: ORG_ID,
    projectId: PROJ_ID,
    contextType: 'HANDOVER',
    contextId: HO_ID,
    contextRevision: null,
    assignmentVersion: null,
    sourceScope: {
      level: 'PROJECT',
      projectIds: [PROJ_ID],
      preferTaskId: null,
      explicitSources: [],
    },
    resolvedAt: '2026-12-16T00:00:00.000Z',
  };
}

function makeHandoverDetail(
  overrides: Partial<HandoverDetailDto['handover']> = {},
): HandoverDetailDto {
  const handover = {
    id: HO_ID,
    projectId: PROJ_ID,
    teamId: null,
    departingUserId: USER_A,
    assignedLeaderId: USER_D,
    successorUserId: USER_B,
    assignmentVersion: 1,
    title: 'Payments API Handover',
    version: 4,
    status: 'OPEN' as const,
    publishedRevisionId: REV_1,
    draftVersion: 2,
    targetCompletionDate: '2026-12-31T00:00:00.000Z',
    overdue: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  };
  return {
    handover,
    publishedRevision: handover.publishedRevisionId
      ? {
          id: handover.publishedRevisionId,
          handoverId: HO_ID,
          number: handover.publishedRevisionId === REV_2 ? 2 : 1,
          publishedAt: '2026-12-10T00:00:00.000Z',
          publishedBy: USER_D,
          isCurrent: true,
          items: [
            {
              itemId: ITEM_1,
              access: 'AVAILABLE',
              contentVersion: 1,
              title: 'Payment Webhook Architecture',
              body: 'Signature validation and retries.',
              isRequired: true,
              evidenceRequired: false,
              requirement: 'Understand retry semantics',
              sources: [
                { kind: 'PROJECT_DOCUMENT', id: DOC_1, version: '1' },
                {
                  kind: 'TASK_NOTE',
                  id: '656000000000000000000099',
                  version: '1',
                },
              ],
              citations: [],
              contentReview: 'GAP_REMAINS',
              acknowledgement: 'PENDING',
              evidenceReview: 'NOT_REQUIRED',
              optionalExceptionAccepted: false,
              sourceState: 'CURRENT',
            },
          ],
        }
      : null,
    capabilities: ['READ', 'RECEIVE', 'FOLLOW_UP', 'REVIEW', 'MANAGE'],
    requiredPendingCount: 1,
    canComplete: false,
    participantView: {
      role: 'SUCCESSOR',
      packageAccepted: false,
      canQuickAccept: true,
      tasks: [
        {
          id: TASK_1,
          key: 'PAY-1',
          title: 'Harden webhook retries',
          status: 'IN_PROGRESS',
          priority: 'HIGH',
          dueDate: '2026-12-28T00:00:00.000Z',
          disposition: 'DEPARTING',
          canAddNote: false,
          hasNote: false,
          noteCount: 0,
        },
      ],
      sources: [],
    },
    postAcceptanceWorkspace: {
      acceptance: {
        accepted: false,
        acceptedAt: null,
        revisionId: REV_1,
        revisionNumber: 1,
        assignmentVersion: handover.assignmentVersion,
      },
      lifecycleStage: 'AWAITING_ACCEPTANCE',
      taskSummary: {
        selectedCount: 1,
        transferredCount: 0,
        pendingCount: 1,
        alreadyAssignedCount: 0,
        conflictCount: 0,
        unknownCount: 0,
        liveTerminalCount: 0,
      },
      taskItems: [
        {
          taskId: TASK_1,
          key: 'PAY-1',
          title: 'Harden webhook retries',
          liveStatus: 'IN_PROGRESS',
          liveAssigneeScope: 'DEPARTING',
          ownedBySuccessor: false,
          transferState: 'PENDING',
          noteCount: 0,
        },
      ],
      sourceHealth: {
        totalPinnedCount: 1,
        readableCurrentCount: 1,
        driftedCount: 0,
        revokedCount: 0,
        indexedCount: 1,
        pendingIndexCount: 0,
      },
      followUpSummary: {
        openCount: 0,
        myOpenCount: 0,
        resolvedCount: 0,
        items: [],
      },
      blockers: ['PACKAGE_NOT_ACCEPTED_BY_CURRENT_SUCCESSOR'],
      nextActions: ['ACCEPT_PACKAGE'],
    },
  };
}

function makeStoredPlan(
  overrides: Partial<StoredCopilotPlanDoc> = {},
): StoredCopilotPlanDoc {
  return {
    _id: new Types.ObjectId(PLAN_1),
    schemaVersion: 1,
    organizationId: new Types.ObjectId(ORG_ID),
    projectId: new Types.ObjectId(PROJ_ID),
    handoverId: new Types.ObjectId(HO_ID),
    revisionId: new Types.ObjectId(REV_1),
    revisionNumber: 1,
    assignmentVersion: 1,
    successorUserId: USER_B,
    planVersion: 1,
    status: 'ACTIVE',
    generatedByUserId: USER_B,
    generatedByRole: 'SUCCESSOR',
    generatedAt: new Date('2026-12-15T10:00:00.000Z'),
    configIdentity: {
      policyVersion: 'g10-copilot-v1',
      generationMode: 'DETERMINISTIC',
      modelConfig: null,
      sagAssistUsed: false,
      g09Integrated: true,
    },
    evidenceDeps: [
      {
        kind: 'PROJECT_DOCUMENT',
        id: DOC_1,
        version: '1',
        documentVersionId: 'dv-1',
      },
      {
        kind: 'PROJECT_DOCUMENT',
        id: DOC_REVOKED,
        version: '1',
        documentVersionId: 'dv-revoked',
      },
    ],
    evidenceFingerprint: 'a'.repeat(64),
    readingSteps: [
      {
        stepId: '111111111111111111111111',
        order: 1,
        category: 'ARCHITECTURE',
        priority: 'CRITICAL',
        sourceKind: 'PROJECT_DOCUMENT',
        sourceId: DOC_1,
        sourceVersion: '1',
        documentVersionId: 'dv-1',
        relatedTaskIds: [TASK_1],
        relatedItemId: ITEM_1,
        reasonCode: 'REQUIRED_REVISION_EVIDENCE',
        isPinnedInRevision: true,
      },
      {
        stepId: '222222222222222222222222',
        order: 2,
        category: 'API_CONTRACTS',
        priority: 'HIGH',
        sourceKind: 'PROJECT_DOCUMENT',
        sourceId: DOC_REVOKED,
        sourceVersion: '1',
        documentVersionId: 'dv-revoked',
        relatedTaskIds: [],
        relatedItemId: null,
        reasonCode: 'API_CONTRACT_REFERENCE',
        isPinnedInRevision: true,
      },
    ],
    review: {
      status: 'NOT_REVIEWED',
      reviewedByUserId: null,
      reviewedAt: null,
      reviewNote: null,
      reviewedPlanVersion: null,
    },
    reviewHistory: [],
    createdAt: new Date('2026-12-15T10:00:00.000Z'),
    updatedAt: new Date('2026-12-15T10:00:00.000Z'),
    ...overrides,
  };
}

function buildHarness(
  options: {
    flagEnabled?: boolean;
    actorUserId?: string;
    actorIsLeader?: boolean;
    detail?: HandoverDetailDto;
    planForSuccessor?: StoredCopilotPlanDoc | null;
    latestPlanForHandover?: StoredCopilotPlanDoc | null;
    planById?: StoredCopilotPlanDoc | null;
    sourceMap?: Record<string, EvaluatedHandoverSource>;
    captureThrows?: boolean;
    gapReader?: HandoverCopilotGapReader;
    evidenceRetrieveThrows?: boolean;
  } = {},
) {
  const actorId = options.actorUserId ?? USER_B;
  const isLeader = options.actorIsLeader ?? false;
  const detail = options.detail ?? makeHandoverDetail();

  const featureFlags = {
    assertEnabled: jest.fn(() => {
      if (options.flagEnabled === false) {
        throw new NotFoundException({
          code: 'AI_FEATURE_DISABLED',
          message: 'This AI feature is not enabled.',
        });
      }
    }),
  };

  const contextResolver = {
    resolve: jest
      .fn()
      .mockResolvedValue(makeResolvedContext(actorId, isLeader)),
    withObjectContext: jest.fn(
      (ctx: AiResolvedContext, obj: Partial<AiResolvedContext>) => ({
        ...ctx,
        ...obj,
      }),
    ),
  } as unknown as AiContextResolver;

  const evidenceService = {
    retrieve: jest.fn(() => {
      if (options.evidenceRetrieveThrows) {
        return Promise.reject(new Error('SAG offline'));
      }
      return Promise.resolve({
        items: [],
        disposition: 'NO_EVIDENCE' as const,
        reasonCode: 'NO_AUTHORIZED_EVIDENCE' as const,
        degraded: false,
        authzFilteredCount: 0,
        timings: { retrievalMs: 5, authorizationMs: 2, e2eMs: 7 },
        generationCalls: 0 as const,
      });
    }),
  } as unknown as AiEvidenceService;

  const observability = {
    startTimer: jest.fn(() => () => 12),
    record: jest.fn(),
  } as unknown as AiObservabilityService;

  const acknowledgeHandoverItem = jest.fn().mockResolvedValue({
    body: {
      operationId: 'idem-clarify-1234',
      handoverId: HO_ID,
      version: 5,
      status: 'OPEN',
      revisionId: REV_1,
      replayed: false,
    },
    etag: `"handover:${HO_ID}:5"`,
    replayed: false,
  });
  const askHandoverQuestion = jest.fn().mockResolvedValue({
    body: {
      revisionId: REV_1,
      answerStatus: 'ANSWERED',
      message: 'Answered from authorized published handover sources.',
      sections: [
        {
          text: 'Use HMAC-SHA256 verification [1].',
          citations: [
            {
              source: { kind: 'PROJECT_DOCUMENT', id: DOC_1, version: '1' },
              locator: { kind: 'SECTION', value: 'sec-1' },
            },
          ],
        },
      ],
    },
    etag: `"handover:${HO_ID}:4"`,
  });
  const workflowService = {
    getHandover: jest.fn().mockResolvedValue({
      body: detail,
      etag: `"handover:${HO_ID}:${detail.handover.version}"`,
    }),
    listHandoverFollowUps: jest.fn().mockResolvedValue({
      body: { data: [], nextCursor: null },
    }),
    acknowledgeHandoverItem,
    askHandoverQuestion,
  } as unknown as HandoverWorkflowService;

  const findActivePlanForSuccessor = jest
    .fn()
    .mockResolvedValue(options.planForSuccessor ?? null);
  const createPlanAndSupersedePrior = jest.fn(
    (doc: Omit<StoredCopilotPlanDoc, '_id' | 'createdAt' | 'updatedAt'>) =>
      Promise.resolve({
        _id: new Types.ObjectId(PLAN_1),
        ...doc,
        createdAt: new Date('2026-12-16T00:00:00.000Z'),
        updatedAt: new Date('2026-12-16T00:00:00.000Z'),
      }),
  );
  const copilotRepository = {
    findRevisionReadOnly: jest.fn().mockResolvedValue({
      _id: new Types.ObjectId(REV_1),
      number: 1,
      sourceFingerprint: 'f'.repeat(64),
      selectedSources: [{ kind: 'PROJECT_DOCUMENT', id: DOC_1, version: '1' }],
      selectedTasks: [
        {
          taskId: new Types.ObjectId(TASK_1),
          expectedVersion: 1,
          expectedAssigneeId: USER_A,
        },
      ],
      publishedBy: USER_D,
      publishedAt: new Date('2026-12-10T00:00:00.000Z'),
    }),
    findActivePlanForSuccessor,
    findLatestPlanOwnedBySameSuccessor: jest.fn().mockResolvedValue(null),
    findLatestPlanForHandover: jest
      .fn()
      .mockResolvedValue(options.latestPlanForHandover ?? null),
    findPlanByIdScoped: jest.fn().mockResolvedValue(options.planById ?? null),
    findPlanByIdempotencyKey: jest.fn().mockResolvedValue(null),
    createPlanAndSupersedePrior,
    applyCoordinatorReview: jest.fn(
      (input: {
        expectedPlanVersion: number;
        outcome: StoredCopilotPlanDoc['review']['status'];
        reviewerUserId: string;
        note: string;
        entry: StoredCopilotPlanDoc['reviewHistory'][number];
      }) =>
        Promise.resolve({
          ...(options.planById ?? makeStoredPlan()),
          planVersion: input.expectedPlanVersion + 1,
          review: {
            status: input.outcome,
            reviewedByUserId: input.reviewerUserId,
            reviewedAt: input.entry.reviewedAt,
            reviewNote: input.note,
            reviewedPlanVersion: input.expectedPlanVersion + 1,
          },
          reviewHistory: [input.entry],
        }),
    ),
    listReadingProgressForUserEpoch: jest.fn().mockResolvedValue([]),
    upsertReadingProgress: jest.fn((input: Record<string, unknown>) =>
      Promise.resolve({
        _id: new Types.ObjectId(),
        schemaVersion: 1,
        ...input,
        updatedAt: new Date('2026-12-16T01:00:00.000Z'),
        createdAt: new Date('2026-12-16T01:00:00.000Z'),
      }),
    ),
    appendAudit: jest.fn().mockResolvedValue(undefined),
  } as unknown as HandoverCopilotRepository;

  const iamScope = {
    resolveUserDisplayNames: jest.fn().mockResolvedValue(
      new Map([
        [USER_A, 'Alice Departing'],
        [USER_B, 'Bob Successor'],
        [USER_D, 'Dana Coordinator'],
      ]),
    ),
  } as unknown as HandoverIamScopeService;

  const defaultSourceMap: Record<string, EvaluatedHandoverSource> = {
    [DOC_1]: {
      kind: 'PROJECT_DOCUMENT',
      id: DOC_1,
      version: 1,
      exists: true,
      eligible: true,
      readable: true,
      isCurrent: true,
      currentVersion: 1,
      title: 'Payment Webhook Architecture Spec',
      knowledgeIndexState: 'INDEXED',
      excerpts: [],
    },
    [DOC_REVOKED]: {
      kind: 'PROJECT_DOCUMENT',
      id: DOC_REVOKED,
      version: 1,
      exists: true,
      eligible: false,
      readable: false,
      isCurrent: true,
      currentVersion: 1,
      title: 'SECRET REVOKED DOC',
      isRevoked: true,
      knowledgeIndexState: 'REVOKED',
      excerpts: [],
    },
    ...(options.sourceMap ?? {}),
  };

  const captureSourceService = {
    evaluateSource: jest.fn(
      (
        _viewer: unknown,
        ref: { id: string; kind: string; version: number },
      ) => {
        if (options.captureThrows) {
          return Promise.reject(new Error('Mongo down'));
        }
        return Promise.resolve(
          defaultSourceMap[ref.id] ?? {
            kind: ref.kind,
            id: ref.id,
            version: ref.version,
            exists: false,
            eligible: false,
            readable: false,
            isCurrent: false,
            currentVersion: null,
            title: '',
            excerpts: [],
          },
        );
      },
    ),
  } as unknown as HandoverCaptureSourceService;

  const lifecycleSourceService = {
    evaluateSource: jest.fn().mockResolvedValue({
      kind: 'KNOWLEDGE_OBJECT',
      id: DOC_1,
      version: 1,
      exists: false,
      eligible: false,
      readable: false,
      isCurrent: false,
      currentVersion: null,
      title: '',
      excerpts: [],
    }),
  } as unknown as HandoverLifecycleSourceService;

  const service = new HandoverCopilotService(
    featureFlags as unknown as AiFeatureFlagsService,
    contextResolver,
    evidenceService,
    observability,
    workflowService,
    copilotRepository,
    iamScope,
    captureSourceService,
    lifecycleSourceService,
    options.gapReader,
  );

  return {
    service,
    featureFlags,
    contextResolver,
    evidenceService,
    observability,
    workflowService,
    copilotRepository,
    captureSourceService,
    mocks: {
      acknowledgeHandoverItem,
      askHandoverQuestion,
      findActivePlanForSuccessor,
      createPlanAndSupersedePrior,
    },
  };
}

describe('HandoverCopilotService', () => {
  const headers = { authorization: 'Bearer tok', requestId: 'req-1' };

  it('T-ALL-10: returns 404 AI_FEATURE_DISABLED when AI_HANDOVER_COPILOT_ENABLED=false', async () => {
    const { service } = buildHarness({ flagEnabled: false });
    await expect(service.getWorkspace(PROJ_ID, HO_ID, headers)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('T-G10-01/03: denies unrelated member C and replaced successor B_old with 404 HANDOVER_NOT_FOUND', async () => {
    const { service: svcC } = buildHarness({ actorUserId: USER_C });
    await expect(svcC.getWorkspace(PROJ_ID, HO_ID, headers)).rejects.toThrow(
      NotFoundException,
    );

    const { service: svcOldB } = buildHarness({
      actorUserId: USER_B,
      detail: makeHandoverDetail({
        successorUserId: USER_B2,
        assignmentVersion: 2,
      }),
    });
    await expect(svcOldB.getWorkspace(PROJ_ID, HO_ID, headers)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('T-G10-05 & #178 item 1: withholds revoked sources from BOTH readingPlan.items AND evidenceDeps without title leakage', async () => {
    const { service } = buildHarness({
      actorUserId: USER_B,
      planForSuccessor: makeStoredPlan(),
    });
    const res = await service.getWorkspace(PROJ_ID, HO_ID, headers);
    const plan = res.body.readingPlan.activePlan!;

    expect(plan).not.toBeNull();
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0].source.id).toBe(DOC_1);
    expect(plan.evidenceDeps).toHaveLength(1);
    expect(plan.evidenceDeps[0].id).toBe(DOC_1);
    expect(JSON.stringify(res.body)).not.toContain('SECRET REVOKED DOC');
    expect(JSON.stringify(res.body)).not.toContain(DOC_REVOKED);
    expect(plan.isStale).toBe(true);
    expect(plan.staleReasons).toContain('EVIDENCE_REVOKED_OR_DENIED');
  });

  it('T-G10-04: replacement successor B2 never inherits B1 plan or stale metadata', async () => {
    const { service, mocks } = buildHarness({
      actorUserId: USER_B2,
      detail: makeHandoverDetail({
        successorUserId: USER_B2,
        assignmentVersion: 2,
      }),
      planForSuccessor: null,
      latestPlanForHandover: makeStoredPlan({
        successorUserId: USER_B,
        assignmentVersion: 1,
      }),
    });

    const res = await service.getWorkspace(PROJ_ID, HO_ID, headers);
    expect(res.body.readingPlan.activePlan).toBeNull();
    expect(res.body.readingPlan.staleness.latestStalePlanMeta).toBeNull();
    expect(mocks.findActivePlanForSuccessor).toHaveBeenCalledWith(
      expect.objectContaining({
        successorUserId: USER_B2,
        assignmentVersion: 2,
      }),
    );
  });

  it('fails closed with 503 KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE when live source auth fails', async () => {
    const { service } = buildHarness({ captureThrows: true });
    await expect(service.getWorkspace(PROJ_ID, HO_ID, headers)).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('POST /copilot/plans degrades gracefully when optional SAG search is down, excludes TASK_NOTE, and rejects spoofed fields', async () => {
    const { service, mocks } = buildHarness({
      actorUserId: USER_B,
      evidenceRetrieveThrows: true,
    });

    await expect(
      service.generatePlan(
        PROJ_ID,
        HO_ID,
        {
          expectedRevisionId: REV_1,
          expectedAssignmentVersion: 1,
          role: 'COORDINATOR',
        },
        headers,
      ),
    ).rejects.toThrow(BadRequestException);

    const created = await service.generatePlan(
      PROJ_ID,
      HO_ID,
      { expectedRevisionId: REV_1, expectedAssignmentVersion: 1 },
      headers,
      'idem-plan-123456',
    );
    expect(created.body.plan.degraded).toBe(true);
    expect(created.body.plan.limitations).toContain(
      'MODEL_UNAVAILABLE_DETERMINISTIC_ONLY',
    );
    expect(created.body.plan.items).toHaveLength(1);
    expect(created.body.plan.items[0].source.kind).toBe('PROJECT_DOCUMENT');
    expect(mocks.createPlanAndSupersedePrior).toHaveBeenCalledTimes(1);
  });

  it('POST /copilot/plans rejects stale revision/assignment with 409 STALE_CONTEXT and denies Departing A with 403', async () => {
    const { service } = buildHarness({ actorUserId: USER_B });
    await expect(
      service.generatePlan(
        PROJ_ID,
        HO_ID,
        { expectedRevisionId: REV_2, expectedAssignmentVersion: 1 },
        headers,
      ),
    ).rejects.toThrow(ConflictException);

    const { service: svcA } = buildHarness({ actorUserId: USER_A });
    await expect(
      svcA.generatePlan(
        PROJ_ID,
        HO_ID,
        { expectedRevisionId: REV_1, expectedAssignmentVersion: 1 },
        headers,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('OD-G10-02: Coordinator D can optionally review an active plan; B cannot; stale planVersion returns 409 STALE_CONTEXT', async () => {
    const { service: svcB } = buildHarness({
      actorUserId: USER_B,
      planById: makeStoredPlan(),
    });
    await expect(
      svcB.reviewPlan(
        PROJ_ID,
        HO_ID,
        PLAN_1,
        {
          expectedPlanVersion: 1,
          expectedRevisionId: REV_1,
          expectedAssignmentVersion: 1,
          outcome: 'APPROVED',
          note: 'Looks good',
        },
        headers,
      ),
    ).rejects.toThrow(ForbiddenException);

    const { service: svcD } = buildHarness({
      actorUserId: USER_D,
      actorIsLeader: true,
      planById: makeStoredPlan(),
    });
    const reviewed = await svcD.reviewPlan(
      PROJ_ID,
      HO_ID,
      PLAN_1,
      {
        expectedPlanVersion: 1,
        expectedRevisionId: REV_1,
        expectedAssignmentVersion: 1,
        outcome: 'APPROVED',
        note: 'Verified reading order for successor',
      },
      headers,
      'idem-review-123456',
    );
    expect(reviewed.body.review.status).toBe('APPROVED');
    expect(reviewed.body.review.isMandatory).toBe(false);

    await expect(
      svcD.reviewPlan(
        PROJ_ID,
        HO_ID,
        PLAN_1,
        {
          expectedPlanVersion: 99,
          expectedRevisionId: REV_1,
          expectedAssignmentVersion: 1,
          outcome: 'REJECTED',
          note: 'Outdated',
        },
        headers,
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('G10-R06: PUT reading-progress records private state for B only and explicitly returns acceptanceAffected: false', async () => {
    const { service } = buildHarness({
      actorUserId: USER_B,
      planById: makeStoredPlan(),
    });
    const res = await service.updateReadingProgress(
      PROJ_ID,
      HO_ID,
      PLAN_1,
      {
        expectedRevisionId: REV_1,
        expectedAssignmentVersion: 1,
        stepId: '111111111111111111111111',
        state: 'READ',
      },
      headers,
    );
    expect(res.body.state).toBe('READ');
    expect(res.body.acceptanceAffected).toBe(false);
  });

  it('OD-G10-01 & T-G10-08: POST /copilot/clarifications delegates strictly to existing acknowledgeHandoverItem(NEEDS_CLARIFICATION)', async () => {
    const { service, mocks } = buildHarness({ actorUserId: USER_B });
    const res = await service.submitClarification(
      PROJ_ID,
      HO_ID,
      {
        revisionId: REV_1,
        assignmentVersion: 1,
        itemId: ITEM_1,
        contentVersion: 1,
        question: 'What is the webhook key rotation window?',
      },
      headers,
      { idempotencyKey: 'idem-clarify-1234', ifMatch: `"handover:${HO_ID}:4"` },
    );
    expect(res.body.submittedVia).toBe('HANDOVER_ITEM_NEEDS_CLARIFICATION');
    expect(mocks.acknowledgeHandoverItem).toHaveBeenCalledWith(
      PROJ_ID,
      HO_ID,
      ITEM_1,
      {
        revisionId: REV_1,
        contentVersion: 1,
        assignmentVersion: 1,
        decision: 'NEEDS_CLARIFICATION',
        note: 'What is the webhook key rotation window?',
      },
      expect.objectContaining({
        idempotencyKey: 'idem-clarify-1234',
        ifMatch: `"handover:${HO_ID}:4"`,
      }),
    );
  });

  it('T-G10-06 & C05d: POST /copilot/ask refuses autonomous state mutations with 0 LLM calls and verifies post-call citations fail-closed', async () => {
    const { service, mocks } = buildHarness({ actorUserId: USER_B });
    const refused = await service.ask(
      PROJ_ID,
      HO_ID,
      {
        revisionId: REV_1,
        assignmentVersion: 1,
        question: 'Please accept this handover and transfer the tasks to me',
      },
      headers,
    );
    expect(refused.body.answerStatus).toBe('ACTION_NOT_PERMITTED');
    expect(refused.body.reasonCode).toBe('ACTION_NOT_PERMITTED_FOR_AI');
    expect(refused.body.suggestedActions[0]?.kind).toBe(
      'START_EXISTING_WORKFLOW',
    );
    expect(mocks.askHandoverQuestion).not.toHaveBeenCalled();

    // Grounded question succeeds with verified official citation
    const answered = await service.ask(
      PROJ_ID,
      HO_ID,
      {
        revisionId: REV_1,
        assignmentVersion: 1,
        question: 'How does webhook signature verification work?',
      },
      headers,
    );
    expect(answered.body.answerStatus).toBe('ANSWERED');
    expect(answered.body.sections).toHaveLength(1);
    expect(answered.body.revokedBySecurityGuard).toBe(false);
  });

  it('integrates G09 gapReader as single source of truth when wired', async () => {
    const gapReader: HandoverCopilotGapReader = {
      getFindingsForHandover: jest.fn().mockResolvedValue({
        projectId: PROJ_ID,
        handoverId: HO_ID,
        evaluatedAt: '2026-12-16T00:00:00.000Z',
        evaluationStatus: 'VERIFIED',
        featureEnabled: true,
        findings: [
          {
            findingId: 'g09-f1',
            findingKey: 'key-1',
            ruleId: 'GAP-02',
            ruleVersion: '1.0.0',
            category: 'GAP-02',
            severity: 'HIGH',
            statusClass: 'CONFIRMED_VIOLATION',
            lifecycleState: 'ACTIVE',
            entityType: 'HANDOVER_ITEM',
            entityId: ITEM_1,
            entityLabel: 'Payment Webhook Architecture',
            explanation: 'Required revision item still has GAP_REMAINS.',
            recommendedAction: 'Clarify missing details',
            triggeringFacts: [{ code: 'GAP_REMAINS' }],
            evidenceRefs: [],
            detectedAt: '2026-12-16T00:00:00.000Z',
          },
        ],
        counts: {
          total: 1,
          confirmedViolation: 1,
          potentialImprovement: 0,
          insufficientInformation: 0,
          evaluationUnavailable: 0,
          bySeverity: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0 },
        },
      }),
    };

    const { service } = buildHarness({ actorUserId: USER_B, gapReader });
    const res = await service.getWorkspace(PROJ_ID, HO_ID, headers);
    expect(res.body.knowledgeGaps.evaluationStatus).toBe('VERIFIED');
    expect(res.body.knowledgeGaps.findings).toHaveLength(1);
    expect(res.body.knowledgeGaps.advisoryOnly).toBe(true);
    expect(
      res.body.clarifications.suggestedQuestions.some(
        (q) => q.relatedGapFindingId === 'g09-f1' && q.canSubmitAsFollowUp,
      ),
    ).toBe(true);
  });

  describe('§6 Post-Completion Behavior Matrix (COMPLETED vs CANCELLED vs Reassigned/Revoked)', () => {
    const completedDetail = makeHandoverDetail({ status: 'COMPLETED' });
    const cancelledDetail = makeHandoverDetail({ status: 'CANCELLED' });
    const completedPlan = makeStoredPlan({
      evidenceDeps: [
        {
          kind: 'PROJECT_DOCUMENT',
          id: DOC_1,
          version: '1',
          documentVersionId: 'dv-1',
        },
      ],
      readingSteps: [
        {
          stepId: '111111111111111111111111',
          order: 1,
          category: 'ARCHITECTURE',
          priority: 'CRITICAL',
          sourceKind: 'PROJECT_DOCUMENT',
          sourceId: DOC_1,
          sourceVersion: '1',
          documentVersionId: 'dv-1',
          relatedTaskIds: [TASK_1],
          relatedItemId: ITEM_1,
          reasonCode: 'REQUIRED_REVISION_EVIDENCE',
          isPinnedInRevision: true,
        },
      ],
    });

    it('allows GET /copilot (200) and legitimate read-only POST /copilot/ask (200) on COMPLETED for B, D, and active A', async () => {
      for (const actor of [
        { id: USER_B, leader: false, canProgress: true },
        { id: USER_D, leader: true, canProgress: false },
        { id: USER_A, leader: false, canProgress: false },
      ]) {
        const { service, mocks } = buildHarness({
          actorUserId: actor.id,
          actorIsLeader: actor.leader,
          detail: completedDetail,
          planForSuccessor: completedPlan,
          latestPlanForHandover: completedPlan,
        });

        const ws = await service.getWorkspace(PROJ_ID, HO_ID, headers);
        expect(ws.body.overview.operational.handoverStatus).toBe('COMPLETED');
        expect(ws.body.readingPlan.activePlan?.planId).toBe(PLAN_1);
        expect(ws.body.readingPlan.staleness.isStale).toBe(false);
        expect(ws.body.capabilities.canAskAi).toBe(true);
        expect(ws.body.capabilities.canTrackReadingProgress).toBe(
          actor.canProgress,
        );
        expect(ws.body.capabilities.canGeneratePlan).toBe(false);
        expect(ws.body.capabilities.canReviewPlan).toBe(false);
        expect(ws.body.capabilities.canSubmitClarification).toBe(false);

        const asked = await service.ask(
          PROJ_ID,
          HO_ID,
          {
            revisionId: REV_1,
            assignmentVersion: 1,
            question:
              'What architecture and runbook steps are covered in this completed handover?',
          },
          headers,
        );
        expect(asked.body.answerStatus).toBe('ANSWERED');
        expect(mocks.askHandoverQuestion).toHaveBeenCalledTimes(1);
      }
    });

    it('deterministically refuses reopen and published-revision modification prompts on COMPLETED with 0 LLM calls and no misleading workflow CTA', async () => {
      const { service, mocks } = buildHarness({
        actorUserId: USER_B,
        detail: completedDetail,
      });

      for (const prompt of [
        'Reopen this completed handover and let me edit it',
        'Modify the published revision to fix a typo',
        'Sửa phiên bản đã phát hành của bàn giao này',
      ]) {
        const res = await service.ask(
          PROJ_ID,
          HO_ID,
          { revisionId: REV_1, assignmentVersion: 1, question: prompt },
          headers,
        );
        expect(res.body.answerStatus).toBe('ACTION_NOT_PERMITTED');
        expect(res.body.reasonCode).toBe('ACTION_NOT_PERMITTED_FOR_AI');
        expect(res.body.suggestedActions).toEqual([]);
        expect(res.body.message).toContain('COMPLETED and immutable');
      }
      expect(mocks.askHandoverQuestion).not.toHaveBeenCalled();
    });

    it('allows personal reading progress on COMPLETED for B only (acceptanceAffected: false) while blocking D (403) and CANCELLED (409)', async () => {
      const { service: svcB } = buildHarness({
        actorUserId: USER_B,
        detail: completedDetail,
        planById: completedPlan,
      });
      const ok = await svcB.updateReadingProgress(
        PROJ_ID,
        HO_ID,
        PLAN_1,
        {
          expectedRevisionId: REV_1,
          expectedAssignmentVersion: 1,
          stepId: '111111111111111111111111',
          state: 'READ',
        },
        headers,
      );
      expect(ok.body.state).toBe('READ');
      expect(ok.body.acceptanceAffected).toBe(false);

      const { service: svcD } = buildHarness({
        actorUserId: USER_D,
        actorIsLeader: true,
        detail: completedDetail,
        planById: completedPlan,
      });
      await expect(
        svcD.updateReadingProgress(
          PROJ_ID,
          HO_ID,
          PLAN_1,
          {
            expectedRevisionId: REV_1,
            expectedAssignmentVersion: 1,
            stepId: '111111111111111111111111',
            state: 'READ',
          },
          headers,
        ),
      ).rejects.toThrow(ForbiddenException);

      const { service: svcCancelled } = buildHarness({
        actorUserId: USER_B,
        detail: cancelledDetail,
        planById: completedPlan,
      });
      await expect(
        svcCancelled.updateReadingProgress(
          PROJ_ID,
          HO_ID,
          PLAN_1,
          {
            expectedRevisionId: REV_1,
            expectedAssignmentVersion: 1,
            stepId: '111111111111111111111111',
            state: 'READ',
          },
          headers,
        ),
      ).rejects.toThrow(ConflictException);
      await expect(
        svcCancelled.ask(
          PROJ_ID,
          HO_ID,
          {
            revisionId: REV_1,
            assignmentVersion: 1,
            question: 'Summarize the handover',
          },
          headers,
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('strictly blocks POST /plans, POST /review, and POST /clarifications on COMPLETED with 409 HANDOVER_NOT_OPEN', async () => {
      const { service: svcB, mocks: mocksB } = buildHarness({
        actorUserId: USER_B,
        detail: completedDetail,
        planById: completedPlan,
      });
      const { service: svcD } = buildHarness({
        actorUserId: USER_D,
        actorIsLeader: true,
        detail: completedDetail,
        planById: completedPlan,
      });

      await expect(
        svcB.generatePlan(
          PROJ_ID,
          HO_ID,
          { expectedRevisionId: REV_1, expectedAssignmentVersion: 1 },
          headers,
        ),
      ).rejects.toThrow(ConflictException);
      await expect(
        svcD.generatePlan(
          PROJ_ID,
          HO_ID,
          { expectedRevisionId: REV_1, expectedAssignmentVersion: 1 },
          headers,
        ),
      ).rejects.toThrow(ConflictException);
      await expect(
        svcD.reviewPlan(
          PROJ_ID,
          HO_ID,
          PLAN_1,
          {
            expectedPlanVersion: 1,
            expectedRevisionId: REV_1,
            expectedAssignmentVersion: 1,
            outcome: 'APPROVED',
            note: 'Post-completion review attempt',
          },
          headers,
        ),
      ).rejects.toThrow(ConflictException);
      await expect(
        svcB.submitClarification(
          PROJ_ID,
          HO_ID,
          {
            revisionId: REV_1,
            assignmentVersion: 1,
            itemId: ITEM_1,
            contentVersion: 1,
            question: 'Attempt follow-up after completion',
          },
          headers,
          {
            idempotencyKey: 'idem-completed-1',
            ifMatch: `"handover:${HO_ID}:4"`,
          },
        ),
      ).rejects.toThrow(ConflictException);
      expect(mocksB.acknowledgeHandoverItem).not.toHaveBeenCalled();
    });

    it('denies replaced successor B_old (404) on COMPLETED across GET /copilot, POST /copilot/ask, and PUT /reading-progress', async () => {
      const reassignedCompleted = makeHandoverDetail({
        status: 'COMPLETED',
        successorUserId: USER_B2,
        assignmentVersion: 2,
      });
      const { service: svcOldB } = buildHarness({
        actorUserId: USER_B,
        detail: reassignedCompleted,
        planById: completedPlan,
      });

      await expect(
        svcOldB.getWorkspace(PROJ_ID, HO_ID, headers),
      ).rejects.toThrow(NotFoundException);
      await expect(
        svcOldB.ask(
          PROJ_ID,
          HO_ID,
          {
            revisionId: REV_1,
            assignmentVersion: 2,
            question: 'What was handed over?',
          },
          headers,
        ),
      ).rejects.toThrow(NotFoundException);
      await expect(
        svcOldB.updateReadingProgress(
          PROJ_ID,
          HO_ID,
          PLAN_1,
          {
            expectedRevisionId: REV_1,
            expectedAssignmentVersion: 2,
            stepId: '111111111111111111111111',
            state: 'READ',
          },
          headers,
        ),
      ).rejects.toThrow(NotFoundException);
    });
  });
});
