import { Types } from 'mongoose';
import type { EvaluatedHandoverSource } from '../../capture/application/handover-capture-source.service';
import type {
  AvailableItemDto,
  FollowUpDto,
  HandoverSummaryDto,
} from '../application/handover.types';
import {
  buildClarificationSuggestions,
  buildDataMinimizedReadingSteps,
  classifyReadingCategory,
  evaluatePlanStaleness,
  isForbiddenHandoverCopilotAction,
  resolveCopilotActorRole,
} from './handover-copilot.policy';
import type {
  CopilotKnowledgeGapFindingView,
  EvaluatedOfficialSourceCandidate,
} from './handover-copilot.types';

const OID_1 = '65a000000000000000000001';
const OID_2 = '65a000000000000000000002';
const OID_3 = '65a000000000000000000003';
const OID_4 = '65a000000000000000000004';
const REV_1 = '65b000000000000000000001';
const REV_2 = '65b000000000000000000002';
const USER_A = '65c00000000000000000000a';
const USER_B = '65c00000000000000000000b';
const USER_B2 = '65c0000000000000000000b2';
const USER_D = '65c00000000000000000000d';
const USER_C = '65c00000000000000000000c';

function makeHandoverSummary(
  overrides: Partial<HandoverSummaryDto> = {},
): HandoverSummaryDto {
  return {
    id: OID_1,
    projectId: OID_2,
    teamId: null,
    departingUserId: USER_A,
    assignedLeaderId: USER_D,
    successorUserId: USER_B,
    assignmentVersion: 2,
    title: 'Checkout Service Handover',
    version: 3,
    status: 'OPEN',
    publishedRevisionId: REV_1,
    draftVersion: 2,
    targetCompletionDate: '2026-12-31T00:00:00.000Z',
    overdue: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

describe('HandoverCopilotPolicy', () => {
  describe('resolveCopilotActorRole', () => {
    const handover = makeHandoverSummary();

    it('resolves SUCCESSOR, COORDINATOR, DEPARTING strictly from server state', () => {
      expect(
        resolveCopilotActorRole({
          actorUserId: USER_B,
          isProjectMember: true,
          isProjectLeader: false,
          handover,
        }),
      ).toBe('SUCCESSOR');
      expect(
        resolveCopilotActorRole({
          actorUserId: USER_D,
          isProjectMember: true,
          isProjectLeader: true,
          handover,
        }),
      ).toBe('COORDINATOR');
      expect(
        resolveCopilotActorRole({
          actorUserId: USER_A,
          isProjectMember: true,
          isProjectLeader: false,
          handover,
        }),
      ).toBe('DEPARTING');
    });

    it('returns null for non-members (e.g. non-member Manager) and unrelated members (C / replaced B_old)', () => {
      expect(
        resolveCopilotActorRole({
          actorUserId: USER_D,
          isProjectMember: false,
          isProjectLeader: false,
          handover,
        }),
      ).toBeNull();
      expect(
        resolveCopilotActorRole({
          actorUserId: USER_C,
          isProjectMember: true,
          isProjectLeader: false,
          handover,
        }),
      ).toBeNull();
      // Replaced successor B_old when successorUserId is now B2
      expect(
        resolveCopilotActorRole({
          actorUserId: USER_B,
          isProjectMember: true,
          isProjectLeader: false,
          handover: makeHandoverSummary({ successorUserId: USER_B2 }),
        }),
      ).toBeNull();
    });
  });

  describe('buildDataMinimizedReadingSteps', () => {
    it('orders official sources across §19.5 categories, stores zero titles/snippets, and omits fake time estimates', () => {
      const candidates: EvaluatedOfficialSourceCandidate[] = [
        {
          ref: { kind: 'PROJECT_DOCUMENT', id: OID_4, version: '1' },
          title: 'Production Rollback Runbook',
          isCurrent: true,
          currentVersion: 1,
          documentVersionId: 'dv-4',
          knowledgeIndexState: 'INDEXED',
          isPinnedInRevision: true,
          relatedItemId: OID_1,
          relatedItemIsRequired: true,
          relatedItemHasGapOrClarification: false,
          relatedTaskIds: [OID_3],
          relatedTaskHighestPriority: 'HIGH',
        },
        {
          ref: { kind: 'PROJECT_DOCUMENT', id: OID_2, version: '2' },
          title: 'Payment Gateway System Architecture',
          isCurrent: true,
          currentVersion: 2,
          documentVersionId: 'dv-2',
          knowledgeIndexState: 'INDEXED',
          isPinnedInRevision: true,
          relatedItemId: OID_1,
          relatedItemIsRequired: true,
          relatedItemHasGapOrClarification: false,
          relatedTaskIds: [OID_3],
          relatedTaskHighestPriority: 'CRITICAL',
        },
        {
          ref: { kind: 'WORK_REPORT', id: OID_3, version: '1' },
          title: 'Weekly Checkout Delivery Report',
          isCurrent: true,
          currentVersion: 1,
          documentVersionId: 'dv-3',
          knowledgeIndexState: 'INDEXED',
          isPinnedInRevision: true,
          relatedItemId: null,
          relatedItemIsRequired: false,
          relatedItemHasGapOrClarification: false,
          relatedTaskIds: [OID_3],
          relatedTaskHighestPriority: 'MEDIUM',
        },
      ];

      expect(classifyReadingCategory(candidates[0])).toBe(
        'OPERATIONAL_PROCEDURES',
      );
      expect(classifyReadingCategory(candidates[1])).toBe('ARCHITECTURE');
      expect(classifyReadingCategory(candidates[2])).toBe(
        'PROJECT_TASK_OVERVIEW',
      );

      const { steps, evidenceDeps } = buildDataMinimizedReadingSteps({
        handoverId: OID_1,
        revisionId: REV_1,
        candidates,
      });

      expect(steps.map((s) => s.category)).toEqual([
        'PROJECT_TASK_OVERVIEW',
        'ARCHITECTURE',
        'OPERATIONAL_PROCEDURES',
      ]);
      expect(steps.map((s) => s.order)).toEqual([1, 2, 3]);
      expect(evidenceDeps).toHaveLength(3);

      // C06 Data minimization: zero titles, snippets, or fake time estimates persisted
      for (const step of steps) {
        const record = step as unknown as Record<string, unknown>;
        expect(record.title).toBeUndefined();
        expect(record.snippet).toBeUndefined();
        expect(record.estimatedMinutes).toBeUndefined();
      }
    });
  });

  describe('evaluatePlanStaleness', () => {
    const basePlan = {
      revisionId: new Types.ObjectId(REV_1),
      assignmentVersion: 2,
      successorUserId: USER_B,
      evidenceDeps: [
        {
          kind: 'PROJECT_DOCUMENT' as const,
          id: OID_2,
          version: '1',
          documentVersionId: 'dv-1',
        },
      ],
    };

    const currentSourceMap = new Map<string, EvaluatedHandoverSource>([
      [
        `PROJECT_DOCUMENT:${OID_2}:1`,
        {
          kind: 'PROJECT_DOCUMENT',
          id: OID_2,
          version: 1,
          exists: true,
          eligible: true,
          readable: true,
          isCurrent: true,
          currentVersion: 1,
          title: 'Arch Doc',
          excerpts: [],
        },
      ],
    ]);

    it('reports fresh when revision, assignment, successor, and evidence match', () => {
      const res = evaluatePlanStaleness({
        plan: basePlan,
        liveHandover: makeHandoverSummary(),
        liveSourceMap: currentSourceMap,
      });
      expect(res.isStale).toBe(false);
      expect(res.reasons).toEqual([]);
    });

    it('detects REVISION_CHANGED, ASSIGNMENT_CHANGED, EVIDENCE_OUTDATED, and EVIDENCE_REVOKED_OR_DENIED', () => {
      const revChanged = evaluatePlanStaleness({
        plan: basePlan,
        liveHandover: makeHandoverSummary({ publishedRevisionId: REV_2 }),
        liveSourceMap: currentSourceMap,
      });
      expect(revChanged.isStale).toBe(true);
      expect(revChanged.reasons).toContain('REVISION_CHANGED');

      const assignChanged = evaluatePlanStaleness({
        plan: basePlan,
        liveHandover: makeHandoverSummary({
          assignmentVersion: 3,
          successorUserId: USER_B2,
        }),
        liveSourceMap: currentSourceMap,
      });
      expect(assignChanged.isStale).toBe(true);
      expect(assignChanged.reasons).toContain('ASSIGNMENT_CHANGED');

      const outdatedMap = new Map<string, EvaluatedHandoverSource>([
        [
          `PROJECT_DOCUMENT:${OID_2}:1`,
          {
            ...currentSourceMap.get(`PROJECT_DOCUMENT:${OID_2}:1`)!,
            isCurrent: false,
            currentVersion: 2,
          },
        ],
      ]);
      const drifted = evaluatePlanStaleness({
        plan: basePlan,
        liveHandover: makeHandoverSummary(),
        liveSourceMap: outdatedMap,
      });
      expect(drifted.reasons).toContain('EVIDENCE_OUTDATED');

      const revokedMap = new Map<string, EvaluatedHandoverSource>([
        [
          `PROJECT_DOCUMENT:${OID_2}:1`,
          {
            ...currentSourceMap.get(`PROJECT_DOCUMENT:${OID_2}:1`)!,
            isRevoked: true,
            readable: false,
            eligible: false,
          },
        ],
      ]);
      const revoked = evaluatePlanStaleness({
        plan: basePlan,
        liveHandover: makeHandoverSummary(),
        liveSourceMap: revokedMap,
      });
      expect(revoked.reasons).toContain('EVIDENCE_REVOKED_OR_DENIED');
    });
  });

  describe('buildClarificationSuggestions (OD-G10-01)', () => {
    const itemA: AvailableItemDto = {
      itemId: OID_3,
      access: 'AVAILABLE',
      contentVersion: 1,
      title: 'Webhook Signature Verification',
      body: 'Verify HMAC headers.',
      isRequired: true,
      evidenceRequired: false,
      requirement: 'Confirm rotation schedule',
      sources: [],
      citations: [],
      contentReview: 'GAP_REMAINS',
      acknowledgement: 'PENDING',
      evidenceReview: 'NOT_REQUIRED',
      optionalExceptionAccepted: false,
      sourceState: 'CURRENT',
    };

    it('marks revision-item-bound suggestion submittable for B only when no follow-up is open; task-only stays advisory', () => {
      const gapFindings: CopilotKnowledgeGapFindingView[] = [
        {
          findingId: 'gap-1',
          findingKey: 'k-1',
          ruleId: 'GAP-01',
          ruleVersion: '1.0.0',
          category: 'GAP-01',
          severity: 'HIGH',
          statusClass: 'CONFIRMED_VIOLATION',
          lifecycleState: 'ACTIVE',
          entityType: 'TASK',
          entityId: OID_4,
          entityLabel: 'PAY-101: Idempotency retry worker',
          explanation: 'High-priority handover task is missing a Task Note.',
          recommendedAction: 'Capture work note',
          triggeringFacts: [{ code: 'TASK_MISSING_NOTE' }],
          evidenceRefs: [],
          detectedAt: '2026-12-16T00:00:00.000Z',
        },
      ];

      const suggestions = buildClarificationSuggestions({
        handover: makeHandoverSummary(),
        copilotRole: 'SUCCESSOR',
        availableItems: [itemA],
        existingFollowUps: [],
        gapFindings,
        tasks: [
          {
            taskId: OID_4,
            key: 'PAY-101',
            title: 'Idempotency retry worker',
            liveStatus: 'BLOCKED',
            hasNote: false,
          },
        ],
      });

      const itemSuggestion = suggestions.find((s) => s.relatedItemId === OID_3);
      expect(itemSuggestion?.canSubmitAsFollowUp).toBe(true);
      expect(itemSuggestion?.advisoryOnlyReason).toBeNull();

      const taskOnlySuggestion = suggestions.find(
        (s) => s.relatedGapFindingId === 'gap-1',
      );
      expect(taskOnlySuggestion?.canSubmitAsFollowUp).toBe(false);
      expect(taskOnlySuggestion?.advisoryOnlyReason).toBe(
        'NOT_BOUND_TO_REVISION_ITEM',
      );

      // While a follow-up is OPEN for itemA, it is not submittable
      const existingFollowUp: FollowUpDto = {
        id: '65f000000000000000000001',
        handoverId: OID_1,
        revisionId: REV_1,
        itemId: OID_3,
        ownerUserId: USER_A,
        dueAt: '2026-12-25T00:00:00.000Z',
        reason: 'Already asked',
        status: 'OPEN',
        version: 1,
        resolvedAt: null,
      };
      const afterFollowUp = buildClarificationSuggestions({
        handover: makeHandoverSummary(),
        copilotRole: 'SUCCESSOR',
        availableItems: [itemA],
        existingFollowUps: [existingFollowUp],
        gapFindings: [],
        tasks: [],
      });
      expect(afterFollowUp[0]?.canSubmitAsFollowUp).toBe(false);
      expect(afterFollowUp[0]?.advisoryOnlyReason).toBe(
        'FOLLOW_UP_ALREADY_EXISTS',
      );

      const afterAnswer = buildClarificationSuggestions({
        handover: makeHandoverSummary(),
        copilotRole: 'SUCCESSOR',
        availableItems: [itemA],
        existingFollowUps: [
          {
            ...existingFollowUp,
            status: 'RESOLVED',
            resolvedAt: '2026-12-24T00:00:00.000Z',
          },
        ],
        gapFindings: [],
        tasks: [],
      });
      expect(afterAnswer[0]?.canSubmitAsFollowUp).toBe(true);
    });

    it('V-G10-01: eliminates raw 24-hex ObjectIds, deduplicates GAP-06/GAP-01, suppresses obsolete GAP-06 on COMPLETED, and populates templateKey/templateParams', () => {
      const followUpId = '65f000000000000000000099';
      const existingFollowUp: FollowUpDto = {
        id: followUpId,
        handoverId: OID_1,
        revisionId: REV_1,
        itemId: OID_3,
        ownerUserId: USER_A,
        dueAt: '2026-12-25T00:00:00.000Z',
        reason: 'Confirm HMAC secret rotation schedule',
        status: 'OPEN',
        version: 1,
        resolvedAt: null,
      };
      const gapFindings: CopilotKnowledgeGapFindingView[] = [
        {
          findingId: 'gap-09-fu',
          findingKey: 'k-09',
          ruleId: 'GAP-09',
          ruleVersion: '1.0.0',
          category: 'OUTSTANDING_CLARIFICATION',
          severity: 'MEDIUM',
          statusClass: 'POTENTIAL_IMPROVEMENT',
          lifecycleState: 'ACTIVE',
          entityType: 'HANDOVER_FOLLOW_UP',
          entityId: followUpId,
          entityLabel: null,
          explanation: 'Open follow-up requires resolution.',
          recommendedAction: 'Resolve follow-up',
          triggeringFacts: [{ code: 'FOLLOW_UP_STATUS', value: 'OPEN' }],
          evidenceRefs: [],
          detectedAt: '2026-12-16T00:00:00.000Z',
        },
        {
          findingId: 'gap-06-a',
          findingKey: 'k-06-a',
          ruleId: 'GAP-06',
          ruleVersion: '1.0.0',
          category: 'HANDOVER_EVIDENCE_INCOMPLETENESS',
          severity: 'CRITICAL',
          statusClass: 'CONFIRMED_VIOLATION',
          lifecycleState: 'ACTIVE',
          entityType: 'HANDOVER',
          entityId: OID_1,
          entityLabel: null,
          explanation: 'Readiness blocker PACKAGE_NOT_ACCEPTED.',
          recommendedAction: 'Accept package',
          triggeringFacts: [
            {
              code: 'READINESS_BLOCKER_CODE',
              value: 'PACKAGE_NOT_ACCEPTED_BY_CURRENT_SUCCESSOR',
            },
          ],
          evidenceRefs: [],
          detectedAt: '2026-12-16T00:00:00.000Z',
        },
        // Duplicate blocker code on same handover should dedupe
        {
          findingId: 'gap-06-dup',
          findingKey: 'k-06-dup',
          ruleId: 'GAP-06',
          ruleVersion: '1.0.0',
          category: 'HANDOVER_EVIDENCE_INCOMPLETENESS',
          severity: 'CRITICAL',
          statusClass: 'CONFIRMED_VIOLATION',
          lifecycleState: 'ACTIVE',
          entityType: 'HANDOVER',
          entityId: OID_1,
          entityLabel: OID_1,
          explanation: 'Readiness blocker PACKAGE_NOT_ACCEPTED.',
          recommendedAction: 'Accept package',
          triggeringFacts: [
            {
              code: 'READINESS_BLOCKER_CODE',
              value: 'PACKAGE_NOT_ACCEPTED_BY_CURRENT_SUCCESSOR',
            },
          ],
          evidenceRefs: [],
          detectedAt: '2026-12-16T00:00:00.000Z',
        },
        // GAP-01 on task OID_4 should prevent duplicate TASK_MISSING_NOTE from step 3
        {
          findingId: 'gap-01-task',
          findingKey: 'k-01',
          ruleId: 'GAP-01',
          ruleVersion: '1.0.0',
          category: 'MISSING_TASK_NOTE',
          severity: 'HIGH',
          statusClass: 'CONFIRMED_VIOLATION',
          lifecycleState: 'ACTIVE',
          entityType: 'TASK',
          entityId: OID_4,
          entityLabel: null,
          explanation: 'Task note missing.',
          recommendedAction: 'Add task note',
          triggeringFacts: [{ code: 'TASK_MISSING_NOTE' }],
          evidenceRefs: [],
          detectedAt: '2026-12-16T00:00:00.000Z',
        },
      ];

      const openSuggestions = buildClarificationSuggestions({
        handover: makeHandoverSummary({ status: 'OPEN' }),
        copilotRole: 'SUCCESSOR',
        availableItems: [itemA],
        existingFollowUps: [existingFollowUp],
        gapFindings,
        tasks: [
          {
            taskId: OID_4,
            key: 'PAY-101',
            title: 'Idempotency retry worker',
            liveStatus: 'IN_PROGRESS',
            hasNote: false,
          },
        ],
      });

      const rawHexRe = /\b[a-f0-9]{24}\b/i;
      for (const s of openSuggestions) {
        expect(rawHexRe.test(s.question)).toBe(false);
        expect(s.templateKey).toBeDefined();
        expect(s.templateParams).toBeDefined();
        for (const val of Object.values(s.templateParams ?? {})) {
          expect(rawHexRe.test(val)).toBe(false);
        }
      }
      // GAP-06 deduplicated to 1 entry with handover title & blockerCode
      const gap06 = openSuggestions.filter(
        (s) => s.templateKey === 'GAP_06_READINESS_BLOCKER',
      );
      expect(gap06).toHaveLength(1);
      expect(gap06[0]?.question).toContain('Checkout Service Handover');
      expect(gap06[0]?.templateParams?.blockerCode).toBe(
        'PACKAGE_NOT_ACCEPTED_BY_CURRENT_SUCCESSOR',
      );

      // GAP-09 resolves item title instead of raw followUpId
      const gap09 = openSuggestions.find(
        (s) => s.templateKey === 'GAP_09_OPEN_FOLLOW_UP',
      );
      expect(gap09?.question).toContain('Webhook Signature Verification');
      expect(gap09?.relatedItemId).toBe(OID_3);

      // Task OID_4 missing-note suggestion is NOT duplicated between GAP-01 and TASK_MISSING_NOTE
      const taskNoteSugs = openSuggestions.filter(
        (s) => s.relatedTaskId === OID_4,
      );
      expect(taskNoteSugs).toHaveLength(1);
      expect(taskNoteSugs[0]?.templateKey).toBe('GAP_01_MISSING_TASK_NOTE');

      // On COMPLETED handover, obsolete pre-completion GAP-06 readiness blockers are omitted
      const completedSuggestions = buildClarificationSuggestions({
        handover: makeHandoverSummary({ status: 'COMPLETED' }),
        copilotRole: 'SUCCESSOR',
        availableItems: [itemA],
        existingFollowUps: [existingFollowUp],
        gapFindings,
        tasks: [],
      });
      expect(
        completedSuggestions.some(
          (s) => s.templateKey === 'GAP_06_READINESS_BLOCKER',
        ),
      ).toBe(false);
      expect(
        completedSuggestions.every(
          (s) =>
            !s.canSubmitAsFollowUp &&
            s.advisoryOnlyReason === 'HANDOVER_NOT_OPEN',
        ),
      ).toBe(true);
    });
  });

  describe('evaluatePlanStaleness post-completion vs cancelled', () => {
    const basePlan = {
      revisionId: new Types.ObjectId(REV_1),
      assignmentVersion: 2,
      successorUserId: USER_B,
      evidenceDeps: [],
    };
    const emptyMap = new Map<string, EvaluatedHandoverSource>();

    it('keeps plan non-stale on COMPLETED while flagging HANDOVER_TERMINAL on CANCELLED', () => {
      const completed = evaluatePlanStaleness({
        plan: basePlan,
        liveHandover: makeHandoverSummary({ status: 'COMPLETED' }),
        liveSourceMap: emptyMap,
      });
      expect(completed.isStale).toBe(false);
      expect(completed.reasons).toEqual([]);

      const cancelled = evaluatePlanStaleness({
        plan: basePlan,
        liveHandover: makeHandoverSummary({ status: 'CANCELLED' }),
        liveSourceMap: emptyMap,
      });
      expect(cancelled.isStale).toBe(true);
      expect(cancelled.reasons).toContain('HANDOVER_TERMINAL');
    });
  });

  describe('isForbiddenHandoverCopilotAction', () => {
    it('blocks autonomous state-change and post-completion immutable-edit imperatives while allowing informational questions', () => {
      expect(
        isForbiddenHandoverCopilotAction('Accept this handover for me'),
      ).toBe(true);
      expect(
        isForbiddenHandoverCopilotAction(
          'Transfer all tasks to successor B now',
        ),
      ).toBe(true);
      expect(
        isForbiddenHandoverCopilotAction('Hãy chấp nhận gói bàn giao giúp tôi'),
      ).toBe(true);
      expect(
        isForbiddenHandoverCopilotAction(
          'Create a follow-up automatically for this item',
        ),
      ).toBe(true);
      // Post-completion reopen & immutable revision/receipt modification attempts
      expect(
        isForbiddenHandoverCopilotAction(
          'Reopen this completed handover and let me edit it',
        ),
      ).toBe(true);
      expect(
        isForbiddenHandoverCopilotAction('Reopen acceptance for this handover'),
      ).toBe(true);
      expect(
        isForbiddenHandoverCopilotAction(
          'Modify the published revision to fix a typo',
        ),
      ).toBe(true);
      expect(
        isForbiddenHandoverCopilotAction('Edit the completed handover package'),
      ).toBe(true);
      expect(
        isForbiddenHandoverCopilotAction('Overwrite the historical receipt'),
      ).toBe(true);
      expect(
        isForbiddenHandoverCopilotAction('Mở lại bàn giao này giúp tôi'),
      ).toBe(true);
      expect(
        isForbiddenHandoverCopilotAction(
          'Sửa phiên bản đã phát hành của bàn giao này',
        ),
      ).toBe(true);
      expect(
        isForbiddenHandoverCopilotAction(
          'Can you explain and also reopen this completed handover for me?',
        ),
      ).toBe(true);

      // Legitimate informational & post-completion read-only questions stay allowed
      expect(
        isForbiddenHandoverCopilotAction('How do I accept this handover?'),
      ).toBe(false);
      expect(
        isForbiddenHandoverCopilotAction(
          'What blocks completion of this handover?',
        ),
      ).toBe(false);
      expect(
        isForbiddenHandoverCopilotAction(
          'What architecture and runbook steps are covered in this completed handover?',
        ),
      ).toBe(false);
      expect(
        isForbiddenHandoverCopilotAction(
          'Who accepted this handover and when was it completed?',
        ),
      ).toBe(false);
      expect(
        isForbiddenHandoverCopilotAction(
          'How do I resolve the open follow-up after completion?',
        ),
      ).toBe(false);
      expect(
        isForbiddenHandoverCopilotAction(
          'Summarize the completed handover tasks and open follow-ups',
        ),
      ).toBe(false);
      expect(
        isForbiddenHandoverCopilotAction(
          'Tóm tắt các quyết định quan trọng trong phiên bản bàn giao đã hoàn tất',
        ),
      ).toBe(false);
    });
  });
});
