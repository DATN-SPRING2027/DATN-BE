import {
  computeStableFindingKey,
  evaluateKnowledgeGapRules,
  type KnowledgeGapRuleEvaluationInput,
} from './knowledge-gap.rules';
import { KNOWLEDGE_GAP_RULE_CATALOG } from './knowledge-gap.types';

const ORG_ID = '507f1f77bcf86cd799439011';
const PROJ_ID = '507f1f77bcf86cd799439012';
const HANDOVER_ID = '507f1f77bcf86cd799439020';
const TASK_HEALTHY_ID = '507f1f77bcf86cd799439031';
const TASK_MISSING_ID = '507f1f77bcf86cd799439032';
const TASK_LOW_ID = '507f1f77bcf86cd799439033';
const DOC_OLD_ID = '507f1f77bcf86cd799439041';
const DOC_PENDING_ID = '507f1f77bcf86cd799439042';
const DOC_FAILED_ID = '507f1f77bcf86cd799439043';
const DOC_REVOKED_ID = '507f1f77bcf86cd799439044';
const DOC_DRIFT_ID = '507f1f77bcf86cd799439045';
const DOC_UNVERIFIED_ID = '507f1f77bcf86cd799439046';
const ITEM_GAP_ID = '507f1f77bcf86cd799439051';
const ITEM_VAL_ID = '507f1f77bcf86cd799439052';
const FOLLOWUP_OVERDUE_ID = '507f1f77bcf86cd799439061';
const FOLLOWUP_ACTIVE_ID = '507f1f77bcf86cd799439062';
const EVALUATED_AT = '2026-12-16T08:00:00.000Z';

function baseInput(
  overrides: Partial<KnowledgeGapRuleEvaluationInput> = {},
): KnowledgeGapRuleEvaluationInput {
  return {
    organizationId: ORG_ID,
    projectId: PROJ_ID,
    scopedHandoverId: null,
    evaluatedAt: EVALUATED_AT,
    sourceAvailability: {
      HANDOVER: 'AVAILABLE',
      CAPTURE: 'AVAILABLE',
      CONFLICTS: 'AVAILABLE',
    },
    handovers: [],
    captureSources: [],
    pendingTaskNotes: [],
    conflicts: [],
    ...overrides,
  };
}

