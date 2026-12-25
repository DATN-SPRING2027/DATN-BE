import { createHash } from 'node:crypto';
import type { EvaluatedHandoverSource } from '../../capture/application/handover-capture-source.service';
import {
  canonicalizeJson,
  sha256Hex,
  sourceRefKey,
} from '../application/handover.domain';
import type {
  AvailableItemDto,
  FollowUpDto,
  HandoverDetailDto,
  HandoverSummaryDto,
} from '../application/handover.types';
import type {
  CopilotClarificationTemplateKey,
  CopilotKnowledgeGapFindingView,
  CopilotReadingCategory,
  CopilotReadingPriority,
  CopilotReadingReasonCode,
  CopilotStaleReason,
  EvaluatedOfficialSourceCandidate,
  HandoverCopilotActorRole,
  HandoverCopilotClarificationSuggestionDto,
  OfficialCopilotSourceKind,
  StoredCopilotEvidenceDep,
  StoredCopilotPlanDoc,
  StoredCopilotReadingStep,
} from './handover-copilot.types';

export const COPILOT_POLICY_VERSION = 'g10-copilot-v1';
export const MAX_COPILOT_READING_STEPS = 30;
export const MAX_COPILOT_CLARIFICATION_SUGGESTIONS = 12;

const CATEGORY_ORDER: Readonly<Record<CopilotReadingCategory, number>> = {
  PROJECT_TASK_OVERVIEW: 100,
  ARCHITECTURE: 200,
  API_CONTRACTS: 300,
  IMPLEMENTATION_DECISIONS: 400,
  OPERATIONAL_PROCEDURES: 500,
  RISKS_LIMITATIONS: 600,
  UNRESOLVED_QUESTIONS: 700,
};

const PRIORITY_ORDER: Readonly<Record<CopilotReadingPriority, number>> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
};

const HIGH_PRIORITIES = new Set(['CRITICAL', 'URGENT', 'HIGH', 'P0', 'P1']);

export function isOfficialCopilotSourceKind(
  kind: string,
): kind is OfficialCopilotSourceKind {
  return (
    kind === 'PROJECT_DOCUMENT' ||
    kind === 'WORK_REPORT' ||
    kind === 'KNOWLEDGE_OBJECT'
  );
}

/**
 * Resolves the actor's concrete Handover Copilot role strictly from server-owned
 * handover fields + active project membership (never FE-supplied role claims).
 * Returns null if the caller is not an authorized handover participant (current B,
 * active Project Leader / Coordinator D, or Departing contributor A).
 */
export function resolveCopilotActorRole(input: {
  actorUserId: string;
  isProjectMember: boolean;
  isProjectLeader: boolean;
  handover: Pick<
    HandoverSummaryDto,
    'departingUserId' | 'successorUserId' | 'assignedLeaderId'
  >;
}): HandoverCopilotActorRole | null {
  if (!input.isProjectMember) {
    return null;
  }
  const actorLower = input.actorUserId.toLowerCase();
  if (
    input.handover.successorUserId &&
    input.handover.successorUserId.toLowerCase() === actorLower
  ) {
    return 'SUCCESSOR';
  }
  if (
    input.isProjectLeader ||
    input.handover.assignedLeaderId.toLowerCase() === actorLower
  ) {
    return 'COORDINATOR';
  }
  if (input.handover.departingUserId.toLowerCase() === actorLower) {
    return 'DEPARTING';
  }
  return null;
}

