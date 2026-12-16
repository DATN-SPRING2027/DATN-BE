import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { CaptureRequestHeaders } from '../../../services/capture/application/work-notes.types';
import { WorkNotesService } from '../../../services/capture/application/work-notes.service';
import type { AiChatRequestHeaders } from '../ai-chat.types';
import {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiObservabilityService,
  contextIdentity,
  type AiEvidenceItem,
  type AiFailureCategory,
  type AiLimitationCode,
  type AiResolvedContext,
} from '../shared-ai';
import {
  KNOWLEDGE_SEARCH_ALLOWED_SOURCE_TYPES,
  KNOWLEDGE_SEARCH_DEFAULT_PAGE,
  KNOWLEDGE_SEARCH_DEFAULT_PAGE_SIZE,
  KNOWLEDGE_SEARCH_MAX_PAGE_SIZE,
  KNOWLEDGE_SEARCH_MAX_QUERY_LENGTH,
  KNOWLEDGE_SEARCH_MAX_RESULTS,
  KNOWLEDGE_SEARCH_MAX_VERSION_NO,
  type KnowledgeSearchItemDto,
  type KnowledgeSearchResolveSourceResponseDto,
  type KnowledgeSearchResponseDto,
  type KnowledgeSearchSourceType,
} from './knowledge-search.types';

const OBJECT_ID_PATTERN = /^[a-f0-9]{24}$/i;
const SAFE_SAG_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;
const ALLOWED_SOURCE_TYPE_SET = new Set<string>(
  KNOWLEDGE_SEARCH_ALLOWED_SOURCE_TYPES,
);

type NormalizedSearchInput = Readonly<{
  query: string;
  sourceTypes: readonly KnowledgeSearchSourceType[];
  taskId: string | null;
  versionNo: number | null;
  page: number;
  pageSize: number;
}>;

type NormalizedResolveSourceInput = Readonly<{
  sagDocumentId: string;
  documentVersionId: string | null;
  versionNo: number | null;
}>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function classifyErrorCategory(error: unknown): AiFailureCategory {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    const code =
      isPlainRecord(response) && typeof response.code === 'string'
        ? response.code
        : '';
    if (code === 'AI_FEATURE_DISABLED') return 'FEATURE_DISABLED';
    if (code === 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE') {
      return 'AUTHORIZATION_UNAVAILABLE';
    }
    if (code === 'AI_ENGINE_UNAVAILABLE') return 'ENGINE_UNAVAILABLE';
    if (code === 'VALIDATION_FAILED') return 'VALIDATION';
    const status = error.getStatus();
    if (status === 400) return 'VALIDATION';
    if (status === 401 || status === 403 || status === 404) {
      return 'AUTHZ_DENIED';
    }
    if (status === 502 || status === 503 || status === 504) {
      return 'ENGINE_UNAVAILABLE';
    }
  }
  return 'INTERNAL';
}

function toCaptureHeaders(
  headers: AiChatRequestHeaders,
): CaptureRequestHeaders {
  return {
    authorization: headers.authorization,
    cookie: headers.cookie,
    csrfToken: headers.csrfToken,
    organizationId: headers.organizationId,
    requestId: headers.requestId,
  };
}

function isAllowedSourceType(
  value: string,
): value is KnowledgeSearchSourceType {
  return ALLOWED_SOURCE_TYPE_SET.has(value);
}

/**
 * G06 Semantic & Hybrid Knowledge Search application service.
 *
 * Reuses the shared Wave 4 AI layer (`AiFeatureFlagsService`, `AiContextResolver`,
 * `AiEvidenceService.retrieve`, `AiObservabilityService`) and existing `WorkNotesService`
 * authorization/filtering without creating a second search engine or calling an answer LLM.
 */
@Injectable()
export class KnowledgeSearchService {
  constructor(
    private readonly featureFlags: AiFeatureFlagsService,
    private readonly contextResolver: AiContextResolver,
    private readonly evidenceService: AiEvidenceService,
    private readonly observability: AiObservabilityService,
    @Optional() private readonly workNotes?: WorkNotesService,
  ) {}