describe('KnowledgeGapRules (G09 deterministic engine)', () => {
  it('declares GAP-08 NOT_APPLICABLE and GAP-10 NOT_IMPLEMENTED upfront', () => {
    const gap08 = KNOWLEDGE_GAP_RULE_CATALOG.find((r) => r.ruleId === 'GAP-08');
    const gap10 = KNOWLEDGE_GAP_RULE_CATALOG.find((r) => r.ruleId === 'GAP-10');
    expect(gap08?.supportStatus).toBe('NOT_APPLICABLE');
    expect(gap10?.supportStatus).toBe('NOT_IMPLEMENTED');
  });

  it('C-02 & C-06c: does NOT flag healthy completed tasks or valid old historical documents', () => {
    const result = evaluateKnowledgeGapRules(
      baseInput({
        handovers: [
          {
            handoverId: HANDOVER_ID,
            status: 'OPEN',
            departingUserId: 'user-a',
            successorUserId: 'user-b',
            assignedLeaderId: 'user-d',
            publishedRevisionId: '507f1f77bcf86cd799439099',
            publishedRevisionNumber: 1,
            canComplete: true,
            selectedTasks: [
              {
                taskId: TASK_HEALTHY_ID,
                key: 'DEV-101',
                status: 'DONE',
                priority: 'HIGH',
                confirmedNoteCount: 2,
                assigneeId: 'user-a',
              },
            ],
            items: [
              {
                itemId: ITEM_GAP_ID,
                isRequired: true,
                evidenceRequired: true,
                contentReview: 'CONTENT_APPROVED',
                acknowledgement: 'UNDERSTOOD',
                evidenceReview: 'ACCEPTED',
                sourceState: 'CURRENT',
                sources: [
                  {
                    kind: 'PROJECT_DOCUMENT',
                    id: DOC_OLD_ID,
                    pinnedVersion: 1,
                    currentVersion: 1,
                    isCurrent: true,
                    isRevoked: false,
                    eligible: true,
                    readable: true,
                    isRequired: true,
                  },
                ],
              },
            ],
            pinnedSources: [],
            followUps: [
              {
                id: FOLLOWUP_ACTIVE_ID,
                handoverId: HANDOVER_ID,
                revisionId: '507f1f77bcf86cd799439099',
                itemId: ITEM_GAP_ID,
                ownerUserId: 'user-a',
                dueAt: '2026-12-01T00:00:00.000Z',
                status: 'RESOLVED',
                isRequired: true,
              },
            ],
            blockers: [],
          },
        ],
        captureSources: [
          {
            kind: 'PROJECT_DOCUMENT',
            id: DOC_OLD_ID,
            status: 'APPROVED',
            currentVersion: 1,
            approvedVersion: 1,
            knowledgeAvailability: {
              reviewVerdict: 'APPROVED',
              indexState: 'INDEXED',
              currentVersion: 1,
              approvedVersion: 1,
              activeIndexedVersion: 1,
              pendingVersion: null,
              progress: 100,
              lastAttemptAt: '2023-06-01T00:00:00.000Z',
              attemptCount: 1,
              nextAttemptAt: null,
              outboxStatus: 'PUBLISHED',
              sanitizedErrorCode: null,
              canRetry: false,
              canRevoke: true,
            },
            createdAt: '2023-06-01T00:00:00.000Z', // > 3 years old!
            updatedAt: '2023-06-01T00:00:00.000Z',
          },
        ],
        conflicts: [
          {
            id: 'conflict-resolved-1',
            status: 'ACTIVE', // resolved!
            conflictSubtype: 'DIRECT_CONTRADICTION',
            sideADocumentId: 'sag-doc-1',
            sideAVersionNo: 1,
            sideBDocumentId: 'sag-doc-2',
            sideBVersionNo: 1,
            updatedAt: EVALUATED_AT,
          },
        ],
      }),
    );

    expect(result.evaluationStatus).toBe('VERIFIED');
    expect(result.candidates).toHaveLength(0);
  });

  it('C-01: detects GAP-01 CONFIRMED_VIOLATION for HIGH priority Handover task with 0 notes and POTENTIAL_IMPROVEMENT for LOW priority', () => {
    const result = evaluateKnowledgeGapRules(
      baseInput({
        handovers: [
          {
            handoverId: HANDOVER_ID,
            status: 'OPEN',
            departingUserId: 'user-a',
            successorUserId: 'user-b',
            assignedLeaderId: 'user-d',
            publishedRevisionId: null,
            publishedRevisionNumber: null,
            canComplete: false,
            selectedTasks: [
              {
                taskId: TASK_MISSING_ID,
                key: 'DEV-201',
                status: 'IN_PROGRESS',
                priority: 'HIGH',
                confirmedNoteCount: 0,
                assigneeId: 'user-a',
              },
              {
                taskId: TASK_LOW_ID,
                key: 'DEV-202',
                status: 'TODO',
                priority: 'LOW',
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
      }),
    );

    const highGap = result.candidates.find(
      (c) => c.ruleId === 'GAP-01' && c.entityId === TASK_MISSING_ID,
    );
    const lowGap = result.candidates.find(
      (c) => c.ruleId === 'GAP-01' && c.entityId === TASK_LOW_ID,
    );

    expect(highGap).toBeDefined();
    expect(highGap?.statusClass).toBe('CONFIRMED_VIOLATION');
    expect(highGap?.severity).toBe('HIGH');
    expect(highGap?.triggeringFacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'CONFIRMED_NOTE_COUNT_ZERO',
          value: 0,
        }),
        expect.objectContaining({ code: 'TASK_PRIORITY', value: 'HIGH' }),
      ]),
    );

    expect(lowGap).toBeDefined();
    expect(lowGap?.statusClass).toBe('POTENTIAL_IMPROVEMENT');
    expect(lowGap?.severity).toBe('LOW');
  });

  it('C-03, C-06, C-06b: detects GAP-02, GAP-03, GAP-04 (revoked & superseded), GAP-06, and GAP-09 (overdue vs active)', () => {
    const result = evaluateKnowledgeGapRules(
      baseInput({
        handovers: [
          {
            handoverId: HANDOVER_ID,
            status: 'OPEN',
            departingUserId: 'user-a',
            successorUserId: 'user-b',
            assignedLeaderId: 'user-d',
            publishedRevisionId: '507f1f77bcf86cd799439099',
            publishedRevisionNumber: 1,
            canComplete: false,
            selectedTasks: [],
            items: [
              {
                itemId: ITEM_GAP_ID,
                isRequired: true,
                evidenceRequired: false,
                contentReview: 'GAP_REMAINS',
                acknowledgement: 'PENDING',
                evidenceReview: 'NOT_REQUIRED',
                sourceState: 'CURRENT',
                sources: [
                  {
                    kind: 'PROJECT_DOCUMENT',
                    id: DOC_REVOKED_ID,
                    pinnedVersion: 1,
                    currentVersion: 1,
                    isCurrent: true,
                    isRevoked: true,
                    eligible: false,
                    readable: false,
                    isRequired: true,
                  },
                ],
              },
              {
                itemId: ITEM_VAL_ID,
                isRequired: true,
                evidenceRequired: true,
                contentReview: 'CONTENT_APPROVED',
                acknowledgement: 'UNDERSTOOD',
                evidenceReview: 'CHANGES_REQUESTED',
                sourceState: 'CHANGED',
                sources: [
                  {
                    kind: 'PROJECT_DOCUMENT',
                    id: DOC_DRIFT_ID,
                    pinnedVersion: 1,
                    currentVersion: 2,
                    isCurrent: false,
                    isRevoked: false,
                    eligible: true,
                    readable: true,
                    isRequired: true,
                  },
                ],
              },
            ],
            pinnedSources: [],
            followUps: [
              {
                id: FOLLOWUP_OVERDUE_ID,
                handoverId: HANDOVER_ID,
                revisionId: '507f1f77bcf86cd799439099',
                itemId: ITEM_GAP_ID,
                ownerUserId: 'user-a',
                dueAt: '2026-12-10T00:00:00.000Z', // overdue
                status: 'OPEN',
                isRequired: true,
              },
              {
                id: FOLLOWUP_ACTIVE_ID,
                handoverId: HANDOVER_ID,
                revisionId: '507f1f77bcf86cd799439099',
                itemId: ITEM_VAL_ID,
                ownerUserId: 'user-a',
                dueAt: '2026-12-25T00:00:00.000Z', // future
                status: 'OPEN',
                isRequired: false,
              },
            ],
            blockers: [
              {
                code: 'REQUIRED_ITEM_GAP_REMAINS',
                source: 'COMPLETION_READINESS',
              }, // deduped by GAP-02
              {
                code: 'OPEN_FOLLOW_UP',
                source: 'COMPLETION_READINESS',
              }, // deduped by GAP-09
              {
                code: 'PACKAGE_NOT_ACCEPTED_BY_CURRENT_SUCCESSOR',
                source: 'COMPLETION_READINESS',
              },
            ],
          },
        ],
      }),
    );

    expect(result.candidates.some((c) => c.ruleId === 'GAP-02')).toBe(true);
    const gap03 = result.candidates.find((c) => c.ruleId === 'GAP-03');
    expect(gap03?.statusClass).toBe('CONFIRMED_VIOLATION');
    expect(gap03?.severity).toBe('HIGH');

    const gap04Revoked = result.candidates.find(
      (c) => c.ruleId === 'GAP-04' && c.entityId === DOC_REVOKED_ID,
    );
    expect(gap04Revoked?.severity).toBe('CRITICAL');
    expect(gap04Revoked?.statusClass).toBe('CONFIRMED_VIOLATION');

    const gap04Drift = result.candidates.find(
      (c) => c.ruleId === 'GAP-04' && c.entityId === DOC_DRIFT_ID,
    );
    expect(gap04Drift?.severity).toBe('HIGH');
    expect(gap04Drift?.triggeringFacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'PINNED_VERSION',
          value: 1,
          expected: 2,
        }),
      ]),
    );

    // GAP-06 keeps package blocker and deduplicates REQUIRED_ITEM_GAP_REMAINS
    const gap06 = result.candidates.filter((c) => c.ruleId === 'GAP-06');
    expect(gap06).toHaveLength(1);
    expect(gap06[0].explanationParams.blockerCode).toBe(
      'PACKAGE_NOT_ACCEPTED_BY_CURRENT_SUCCESSOR',
    );

    const overdueFu = result.candidates.find(
      (c) => c.ruleId === 'GAP-09' && c.entityId === FOLLOWUP_OVERDUE_ID,
    );
    const activeFu = result.candidates.find(
      (c) => c.ruleId === 'GAP-09' && c.entityId === FOLLOWUP_ACTIVE_ID,
    );
    expect(overdueFu?.statusClass).toBe('CONFIRMED_VIOLATION');
    expect(overdueFu?.severity).toBe('HIGH');
    expect(activeFu?.statusClass).toBe('POTENTIAL_IMPROVEMENT');
    expect(activeFu?.severity).toBe('LOW');
  });

  it('C-04 & C-05: classifies PENDING_REVIEW as POTENTIAL_IMPROVEMENT, FAILED indexing as indexing failure (not missing knowledge), and UNVERIFIED as EVALUATION_UNAVAILABLE', () => {
    const result = evaluateKnowledgeGapRules(
      baseInput({
        captureSources: [
          {
            kind: 'PROJECT_DOCUMENT',
            id: DOC_PENDING_ID,
            status: 'PENDING_REVIEW',
            currentVersion: 1,
            approvedVersion: null,
            knowledgeAvailability: {
              reviewVerdict: 'PENDING_REVIEW',
              indexState: 'NOT_ELIGIBLE',
              currentVersion: 1,
              approvedVersion: null,
              activeIndexedVersion: null,
              pendingVersion: null,
              progress: 0,
              lastAttemptAt: null,
              attemptCount: 0,
              nextAttemptAt: null,
              outboxStatus: null,
              sanitizedErrorCode: null,
              canRetry: false,
              canRevoke: false,
            },
            createdAt: EVALUATED_AT,
            updatedAt: EVALUATED_AT,
          },
          {
            kind: 'PROJECT_DOCUMENT',
            id: DOC_FAILED_ID,
            status: 'APPROVED',
            currentVersion: 1,
            approvedVersion: 1,
            knowledgeAvailability: {
              reviewVerdict: 'APPROVED',
              indexState: 'FAILED',
              currentVersion: 1,
              approvedVersion: 1,
              activeIndexedVersion: null,
              pendingVersion: 1,
              progress: 0,
              lastAttemptAt: EVALUATED_AT,
              attemptCount: 2,
              nextAttemptAt: null,
              outboxStatus: 'FAILED',
              sanitizedErrorCode: 'SAG_PARSE_FAILED',
              canRetry: true,
              canRevoke: true,
            },
            createdAt: EVALUATED_AT,
            updatedAt: EVALUATED_AT,
          },
          {
            kind: 'PROJECT_DOCUMENT',
            id: DOC_UNVERIFIED_ID,
            status: 'APPROVED',
            currentVersion: 1,
            approvedVersion: 1,
            knowledgeAvailability: {
              reviewVerdict: 'APPROVED',
              indexState: 'UNVERIFIED',
              currentVersion: 1,
              approvedVersion: 1,
              activeIndexedVersion: null,
              pendingVersion: 1,
              progress: 0,
              lastAttemptAt: EVALUATED_AT,
              attemptCount: 1,
              nextAttemptAt: null,
              outboxStatus: 'PUBLISHED',
              sanitizedErrorCode: 'SAG_UNAVAILABLE',
              canRetry: true,
              canRevoke: true,
            },
            createdAt: EVALUATED_AT,
            updatedAt: EVALUATED_AT,
          },
        ],
      }),
    );

    const pending = result.candidates.find(
      (c) => c.entityId === DOC_PENDING_ID,
    );
    const failed = result.candidates.find((c) => c.entityId === DOC_FAILED_ID);
    const unverified = result.candidates.find(
      (c) => c.entityId === DOC_UNVERIFIED_ID,
    );

    expect(pending?.ruleId).toBe('GAP-05');
    expect(pending?.statusClass).toBe('POTENTIAL_IMPROVEMENT');
    expect(pending?.explanation).toContain('not confirmed missing knowledge');

    expect(failed?.ruleId).toBe('GAP-05');
    expect(failed?.statusClass).toBe('CONFIRMED_VIOLATION');
    expect(failed?.severity).toBe('HIGH');
    expect(failed?.explanation).toContain(
      'indexing availability failure, not confirmed missing knowledge',
    );

    expect(unverified?.ruleId).toBe('GAP-05');
    expect(unverified?.statusClass).toBe('EVALUATION_UNAVAILABLE');
  });

  it('C-03c & C-11b: detects unresolved SAG conflicts and reports EVALUATION_UNAVAILABLE (never healthy) on service outage', () => {
    const withConflict = evaluateKnowledgeGapRules(
      baseInput({
        conflicts: [
          {
            id: 'res-conflict-99',
            status: 'PENDING_REVIEW',
            conflictSubtype: 'DIRECT_CONTRADICTION',
            sideADocumentId: 'sag-doc-a',
            sideAVersionNo: 1,
            sideBDocumentId: 'sag-doc-b',
            sideBVersionNo: 2,
            updatedAt: EVALUATED_AT,
          },
        ],
      }),
    );
    const gap07 = withConflict.candidates.find((c) => c.ruleId === 'GAP-07');
    expect(gap07?.statusClass).toBe('CONFIRMED_VIOLATION');
    expect(gap07?.severity).toBe('HIGH');
    expect(gap07?.entityId).toBe('res-conflict-99');

    const withOutage = evaluateKnowledgeGapRules(
      baseInput({
        sourceAvailability: {
          HANDOVER: 'AVAILABLE',
          CAPTURE: 'UNAVAILABLE',
          CONFLICTS: 'UNAVAILABLE',
        },
      }),
    );
    expect(withOutage.evaluationStatus).toBe('PARTIAL_UNAVAILABLE');
    expect(withOutage.evaluatedRuleFamilies).toEqual(['HANDOVER']);
    expect(
      withOutage.candidates.filter(
        (c) => c.statusClass === 'EVALUATION_UNAVAILABLE',
      ),
    ).toHaveLength(2);
  });

  it('C-07: computes deterministic stable findingKey independent of execution order', () => {
    const key1 = computeStableFindingKey({
      ruleId: 'GAP-01',
      ruleVersion: '1.0.0',
      organizationId: ORG_ID.toUpperCase(),
      projectId: PROJ_ID,
      handoverId: HANDOVER_ID,
      entityType: 'TASK',
      entityId: TASK_MISSING_ID.toUpperCase(),
      discriminator: 'handover_task_missing_note:' + HANDOVER_ID,
    });
    const key2 = computeStableFindingKey({
      ruleId: 'GAP-01',
      ruleVersion: '1.0.0',
      organizationId: ORG_ID.toLowerCase(),
      projectId: PROJ_ID.toLowerCase(),
      handoverId: HANDOVER_ID.toLowerCase(),
      entityType: 'TASK',
      entityId: TASK_MISSING_ID.toLowerCase(),
      discriminator: 'handover_task_missing_note:' + HANDOVER_ID,
    });
    expect(key1).toBe(key2);
    expect(key1).toHaveLength(64);
  });
});