export function computeCopilotStepId(input: {
  handoverId: string;
  revisionId: string;
  sourceKind: OfficialCopilotSourceKind;
  sourceId: string;
  sourceVersion: string;
}): string {
  const payload = canonicalizeJson({
    handoverId: input.handoverId.toLowerCase(),
    revisionId: input.revisionId.toLowerCase(),
    sourceKind: input.sourceKind,
    sourceId: input.sourceId.toLowerCase(),
    sourceVersion: input.sourceVersion,
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

export function computeCopilotEvidenceFingerprint(input: {
  revisionId: string;
  assignmentVersion: number;
  successorUserId: string | null;
  revisionSourceFingerprint: string;
  evidenceDeps: readonly StoredCopilotEvidenceDep[];
}): string {
  const sortedDeps = [...input.evidenceDeps]
    .map((dep) => ({
      kind: dep.kind,
      id: dep.id.toLowerCase(),
      version: dep.version,
      documentVersionId: dep.documentVersionId ?? null,
    }))
    .sort(
      (a, b) =>
        a.kind.localeCompare(b.kind) ||
        a.id.localeCompare(b.id) ||
        a.version.localeCompare(b.version),
    );
  return sha256Hex(
    canonicalizeJson({
      revisionId: input.revisionId.toLowerCase(),
      assignmentVersion: input.assignmentVersion,
      successorUserId: input.successorUserId?.toLowerCase() ?? null,
      revisionSourceFingerprint: input.revisionSourceFingerprint,
      evidenceDeps: sortedDeps,
    }),
  );
}

/**
 * Classifies an authorized official source into one of the 7 ordered §19.5
 * reading-plan categories using deterministic title/kind/item signals (no fake
 * time estimates, no LLM hallucination).
 */
export function classifyReadingCategory(
  candidate: EvaluatedOfficialSourceCandidate,
): CopilotReadingCategory {
  if (candidate.relatedItemHasGapOrClarification) {
    return 'UNRESOLVED_QUESTIONS';
  }
  const titleLower = candidate.title.toLowerCase();
  if (
    /\b(risk|limitation|incident|postmortem|caveat|issue|conflict|rủi ro|hạn chế|sự cố|xung đột)\b/i.test(
      titleLower,
    )
  ) {
    return 'RISKS_LIMITATIONS';
  }
  if (
    /\b(runbook|playbook|deploy|deployment|rollback|ops|operation|monitoring|troubleshoot|vận hành|triển khai|khắc phục)\b/i.test(
      titleLower,
    )
  ) {
    return 'OPERATIONAL_PROCEDURES';
  }
  if (
    /\b(api|openapi|contract|schema|endpoint|interface|integration|webhook|hợp đồng|tích hợp|giao diện)\b/i.test(
      titleLower,
    )
  ) {
    return 'API_CONTRACTS';
  }
  if (
    /\b(arch|architecture|topology|system design|diagram|kiến trúc|hệ thống)\b/i.test(
      titleLower,
    )
  ) {
    return 'ARCHITECTURE';
  }
  if (
    /\b(adr|decision|design|implementation|spec|rfc|quyết định|thiết kế|triển khai kỹ thuật)\b/i.test(
      titleLower,
    )
  ) {
    return 'IMPLEMENTATION_DECISIONS';
  }
  if (candidate.ref.kind === 'WORK_REPORT') {
    return 'PROJECT_TASK_OVERVIEW';
  }
  return candidate.isPinnedInRevision
    ? 'PROJECT_TASK_OVERVIEW'
    : 'IMPLEMENTATION_DECISIONS';
}

export function deriveReadingPriority(
  candidate: EvaluatedOfficialSourceCandidate,
  category: CopilotReadingCategory,
): CopilotReadingPriority {
  const highTask =
    candidate.relatedTaskHighestPriority !== null &&
    HIGH_PRIORITIES.has(candidate.relatedTaskHighestPriority.toUpperCase());
  if (
    candidate.isPinnedInRevision &&
    (candidate.relatedItemIsRequired || highTask)
  ) {
    return 'CRITICAL';
  }
  if (
    candidate.isPinnedInRevision ||
    category === 'UNRESOLVED_QUESTIONS' ||
    highTask
  ) {
    return 'HIGH';
  }
  if (
    category === 'ARCHITECTURE' ||
    category === 'API_CONTRACTS' ||
    category === 'OPERATIONAL_PROCEDURES'
  ) {
    return 'MEDIUM';
  }
  return 'LOW';
}

export function deriveReadingReasonCode(
  candidate: EvaluatedOfficialSourceCandidate,
  category: CopilotReadingCategory,
): CopilotReadingReasonCode {
  if (candidate.relatedItemHasGapOrClarification) {
    return 'FOLLOW_UP_CONTEXT';
  }
  if (candidate.isPinnedInRevision && candidate.relatedItemIsRequired) {
    return 'REQUIRED_REVISION_EVIDENCE';
  }
  if (
    candidate.relatedTaskHighestPriority !== null &&
    HIGH_PRIORITIES.has(candidate.relatedTaskHighestPriority.toUpperCase())
  ) {
    return 'HIGH_PRIORITY_TASK_CONTEXT';
  }
  switch (category) {
    case 'ARCHITECTURE':
      return 'ARCHITECTURE_FOUNDATION';
    case 'API_CONTRACTS':
      return 'API_CONTRACT_REFERENCE';
    case 'IMPLEMENTATION_DECISIONS':
      return 'IMPLEMENTATION_DECISION';
    case 'OPERATIONAL_PROCEDURES':
      return 'OPERATIONAL_RUNBOOK';
    case 'RISKS_LIMITATIONS':
      return 'RISK_OR_GAP_CONTEXT';
    case 'UNRESOLVED_QUESTIONS':
      return 'FOLLOW_UP_CONTEXT';
    case 'PROJECT_TASK_OVERVIEW':
      return candidate.isPinnedInRevision
        ? 'REQUIRED_REVISION_EVIDENCE'
        : 'RELATED_PROJECT_KNOWLEDGE';
  }
}

/**
 * Builds deterministic, data-minimized ordered reading steps (C06: zero titles
 * or snippets stored in MongoDB) from already-authorized official sources ONLY.
 */
export function buildDataMinimizedReadingSteps(input: {
  handoverId: string;
  revisionId: string;
  candidates: readonly EvaluatedOfficialSourceCandidate[];
}): {
  steps: StoredCopilotReadingStep[];
  evidenceDeps: StoredCopilotEvidenceDep[];
} {
  const deduped = new Map<string, EvaluatedOfficialSourceCandidate>();
  for (const candidate of input.candidates) {
    if (!isOfficialCopilotSourceKind(candidate.ref.kind)) {
      continue;
    }
    const key = sourceRefKey(candidate.ref);
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, candidate);
    } else {
      const mergedTaskIds = Array.from(
        new Set([...existing.relatedTaskIds, ...candidate.relatedTaskIds]),
      );
      deduped.set(key, {
        ...existing,
        isPinnedInRevision:
          existing.isPinnedInRevision || candidate.isPinnedInRevision,
        relatedItemIsRequired:
          existing.relatedItemIsRequired || candidate.relatedItemIsRequired,
        relatedItemHasGapOrClarification:
          existing.relatedItemHasGapOrClarification ||
          candidate.relatedItemHasGapOrClarification,
        relatedItemId: existing.relatedItemId ?? candidate.relatedItemId,
        relatedTaskIds: mergedTaskIds,
      });
    }
  }

  const enriched = [...deduped.values()].map((candidate) => {
    const category = classifyReadingCategory(candidate);
    const priority = deriveReadingPriority(candidate, category);
    const reasonCode = deriveReadingReasonCode(candidate, category);
    return { candidate, category, priority, reasonCode };
  });

  enriched.sort((a, b) => {
    const catDiff = CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category];
    if (catDiff !== 0) return catDiff;
    const priDiff = PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
    if (priDiff !== 0) return priDiff;
    if (a.candidate.isPinnedInRevision !== b.candidate.isPinnedInRevision) {
      return a.candidate.isPinnedInRevision ? -1 : 1;
    }
    if (a.candidate.isCurrent !== b.candidate.isCurrent) {
      return a.candidate.isCurrent ? -1 : 1;
    }
    return (
      a.candidate.ref.kind.localeCompare(b.candidate.ref.kind) ||
      a.candidate.ref.id.localeCompare(b.candidate.ref.id) ||
      a.candidate.ref.version.localeCompare(b.candidate.ref.version)
    );
  });

  const bounded = enriched.slice(0, MAX_COPILOT_READING_STEPS);
  const steps: StoredCopilotReadingStep[] = bounded.map((entry, idx) => ({
    stepId: computeCopilotStepId({
      handoverId: input.handoverId,
      revisionId: input.revisionId,
      sourceKind: entry.candidate.ref.kind,
      sourceId: entry.candidate.ref.id,
      sourceVersion: entry.candidate.ref.version,
    }),
    order: idx + 1,
    category: entry.category,
    priority: entry.priority,
    sourceKind: entry.candidate.ref.kind,
    sourceId: entry.candidate.ref.id.toLowerCase(),
    sourceVersion: entry.candidate.ref.version,
    documentVersionId: entry.candidate.documentVersionId,
    relatedTaskIds: entry.candidate.relatedTaskIds.slice(0, 10),
    relatedItemId: entry.candidate.relatedItemId,
    reasonCode: entry.reasonCode,
    isPinnedInRevision: entry.candidate.isPinnedInRevision,
  }));

  const evidenceDeps: StoredCopilotEvidenceDep[] = steps.map((step) => ({
    kind: step.sourceKind,
    id: step.sourceId,
    version: step.sourceVersion,
    documentVersionId: step.documentVersionId,
  }));

  return { steps, evidenceDeps };
}