  async search(
    headers: AiChatRequestHeaders,
    projectId: string,
    rawBody: unknown,
  ): Promise<KnowledgeSearchResponseDto> {
    const stopTimer = this.observability.startTimer();
    let context: AiResolvedContext | null = null;

    try {
      this.featureFlags.assertEnabled('KNOWLEDGE_SEARCH');

      context = await this.contextResolver.resolve(headers, {
        feature: 'KNOWLEDGE_SEARCH',
        projectId,
        contextType: 'PROJECT',
      });

      const input = this.validateSearchBody(rawBody);

      const scopedContext = input.taskId
        ? this.contextResolver.withObjectContext(context, {
            preferTaskId: input.taskId,
          })
        : context;

      const linkedWorkReportIds = input.taskId
        ? await this.loadAuthorizedTaskLinkedReportIds(
            headers,
            scopedContext,
            input.taskId,
          )
        : new Set<string>();

      const hasPostFilters =
        input.sourceTypes.length > 0 ||
        input.taskId !== null ||
        input.versionNo !== null;
      const requestedWindow = input.page * input.pageSize;
      const fetchTopK = Math.min(
        KNOWLEDGE_SEARCH_MAX_RESULTS,
        hasPostFilters || input.page > 1
          ? KNOWLEDGE_SEARCH_MAX_RESULTS
          : Math.max(input.pageSize, requestedWindow),
      );

      const evidenceResult = await this.evidenceService.retrieve(
        headers,
        scopedContext,
        input.query,
        {
          topK: fetchTopK,
          ...(input.sourceTypes.length > 0
            ? { sourceTypes: input.sourceTypes }
            : {}),
        },
      );

      if (evidenceResult.disposition === 'WITHHELD') {
        const e2eMs = stopTimer();
        this.observability.record({
          feature: 'KNOWLEDGE_SEARCH',
          requestId: scopedContext.requestId,
          organizationId: scopedContext.organizationId,
          projectId: scopedContext.projectId,
          actorId: scopedContext.principal.userId,
          contextType: scopedContext.contextType,
          retrievalMs: evidenceResult.timings.retrievalMs,
          modelMs: null,
          e2eMs,
          inputTokens: null,
          outputTokens: null,
          generationCalls: 0,
          modelConfig: null,
          disposition: 'WITHHELD',
          failureCategory: 'SOURCE_REVOKED',
          citationCount: 0,
          evidenceCount: 0,
          authzFilteredCount: evidenceResult.authzFilteredCount,
        });

        return {
          requestId: scopedContext.requestId,
          context: contextIdentity(scopedContext),
          query: input.query,
          appliedFilters: {
            sourceTypes: input.sourceTypes,
            taskId: input.taskId,
            versionNo: input.versionNo,
          },
          items: [],
          pagination: {
            page: input.page,
            pageSize: input.pageSize,
            total: 0,
            totalPages: 0,
            hasNext: false,
            hasPrevious: input.page > 1,
            boundedMaxResults: KNOWLEDGE_SEARCH_MAX_RESULTS,
          },
          disposition: 'WITHHELD',
          reasonCode: 'SOURCE_REVOKED',
          limitations: [],
          revokedBySecurityGuard: true,
          degraded: true,
          generationCalls: 0,
        };
      }

      const filteredEvidence = this.applyStrictMetadataFilters(
        evidenceResult.items,
        input,
        linkedWorkReportIds,
      );

      // Post-authorization, post-filter count ONLY (C08: zero count oracle).
      const total = filteredEvidence.length;
      const totalPages = total === 0 ? 0 : Math.ceil(total / input.pageSize);
      const startIndex = (input.page - 1) * input.pageSize;
      const pagedEvidence = filteredEvidence.slice(
        startIndex,
        startIndex + input.pageSize,
      );

      const items: KnowledgeSearchItemDto[] = pagedEvidence.map((item, idx) =>
        this.mapEvidenceToSearchItem(
          item,
          startIndex + idx + 1,
          scopedContext.projectId,
          input.taskId,
          linkedWorkReportIds,
        ),
      );

      const disposition = total > 0 ? 'EVIDENCE_FOUND' : 'NO_EVIDENCE';
      const reasonCode = total > 0 ? null : 'NO_AUTHORIZED_EVIDENCE';
      const limitations: AiLimitationCode[] = [];
      if (total === 0) {
        limitations.push('NO_AUTHORIZED_EVIDENCE');
      }
      if (
        evidenceResult.items.length >= KNOWLEDGE_SEARCH_MAX_RESULTS &&
        total >= KNOWLEDGE_SEARCH_MAX_RESULTS
      ) {
        limitations.push('EVIDENCE_TRUNCATED');
      }

      const e2eMs = stopTimer();
      this.observability.record({
        feature: 'KNOWLEDGE_SEARCH',
        requestId: scopedContext.requestId,
        organizationId: scopedContext.organizationId,
        projectId: scopedContext.projectId,
        actorId: scopedContext.principal.userId,
        contextType: scopedContext.contextType,
        retrievalMs: evidenceResult.timings.retrievalMs,
        modelMs: null,
        e2eMs,
        inputTokens: null,
        outputTokens: null,
        generationCalls: 0,
        modelConfig: null,
        disposition,
        failureCategory: 'NONE',
        citationCount: 0,
        evidenceCount: items.length,
        authzFilteredCount: evidenceResult.authzFilteredCount,
      });

      return {
        requestId: scopedContext.requestId,
        context: contextIdentity(scopedContext),
        query: input.query,
        appliedFilters: {
          sourceTypes: input.sourceTypes,
          taskId: input.taskId,
          versionNo: input.versionNo,
        },
        items,
        pagination: {
          page: input.page,
          pageSize: input.pageSize,
          total,
          totalPages,
          hasNext: totalPages > 0 && input.page < totalPages,
          hasPrevious: input.page > 1 && total > 0,
          boundedMaxResults: KNOWLEDGE_SEARCH_MAX_RESULTS,
        },
        disposition,
        reasonCode,
        limitations,
        revokedBySecurityGuard: false,
        degraded: evidenceResult.degraded,
        generationCalls: 0,
      };
    } catch (error) {
      this.observability.record({
        feature: 'KNOWLEDGE_SEARCH',
        requestId: context?.requestId ?? headers.requestId ?? null,
        organizationId: context?.organizationId ?? null,
        projectId: context?.projectId ?? null,
        actorId: context?.principal.userId ?? null,
        contextType: 'PROJECT',
        retrievalMs: null,
        modelMs: null,
        e2eMs: stopTimer(),
        inputTokens: null,
        outputTokens: null,
        generationCalls: 0,
        modelConfig: null,
        disposition: null,
        failureCategory: classifyErrorCategory(error),
        citationCount: 0,
        evidenceCount: 0,
        authzFilteredCount: 0,
      });
      throw error;
    }
  }

