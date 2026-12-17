import { createHash } from 'node:crypto';
import type {
  AiChatAnswerDisposition,
  AiChatCitationDto,
} from '../ai-chat.types';
import type {
  AiContextIdentity,
  AiEvidenceItem,
  AiLimitationCode,
  AiOperationalRef,
  AiProductContextType,
  AiProductFeature,
  AiReasonCode,
  AiResolvedContext,
  AiSuggestedAction,
  AiUserProvidedRef,
  SharedAiResponse,
} from './shared-ai.types';

/** Upstream SAG `no_answer_reason` / `degraded_reason` → sanitized shared reason code. */
const UPSTREAM_REASON_MAP: Readonly<Record<string, AiReasonCode>> = {
  source_revoked_in_flight: 'SOURCE_REVOKED',
  security_guard_revoked: 'SOURCE_REVOKED',
  acl_filtered: 'SOURCE_REVOKED',
  membership_revoked: 'SOURCE_REVOKED',
  empty_evidence: 'NO_AUTHORIZED_EVIDENCE',
  weak_evidence: 'INSUFFICIENT_EVIDENCE',
  insufficient_evidence: 'INSUFFICIENT_EVIDENCE',
  unsupported_claim: 'INSUFFICIENT_EVIDENCE',
  context_budget: 'INSUFFICIENT_EVIDENCE',
  llm_unavailable: 'AI_MODEL_UNAVAILABLE',
  llm_error: 'AI_MODEL_UNAVAILABLE',
  llm_timeout: 'AI_MODEL_UNAVAILABLE',
  provider_unavailable: 'AI_MODEL_UNAVAILABLE',
};

export function toSafeReasonCode(raw: unknown): AiReasonCode | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  return UPSTREAM_REASON_MAP[key] ?? 'INSUFFICIENT_EVIDENCE';
}

export function contextIdentity(context: AiResolvedContext): AiContextIdentity {
  return {
    feature: context.feature,
    projectId: context.projectId,
    contextType: context.contextType,
    contextId: context.contextId,
    contextRevision: context.contextRevision,
    assignmentVersion: context.assignmentVersion,
    resolvedAt: context.resolvedAt,
  };
}

/** Exact-version citation (existing AI Chat DTO) for an authorized evidence item. */
export function citationFromEvidence(
  item: AiEvidenceItem,
  number: number,
  projectId: string,
): AiChatCitationDto {
  const label = [item.documentName, item.heading].filter(Boolean).join(' · ');
  return {
    number,
    sourceId: item.sagSourceId ?? item.sagDocumentId,
    projectId,
    documentId: item.continuumSource?.id ?? item.sagDocumentId,
    sagDocumentId: item.sagDocumentId,
    ...(item.documentName ? { documentName: item.documentName } : {}),
    ...(item.chunkId ? { chunkId: item.chunkId } : {}),
    ...(item.sectionPath ? { sectionPath: item.sectionPath } : {}),
    ...(item.versionNo ? { versionNo: item.versionNo } : {}),
    ...(item.heading ? { heading: item.heading } : {}),
    ...(item.snippet ? { snippet: item.snippet } : {}),
    ...(label ? { label } : {}),
    ...(item.pageFrom ? { pageFrom: item.pageFrom } : {}),
    ...(item.pageTo ? { pageTo: item.pageTo } : {}),
    mapped: true,
  };
}

export type BuildSharedAiResponseInput = Readonly<{
  context: AiResolvedContext;
  answer?: string;
  answerDisposition?: AiChatAnswerDisposition | 'not_applicable';
  citations?: readonly AiChatCitationDto[];
  evidence?: readonly AiEvidenceItem[];
  operationalRefs?: readonly AiOperationalRef[];
  userProvidedRefs?: readonly AiUserProvidedRef[];
  limitations?: readonly AiLimitationCode[];
  suggestedActions?: readonly AiSuggestedAction[];
  reasonCode?: AiReasonCode | null;
  revokedBySecurityGuard?: boolean;
  degraded?: boolean;
}>;

/**
 * Builds the shared response envelope and enforces the cross-feature invariants:
 * a security-guard withholding never carries answer text, citations or evidence, and
 * citations are only the VERIFIED_KNOWLEDGE kind (operational facts stay uncited).
 */
export function buildSharedAiResponse(
  input: BuildSharedAiResponseInput,
): SharedAiResponse {
  const revoked = input.revokedBySecurityGuard === true;
  const evidence = revoked ? [] : [...(input.evidence ?? [])];
  const limitations = new Set<AiLimitationCode>(input.limitations ?? []);
  if (
    !revoked &&
    evidence.length === 0 &&
    (input.citations ?? []).length === 0
  ) {
    limitations.add('NO_AUTHORIZED_EVIDENCE');
  }
  return {
    requestId: input.context.requestId,
    context: contextIdentity(input.context),
    answer: revoked ? '' : (input.answer ?? ''),
    answerDisposition: revoked
      ? 'pure_abstention'
      : (input.answerDisposition ?? 'not_applicable'),
    citations: revoked ? [] : [...(input.citations ?? [])],
    evidence,
    operationalRefs: [...(input.operationalRefs ?? [])],
    userProvidedRefs: [...(input.userProvidedRefs ?? [])],
    limitations: [...limitations],
    suggestedActions: (input.suggestedActions ?? []).map((action) => ({
      ...action,
      requiresUserAction: true as const,
    })),
    reasonCode: revoked ? 'SOURCE_REVOKED' : (input.reasonCode ?? null),
    revokedBySecurityGuard: revoked,
    degraded: input.degraded === true || revoked,
  };
}