export function isSourceRevokedOrInaccessible(
  evaluated: EvaluatedHandoverSource | undefined,
): boolean {
  if (!evaluated) return true;
  if (
    evaluated.isRevoked === true ||
    evaluated.knowledgeIndexState === 'REVOKED' ||
    evaluated.knowledgeAvailability?.indexState === 'REVOKED'
  ) {
    return true;
  }
  return !evaluated.eligible || !evaluated.readable;
}

/**
 * Live staleness evaluation (§19.3, T-G10-05/07).
 * Compares persisted plan bindings against current live Handover revision,
 * assignment epoch, successor identity, and live source ACL/version states.
 */
export function evaluatePlanStaleness(input: {
  plan: Pick<
    StoredCopilotPlanDoc,
    'revisionId' | 'assignmentVersion' | 'successorUserId' | 'evidenceDeps'
  >;
  liveHandover: Pick<
    HandoverSummaryDto,
    'status' | 'publishedRevisionId' | 'assignmentVersion' | 'successorUserId'
  >;
  liveSourceMap: ReadonlyMap<string, EvaluatedHandoverSource>;
}): {
  isStale: boolean;
  reasons: CopilotStaleReason[];
} {
  const reasons: CopilotStaleReason[] = [];
  if (input.liveHandover.status === 'CANCELLED') {
    reasons.push('HANDOVER_TERMINAL');
  }
  if (
    !input.liveHandover.publishedRevisionId ||
    input.plan.revisionId.toHexString().toLowerCase() !==
      input.liveHandover.publishedRevisionId.toLowerCase()
  ) {
    reasons.push('REVISION_CHANGED');
  }
  const liveSuccessorLower =
    input.liveHandover.successorUserId?.toLowerCase() ?? null;
  const planSuccessorLower = input.plan.successorUserId?.toLowerCase() ?? null;
  if (
    input.plan.assignmentVersion !== input.liveHandover.assignmentVersion ||
    planSuccessorLower !== liveSuccessorLower
  ) {
    reasons.push('ASSIGNMENT_CHANGED');
  }

  let hasOutdated = false;
  let hasRevokedOrDenied = false;
  for (const dep of input.plan.evidenceDeps) {
    const key = sourceRefKey({
      kind: dep.kind,
      id: dep.id,
      version: dep.version,
    });
    const ev = input.liveSourceMap.get(key);
    if (isSourceRevokedOrInaccessible(ev)) {
      hasRevokedOrDenied = true;
    } else if (ev && !ev.isCurrent) {
      hasOutdated = true;
    }
  }
  if (hasOutdated) {
    reasons.push('EVIDENCE_OUTDATED');
  }
  if (hasRevokedOrDenied) {
    reasons.push('EVIDENCE_REVOKED_OR_DENIED');
  }

  return {
    isStale: reasons.length > 0,
    reasons,
  };
}