  /**
   * Revalidates live viewer authorization and source eligibility before opening a source
   * or hydrating an opaque `sourceRef` in AI Chat (G06-R10, G06-R11, T-G06-05, T-G06-07).
   *
   * Fails closed with uniform `404 SOURCE_NOT_AVAILABLE` on revoked, archived, denied,
   * unapproved, Tier-4 `WORK_NOTE`, mismatched version, or unmapped foreign SAG IDs.
   */
  async resolveSource(
    headers: AiChatRequestHeaders,
    projectId: string,
    rawBody: unknown,
  ): Promise<KnowledgeSearchResolveSourceResponseDto> {
    this.featureFlags.assertEnabled('KNOWLEDGE_SEARCH');

    const context = await this.contextResolver.resolve(headers, {
      feature: 'KNOWLEDGE_SEARCH',
      projectId,
      contextType: 'PROJECT',
    });

    const input = this.validateResolveSourceBody(rawBody);

    if (
      !this.workNotes ||
      (typeof this.workNotes.resolveContinuumSourcesBySagDocumentIds !==
        'function' &&
        typeof this.workNotes.resolveContinuumSourceBySagDocumentId !==
          'function')
    ) {
      throw new ServiceUnavailableException({
        code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
        message: 'Unable to verify knowledge source authorization.',
      });
    }

    const viewer = {
      userId: context.principal.userId,
      isLeader: context.principal.isLeader,
      isManager: context.principal.isManager,
      isProjectMember: true as const,
    };

    let resolution:
      | Awaited<
          ReturnType<WorkNotesService['resolveContinuumSourceBySagDocumentId']>
        >
      | undefined;

    try {
      if (
        typeof this.workNotes.resolveContinuumSourcesBySagDocumentIds ===
        'function'
      ) {
        const versionHints =
          input.versionNo !== null
            ? new Map<string, number>([[input.sagDocumentId, input.versionNo]])
            : undefined;
        const map =
          await this.workNotes.resolveContinuumSourcesBySagDocumentIds({
            organizationId: context.organizationId,
            projectIds: [context.projectId],
            sagDocumentIds: [input.sagDocumentId],
            sagVersionNosByDocumentId: versionHints,
            viewer,
          });
        resolution = map.get(input.sagDocumentId);
      } else {
        resolution = await this.workNotes.resolveContinuumSourceBySagDocumentId(
          {
            organizationId: context.organizationId,
            projectId: context.projectId,
            sagDocumentId: input.sagDocumentId,
            sagVersionNo: input.versionNo ?? undefined,
            viewer,
          },
        );
      }
    } catch {
      throw new ServiceUnavailableException({
        code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
        message: 'Unable to verify knowledge source authorization.',
      });
    }

    // Security (#159): Reject DENIED, missing, and unverified NOT_CONTINUUM_SOURCE IDs
    // so callers cannot probe foreign-project SAG IDs via resolve-source.
    if (!resolution || resolution.outcome !== 'AUTHORIZED') {
      throw this.sourceNotAvailable();
    }

    const src = resolution.source;
    const normalizedStatus = (src.status ?? '').trim().toUpperCase();
    const isBlockedStatus = normalizedStatus !== 'APPROVED';
    const isVersionMismatch =
      input.versionNo !== null &&
      typeof src.version === 'number' &&
      src.version !== input.versionNo;

    if (
      src.isRevoked === true ||
      (src.kind !== 'PROJECT_DOCUMENT' && src.kind !== 'WORK_REPORT') ||
      isBlockedStatus ||
      isVersionMismatch
    ) {
      throw this.sourceNotAvailable();
    }

    const targetKind: 'PROJECT_DOCUMENT' | 'WORK_REPORT' = src.kind;
    const versionNo = typeof src.version === 'number' ? src.version : null;
    const normalizedTaskId = src.taskId ? src.taskId.toLowerCase() : null;

    return {
      authorized: true,
      projectId: context.projectId,
      source: {
        kind: targetKind,
        id: src.id,
        version: versionNo,
        title: src.title ?? null,
        taskId: normalizedTaskId,
        status: normalizedStatus,
      },
      navigation: {
        targetKind,
        projectId: context.projectId,
        entityId: src.id,
        versionNo,
        taskId: normalizedTaskId,
      },
      resolvedAt: new Date().toISOString(),
    };
  }

