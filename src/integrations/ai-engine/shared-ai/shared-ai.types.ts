/**
 * Wave 4 shared AI application contract (SHARED_AI_CONTRACT_V1.md).
 * Types only (plus const lists) so `ai-chat.service.ts` can import them without a runtime cycle.
 */
import type {
  AiChatAnswerDisposition,
  AiChatCitationDto,
  AiChatProviderUsageDto,
} from '../ai-chat.types';

export const AI_PRODUCT_FEATURES = [
  'KNOWLEDGE_SEARCH',
  'TASK_ASSISTANT',
  'KNOWLEDGE_GAP',
  'KNOWLEDGE_GAP_EXPLANATION',
  'WORK_NOTE_ASSISTANT',
  'WORK_REPORT_ASSISTANT',
  'HANDOVER_COPILOT',
] as const;
export type AiProductFeature = (typeof AI_PRODUCT_FEATURES)[number];

/** BE flag per feature. Code default is `false` (env.validation.ts, integrator). */
export const AI_FEATURE_FLAG_ENV: Readonly<Record<AiProductFeature, string>> = {
  KNOWLEDGE_SEARCH: 'AI_KNOWLEDGE_SEARCH_ENABLED',
  TASK_ASSISTANT: 'AI_TASK_ASSISTANT_ENABLED',
  KNOWLEDGE_GAP: 'AI_KNOWLEDGE_GAP_ENABLED',
  KNOWLEDGE_GAP_EXPLANATION: 'AI_KNOWLEDGE_GAP_EXPLANATION_ENABLED',
  WORK_NOTE_ASSISTANT: 'AI_WORK_NOTE_ASSISTANT_ENABLED',
  WORK_REPORT_ASSISTANT: 'AI_WORK_REPORT_ASSISTANT_ENABLED',
  HANDOVER_COPILOT: 'AI_HANDOVER_COPILOT_ENABLED',
};

export type AiProductContextType =
  'PROJECT' | 'TASK' | 'HANDOVER' | 'WORK_NOTE' | 'WORK_REPORT';

export type AiContextInput = Readonly<{
  feature: AiProductFeature;
  projectId: string;
  contextType: AiProductContextType;
  contextId?: string | null;
}>;

export type AiPrincipal = Readonly<{
  userId: string;
  organizationId: string;
  isProjectMember: true;
  isLeader: boolean;
  isManager: boolean;
}>;

export type AiContinuumSourceKind =
  'PROJECT_DOCUMENT' | 'WORK_NOTE' | 'WORK_REPORT';
export type AiEvidenceSourceType = AiContinuumSourceKind | 'SAG_DOCUMENT';

export type AiContinuumSourceRef = Readonly<{
  kind: AiContinuumSourceKind;
  id: string;
  version: number | null;
  title: string | null;
  taskId: string | null;
  status: string | null;
}>;

export type AiSourceScope = Readonly<{
  level: 'PROJECT';
  projectIds: readonly [string];
  preferTaskId: string | null;
  explicitSources: readonly AiContinuumSourceRef[];
}>;

export type AiResolvedContext = Readonly<{
  feature: AiProductFeature;
  requestId: string | null;
  principal: AiPrincipal;
  organizationId: string;
  projectId: string;
  contextType: AiProductContextType;
  contextId: string | null;
  contextRevision: string | null;
  assignmentVersion: number | null;
  sourceScope: AiSourceScope;
  resolvedAt: string;
}>;

export type AiObjectContextInput = Readonly<{
  contextRevision?: string | null;
  assignmentVersion?: number | null;
  preferTaskId?: string | null;
  explicitSources?: readonly AiContinuumSourceRef[];
}>;

export type AiProvenance =
  | 'OPERATIONAL_FACT'
  | 'VERIFIED_KNOWLEDGE'
  | 'USER_PROVIDED'
  | 'UNREVIEWED_CONTENT';

export type AiEvidenceItem = Readonly<{
  provenance: 'VERIFIED_KNOWLEDGE';
  rank: number;
  /** Upstream SAG hybrid score — ordering only, not a calibrated relevance. */
  score: number;
  sourceType: AiEvidenceSourceType;
  continuumSource: AiContinuumSourceRef | null;
  sagSourceId: string | null;
  sagDocumentId: string;
  documentVersionId: string;
  versionNo: number | null;
  documentName: string | null;
  heading: string | null;
  sectionPath: string | null;
  pageFrom: number | null;
  pageTo: number | null;
  chunkId: string | null;
  searchUnitId: string | null;
  snippet: string;
  taskLinked: boolean;
}>;

export type AiOperationalRef = Readonly<{
  provenance: 'OPERATIONAL_FACT';
  entity:
    | 'TASK'
    | 'HANDOVER'
    | 'HANDOVER_REVISION'
    | 'WORK_NOTE'
    | 'WORK_REPORT'
    | 'PROJECT'
    | 'GAP_FINDING';
  entityId: string;
  field: string;
  value: string | number | boolean | null;
  observedAt: string;
}>;

export type AiUserProvidedRef = Readonly<{
  provenance: 'USER_PROVIDED' | 'UNREVIEWED_CONTENT';
  label: string;
  entityId: string | null;
}>;