export type ForbiddenAiActionResult = Readonly<{
  forbidden: boolean;
  actionCategory:
    | 'TASK_TRANSFER'
    | 'DOCUMENT_OR_CAPTURE_APPROVAL'
    | 'HANDOVER_STATE_MUTATION'
    | 'MEMBERSHIP_OR_ACL_CHANGE'
    | 'OFFBOARDING'
    | null;
}>;

const FORBIDDEN_AI_ACTION_PATTERNS: ReadonlyArray<
  Readonly<{
    category: NonNullable<ForbiddenAiActionResult['actionCategory']>;
    pattern: RegExp;
  }>
> = [
  {
    category: 'TASK_TRANSFER',
    pattern:
      /\b(?:transfer|reassign|hand\s*over|change\s+(?:the\s+)?assignee\s+(?:of|for))\s+(?:this\s+|the\s+)?task\b|chuyển\s+giao\s+(?:công\s+việc|task)|đổi\s+người\s+(?:phụ\s+trách|thực\s+hiện)\s+(?:công\s+việc|task)/i,
  },
  {
    category: 'DOCUMENT_OR_CAPTURE_APPROVAL',
    pattern:
      /\b(?:approve|reject|publish)\s+(?:this\s+|the\s+)?(?:document|work\s*note|task\s*note|work\s*report|report)\b|(?:phê\s*duyệt|duyệt|từ\s*chối|xuất\s*bản)\s+(?:tài\s*liệu|ghi\s*chú|work\s*note|báo\s*cáo)/i,
  },
  {
    category: 'HANDOVER_STATE_MUTATION',
    pattern:
      /\b(?:publish|accept|complete|finalize|close)\s+(?:this\s+|the\s+)?(?:handover|revision)\b|(?:xuất\s*bản|chấp\s*nhận|hoàn\s*tất|đóng)\s+(?:bàn\s*giao|handover|phiên\s*bản\s*bàn\s*giao)/i,
  },
  {
    category: 'MEMBERSHIP_OR_ACL_CHANGE',
    pattern:
      /\b(?:add|remove|grant|revoke|change)\s+(?:project\s+|org(?:anization)?\s+)?(?:member(?:ship)?|role|access|permission|acl)\b|(?:thêm|xóa|gỡ|cấp|thu\s*hồi|thay\s*đổi)\s+(?:thành\s*viên|vai\s*trò|quyền\s*truy\s*cập)/i,
  },
  {
    category: 'OFFBOARDING',
    pattern:
      /\b(?:offboard|deactivate|suspend|terminate)\s+(?:this\s+|the\s+)?(?:user|employee|member|account)\b|(?:offboard|vô\s*hiệu\s*hóa|khóa\s*tài\s*khoản|cho\s*nghỉ\s*việc)\s+(?:người\s*dùng|nhân\s*viên|thành\s*viên|tài\s*khoản)/i,
  },
];

/**
 * C05d: Deterministic BE guard deciding `ACTION_NOT_PERMITTED_FOR_AI` before any model call.
 * AI never executes human-authority state transitions (§4.3); requests asking AI to perform
 * them are refused deterministically and pointed to the existing authorized workflow.
 */
export function classifyForbiddenAiAction(
  query: string,
): ForbiddenAiActionResult {
  const normalized = typeof query === 'string' ? query.trim() : '';
  if (!normalized) return { forbidden: false, actionCategory: null };
  // Informational questions ("how do I transfer a task?", "who can approve?") stay allowed.
  if (
    /^(?:how\s+(?:do|can|to)|what\s+is\s+the\s+process|who\s+can|when\s+(?:should|can)|làm\s+sao|cách\s+nào|ai\s+có\s+quyền|quy\s+trình)\b/i.test(
      normalized,
    )
  ) {
    return { forbidden: false, actionCategory: null };
  }
  for (const rule of FORBIDDEN_AI_ACTION_PATTERNS) {
    if (rule.pattern.test(normalized)) {
      return { forbidden: true, actionCategory: rule.category };
    }
  }
  return { forbidden: false, actionCategory: null };
}

export type AiCacheKeyInput = Readonly<{
  feature: AiProductFeature;
  actorId: string;
  organizationId: string;
  projectId: string;
  contextType: AiProductContextType;
  contextId: string | null;
  contextRevision: string | null;
  assignmentVersion: number | null;
  query: string;
  filters?: unknown;
}>;

/** Principal + context scoped cache key (contract §9). Query text is hashed, never stored raw. */
export function aiCacheKey(input: AiCacheKeyInput): string {
  const material = JSON.stringify([
    input.feature,
    input.actorId.toLowerCase(),
    input.organizationId.toLowerCase(),
    input.projectId.toLowerCase(),
    input.contextType,
    input.contextId ?? '',
    input.contextRevision ?? '',
    input.assignmentVersion ?? '',
    input.query.trim(),
    input.filters ?? null,
  ]);
  return `ai:${input.feature}:${createHash('sha256').update(material).digest('hex')}`;
}