  private sourceNotAvailable(): NotFoundException {
    return new NotFoundException({
      code: 'SOURCE_NOT_AVAILABLE',
      message:
        'This knowledge source is no longer available or you do not have access to it.',
    });
  }

  private validateSearchBody(rawBody: unknown): NormalizedSearchInput {
    if (!isPlainRecord(rawBody)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Request body must be a JSON object.',
      });
    }

    // C03: G06 v1 MUST NOT expose temporal `asOf` in public request DTO.
    if (
      (rawBody.asOf !== undefined && rawBody.asOf !== null) ||
      (rawBody.as_of !== undefined && rawBody.as_of !== null)
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message:
          'Historical asOf search is not supported in Knowledge Search v1.',
      });
    }

    const rawQuery = rawBody.query;
    const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
    if (!query || query.length > KNOWLEDGE_SEARCH_MAX_QUERY_LENGTH) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: `query must be between 1 and ${KNOWLEDGE_SEARCH_MAX_QUERY_LENGTH} characters.`,
      });
    }

    let sourceTypes: KnowledgeSearchSourceType[] = [];
    let taskId: string | null = null;
    let versionNo: number | null = null;

    if (rawBody.filters !== undefined && rawBody.filters !== null) {
      if (!isPlainRecord(rawBody.filters)) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: 'filters must be an object.',
        });
      }
      const filters = rawBody.filters;
      if (
        (filters.asOf !== undefined && filters.asOf !== null) ||
        (filters.as_of !== undefined && filters.as_of !== null)
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message:
            'Historical asOf search is not supported in Knowledge Search v1.',
        });
      }

      if (filters.sourceTypes !== undefined && filters.sourceTypes !== null) {
        if (!Array.isArray(filters.sourceTypes)) {
          throw new BadRequestException({
            code: 'VALIDATION_FAILED',
            message: 'filters.sourceTypes must be an array.',
          });
        }
        const deduped = new Set<KnowledgeSearchSourceType>();
        for (const entry of filters.sourceTypes) {
          if (typeof entry !== 'string' || !isAllowedSourceType(entry.trim())) {
            throw new BadRequestException({
              code: 'VALIDATION_FAILED',
              message:
                'filters.sourceTypes may only contain PROJECT_DOCUMENT, WORK_REPORT, or SAG_DOCUMENT.',
            });
          }
          deduped.add(entry.trim() as KnowledgeSearchSourceType);
        }
        sourceTypes = [...deduped];
      }

      if (
        filters.taskId !== undefined &&
        filters.taskId !== null &&
        filters.taskId !== ''
      ) {
        if (
          typeof filters.taskId !== 'string' ||
          !OBJECT_ID_PATTERN.test(filters.taskId.trim())
        ) {
          throw new BadRequestException({
            code: 'VALIDATION_FAILED',
            message: 'filters.taskId must be a valid 24-character identifier.',
          });
        }
        taskId = filters.taskId.trim().toLowerCase();
      }

      if (
        filters.versionNo !== undefined &&
        filters.versionNo !== null &&
        filters.versionNo !== ''
      ) {
        if (
          typeof filters.versionNo !== 'number' ||
          !Number.isSafeInteger(filters.versionNo) ||
          filters.versionNo < 1 ||
          filters.versionNo > KNOWLEDGE_SEARCH_MAX_VERSION_NO
        ) {
          throw new BadRequestException({
            code: 'VALIDATION_FAILED',
            message: `filters.versionNo must be an integer between 1 and ${KNOWLEDGE_SEARCH_MAX_VERSION_NO}.`,
          });
        }
        versionNo = filters.versionNo;
      }
    }

    let page = KNOWLEDGE_SEARCH_DEFAULT_PAGE;
    if (rawBody.page !== undefined && rawBody.page !== null) {
      if (
        typeof rawBody.page !== 'number' ||
        !Number.isSafeInteger(rawBody.page) ||
        rawBody.page < 1 ||
        rawBody.page > KNOWLEDGE_SEARCH_MAX_RESULTS
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: `page must be an integer between 1 and ${KNOWLEDGE_SEARCH_MAX_RESULTS}.`,
        });
      }
      page = rawBody.page;
    }

    let pageSize = KNOWLEDGE_SEARCH_DEFAULT_PAGE_SIZE;
    if (rawBody.pageSize !== undefined && rawBody.pageSize !== null) {
      if (
        typeof rawBody.pageSize !== 'number' ||
        !Number.isSafeInteger(rawBody.pageSize) ||
        rawBody.pageSize < 1 ||
        rawBody.pageSize > KNOWLEDGE_SEARCH_MAX_PAGE_SIZE
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: `pageSize must be an integer between 1 and ${KNOWLEDGE_SEARCH_MAX_PAGE_SIZE}.`,
        });
      }
      pageSize = rawBody.pageSize;
    }

    return {
      query,
      sourceTypes,
      taskId,
      versionNo,
      page,
      pageSize,
    };
  }

  private validateResolveSourceBody(
    rawBody: unknown,
  ): NormalizedResolveSourceInput {
    if (!isPlainRecord(rawBody)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Request body must be a JSON object.',
      });
    }
    const rawDocId = rawBody.sagDocumentId;
    if (
      typeof rawDocId !== 'string' ||
      rawDocId !== rawDocId.trim() ||
      !SAFE_SAG_ID_PATTERN.test(rawDocId)
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'sagDocumentId is invalid.',
      });
    }

    let documentVersionId: string | null = null;
    if (
      rawBody.documentVersionId !== undefined &&
      rawBody.documentVersionId !== null &&
      rawBody.documentVersionId !== ''
    ) {
      if (
        typeof rawBody.documentVersionId !== 'string' ||
        rawBody.documentVersionId !== rawBody.documentVersionId.trim() ||
        !SAFE_SAG_ID_PATTERN.test(rawBody.documentVersionId)
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: 'documentVersionId is invalid.',
        });
      }
      documentVersionId = rawBody.documentVersionId;
    }

    let versionNo: number | null = null;
    if (rawBody.versionNo !== undefined && rawBody.versionNo !== null) {
      if (
        typeof rawBody.versionNo !== 'number' ||
        !Number.isSafeInteger(rawBody.versionNo) ||
        rawBody.versionNo < 1 ||
        rawBody.versionNo > KNOWLEDGE_SEARCH_MAX_VERSION_NO
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: `versionNo must be an integer between 1 and ${KNOWLEDGE_SEARCH_MAX_VERSION_NO}.`,
        });
      }
      versionNo = rawBody.versionNo;
    }

    return {
      sagDocumentId: rawDocId,
      documentVersionId,
      versionNo,
    };
  }

  /**
   * Resolves authorized APPROVED Work Reports linked to `taskId` via existing G07 filter
   * (`provenance.aiVerification.verifiedTaskIds` + viewer `baseVisibilityFilter`).
   *
   * Security (#159): Never reveals whether a foreign-project `taskId` exists — simply returns
   * an empty set when no authorized reports match.
   */
  private async loadAuthorizedTaskLinkedReportIds(
    headers: AiChatRequestHeaders,
    context: AiResolvedContext,
    taskId: string,
  ): Promise<Set<string>> {
    const ids = new Set<string>();
    if (
      !this.workNotes ||
      typeof this.workNotes.listWorkReports !== 'function'
    ) {
      return ids;
    }
    const captureHeaders = toCaptureHeaders(headers);
    const scopes: Array<'MEMBER' | 'LEADER'> = context.principal.isLeader
      ? ['MEMBER', 'LEADER']
      : ['MEMBER'];

    const pages = await Promise.all(
      scopes.map((scope) =>
        this.workNotes!.listWorkReports(
          captureHeaders,
          context.projectId,
          1,
          100,
          'APPROVED',
          scope,
          { taskId },
        ).catch((error) => {
          // Propagate real authz / service failures fail-closed; swallow only scope-specific 403 on LEADER.
          if (
            scope === 'LEADER' &&
            error instanceof HttpException &&
            error.getStatus() === 403
          ) {
            return { data: [] };
          }
          throw error;
        }),
      ),
    );
    for (const page of pages) {
      for (const report of page.data ?? []) {
        if (typeof report.id === 'string' && report.id.trim()) {
          ids.add(report.id.trim().toLowerCase());
        }
      }
    }
    return ids;
  }

  private applyStrictMetadataFilters(
    items: readonly AiEvidenceItem[],
    input: NormalizedSearchInput,
    linkedWorkReportIds: ReadonlySet<string>,
  ): AiEvidenceItem[] {
    const allowedTypeSet =
      input.sourceTypes.length > 0 ? new Set(input.sourceTypes) : null;

    return items.filter((item) => {
      // Defensive guard: never allow Tier-4 WORK_NOTE through official knowledge search.
      if (item.sourceType === 'WORK_NOTE') {
        return false;
      }
      if (allowedTypeSet && !allowedTypeSet.has(item.sourceType)) {
        return false;
      }
      if (input.versionNo !== null) {
        const effectiveVersion =
          item.continuumSource?.version ?? item.versionNo;
        if (effectiveVersion !== input.versionNo) {
          return false;
        }
      }
      if (input.taskId !== null) {
        const directTaskMatch =
          item.continuumSource?.taskId?.toLowerCase() === input.taskId;
        const linkedReportMatch =
          item.continuumSource?.kind === 'WORK_REPORT' &&
          linkedWorkReportIds.has(item.continuumSource.id.toLowerCase());
        if (!directTaskMatch && !linkedReportMatch) {
          return false;
        }
      }
      return true;
    });
  }

  private mapEvidenceToSearchItem(
    item: AiEvidenceItem,
    rank: number,
    projectId: string,
    filteredTaskId: string | null,
    linkedWorkReportIds: ReadonlySet<string>,
  ): KnowledgeSearchItemDto {
    const sourceType: KnowledgeSearchSourceType =
      item.sourceType === 'WORK_NOTE' ? 'SAG_DOCUMENT' : item.sourceType;
    const versionNo = item.continuumSource?.version ?? item.versionNo;
    const title =
      item.continuumSource?.title?.trim() ||
      item.documentName?.trim() ||
      item.heading?.trim() ||
      item.sagDocumentId;
    const linkedReportTaskMatch =
      filteredTaskId !== null &&
      item.continuumSource?.kind === 'WORK_REPORT' &&
      linkedWorkReportIds.has(item.continuumSource.id.toLowerCase());
    const relatedTaskId =
      item.continuumSource?.taskId ??
      (linkedReportTaskMatch ? filteredTaskId : null);
    const canOpenSource =
      item.continuumSource !== null &&
      (item.continuumSource.kind === 'PROJECT_DOCUMENT' ||
        item.continuumSource.kind === 'WORK_REPORT');
    const hasSectionLocator = Boolean(
      item.sectionPath || item.heading || item.pageFrom !== null,
    );

    return {
      rank,
      provenance: 'VERIFIED_KNOWLEDGE',
      sourceType,
      title,
      sagSourceId: item.sagSourceId,
      sagDocumentId: item.sagDocumentId,
      documentVersionId: item.documentVersionId,
      versionNo,
      heading: item.heading,
      sectionPath: item.sectionPath,
      pageFrom: item.pageFrom,
      pageTo: item.pageTo,
      chunkId: item.chunkId,
      searchUnitId: item.searchUnitId,
      snippet: item.snippet,
      continuumSource: item.continuumSource,
      relatedTaskId,
      taskLinked: item.taskLinked || linkedReportTaskMatch,
      navigation: {
        canOpenSource,
        canOpenSection: canOpenSource && hasSectionLocator,
        canOpenTask: Boolean(relatedTaskId),
        canOpenInAiChat: canOpenSource,
        aiChatContextRef: {
          projectId,
          sourceRef: item.sagDocumentId,
          documentVersionId: item.documentVersionId,
          sourceType,
          versionNo,
        },
      },
    };
  }
}
