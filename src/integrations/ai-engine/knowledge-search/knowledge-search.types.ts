import type {
  AiContextIdentity,
  AiContinuumSourceRef,
  AiEvidenceDisposition,
  AiEvidenceSourceType,
  AiLimitationCode,
  AiReasonCode,
} from '../shared-ai';

/**
 * Official eligible source types allowed as G06 filters.
 * Tier-4 `WORK_NOTE` is permanently ineligible (`knowledge_eligible=false`, W35-01 / DEC-W4-D04)
 * and is rejected if passed as a filter.
 */
export const KNOWLEDGE_SEARCH_ALLOWED_SOURCE_TYPES = [
  'PROJECT_DOCUMENT',
  'WORK_REPORT',
  'SAG_DOCUMENT',
] as const satisfies readonly AiEvidenceSourceType[];

export type KnowledgeSearchSourceType =
  (typeof KNOWLEDGE_SEARCH_ALLOWED_SOURCE_TYPES)[number];

export const KNOWLEDGE_SEARCH_DEFAULT_PAGE = 1;
export const KNOWLEDGE_SEARCH_DEFAULT_PAGE_SIZE = 10;
export const KNOWLEDGE_SEARCH_MAX_PAGE_SIZE = 20;
export const KNOWLEDGE_SEARCH_MAX_RESULTS = 20;
export const KNOWLEDGE_SEARCH_MAX_QUERY_LENGTH = 4000;
export const KNOWLEDGE_SEARCH_MAX_VERSION_NO = 10_000;

export type KnowledgeSearchFiltersDto = Readonly<{
  sourceTypes?: readonly KnowledgeSearchSourceType[];
  taskId?: string | null;
  versionNo?: number | null;
}>;

export type KnowledgeSearchAppliedFiltersDto = Readonly<{
  sourceTypes: readonly KnowledgeSearchSourceType[];
  taskId: string | null;
  versionNo: number | null;
}>;

export type KnowledgeSearchRequestDto = Readonly<{
  query: string;
  filters?: KnowledgeSearchFiltersDto | null;
  page?: number;
  pageSize?: number;
}>;

/**
 * Opaque server-authorized reference passed to AI Chat via URL query params.
 * Never encodes confidential snippet text, document title, or search queries.
 */
export type KnowledgeSearchAiChatContextRefDto = Readonly<{
  projectId: string;
  sourceRef: string;
  documentVersionId: string;
  sourceType: KnowledgeSearchSourceType;
  versionNo: number | null;
}>;

export type KnowledgeSearchItemNavigationDto = Readonly<{
  canOpenSource: boolean;
  canOpenSection: boolean;
  canOpenTask: boolean;
  canOpenInAiChat: boolean;
  aiChatContextRef: KnowledgeSearchAiChatContextRefDto;
}>;

export type KnowledgeSearchItemDto = Readonly<{
  rank: number;
  provenance: 'VERIFIED_KNOWLEDGE';
  sourceType: KnowledgeSearchSourceType;
  title: string;
  sagSourceId: string | null;
  sagDocumentId: string;
  documentVersionId: string;
  versionNo: number | null;
  heading: string | null;
  sectionPath: string | null;
  pageFrom: number | null;
  pageTo: number | null;
  chunkId: string | null;
  searchUnitId: string | null;
  snippet: string;
  continuumSource: AiContinuumSourceRef | null;
  relatedTaskId: string | null;
  taskLinked: boolean;
  navigation: KnowledgeSearchItemNavigationDto;
}>;

export type KnowledgeSearchPaginationDto = Readonly<{
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  hasNext: boolean;
  hasPrevious: boolean;
  boundedMaxResults: number;
}>;

export type KnowledgeSearchResponseDto = Readonly<{
  requestId: string | null;
  context: AiContextIdentity;
  query: string;
  appliedFilters: KnowledgeSearchAppliedFiltersDto;
  items: readonly KnowledgeSearchItemDto[];
  pagination: KnowledgeSearchPaginationDto;
  disposition: AiEvidenceDisposition;
  reasonCode: AiReasonCode | null;
  limitations: readonly AiLimitationCode[];
  revokedBySecurityGuard: boolean;
  degraded: boolean;
  generationCalls: 0;
}>;

export type KnowledgeSearchResolveSourceRequestDto = Readonly<{
  sagDocumentId: string;
  documentVersionId?: string | null;
  versionNo?: number | null;
}>;

export type KnowledgeSearchResolvedNavigationDto = Readonly<{
  targetKind: 'PROJECT_DOCUMENT' | 'WORK_REPORT';
  projectId: string;
  entityId: string;
  versionNo: number | null;
  taskId: string | null;
}>;

export type KnowledgeSearchResolveSourceResponseDto = Readonly<{
  authorized: true;
  projectId: string;
  source: AiContinuumSourceRef;
  navigation: KnowledgeSearchResolvedNavigationDto;
  resolvedAt: string;
}>;
