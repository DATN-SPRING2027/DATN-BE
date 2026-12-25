import { createHash } from 'node:crypto';
import type { KnowledgeAvailabilityDto } from '../capture/application/knowledge-availability.projector';
import type {
  KnowledgeGapEntityType,
  KnowledgeGapEvidenceRef,
  KnowledgeGapEvaluationStatus,
  KnowledgeGapRuleFamily,
  KnowledgeGapRuleId,
  KnowledgeGapSeverity,
  KnowledgeGapStatusClass,
  KnowledgeGapTriggeringFact,
} from './knowledge-gap.types';
import { KNOWLEDGE_GAP_RULE_VERSION } from './knowledge-gap.types';

export interface CollectedHandoverTaskFact {
  readonly taskId: string;
  readonly key: string;
  readonly status: string;
  readonly priority: string | null;
  readonly confirmedNoteCount: number;
  readonly assigneeId: string | null;
}

export interface CollectedHandoverItemFact {
  readonly itemId: string;
  readonly isRequired: boolean;
  readonly evidenceRequired: boolean;
  readonly contentReview: 'CONTENT_APPROVED' | 'GAP_REMAINS';
  readonly acknowledgement: 'PENDING' | 'UNDERSTOOD' | 'NEEDS_CLARIFICATION';
  readonly evidenceReview:
    'NOT_REQUIRED' | 'PENDING' | 'ACCEPTED' | 'CHANGES_REQUESTED';
  readonly sourceState: 'CURRENT' | 'CHANGED';
  readonly sources: readonly CollectedHandoverSourceFact[];
}

export interface CollectedHandoverSourceFact {
  readonly kind:
    'PROJECT_DOCUMENT' | 'WORK_REPORT' | 'KNOWLEDGE_OBJECT' | 'TASK_NOTE';
  readonly id: string;
  readonly pinnedVersion: number;
  readonly currentVersion: number | null;
  readonly isCurrent: boolean;
  readonly isRevoked: boolean;
  readonly eligible: boolean;
  readonly readable: boolean;
  readonly isRequired: boolean;
}

export interface CollectedHandoverFollowUpFact {
  readonly id: string;
  readonly handoverId: string;
  readonly revisionId: string;
  readonly itemId: string;
  readonly ownerUserId: string;
  readonly dueAt: string;
  readonly status: 'OPEN' | 'RESOLVED';
  readonly isRequired: boolean;
}

export interface CollectedHandoverBlockerFact {
  readonly code: string;
  readonly source: 'COMPLETION_READINESS' | 'PREFLIGHT_HARD_BLOCKER';
  readonly itemId?: string | null;
  readonly taskId?: string | null;
  readonly sourceKind?:
    | 'PROJECT_DOCUMENT'
    | 'WORK_REPORT'
    | 'KNOWLEDGE_OBJECT'
    | 'TASK_NOTE'
    | null;
  readonly sourceId?: string | null;
}

export interface CollectedHandoverSnapshot {
  readonly handoverId: string;
  readonly status: 'OPEN' | 'COMPLETED' | 'CANCELLED';
  readonly departingUserId: string;
  readonly successorUserId: string | null;
  readonly assignedLeaderId: string;
  readonly publishedRevisionId: string | null;
  readonly publishedRevisionNumber: number | null;
  readonly canComplete: boolean;
  readonly selectedTasks: readonly CollectedHandoverTaskFact[];
  readonly items: readonly CollectedHandoverItemFact[];
  readonly pinnedSources: readonly CollectedHandoverSourceFact[];
  readonly followUps: readonly CollectedHandoverFollowUpFact[];
  readonly blockers: readonly CollectedHandoverBlockerFact[];
}