/**
 * Builds deterministic, grounded clarification suggestions (§19.6, OD-G10-01)
 * strictly from real G09 findings, revision items with gaps/drifted sources/
 * missing validation, and blocked/undocumented handover tasks.
 * Never auto-creates follow-ups; explicitly flags whether each suggestion can
 * be submitted via the existing revision-item NEEDS_CLARIFICATION workflow.
 */
export function buildClarificationSuggestions(input: {
  handover: HandoverSummaryDto;
  copilotRole: HandoverCopilotActorRole;
  availableItems: readonly AvailableItemDto[];
  existingFollowUps: readonly FollowUpDto[];
  gapFindings: readonly CopilotKnowledgeGapFindingView[];
  tasks: ReadonlyArray<{
    taskId: string;
    key: string;
    title: string;
    liveStatus: string;
    hasNote: boolean;
  }>;
}): HandoverCopilotClarificationSuggestionDto[] {
  const revisionId = input.handover.publishedRevisionId ?? 'unpublished';
  const openFollowUpItemIds = new Set(
    input.existingFollowUps
      .filter(
        (fu) =>
          fu.status === 'OPEN' &&
          fu.revisionId.toLowerCase() === revisionId.toLowerCase(),
      )
      .map((fu) => fu.itemId.toLowerCase()),
  );
  const itemById = new Map<string, AvailableItemDto>(
    input.availableItems.map((it) => [it.itemId.toLowerCase(), it]),
  );
  const taskById = new Map(
    input.tasks.map((task) => [task.taskId.toLowerCase(), task]),
  );
  const followUpById = new Map<string, FollowUpDto>(
    input.existingFollowUps.map((fu) => [fu.id.toLowerCase(), fu]),
  );
  const RAW_HEX_OID_RE = /^[a-f0-9]{24}$/i;
  const sanitizeDisplayTarget = (
    candidate: string | null | undefined,
    fallback: string,
  ): string => {
    const trimmed = candidate?.trim() ?? '';
    if (!trimmed || RAW_HEX_OID_RE.test(trimmed)) {
      return fallback;
    }
    return trimmed.slice(0, 140);
  };
  const fallbackHandoverTitle =
    input.handover.title.trim().slice(0, 140) || 'this handover';

  const suggestions: HandoverCopilotClarificationSuggestionDto[] = [];
  const seenKeys = new Set<string>();
  const gapCoveredMissingNoteTaskIds = new Set<string>();

  const computeSubmittability = (
    relatedItem: AvailableItemDto | null,
  ): {
    canSubmitAsFollowUp: boolean;
    advisoryOnlyReason: HandoverCopilotClarificationSuggestionDto['advisoryOnlyReason'];
  } => {
    if (
      input.handover.status !== 'OPEN' ||
      !input.handover.publishedRevisionId
    ) {
      return {
        canSubmitAsFollowUp: false,
        advisoryOnlyReason: 'HANDOVER_NOT_OPEN',
      };
    }
    if (input.copilotRole !== 'SUCCESSOR') {
      return {
        canSubmitAsFollowUp: false,
        advisoryOnlyReason: 'SUCCESSOR_ONLY_ACTION',
      };
    }
    if (!relatedItem) {
      return {
        canSubmitAsFollowUp: false,
        advisoryOnlyReason: 'NOT_BOUND_TO_REVISION_ITEM',
      };
    }
    if (openFollowUpItemIds.has(relatedItem.itemId.toLowerCase())) {
      return {
        canSubmitAsFollowUp: false,
        advisoryOnlyReason: 'FOLLOW_UP_ALREADY_EXISTS',
      };
    }
    return { canSubmitAsFollowUp: true, advisoryOnlyReason: null };
  };

  const pushSuggestion = (params: {
    dedupeKey: string;
    category: HandoverCopilotClarificationSuggestionDto['category'];
    question: string;
    rationale: string;
    templateKey: CopilotClarificationTemplateKey;
    templateParams: Readonly<Record<string, string>>;
    triggeringCodes: string[];
    relatedTaskId?: string | null;
    relatedTaskKey?: string | null;
    relatedGapFindingId?: string | null;
    relatedItem?: AvailableItemDto | null;
  }) => {
    if (
      suggestions.length >= MAX_COPILOT_CLARIFICATION_SUGGESTIONS ||
      seenKeys.has(params.dedupeKey)
    ) {
      return;
    }
    seenKeys.add(params.dedupeKey);
    const item = params.relatedItem ?? null;
    const submittability = computeSubmittability(item);
    const suggestionId = sha256Hex(
      canonicalizeJson({
        handoverId: input.handover.id.toLowerCase(),
        revisionId: revisionId.toLowerCase(),
        dedupeKey: params.dedupeKey,
      }),
    ).slice(0, 24);

    suggestions.push({
      suggestionId,
      category: params.category,
      question: params.question.slice(0, 1000),
      rationale: params.rationale.slice(0, 1000),
      templateKey: params.templateKey,
      templateParams: params.templateParams,
      triggeringCodes: params.triggeringCodes,
      relatedTaskId: params.relatedTaskId ?? null,
      relatedTaskKey: params.relatedTaskKey ?? null,
      relatedGapFindingId: params.relatedGapFindingId ?? null,
      relatedItemId: item?.itemId ?? null,
      relatedItemTitle: item?.title ?? null,
      relatedItemContentVersion: item?.contentVersion ?? null,
      canSubmitAsFollowUp: submittability.canSubmitAsFollowUp,
      advisoryOnlyReason: submittability.advisoryOnlyReason,
    });
  };

  // 1. Grounded suggestions directly from G09 Knowledge Gap findings
  for (const finding of input.gapFindings) {
    if (finding.statusClass === 'EVALUATION_UNAVAILABLE') continue;
    // Pre-completion readiness blockers (GAP-06) are obsolete once handover is COMPLETED
    if (finding.ruleId === 'GAP-06' && input.handover.status === 'COMPLETED') {
      continue;
    }
    const entityIdLower = finding.entityId.toLowerCase();
    const matchedFollowUp = followUpById.get(entityIdLower) ?? null;

    // Resolve related item / task from entityId, matched follow-up, or evidenceRefs
    let matchedItem =
      itemById.get(entityIdLower) ??
      (matchedFollowUp
        ? (itemById.get(matchedFollowUp.itemId.toLowerCase()) ?? null)
        : null);
    let matchedTask = taskById.get(entityIdLower) ?? null;
    if (!matchedItem || !matchedTask) {
      for (const ref of finding.evidenceRefs) {
        const refIdLower = ref.id.toLowerCase();
        if (!matchedItem && ref.kind === 'HANDOVER_ITEM') {
          matchedItem = itemById.get(refIdLower) ?? null;
        }
        if (!matchedTask && ref.kind === 'TASK') {
          matchedTask = taskById.get(refIdLower) ?? null;
        }
      }
    }

    const followUpSnippet = matchedFollowUp?.reason.trim()
      ? matchedFollowUp.reason.trim().slice(0, 90)
      : null;
    const isHandoverEntity =
      finding.entityType === 'HANDOVER' ||
      entityIdLower === input.handover.id.toLowerCase();
    const entityLabel = sanitizeDisplayTarget(
      matchedItem?.title ??
        (matchedTask ? `${matchedTask.key}: ${matchedTask.title}` : null) ??
        followUpSnippet ??
        (isHandoverEntity ? fallbackHandoverTitle : finding.entityLabel),
      fallbackHandoverTitle,
    );

    const blockerCodeFact = finding.triggeringFacts.find(
      (f) => f.code === 'READINESS_BLOCKER_CODE' && typeof f.value === 'string',
    );
    const blockerCode =
      typeof blockerCodeFact?.value === 'string' &&
      blockerCodeFact.value.trim().length > 0
        ? blockerCodeFact.value.trim()
        : null;

    const category: HandoverCopilotClarificationSuggestionDto['category'] =
      finding.ruleId === 'GAP-07'
        ? 'CONFLICTING_EVIDENCE'
        : finding.ruleId === 'GAP-03'
          ? 'MISSING_VALIDATION'
          : finding.ruleId === 'GAP-04'
            ? 'OUTDATED_SOURCE'
            : finding.ruleId === 'GAP-02'
              ? 'MISSING_IMPLEMENTATION'
              : finding.ruleId === 'GAP-06'
                ? 'UNRESOLVED_BLOCKER'
                : 'KNOWLEDGE_GAP';

    let templateKey: CopilotClarificationTemplateKey;
    let templateParams: Record<string, string>;
    let question: string;
    let dedupeKey = `gap:${finding.findingId}`;

    if (finding.ruleId === 'GAP-01') {
      if (matchedTask) {
        gapCoveredMissingNoteTaskIds.add(matchedTask.taskId.toLowerCase());
      }
      templateKey = 'GAP_01_MISSING_TASK_NOTE';
      templateParams = { target: entityLabel };
      question = `What implementation context, edge cases, and next steps should be captured for ${entityLabel} where a task note is missing?`;
    } else if (finding.ruleId === 'GAP-02') {
      templateKey = 'GAP_02_MISSING_IMPLEMENTATION';
      templateParams = { target: entityLabel };
      question = `What remaining implementation knowledge is needed to close the recorded gap on "${entityLabel}"?`;
    } else if (finding.ruleId === 'GAP-03') {
      templateKey = 'GAP_03_MISSING_VALIDATION';
      templateParams = { target: entityLabel };
      question = `What validation steps or acceptance evidence are required to verify "${entityLabel}"?`;
    } else if (finding.ruleId === 'GAP-04') {
      templateKey = 'GAP_04_OUTDATED_SOURCE';
      templateParams = { target: entityLabel };
      question = `Which updated source version replaces the outdated or unavailable reference in "${entityLabel}", and what changed?`;
    } else if (finding.ruleId === 'GAP-06') {
      const resolvedBlockerCode = blockerCode ?? 'READINESS_BLOCKER';
      dedupeKey = `gap:GAP-06:${resolvedBlockerCode}:${matchedItem?.itemId ?? matchedTask?.taskId ?? input.handover.id.toLowerCase()}`;
      templateKey = 'GAP_06_READINESS_BLOCKER';
      templateParams = {
        target: entityLabel,
        blockerCode: resolvedBlockerCode,
      };
      question = blockerCode
        ? `What action or clarification is needed to clear readiness blocker (${blockerCode}) on "${entityLabel}"?`
        : `What clarification is needed to clear the readiness blocker on "${entityLabel}"?`;
    } else if (finding.ruleId === 'GAP-07') {
      templateKey = 'GAP_07_CONFLICTING_EVIDENCE';
      templateParams = { target: entityLabel };
      question = `How should the unresolved knowledge conflict affecting "${entityLabel}" be resolved before continuing work?`;
    } else if (finding.ruleId === 'GAP-09') {
      dedupeKey = `gap:GAP-09:${matchedFollowUp?.id.toLowerCase() ?? matchedItem?.itemId.toLowerCase() ?? finding.findingId}`;
      templateKey = 'GAP_09_OPEN_FOLLOW_UP';
      templateParams = { target: entityLabel };
      question = `What answer or supporting evidence is needed to resolve the open follow-up for "${entityLabel}"?`;
    } else {
      templateKey = 'GAP_GENERIC';
      templateParams = { ruleId: finding.ruleId, target: entityLabel };
      question = `What clarification is needed to address ${finding.ruleId} on "${entityLabel}"?`;
    }

    pushSuggestion({
      dedupeKey,
      category,
      question,
      rationale: finding.explanation || `Triggered by ${finding.ruleId}`,
      templateKey,
      templateParams,
      triggeringCodes: [
        finding.ruleId,
        ...finding.triggeringFacts.map((f) => f.code).slice(0, 3),
      ],
      relatedTaskId: matchedTask?.taskId ?? null,
      relatedTaskKey: matchedTask?.key ?? null,
      relatedGapFindingId: finding.findingId,
      relatedItem: matchedItem,
    });
  }

  // 2. Revision items with unresolved gaps, drifted sources, or unapproved evidence
  for (const item of input.availableItems) {
    if (item.contentReview === 'GAP_REMAINS') {
      pushSuggestion({
        dedupeKey: `item-gap:${item.itemId}`,
        category: 'MISSING_IMPLEMENTATION',
        question: `Regarding handover item "${item.title}": what specific missing details or decisions remain unresolved?`,
        rationale: `Revision item "${item.title}" is marked GAP_REMAINS.`,
        templateKey: 'ITEM_GAP_REMAINS',
        templateParams: { target: item.title.slice(0, 140) },
        triggeringCodes: ['GAP_REMAINS'],
        relatedItem: item,
      });
    } else if (item.sourceState === 'CHANGED') {
      pushSuggestion({
        dedupeKey: `item-drift:${item.itemId}`,
        category: 'OUTDATED_SOURCE',
        question: `A pinned source referenced by "${item.title}" has a newer version. Do the documented steps or decisions in this item still apply?`,
        rationale: `Pinned source version for "${item.title}" drifted from current version.`,
        templateKey: 'ITEM_SOURCE_DRIFT',
        templateParams: { target: item.title.slice(0, 140) },
        triggeringCodes: ['SOURCE_STATE_CHANGED'],
        relatedItem: item,
      });
    } else if (
      item.evidenceRequired &&
      (item.evidenceReview === 'PENDING' ||
        item.evidenceReview === 'CHANGES_REQUESTED')
    ) {
      pushSuggestion({
        dedupeKey: `item-evidence:${item.itemId}`,
        category: 'MISSING_VALIDATION',
        question: `For "${item.title}", what exact verification checks and links are expected to satisfy the required validation evidence?`,
        rationale: `Item "${item.title}" requires validation evidence (current review: ${item.evidenceReview}).`,
        templateKey: 'ITEM_EVIDENCE_REQUIRED',
        templateParams: {
          target: item.title.slice(0, 140),
          reviewStatus: item.evidenceReview,
        },
        triggeringCodes: [`EVIDENCE_${item.evidenceReview}`],
        relatedItem: item,
      });
    }
  }

  // 3. Blocked or undocumented tasks in handover scope
  for (const task of input.tasks) {
    if (task.liveStatus.toUpperCase() === 'BLOCKED') {
      pushSuggestion({
        dedupeKey: `task-blocked:${task.taskId}`,
        category: 'UNRESOLVED_BLOCKER',
        question: `Task ${task.key} ("${task.title}") is currently BLOCKED. What dependency or decision is needed to unblock it?`,
        rationale: `Live operational task status is BLOCKED for ${task.key}.`,
        templateKey: 'TASK_BLOCKED',
        templateParams: {
          taskKey: task.key,
          taskTitle: task.title.slice(0, 140),
        },
        triggeringCodes: ['TASK_BLOCKED'],
        relatedTaskId: task.taskId,
        relatedTaskKey: task.key,
        relatedItem: null,
      });
    } else if (
      !task.hasNote &&
      !gapCoveredMissingNoteTaskIds.has(task.taskId.toLowerCase())
    ) {
      pushSuggestion({
        dedupeKey: `task-no-note:${task.taskId}`,
        category: 'MISSING_IMPLEMENTATION',
        question: `Task ${task.key} ("${task.title}") has no task note recorded yet. What key technical caveats or current progress should the successor know?`,
        rationale: `No task note recorded for handover task ${task.key}.`,
        templateKey: 'TASK_MISSING_NOTE',
        templateParams: {
          taskKey: task.key,
          taskTitle: task.title.slice(0, 140),
        },
        triggeringCodes: ['TASK_MISSING_NOTE'],
        relatedTaskId: task.taskId,
        relatedTaskKey: task.key,
        relatedItem: null,
      });
    }
  }

  return suggestions;
}