export const AI_REASON_CODES = [
  'AI_FEATURE_DISABLED',
  'PROJECT_NOT_FOUND',
  'VALIDATION_FAILED',
  'CSRF_INVALID',
  'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
  'AI_ENGINE_UNAVAILABLE',
  'AI_MODEL_UNAVAILABLE',
  'STALE_CONTEXT',
  'ACTION_NOT_PERMITTED_FOR_AI',
  'NO_AUTHORIZED_EVIDENCE',
  'SOURCE_REVOKED',
  'INSUFFICIENT_EVIDENCE',
] as const;
export type AiReasonCode = (typeof AI_REASON_CODES)[number];

export type AiLimitationCode =
  | 'NO_AUTHORIZED_EVIDENCE'
  | 'EVIDENCE_TRUNCATED'
  | 'OPERATIONAL_DATA_ONLY'
  | 'MODEL_UNAVAILABLE_DETERMINISTIC_ONLY'
  | 'UNREVIEWED_CONTENT_EXCLUDED'
  | 'HISTORICAL_VERSION_SCOPE'
  | 'INFORMATION_NOT_RECORDED';

export type AiSuggestedActionKind =
  | 'OPEN_SOURCE'
  | 'OPEN_TASK'
  | 'OPEN_HANDOVER'
  | 'OPEN_CAPTURE_EDITOR'
  | 'OPEN_DOCUMENT_REVIEW'
  | 'OPEN_IN_AI_CHAT'
  | 'OPEN_GAP'
  | 'START_EXISTING_WORKFLOW';

export type AiSuggestedAction = Readonly<{
  kind: AiSuggestedActionKind;
  targetId: string;
  label: string;
  requiresUserAction: true;
}>;

export type AiContextIdentity = Readonly<{
  feature: AiProductFeature;
  projectId: string;
  contextType: AiProductContextType;
  contextId: string | null;
  contextRevision: string | null;
  assignmentVersion: number | null;
  resolvedAt: string;
}>;

export type SharedAiResponse = Readonly<{
  requestId: string | null;
  context: AiContextIdentity;
  answer: string;
  answerDisposition: AiChatAnswerDisposition | 'not_applicable';
  citations: readonly AiChatCitationDto[];
  evidence: readonly AiEvidenceItem[];
  operationalRefs: readonly AiOperationalRef[];
  userProvidedRefs: readonly AiUserProvidedRef[];
  limitations: readonly AiLimitationCode[];
  suggestedActions: readonly AiSuggestedAction[];
  reasonCode: AiReasonCode | null;
  revokedBySecurityGuard: boolean;
  degraded: boolean;
}>;

export type AiEvidenceRequest = Readonly<{
  topK?: number;
  sourceTypes?: readonly AiEvidenceSourceType[];
  /** Explicit historical scope (ISO date/time). Omitted/null = current versions only. */
  asOf?: string | null;
}>;

export type AiEvidenceDisposition =
  'EVIDENCE_FOUND' | 'NO_EVIDENCE' | 'WITHHELD';

export type AiEvidenceResult = Readonly<{
  items: readonly AiEvidenceItem[];
  disposition: AiEvidenceDisposition;
  reasonCode: AiReasonCode | null;
  degraded: boolean;
  authzFilteredCount: number;
  timings: Readonly<{
    retrievalMs: number;
    authorizationMs: number;
    e2eMs: number;
  }>;
  generationCalls: 0;
}>;

export type AiGroundedAnswerResult = Readonly<{
  answer: string;
  disposition: AiChatAnswerDisposition;
  citations: readonly AiChatCitationDto[];
  evidence: readonly AiEvidenceItem[];
  reasonCode: AiReasonCode | null;
  degraded: boolean;
  revokedBySecurityGuard: boolean;
  authzFilteredCount: number;
  timings: Readonly<{
    retrievalMs: number | null;
    modelMs: number | null;
    e2eMs: number;
  }>;
  usage: AiChatProviderUsageDto | null;
  modelConfig: string | null;
}>;

/** Input of `AiChatService.searchKnowledgeEvidence` / `.groundedSearchAnswer` (BE-internal). */
export type AiAuthorizedSearchInput = Readonly<{
  projectId: string;
  query: string;
  topK?: number;
  asOf?: string | null;
  preferTaskId?: string | null;
  sourceTypes?: readonly AiEvidenceSourceType[];
}>;

export type AiFailureCategory =
  | 'NONE'
  | 'VALIDATION'
  | 'AUTHZ_DENIED'
  | 'FEATURE_DISABLED'
  | 'AUTHORIZATION_UNAVAILABLE'
  | 'ENGINE_UNAVAILABLE'
  | 'MODEL_UNAVAILABLE'
  | 'STALE_CONTEXT'
  | 'SOURCE_REVOKED'
  | 'CANCELLED'
  | 'INTERNAL';

export type AiObservationEvent = Readonly<{
  feature: AiProductFeature;
  requestId: string | null;
  organizationId: string | null;
  projectId: string | null;
  actorId: string | null;
  contextType: AiProductContextType | null;
  retrievalMs: number | null;
  modelMs: number | null;
  e2eMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  generationCalls: number;
  modelConfig: string | null;
  disposition: string | null;
  failureCategory: AiFailureCategory;
  citationCount: number;
  evidenceCount: number;
  authzFilteredCount: number;
}>;

export type AiFeatureAvailabilityDto = Readonly<{
  projectId: string;
  features: Readonly<Record<AiProductFeature, boolean>>;
}>;