export interface CollectedCaptureDocumentFact {
  readonly kind: 'PROJECT_DOCUMENT' | 'WORK_REPORT';
  readonly id: string;
  readonly status: string;
  readonly currentVersion: number;
  readonly approvedVersion: number | null;
  readonly knowledgeAvailability: KnowledgeAvailabilityDto | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CollectedPendingTaskNoteFact {
  readonly id: string;
  readonly taskId: string;
  readonly reviewStatus: string;
  readonly updatedAt: string;
}

export interface CollectedConflictFact {
  readonly id: string;
  readonly status: string;
  readonly conflictSubtype: string;
  readonly sideADocumentId: string | null;
  readonly sideAVersionNo: number | null;
  readonly sideBDocumentId: string | null;
  readonly sideBVersionNo: number | null;
  readonly updatedAt: string;
}

export interface KnowledgeGapRuleEvaluationInput {
  readonly organizationId: string;
  readonly projectId: string;
  readonly scopedHandoverId: string | null;
  readonly evaluatedAt: string;
  readonly sourceAvailability: Record<
    KnowledgeGapRuleFamily,
    'AVAILABLE' | 'UNAVAILABLE'
  >;
  readonly handovers: readonly CollectedHandoverSnapshot[];
  readonly captureSources: readonly CollectedCaptureDocumentFact[];
  readonly pendingTaskNotes: readonly CollectedPendingTaskNoteFact[];
  readonly conflicts: readonly CollectedConflictFact[];
}

export interface EvaluatedGapCandidate {
  readonly findingKey: string;
  readonly handoverId: string | null;
  readonly ruleId: KnowledgeGapRuleId;
  readonly ruleVersion: string;
  readonly ruleFamily: KnowledgeGapRuleFamily;
  readonly category: string;
  readonly entityType: KnowledgeGapEntityType;
  readonly entityId: string;
  readonly discriminator: string;
  readonly statusClass: KnowledgeGapStatusClass;
  readonly severity: KnowledgeGapSeverity;
  readonly severityReasonCode: string;
  readonly triggeringFacts: readonly KnowledgeGapTriggeringFact[];
  readonly evidenceRefs: readonly KnowledgeGapEvidenceRef[];
  readonly explanationCode: string;
  readonly explanationParams: Readonly<
    Record<string, string | number | boolean | null>
  >;
  readonly explanation: string;
  readonly recommendedRemediationCode: string;
  readonly recommendedRemediation: string;
}

export interface KnowledgeGapRuleEvaluationOutput {
  readonly candidates: readonly EvaluatedGapCandidate[];
  readonly evaluatedRuleFamilies: readonly KnowledgeGapRuleFamily[];
  readonly evaluationStatus: KnowledgeGapEvaluationStatus;
}

const UNRESOLVED_CONFLICT_STATUSES = new Set([
  'PENDING_REVIEW',
  'NEEDS_REVALIDATION',
  'REVOKED_WINNER',
]);

/**
 * Blockers already emitted with item-level granularity by GAP-02, GAP-03, GAP-04, or GAP-09.
 * Excluded from GAP-06 to prevent noisy duplicate findings for the exact same root cause.
 */
const BLOCKERS_COVERED_BY_SPECIFIC_RULES = new Set([
  'REQUIRED_ITEM_GAP_REMAINS',
  'REQUIRED_ITEM_EVIDENCE_UNAPPROVED',
  'REQUIRED_ITEM_DEPENDENCY_UNAVAILABLE',
  'REQUIRED_ITEM_SOURCE_OUTDATED',
  'SOURCE_REVOKED',
  'SOURCE_VERSION_NOT_CURRENT',
  'OPEN_FOLLOW_UP',
]);

const CRITICAL_READINESS_BLOCKERS = new Set([
  'HANDOVER_EMPTY_SCOPE',
  'SOURCE_NOT_ELIGIBLE',
  'SELECTED_TASK_ASSIGNEE_DRIFTED',
  'TASK_TRANSFER_CONFLICT',
  'SUCCESSOR_NOT_ACTIVE_PROJECT_MEMBER',
  'SELECTED_TASK_NOT_FOUND',
]);

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
    .join(',')}}`;
}

export function computeStableFindingKey(input: {
  ruleId: KnowledgeGapRuleId;
  ruleVersion: string;
  organizationId: string;
  projectId: string;
  handoverId: string | null;
  entityType: KnowledgeGapEntityType;
  entityId: string;
  discriminator: string;
}): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        ruleId: input.ruleId,
        ruleVersion: input.ruleVersion,
        organizationId: input.organizationId.toLowerCase(),
        projectId: input.projectId.toLowerCase(),
        handoverId: input.handoverId ? input.handoverId.toLowerCase() : null,
        entityType: input.entityType,
        entityId: input.entityId.toLowerCase(),
        discriminator: input.discriminator,
      }),
    )
    .digest('hex');
}

function normalizePriority(priority: string | null | undefined): string {
  return (priority ?? '').trim().toUpperCase();
}

function isHighOrCriticalPriority(
  priority: string | null | undefined,
): boolean {
  const normalized = normalizePriority(priority);
  return normalized === 'CRITICAL' || normalized === 'HIGH';
}

function parseIsoTimestampMs(iso: string): number | null {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Pure deterministic G09 rule engine (§15.1–§15.4).
 * Zero DB access, zero LLM calls, zero random scores, zero employee risk scoring.
 */
export function evaluateKnowledgeGapRules(
  input: KnowledgeGapRuleEvaluationInput,
): KnowledgeGapRuleEvaluationOutput {
  const nowMs = parseIsoTimestampMs(input.evaluatedAt) ?? Date.now();
  const candidatesByKey = new Map<string, EvaluatedGapCandidate>();
  const evaluatedRuleFamilies: KnowledgeGapRuleFamily[] = [];

  const addCandidate = (
    raw: Omit<EvaluatedGapCandidate, 'findingKey' | 'ruleVersion'>,
  ): void => {
    const findingKey = computeStableFindingKey({
      ruleId: raw.ruleId,
      ruleVersion: KNOWLEDGE_GAP_RULE_VERSION,
      organizationId: input.organizationId,
      projectId: input.projectId,
      handoverId: raw.handoverId,
      entityType: raw.entityType,
      entityId: raw.entityId,
      discriminator: raw.discriminator,
    });
    if (!candidatesByKey.has(findingKey)) {
      candidatesByKey.set(findingKey, {
        ...raw,
        findingKey,
        ruleVersion: KNOWLEDGE_GAP_RULE_VERSION,
      });
    }
  };

  // =========================================================================
  // 1. HANDOVER FAMILY: GAP-01, GAP-02, GAP-03, GAP-04 (pinned), GAP-06, GAP-09
  // =========================================================================
  if (input.sourceAvailability.HANDOVER === 'AVAILABLE') {
    evaluatedRuleFamilies.push('HANDOVER');

    for (const handover of input.handovers) {
      if (handover.status !== 'OPEN') {
        continue;
      }

      // GAP-01: Missing required Work Note on Task selected in an OPEN Handover
      for (const task of handover.selectedTasks) {
        if (task.confirmedNoteCount > 0) {
          continue;
        }
        const highPriority = isHighOrCriticalPriority(task.priority);
        const normalizedPriority = normalizePriority(task.priority) || 'MEDIUM';
        const statusClass: KnowledgeGapStatusClass = highPriority
          ? 'CONFIRMED_VIOLATION'
          : 'POTENTIAL_IMPROVEMENT';
        const severity: KnowledgeGapSeverity = highPriority
          ? 'HIGH'
          : normalizedPriority === 'LOW'
            ? 'LOW'
            : 'MEDIUM';

        addCandidate({
          handoverId: handover.handoverId,
          ruleId: 'GAP-01',
          ruleFamily: 'HANDOVER',
          category: 'MISSING_REQUIRED_WORK_NOTE',
          entityType: 'TASK',
          entityId: task.taskId,
          discriminator: `handover_task_missing_note:${handover.handoverId.toLowerCase()}`,
          statusClass,
          severity,
          severityReasonCode: highPriority
            ? 'OPEN_HANDOVER_HIGH_PRIORITY_TASK_NO_NOTE'
            : 'OPEN_HANDOVER_TASK_NO_NOTE',
          triggeringFacts: [
            {
              code: 'TASK_IN_OPEN_HANDOVER',
              field: 'handoverId',
              value: handover.handoverId,
              observedAt: input.evaluatedAt,
            },
            {
              code: 'TASK_PRIORITY',
              field: 'priority',
              value: normalizedPriority,
              observedAt: input.evaluatedAt,
            },
            {
              code: 'TASK_STATUS',
              field: 'status',
              value: task.status,
              observedAt: input.evaluatedAt,
            },
            {
              code: 'CONFIRMED_NOTE_COUNT_ZERO',
              field: 'confirmedNoteCount',
              value: 0,
              expected: 1,
              observedAt: input.evaluatedAt,
            },
          ],
          evidenceRefs: [
            { kind: 'TASK', id: task.taskId, status: task.status },
            {
              kind: 'HANDOVER',
              id: handover.handoverId,
              status: handover.status,
            },
          ],
          explanationCode: highPriority
            ? 'GAP_01_HIGH_PRIORITY_HANDOVER_TASK_NO_NOTE'
            : 'GAP_01_HANDOVER_TASK_NO_NOTE',
          explanationParams: {
            taskKey: task.key,
            priority: normalizedPriority,
            confirmedNoteCount: 0,
          },
          explanation: `Task ${task.key} (priority ${normalizedPriority}) is included in an open Handover but has 0 confirmed Work Notes.`,
          recommendedRemediationCode: 'ADD_TASK_WORK_NOTE',
          recommendedRemediation:
            'Open the Capture Work Notes editor for this task to document implementation decisions, edge cases, and current state.',
        });
      }

      // GAP-02 & GAP-03 & GAP-09 (item NEEDS_CLARIFICATION)
      const openFollowUpItemIds = new Set(
        handover.followUps
          .filter((f) => f.status === 'OPEN')
          .map((f) => f.itemId.toLowerCase()),
      );

      for (const item of handover.items) {
        // GAP-02: Required Handover item explicitly marked GAP_REMAINS
        if (item.isRequired && item.contentReview === 'GAP_REMAINS') {
          addCandidate({
            handoverId: handover.handoverId,
            ruleId: 'GAP-02',
            ruleFamily: 'HANDOVER',
            category: 'MISSING_IMPLEMENTATION_KNOWLEDGE',
            entityType: 'HANDOVER_ITEM',
            entityId: item.itemId,
            discriminator: `required_item_gap_remains:${handover.handoverId.toLowerCase()}`,
            statusClass: 'CONFIRMED_VIOLATION',
            severity: 'HIGH',
            severityReasonCode: 'REQUIRED_HANDOVER_ITEM_GAP_REMAINS',
            triggeringFacts: [
              {
                code: 'ITEM_REQUIRED',
                field: 'isRequired',
                value: true,
                observedAt: input.evaluatedAt,
              },
              {
                code: 'ITEM_CONTENT_REVIEW_GAP_REMAINS',
                field: 'contentReview',
                value: item.contentReview,
                expected: 'CONTENT_APPROVED',
                observedAt: input.evaluatedAt,
              },
            ],
            evidenceRefs: [
              {
                kind: 'HANDOVER_ITEM',
                id: item.itemId,
                status: item.contentReview,
              },
              {
                kind: 'HANDOVER',
                id: handover.handoverId,
                status: handover.status,
              },
            ],
            explanationCode: 'GAP_02_REQUIRED_ITEM_GAP_REMAINS',
            explanationParams: {
              contentReview: item.contentReview,
              isRequired: true,
            },
            explanation:
              'A required Handover revision item was reviewed as GAP_REMAINS, indicating missing implementation knowledge required for transfer.',
            recommendedRemediationCode: 'COMPLETE_HANDOVER_ITEM_KNOWLEDGE',
            recommendedRemediation:
              'Open the Handover workspace to supply the missing implementation documentation and publish an updated revision.',
          });
        }

        // GAP-03: Missing validation evidence where evidenceRequired === true
        if (
          item.evidenceRequired &&
          (item.evidenceReview === 'PENDING' ||
            item.evidenceReview === 'CHANGES_REQUESTED')
        ) {
          const changesRequested = item.evidenceReview === 'CHANGES_REQUESTED';
          const statusClass: KnowledgeGapStatusClass =
            changesRequested || item.isRequired
              ? 'CONFIRMED_VIOLATION'
              : 'POTENTIAL_IMPROVEMENT';
          const severity: KnowledgeGapSeverity =
            item.isRequired && changesRequested
              ? 'HIGH'
              : item.isRequired || changesRequested
                ? 'MEDIUM'
                : 'LOW';

          addCandidate({
            handoverId: handover.handoverId,
            ruleId: 'GAP-03',
            ruleFamily: 'HANDOVER',
            category: 'MISSING_VALIDATION_EVIDENCE',
            entityType: 'HANDOVER_ITEM',
            entityId: item.itemId,
            discriminator: `item_validation_evidence:${handover.handoverId.toLowerCase()}`,
            statusClass,
            severity,
            severityReasonCode: changesRequested
              ? 'VALIDATION_EVIDENCE_CHANGES_REQUESTED'
              : item.isRequired
                ? 'REQUIRED_VALIDATION_EVIDENCE_PENDING'
                : 'OPTIONAL_VALIDATION_EVIDENCE_PENDING',
            triggeringFacts: [
              {
                code: 'EVIDENCE_REQUIRED',
                field: 'evidenceRequired',
                value: true,
                observedAt: input.evaluatedAt,
              },
              {
                code: 'EVIDENCE_REVIEW_STATE',
                field: 'evidenceReview',
                value: item.evidenceReview,
                expected: 'ACCEPTED',
                observedAt: input.evaluatedAt,
              },
              {
                code: 'ITEM_REQUIRED',
                field: 'isRequired',
                value: item.isRequired,
                observedAt: input.evaluatedAt,
              },
            ],
            evidenceRefs: [
              {
                kind: 'HANDOVER_ITEM',
                id: item.itemId,
                status: item.evidenceReview,
              },
              {
                kind: 'HANDOVER',
                id: handover.handoverId,
                status: handover.status,
              },
            ],
            explanationCode: changesRequested
              ? 'GAP_03_VALIDATION_CHANGES_REQUESTED'
              : 'GAP_03_VALIDATION_PENDING',
            explanationParams: {
              evidenceReview: item.evidenceReview,
              isRequired: item.isRequired,
            },
            explanation: changesRequested
              ? 'Required validation evidence for this Handover item has CHANGES_REQUESTED and has not yet been accepted.'
              : 'This Handover item requires explicit validation evidence, which is currently PENDING acceptance.',
            recommendedRemediationCode: 'SUBMIT_OR_REVIEW_VALIDATION_EVIDENCE',
            recommendedRemediation:
              'Open the Handover workspace to submit or review the required verification evidence.',
          });
        }

        // GAP-09 (item-level): NEEDS_CLARIFICATION without an already-tracked open follow-up
        if (
          item.acknowledgement === 'NEEDS_CLARIFICATION' &&
          !openFollowUpItemIds.has(item.itemId.toLowerCase())
        ) {
          addCandidate({
            handoverId: handover.handoverId,
            ruleId: 'GAP-09',
            ruleFamily: 'HANDOVER',
            category: 'OUTSTANDING_CLARIFICATION',
            entityType: 'HANDOVER_ITEM',
            entityId: item.itemId,
            discriminator: `item_needs_clarification:${handover.handoverId.toLowerCase()}`,
            statusClass: item.isRequired
              ? 'CONFIRMED_VIOLATION'
              : 'POTENTIAL_IMPROVEMENT',
            severity: item.isRequired ? 'MEDIUM' : 'LOW',
            severityReasonCode: 'HANDOVER_ITEM_NEEDS_CLARIFICATION',
            triggeringFacts: [
              {
                code: 'ITEM_ACKNOWLEDGEMENT_NEEDS_CLARIFICATION',
                field: 'acknowledgement',
                value: 'NEEDS_CLARIFICATION',
                expected: 'UNDERSTOOD',
                observedAt: input.evaluatedAt,
              },
              {
                code: 'ITEM_REQUIRED',
                field: 'isRequired',
                value: item.isRequired,
                observedAt: input.evaluatedAt,
              },
            ],
            evidenceRefs: [
              {
                kind: 'HANDOVER_ITEM',
                id: item.itemId,
                status: 'NEEDS_CLARIFICATION',
              },
              {
                kind: 'HANDOVER',
                id: handover.handoverId,
                status: handover.status,
              },
            ],
            explanationCode: 'GAP_09_ITEM_NEEDS_CLARIFICATION',
            explanationParams: { isRequired: item.isRequired },
            explanation:
              'The successor marked this Handover item as NEEDS_CLARIFICATION and clarification remains outstanding.',
            recommendedRemediationCode: 'RESOLVE_HANDOVER_CLARIFICATION',
            recommendedRemediation:
              'Open the Handover follow-ups panel to address the successor clarification request.',
          });
        }
      }

      // GAP-04 (Handover pinned sources): Revoked/Unavailable OR Superseded version drift (NEVER age!)
      const seenPinnedSourceKeys = new Set<string>();
      const allPinnedSources: CollectedHandoverSourceFact[] = [
        ...handover.pinnedSources,
        ...handover.items.flatMap((it) => it.sources),
      ];
      for (const src of allPinnedSources) {
        if (src.kind === 'TASK_NOTE') continue;
        const dedupeKey = `${src.kind}:${src.id.toLowerCase()}:${src.pinnedVersion}`;
        if (seenPinnedSourceKeys.has(dedupeKey)) continue;
        seenPinnedSourceKeys.add(dedupeKey);

        const entityType: KnowledgeGapEntityType =
          src.kind === 'PROJECT_DOCUMENT'
            ? 'PROJECT_DOCUMENT'
            : src.kind === 'WORK_REPORT'
              ? 'WORK_REPORT'
              : 'HANDOVER';

        if (src.isRevoked || !src.eligible || !src.readable) {
          addCandidate({
            handoverId: handover.handoverId,
            ruleId: 'GAP-04',
            ruleFamily: 'HANDOVER',
            category: 'OUTDATED_OR_REVOKED_EVIDENCE',
            entityType,
            entityId:
              src.kind === 'KNOWLEDGE_OBJECT' ? handover.handoverId : src.id,
            discriminator: `handover_source_revoked:${handover.handoverId.toLowerCase()}:${src.kind}:${src.id.toLowerCase()}:v${src.pinnedVersion}`,
            statusClass: 'CONFIRMED_VIOLATION',
            severity: src.isRequired ? 'CRITICAL' : 'HIGH',
            severityReasonCode: 'PINNED_HANDOVER_SOURCE_REVOKED_OR_UNAVAILABLE',
            triggeringFacts: [
              {
                code: 'SOURCE_REVOKED_OR_INELIGIBLE',
                field: 'isRevoked',
                value: src.isRevoked || !src.eligible,
                expected: false,
                observedAt: input.evaluatedAt,
              },
              {
                code: 'SOURCE_READABLE',
                field: 'readable',
                value: src.readable,
                expected: true,
                observedAt: input.evaluatedAt,
              },
              {
                code: 'PINNED_VERSION',
                field: 'pinnedVersion',
                value: src.pinnedVersion,
                observedAt: input.evaluatedAt,
              },
            ],
            evidenceRefs: [
              {
                kind: src.kind,
                id: src.id,
                version: src.pinnedVersion,
                currentVersion: src.currentVersion,
                status: 'REVOKED',
                available: false,
              },
              {
                kind: 'HANDOVER',
                id: handover.handoverId,
                status: handover.status,
              },
            ],
            explanationCode: 'GAP_04_PINNED_SOURCE_REVOKED',
            explanationParams: {
              sourceKind: src.kind,
              pinnedVersion: src.pinnedVersion,
              isRequired: src.isRequired,
            },
            explanation: `A pinned ${src.kind} source (v${src.pinnedVersion}) referenced by this Handover has been revoked or is no longer eligible/readable.`,
            recommendedRemediationCode: 'REPLACE_REVOKED_HANDOVER_SOURCE',
            recommendedRemediation:
              'Open the Handover workspace to replace the revoked source with an approved current source and publish an updated revision.',
          });
        } else if (!src.isCurrent) {
          addCandidate({
            handoverId: handover.handoverId,
            ruleId: 'GAP-04',
            ruleFamily: 'HANDOVER',
            category: 'OUTDATED_OR_REVOKED_EVIDENCE',
            entityType,
            entityId:
              src.kind === 'KNOWLEDGE_OBJECT' ? handover.handoverId : src.id,
            discriminator: `handover_source_superseded:${handover.handoverId.toLowerCase()}:${src.kind}:${src.id.toLowerCase()}:v${src.pinnedVersion}`,
            statusClass: 'CONFIRMED_VIOLATION',
            severity: 'HIGH',
            severityReasonCode: 'PINNED_HANDOVER_SOURCE_SUPERSEDED',
            triggeringFacts: [
              {
                code: 'SOURCE_VERSION_SUPERSEDED',
                field: 'isCurrent',
                value: false,
                expected: true,
                observedAt: input.evaluatedAt,
              },
              {
                code: 'PINNED_VERSION',
                field: 'pinnedVersion',
                value: src.pinnedVersion,
                expected: src.currentVersion,
                observedAt: input.evaluatedAt,
              },
              {
                code: 'CURRENT_VERSION',
                field: 'currentVersion',
                value: src.currentVersion,
                observedAt: input.evaluatedAt,
              },
            ],
            evidenceRefs: [
              {
                kind: src.kind,
                id: src.id,
                version: src.pinnedVersion,
                currentVersion: src.currentVersion,
                status: 'SUPERSEDED',
                available: true,
              },
              {
                kind: 'HANDOVER',
                id: handover.handoverId,
                status: handover.status,
              },
            ],
            explanationCode: 'GAP_04_PINNED_SOURCE_SUPERSEDED',
            explanationParams: {
              sourceKind: src.kind,
              pinnedVersion: src.pinnedVersion,
              currentVersion: src.currentVersion,
            },
            explanation: `Pinned ${src.kind} v${src.pinnedVersion} has been superseded by newer approved version v${src.currentVersion ?? '?'} (version drift).`,
            recommendedRemediationCode: 'UPDATE_SUPERSEDED_HANDOVER_SOURCE',
            recommendedRemediation:
              'Review the newer approved version and publish an updated Handover revision referencing the current version.',
          });
        }
      }

      // GAP-06: Authoritative Handover readiness / preflight hard blockers
      for (const blocker of handover.blockers) {
        if (BLOCKERS_COVERED_BY_SPECIFIC_RULES.has(blocker.code)) {
          continue;
        }
        const isCritical = CRITICAL_READINESS_BLOCKERS.has(blocker.code);
        const isMedium =
          blocker.code === 'OPTIONAL_ITEM_UNRESOLVED_WITHOUT_EXCEPTION';
        const severity: KnowledgeGapSeverity = isCritical
          ? 'CRITICAL'
          : isMedium
            ? 'MEDIUM'
            : 'HIGH';

        const discriminatorParts = [
          handover.handoverId.toLowerCase(),
          blocker.code,
          blocker.itemId?.toLowerCase() ?? '',
          blocker.taskId?.toLowerCase() ?? '',
          blocker.sourceId?.toLowerCase() ?? '',
        ].filter(Boolean);

        const refs: KnowledgeGapEvidenceRef[] = [
          {
            kind: 'HANDOVER',
            id: handover.handoverId,
            status: handover.status,
          },
        ];
        if (blocker.taskId) {
          refs.push({ kind: 'TASK', id: blocker.taskId });
        }
        if (blocker.itemId) {
          refs.push({ kind: 'HANDOVER_ITEM', id: blocker.itemId });
        }
        if (
          blocker.sourceId &&
          blocker.sourceKind &&
          blocker.sourceKind !== 'TASK_NOTE'
        ) {
          refs.push({ kind: blocker.sourceKind, id: blocker.sourceId });
        }

        addCandidate({
          handoverId: handover.handoverId,
          ruleId: 'GAP-06',
          ruleFamily: 'HANDOVER',
          category: 'HANDOVER_EVIDENCE_INCOMPLETENESS',
          entityType: 'HANDOVER',
          entityId: handover.handoverId,
          discriminator: `handover_blocker:${discriminatorParts.join(':')}`,
          statusClass: 'CONFIRMED_VIOLATION',
          severity,
          severityReasonCode: `HANDOVER_BLOCKER_${blocker.code}`,
          triggeringFacts: [
            {
              code: 'READINESS_BLOCKER_CODE',
              field: 'blockerCode',
              value: blocker.code,
              observedAt: input.evaluatedAt,
            },
            {
              code: 'READINESS_BLOCKER_SOURCE',
              field: 'source',
              value: blocker.source,
              observedAt: input.evaluatedAt,
            },
            ...(blocker.taskId
              ? [
                  {
                    code: 'BLOCKED_TASK_ID',
                    field: 'taskId',
                    value: blocker.taskId,
                    observedAt: input.evaluatedAt,
                  },
                ]
              : []),
            ...(blocker.itemId
              ? [
                  {
                    code: 'BLOCKED_ITEM_ID',
                    field: 'itemId',
                    value: blocker.itemId,
                    observedAt: input.evaluatedAt,
                  },
                ]
              : []),
          ],
          evidenceRefs: refs,
          explanationCode: 'GAP_06_HANDOVER_READINESS_BLOCKER',
          explanationParams: {
            blockerCode: blocker.code,
            blockerSource: blocker.source,
          },
          explanation: `Authoritative Handover readiness check reported blocker ${blocker.code} on this open Handover.`,
          recommendedRemediationCode: 'RESOLVE_HANDOVER_BLOCKER',
          recommendedRemediation:
            'Open the Handover workspace to resolve the reported readiness blocker through the standard Handover workflow.',
        });
      }

      // GAP-09: Open Handover follow-ups (overdue = CONFIRMED_VIOLATION, active = POTENTIAL_IMPROVEMENT)
      for (const followUp of handover.followUps) {
        if (followUp.status !== 'OPEN') {
          continue;
        }
        const dueMs = parseIsoTimestampMs(followUp.dueAt);
        const isOverdue = dueMs !== null && dueMs < nowMs;
        const statusClass: KnowledgeGapStatusClass = isOverdue
          ? 'CONFIRMED_VIOLATION'
          : 'POTENTIAL_IMPROVEMENT';
        const severity: KnowledgeGapSeverity = isOverdue
          ? 'HIGH'
          : followUp.isRequired
            ? 'MEDIUM'
            : 'LOW';

        addCandidate({
          handoverId: handover.handoverId,
          ruleId: 'GAP-09',
          ruleFamily: 'HANDOVER',
          category: 'OUTSTANDING_CLARIFICATION',
          entityType: 'HANDOVER_FOLLOW_UP',
          entityId: followUp.id,
          discriminator: `handover_followup:${handover.handoverId.toLowerCase()}:${followUp.id.toLowerCase()}`,
          statusClass,
          severity,
          severityReasonCode: isOverdue
            ? 'HANDOVER_FOLLOW_UP_OVERDUE'
            : followUp.isRequired
              ? 'HANDOVER_REQUIRED_FOLLOW_UP_OPEN'
              : 'HANDOVER_FOLLOW_UP_OPEN',
          triggeringFacts: [
            {
              code: 'FOLLOW_UP_STATUS',
              field: 'status',
              value: 'OPEN',
              expected: 'RESOLVED',
              observedAt: input.evaluatedAt,
            },
            {
              code: 'FOLLOW_UP_DUE_AT',
              field: 'dueAt',
              value: followUp.dueAt,
              observedAt: input.evaluatedAt,
            },
            {
              code: 'FOLLOW_UP_OVERDUE',
              field: 'overdue',
              value: isOverdue,
              expected: false,
              observedAt: input.evaluatedAt,
            },
          ],
          evidenceRefs: [
            {
              kind: 'HANDOVER_FOLLOW_UP',
              id: followUp.id,
              status: followUp.status,
            },
            { kind: 'HANDOVER_ITEM', id: followUp.itemId },
            {
              kind: 'HANDOVER',
              id: handover.handoverId,
              status: handover.status,
            },
          ],
          explanationCode: isOverdue
            ? 'GAP_09_FOLLOW_UP_OVERDUE'
            : 'GAP_09_FOLLOW_UP_OPEN',
          explanationParams: {
            dueAt: followUp.dueAt,
            overdue: isOverdue,
            isRequired: followUp.isRequired,
          },
          explanation: isOverdue
            ? `Handover clarification follow-up is still OPEN past its due date (${followUp.dueAt}).`
            : `Handover clarification follow-up is OPEN and due by ${followUp.dueAt}.`,
          recommendedRemediationCode: 'RESOLVE_HANDOVER_FOLLOW_UP',
          recommendedRemediation:
            'Open the Handover follow-ups panel so the assigned owner can provide the clarification and mark it resolved.',
        });
      }
    }
  } else {
    // Handover service unavailable -> never report healthy!
    addCandidate({
      handoverId: input.scopedHandoverId,
      ruleId: 'GAP-06',
      ruleFamily: 'HANDOVER',
      category: 'HANDOVER_EVIDENCE_INCOMPLETENESS',
      entityType: input.scopedHandoverId ? 'HANDOVER' : 'PROJECT',
      entityId: input.scopedHandoverId ?? input.projectId,
      discriminator: 'handover_service_unavailable',
      statusClass: 'EVALUATION_UNAVAILABLE',
      severity: 'MEDIUM',
      severityReasonCode: 'HANDOVER_SERVICE_UNAVAILABLE',
      triggeringFacts: [
        {
          code: 'HANDOVER_SERVICE_UNAVAILABLE',
          field: 'sourceAvailability.HANDOVER',
          value: 'UNAVAILABLE',
          expected: 'AVAILABLE',
          observedAt: input.evaluatedAt,
        },
      ],
      evidenceRefs: [],
      explanationCode: 'GAP_06_EVALUATION_UNAVAILABLE',
      explanationParams: {},
      explanation:
        'Handover readiness data could not be evaluated because the Handover service was unavailable. This state is unknown, not healthy.',
      recommendedRemediationCode: 'RETRY_EVALUATION_WHEN_SERVICE_AVAILABLE',
      recommendedRemediation:
        'Verify Handover service health and re-run Knowledge Gap detection once available.',
    });
  }

  // =========================================================================
  // 2. CAPTURE / KNOWLEDGE AVAILABILITY FAMILY: GAP-04 (standalone revoked), GAP-05
  // =========================================================================
  if (input.sourceAvailability.CAPTURE === 'AVAILABLE') {
    evaluatedRuleFamilies.push('CAPTURE');

    for (const source of input.captureSources) {
      const upperStatus = source.status.trim().toUpperCase();
      if (upperStatus === 'ARCHIVED' || upperStatus === 'DELETED') {
        continue;
      }

      const availability = source.knowledgeAvailability;

      // Pending review (document / work report awaiting human review -> POTENTIAL_IMPROVEMENT, NOT missing)
      if (upperStatus === 'PENDING_REVIEW') {
        addCandidate({
          handoverId: null,
          ruleId: 'GAP-05',
          ruleFamily: 'CAPTURE',
          category: 'KNOWLEDGE_AVAILABILITY_ISSUE',
          entityType: source.kind,
          entityId: source.id,
          discriminator: `capture_pending_review:${source.kind}:${source.id.toLowerCase()}:v${source.currentVersion}`,
          statusClass: 'POTENTIAL_IMPROVEMENT',
          severity: 'LOW',
          severityReasonCode: 'SOURCE_PENDING_HUMAN_REVIEW',
          triggeringFacts: [
            {
              code: 'SOURCE_REVIEW_STATUS',
              field: 'status',
              value: 'PENDING_REVIEW',
              expected: 'APPROVED',
              observedAt: input.evaluatedAt,
            },
            {
              code: 'SOURCE_VERSION',
              field: 'currentVersion',
              value: source.currentVersion,
              observedAt: input.evaluatedAt,
            },
          ],
          evidenceRefs: [
            {
              kind: source.kind,
              id: source.id,
              version: source.currentVersion,
              status: 'PENDING_REVIEW',
              available: true,
            },
          ],
          explanationCode: 'GAP_05_PENDING_REVIEW',
          explanationParams: {
            sourceKind: source.kind,
            version: source.currentVersion,
          },
          explanation: `${source.kind} v${source.currentVersion} is currently PENDING_REVIEW and not yet eligible for AI retrieval. It is awaiting human review, not confirmed missing knowledge.`,
          recommendedRemediationCode: 'REVIEW_PENDING_SOURCE',
          recommendedRemediation:
            'Open the document review workflow for an authorized reviewer to approve or request changes.',
        });
      }

      // Only evaluate Wave 2 Knowledge Availability pipeline on APPROVED sources
      // (Draft/Rejected/Not-eligible sources without approvedVersion are governed by review, NOT index failures)
      if (source.approvedVersion === null || !availability) {
        continue;
      }

      const indexState = availability.indexState;

      if (indexState === 'INDEXED') {
        // Healthy approved + indexed source — NEVER flagged regardless of createdAt / age!
        continue;
      }

      if (indexState === 'FAILED') {
        addCandidate({
          handoverId: null,
          ruleId: 'GAP-05',
          ruleFamily: 'CAPTURE',
          category: 'KNOWLEDGE_AVAILABILITY_ISSUE',
          entityType: source.kind,
          entityId: source.id,
          discriminator: `capture_index_failed:${source.kind}:${source.id.toLowerCase()}:v${source.approvedVersion}`,
          statusClass: 'CONFIRMED_VIOLATION',
          severity: 'HIGH',
          severityReasonCode: 'APPROVED_SOURCE_INDEX_FAILED',
          triggeringFacts: [
            {
              code: 'KNOWLEDGE_INDEX_STATE_FAILED',
              field: 'indexState',
              value: 'FAILED',
              expected: 'INDEXED',
              observedAt: input.evaluatedAt,
            },
            {
              code: 'APPROVED_VERSION',
              field: 'approvedVersion',
              value: source.approvedVersion,
              observedAt: input.evaluatedAt,
            },
            {
              code: 'SANITIZED_INDEX_ERROR',
              field: 'sanitizedErrorCode',
              value: availability.sanitizedErrorCode ?? 'SAG_UNKNOWN_ERROR',
              observedAt: input.evaluatedAt,
            },
            {
              code: 'CAN_RETRY_INDEXING',
              field: 'canRetry',
              value: availability.canRetry,
              observedAt: input.evaluatedAt,
            },
          ],
          evidenceRefs: [
            {
              kind: source.kind,
              id: source.id,
              version: source.approvedVersion,
              status: 'FAILED',
              available: true,
            },
          ],
          explanationCode: 'GAP_05_INDEX_FAILED',
          explanationParams: {
            sourceKind: source.kind,
            approvedVersion: source.approvedVersion,
            sanitizedErrorCode:
              availability.sanitizedErrorCode ?? 'SAG_UNKNOWN_ERROR',
          },
          explanation: `Approved ${source.kind} v${source.approvedVersion} failed knowledge indexing (${availability.sanitizedErrorCode ?? 'SAG_UNKNOWN_ERROR'}). This is an indexing availability failure, not confirmed missing knowledge.`,
          recommendedRemediationCode: 'INSPECT_OR_RETRY_FAILED_INDEXING',
          recommendedRemediation:
            'Open failed indexing details to inspect the sanitized error and retry indexing if authorized.',
        });
      } else if (
        indexState === 'QUEUED' ||
        indexState === 'INDEXING' ||
        indexState === 'PAUSED'
      ) {
        addCandidate({
          handoverId: null,
          ruleId: 'GAP-05',
          ruleFamily: 'CAPTURE',
          category: 'KNOWLEDGE_AVAILABILITY_ISSUE',
          entityType: source.kind,
          entityId: source.id,
          discriminator: `capture_index_in_flight:${source.kind}:${source.id.toLowerCase()}:v${source.approvedVersion}`,
          statusClass: 'INSUFFICIENT_INFORMATION',
          severity: indexState === 'PAUSED' ? 'MEDIUM' : 'LOW',
          severityReasonCode: `APPROVED_SOURCE_INDEX_${indexState}`,
          triggeringFacts: [
            {
              code: 'KNOWLEDGE_INDEX_STATE_NOT_READY',
              field: 'indexState',
              value: indexState,
              expected: 'INDEXED',
              observedAt: input.evaluatedAt,
            },
            {
              code: 'APPROVED_VERSION',
              field: 'approvedVersion',
              value: source.approvedVersion,
              observedAt: input.evaluatedAt,
            },
            {
              code: 'INDEX_PROGRESS',
              field: 'progress',
              value: availability.progress,
              observedAt: input.evaluatedAt,
            },
          ],
          evidenceRefs: [
            {
              kind: source.kind,
              id: source.id,
              version: source.approvedVersion,
              status: indexState,
              available: true,
            },
          ],
          explanationCode: `GAP_05_INDEX_${indexState}`,
          explanationParams: {
            sourceKind: source.kind,
            approvedVersion: source.approvedVersion,
            indexState,
            progress: availability.progress,
          },
          explanation: `Approved ${source.kind} v${source.approvedVersion} has knowledge availability state ${indexState} (${availability.progress}%). Availability is not yet confirmed indexed.`,
          recommendedRemediationCode: 'MONITOR_OR_RESUME_INDEXING',
          recommendedRemediation:
            indexState === 'PAUSED'
              ? 'Open the document knowledge status to resume indexing when ready.'
              : 'Wait for indexing to finish and recheck availability before relying on AI retrieval.',
        });
      } else if (indexState === 'UNVERIFIED') {
        addCandidate({
          handoverId: null,
          ruleId: 'GAP-05',
          ruleFamily: 'CAPTURE',
          category: 'KNOWLEDGE_AVAILABILITY_ISSUE',
          entityType: source.kind,
          entityId: source.id,
          discriminator: `capture_index_unverified:${source.kind}:${source.id.toLowerCase()}:v${source.approvedVersion}`,
          statusClass: 'EVALUATION_UNAVAILABLE',
          severity: 'MEDIUM',
          severityReasonCode: 'KNOWLEDGE_INDEX_STATE_UNVERIFIED',
          triggeringFacts: [
            {
              code: 'KNOWLEDGE_INDEX_STATE_UNVERIFIED',
              field: 'indexState',
              value: 'UNVERIFIED',
              expected: 'INDEXED',
              observedAt: input.evaluatedAt,
            },
            {
              code: 'APPROVED_VERSION',
              field: 'approvedVersion',
              value: source.approvedVersion,
              observedAt: input.evaluatedAt,
            },
          ],
          evidenceRefs: [
            {
              kind: source.kind,
              id: source.id,
              version: source.approvedVersion,
              status: 'UNVERIFIED',
              available: true,
            },
          ],
          explanationCode: 'GAP_05_INDEX_UNVERIFIED',
          explanationParams: {
            sourceKind: source.kind,
            approvedVersion: source.approvedVersion,
          },
          explanation: `Knowledge availability for approved ${source.kind} v${source.approvedVersion} is UNVERIFIED. Unknown indexing status is never treated as healthy.`,
          recommendedRemediationCode: 'VERIFY_KNOWLEDGE_AVAILABILITY',
          recommendedRemediation:
            'Open the document knowledge status to verify or retry synchronization with the knowledge engine.',
        });
      } else if (indexState === 'REVOKED') {
        addCandidate({
          handoverId: null,
          ruleId: 'GAP-04',
          ruleFamily: 'CAPTURE',
          category: 'OUTDATED_OR_REVOKED_EVIDENCE',
          entityType: source.kind,
          entityId: source.id,
          discriminator: `capture_source_revoked:${source.kind}:${source.id.toLowerCase()}:v${source.approvedVersion}`,
          statusClass: 'CONFIRMED_VIOLATION',
          severity: 'HIGH',
          severityReasonCode: 'APPROVED_SOURCE_KNOWLEDGE_REVOKED',
          triggeringFacts: [
            {
              code: 'KNOWLEDGE_INDEX_STATE_REVOKED',
              field: 'indexState',
              value: 'REVOKED',
              expected: 'INDEXED',
              observedAt: input.evaluatedAt,
            },
            {
              code: 'APPROVED_VERSION',
              field: 'approvedVersion',
              value: source.approvedVersion,
              observedAt: input.evaluatedAt,
            },
          ],
          evidenceRefs: [
            {
              kind: source.kind,
              id: source.id,
              version: source.approvedVersion,
              status: 'REVOKED',
              available: false,
            },
          ],
          explanationCode: 'GAP_04_SOURCE_KNOWLEDGE_REVOKED',
          explanationParams: {
            sourceKind: source.kind,
            approvedVersion: source.approvedVersion,
          },
          explanation: `${source.kind} v${source.approvedVersion} has been revoked from AI knowledge availability.`,
          recommendedRemediationCode: 'REVIEW_OR_REPLACE_REVOKED_SOURCE',
          recommendedRemediation:
            'Review whether a replacement approved document is required or restore access through the authorized review workflow.',
        });
      }
    }

    // Pending-review Task Notes (potential improvement, never flagged as missing knowledge)
    for (const note of input.pendingTaskNotes) {
      if (note.reviewStatus.trim().toUpperCase() !== 'PENDING_REVIEW') {
        continue;
      }
      addCandidate({
        handoverId: null,
        ruleId: 'GAP-05',
        ruleFamily: 'CAPTURE',
        category: 'KNOWLEDGE_AVAILABILITY_ISSUE',
        entityType: 'WORK_NOTE',
        entityId: note.id,
        discriminator: `task_note_pending_review:${note.id.toLowerCase()}`,
        statusClass: 'POTENTIAL_IMPROVEMENT',
        severity: 'LOW',
        severityReasonCode: 'TASK_NOTE_PENDING_REVIEW',
        triggeringFacts: [
          {
            code: 'WORK_NOTE_REVIEW_STATUS',
            field: 'reviewStatus',
            value: 'PENDING_REVIEW',
            expected: 'APPROVED',
            observedAt: input.evaluatedAt,
          },
          {
            code: 'RELATED_TASK_ID',
            field: 'taskId',
            value: note.taskId,
            observedAt: input.evaluatedAt,
          },
        ],
        evidenceRefs: [
          {
            kind: 'WORK_NOTE',
            id: note.id,
            status: 'PENDING_REVIEW',
            available: true,
          },
          { kind: 'TASK', id: note.taskId },
        ],
        explanationCode: 'GAP_05_TASK_NOTE_PENDING_REVIEW',
        explanationParams: { taskId: note.taskId },
        explanation:
          'A submitted Task Note is awaiting review (PENDING_REVIEW). Pending review content is not treated as missing knowledge.',
        recommendedRemediationCode: 'REVIEW_PENDING_TASK_NOTE',
        recommendedRemediation:
          'Open the Capture Work Notes workspace to review the submitted note.',
      });
    }
  } else {
    // Capture / Knowledge Availability service unavailable -> EVALUATION_UNAVAILABLE (never healthy!)
    addCandidate({
      handoverId: null,
      ruleId: 'GAP-05',
      ruleFamily: 'CAPTURE',
      category: 'KNOWLEDGE_AVAILABILITY_ISSUE',
      entityType: 'PROJECT',
      entityId: input.projectId,
      discriminator: 'capture_availability_service_unavailable',
      statusClass: 'EVALUATION_UNAVAILABLE',
      severity: 'MEDIUM',
      severityReasonCode: 'KNOWLEDGE_AVAILABILITY_SERVICE_UNAVAILABLE',
      triggeringFacts: [
        {
          code: 'CAPTURE_SERVICE_UNAVAILABLE',
          field: 'sourceAvailability.CAPTURE',
          value: 'UNAVAILABLE',
          expected: 'AVAILABLE',
          observedAt: input.evaluatedAt,
        },
      ],
      evidenceRefs: [],
      explanationCode: 'GAP_05_EVALUATION_UNAVAILABLE',
      explanationParams: {},
      explanation:
        'Knowledge availability could not be evaluated because the Capture/Knowledge service was unavailable. Unknown status is never reported as healthy.',
      recommendedRemediationCode: 'RETRY_EVALUATION_WHEN_SERVICE_AVAILABLE',
      recommendedRemediation:
        'Verify Capture and Knowledge service connectivity and re-run detection once available.',
    });
  }

  // =========================================================================
  // 3. CONFLICTS FAMILY: GAP-07 (actual SAG Conflict Resolution records only)
  // =========================================================================
  if (input.sourceAvailability.CONFLICTS === 'AVAILABLE') {
    evaluatedRuleFamilies.push('CONFLICTS');

    for (const conflict of input.conflicts) {
      const upperStatus = conflict.status.trim().toUpperCase();
      if (!UNRESOLVED_CONFLICT_STATUSES.has(upperStatus)) {
        continue;
      }
      const upperSubtype = conflict.conflictSubtype.trim().toUpperCase();
      const isHigh =
        upperStatus === 'REVOKED_WINNER' ||
        upperSubtype === 'DIRECT_CONTRADICTION';
      const severity: KnowledgeGapSeverity = isHigh ? 'HIGH' : 'MEDIUM';

      const refs: KnowledgeGapEvidenceRef[] = [
        {
          kind: 'CONFLICT',
          id: conflict.id,
          status: upperStatus,
          available: true,
        },
      ];
      if (conflict.sideADocumentId) {
        refs.push({
          kind: 'PROJECT_DOCUMENT',
          id: conflict.sideADocumentId,
          version: conflict.sideAVersionNo,
        });
      }
      if (conflict.sideBDocumentId) {
        refs.push({
          kind: 'PROJECT_DOCUMENT',
          id: conflict.sideBDocumentId,
          version: conflict.sideBVersionNo,
        });
      }

      addCandidate({
        handoverId: null,
        ruleId: 'GAP-07',
        ruleFamily: 'CONFLICTS',
        category: 'UNRESOLVED_KNOWLEDGE_CONFLICT',
        entityType: 'CONFLICT',
        entityId: conflict.id,
        discriminator: `sag_conflict:${conflict.id.toLowerCase()}`,
        statusClass: 'CONFIRMED_VIOLATION',
        severity,
        severityReasonCode: isHigh
          ? `UNRESOLVED_CONFLICT_${upperStatus === 'REVOKED_WINNER' ? 'REVOKED_WINNER' : 'DIRECT_CONTRADICTION'}`
          : `UNRESOLVED_CONFLICT_${upperStatus}`,
        triggeringFacts: [
          {
            code: 'CONFLICT_STATUS',
            field: 'status',
            value: upperStatus,
            expected: 'ACTIVE',
            observedAt: input.evaluatedAt,
          },
          {
            code: 'CONFLICT_SUBTYPE',
            field: 'conflictSubtype',
            value: upperSubtype,
            observedAt: input.evaluatedAt,
          },
          {
            code: 'CONFLICT_ID',
            field: 'conflictId',
            value: conflict.id,
            observedAt: input.evaluatedAt,
          },
        ],
        evidenceRefs: refs,
        explanationCode: 'GAP_07_UNRESOLVED_CONFLICT',
        explanationParams: {
          status: upperStatus,
          conflictSubtype: upperSubtype,
        },
        explanation: `Unresolved knowledge conflict (${upperSubtype}, status ${upperStatus}) reported by the Conflict Resolution service.`,
        recommendedRemediationCode: 'RESOLVE_KNOWLEDGE_CONFLICT',
        recommendedRemediation:
          'Open the Knowledge Conflicts inbox so an authorized reviewer can choose the authoritative source or scope both claims.',
      });
    }
  } else {
    // SAG Conflict service unavailable -> EVALUATION_UNAVAILABLE (never report 0 conflicts / healthy!)
    addCandidate({
      handoverId: null,
      ruleId: 'GAP-07',
      ruleFamily: 'CONFLICTS',
      category: 'UNRESOLVED_KNOWLEDGE_CONFLICT',
      entityType: 'PROJECT',
      entityId: input.projectId,
      discriminator: 'conflict_service_unavailable',
      statusClass: 'EVALUATION_UNAVAILABLE',
      severity: 'MEDIUM',
      severityReasonCode: 'KNOWLEDGE_CONFLICT_SERVICE_UNAVAILABLE',
      triggeringFacts: [
        {
          code: 'CONFLICT_SERVICE_UNAVAILABLE',
          field: 'sourceAvailability.CONFLICTS',
          value: 'UNAVAILABLE',
          expected: 'AVAILABLE',
          observedAt: input.evaluatedAt,
        },
      ],
      evidenceRefs: [],
      explanationCode: 'GAP_07_EVALUATION_UNAVAILABLE',
      explanationParams: {},
      explanation:
        'Unresolved knowledge conflicts could not be checked because the Knowledge Engine conflict service was unavailable. This state is unknown, not healthy.',
      recommendedRemediationCode: 'RETRY_EVALUATION_WHEN_SERVICE_AVAILABLE',
      recommendedRemediation:
        'Verify Knowledge Engine (SAG) connectivity and re-run Knowledge Gap detection once available.',
    });
  }

  const unavailableCount = Object.values(input.sourceAvailability).filter(
    (s) => s === 'UNAVAILABLE',
  ).length;
  const evaluationStatus: KnowledgeGapEvaluationStatus =
    unavailableCount === 0
      ? 'VERIFIED'
      : unavailableCount === Object.keys(input.sourceAvailability).length
        ? 'UNAVAILABLE'
        : 'PARTIAL_UNAVAILABLE';

  return {
    candidates: [...candidatesByKey.values()],
    evaluatedRuleFamilies,
    evaluationStatus,
  };
}