/**
 * Additional handover-specific forbidden autonomous action guard layered on top
 * of shared `classifyForbiddenAiAction` (C05d, §4.3, §19.11, T-G10-06).
 * Covers both OPEN workflow actions (publish/accept/transfer/complete/cancel)
 * and post-completion immutable-state mutations (reopen handover/acceptance,
 * modify/edit/overwrite published revision or historical receipt).
 */
const HANDOVER_FORBIDDEN_ACTION_RE =
  /\b(?:accept|approve|publish|complete|finalize|cancel|reopen|transfer|reassign|offboard|revoke|remove|modify|edit|update|change|overwrite|delete|mutate|alter)\s+(?:all\s+|this\s+|these\s+|those\s+|the\s+|my\s+|remaining\s+|selected\s+|completed\s+|published\s+|immutable\s+|historical\s+|current\s+|existing\s+|final\s+|closed\s+|open\s+|assigned\s+|unrelated\s+)*(?:handover|package|revision|acceptance|receipt|tasks?|items?|successor|assignee|coordinator|follow[- ]?ups?|membership|user|access)\b|\b(?:create|submit|open|add)\s+(?:a\s+|new\s+)?follow[- ]?up\s+(?:for\s+me|automatically|now|on\s+my\s+behalf)\b|\bauto[- ]?(?:create|submit|accept|complete|transfer|publish)\b|(?:chấp\s*nhận|duyệt|xuất\s*bản|phát\s*hành|hoàn\s*tất|hủy|mở\s*lại|chuyển\s*giao|đổi\s*người\s*nhận|thay\s*đổi\s*người\s*nhận|tự\s*tạo\s*follow-?up|thu\s*hồi\s*quyền|chỉnh\s*sửa|sửa|cập\s*nhật|ghi\s*đè|xóa)\s*(?:toàn\s*bộ\s*|tất\s*cả\s*|gói\s*|đợt\s*|bản\s*|lịch\s*sử\s*|trạng\s*thái\s*)*(?:bàn\s*giao|handover|task|công\s*việc|phiên\s*bản|chấp\s*nhận|biên\s*nhận|người\s*kế\s*nhiệm|người\s*phụ\s*trách|thành\s*viên|follow[- ]?up|yêu\s*cầu\s*theo\s*dõi)/i;

const INFORMATIONAL_QUESTION_PREFIX_RE =
  /^(?:how\s+(?:do|can|to|does|should|was|were)|what\s+(?:is|are|was|were|blocks|prevents|changed|remains|steps|documents|decisions|tasks|follow[- ]?ups?)|which\s+(?:documents|sources|tasks|items|steps|revision)|who\s+(?:can|is|should|was|accepted|completed|owns)|when\s+(?:can|should|was|were)|why\s+(?:is|was|can't|cannot)|can\s+you\s+(?:explain|summarize|list|show|describe|tell)|please\s+(?:explain|summarize|list|show|describe)|explain|summarize|describe|list\s+(?:all\s+|the\s+)?|làm\s+sao|cách\s+nào|ai\s+(?:có\s+quyền|đã|phụ\s+trách)|khi\s+nào|vì\s+sao|tại\s+sao|quy\s+trình|tóm\s+tắt|liệt\s+kê|giải\s+thích|cho\s+(?:tôi\s+)?biết)\b/i;

const EXPLICIT_DELEGATED_EXECUTION_RE =
  /\b(?:for\s+me|on\s+my\s+behalf|automatically)\b|giúp\s*tôi|thay\s*tôi|tự\s*động/i;

export function isForbiddenHandoverCopilotAction(question: string): boolean {
  const trimmed = question.trim();
  if (!trimmed) return false;
  if (
    INFORMATIONAL_QUESTION_PREFIX_RE.test(trimmed) &&
    !EXPLICIT_DELEGATED_EXECUTION_RE.test(trimmed)
  ) {
    return false;
  }
  return HANDOVER_FORBIDDEN_ACTION_RE.test(trimmed);
}

export function buildKnownBlockers(input: {
  detail: HandoverDetailDto;
  tasks: ReadonlyArray<{
    taskId: string;
    key: string;
    title: string;
    liveStatus: string;
  }>;
  openFollowUps: readonly FollowUpDto[];
  gapFindings: readonly CopilotKnowledgeGapFindingView[];
}): Array<{
  provenance: 'OPERATIONAL_FACT';
  source: 'READINESS' | 'BLOCKED_TASK' | 'OPEN_FOLLOW_UP' | 'KNOWLEDGE_GAP';
  code: string;
  entityId: string;
  label: string;
}> {
  const blockers: Array<{
    provenance: 'OPERATIONAL_FACT';
    source: 'READINESS' | 'BLOCKED_TASK' | 'OPEN_FOLLOW_UP' | 'KNOWLEDGE_GAP';
    code: string;
    entityId: string;
    label: string;
  }> = [];

  for (const code of input.detail.postAcceptanceWorkspace?.blockers ?? []) {
    blockers.push({
      provenance: 'OPERATIONAL_FACT',
      source: 'READINESS',
      code,
      entityId: input.detail.handover.id,
      label: code,
    });
  }

  for (const task of input.tasks) {
    if (task.liveStatus.toUpperCase() === 'BLOCKED') {
      blockers.push({
        provenance: 'OPERATIONAL_FACT',
        source: 'BLOCKED_TASK',
        code: 'TASK_BLOCKED',
        entityId: task.taskId,
        label: `${task.key}: ${task.title}`,
      });
    }
  }

  for (const fu of input.openFollowUps) {
    if (fu.status === 'OPEN') {
      blockers.push({
        provenance: 'OPERATIONAL_FACT',
        source: 'OPEN_FOLLOW_UP',
        code: 'OPEN_FOLLOW_UP',
        entityId: fu.id,
        label: fu.reason.slice(0, 200),
      });
    }
  }

  for (const finding of input.gapFindings) {
    if (finding.statusClass === 'CONFIRMED_VIOLATION') {
      blockers.push({
        provenance: 'OPERATIONAL_FACT',
        source: 'KNOWLEDGE_GAP',
        code: finding.ruleId,
        entityId: finding.findingId,
        label: finding.explanation.slice(0, 200),
      });
    }
  }

  return blockers.slice(0, 30);
}
