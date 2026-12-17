import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import type { AiChatRequestHeaders } from '../../../integrations/ai-engine/ai-chat.types';
import {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiObservabilityService,
  classifyForbiddenAiAction,
  contextIdentity,
  toSafeReasonCode,
  type AiLimitationCode,
  type AiOperationalRef,
  type AiResolvedContext,
  type AiSuggestedAction,
} from '../../../integrations/ai-engine/shared-ai';
import {
  HandoverCaptureSourceService,
  type EvaluatedHandoverSource,
  type HandoverSourceViewer,
} from '../../capture/application/handover-capture-source.service';
import { HandoverIamScopeService } from '../../iam/application/projects/handover-iam-scope.service';
import { HandoverLifecycleSourceService } from '../../lifecycle/application/handover-lifecycle-source.service';
import {
  parseSourceVersionNumber,
  sourceRefKey,
} from '../application/handover.domain';
import type {
  AvailableItemDto,
  FollowUpDto,
  HandoverDetailDto,
  HandoverRequestHeaders,
  SourceRefDto,
} from '../application/handover.types';
import {
  HandoverWorkflowService,
  type HttpPayloadWithHeaders,
} from '../application/handover-workflow.service';
import {
  buildClarificationSuggestions,
  buildDataMinimizedReadingSteps,
  buildKnownBlockers,
  computeCopilotEvidenceFingerprint,
  COPILOT_POLICY_VERSION,
  evaluatePlanStaleness,
  isForbiddenHandoverCopilotAction,
  isOfficialCopilotSourceKind,
  isSourceRevokedOrInaccessible,
  resolveCopilotActorRole,
} from './handover-copilot.policy';
import {
  HandoverCopilotRepository,
  type RevisionMetadataReadOnly,
} from './handover-copilot.repository';
import {
  HANDOVER_COPILOT_GAP_READER,
  type CopilotKnowledgeGapFindingView,
  type CopilotReadingState,
  type CopilotStaleReason,
  type EvaluatedOfficialSourceCandidate,
  type HandoverCopilotActorRole,
  type HandoverCopilotAskResponseDto,
  type HandoverCopilotClarificationSubmissionDto,
  type HandoverCopilotGapReader,
  type HandoverCopilotGapsViewDto,
  type HandoverCopilotPlanDto,
  type HandoverCopilotPlanResponseDto,
  type HandoverCopilotReadingPlanItemDto,
  type HandoverCopilotReadingProgressResponseDto,
  type HandoverCopilotWorkspaceDto,
  type OfficialCopilotSourceKind,
  type StoredCopilotPlanDoc,
} from './handover-copilot.types';
import {
  assertHexObjectId,
  validateCopilotAskRequest,
  validateGenerateCopilotPlanRequest,
  validateOptionalIdempotencyKey,
  validateReviewCopilotPlanRequest,
  validateSubmitClarificationRequest,
  validateUpdateReadingProgressRequest,
} from './handover-copilot.validation';

interface ResolvedCopilotSession {
  aiContext: AiResolvedContext;
  copilotRole: HandoverCopilotActorRole;
  detail: HandoverDetailDto;
  handoverEtag: string;
  revisionMeta: RevisionMetadataReadOnly | null;
  availableItems: AvailableItemDto[];
  viewer: HandoverSourceViewer;
}

function emptyGapsView(
  projectId: string,
  handoverId: string,
  featureEnabled = false,
): HandoverCopilotGapsViewDto {
  return {
    projectId,
    handoverId,
    evaluatedAt: null,
    evaluationStatus: 'UNAVAILABLE',
    featureEnabled,
    findings: [],
    counts: {
      total: 0,
      confirmedViolation: 0,
      potentialImprovement: 0,
      insufficientInformation: 0,
      evaluationUnavailable: 0,
      bySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 },
    },
    advisoryOnly: true,
  };
}

function asSafeString(raw: unknown, fallback: string): string {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  return fallback;
}

function normalizeGapFinding(
  raw: Record<string, unknown>,
): CopilotKnowledgeGapFindingView | null {
  const findingId =
    typeof raw.findingId === 'string'
      ? raw.findingId
      : typeof raw.id === 'string'
        ? raw.id
        : null;
  const ruleId = typeof raw.ruleId === 'string' ? raw.ruleId : null;
  const entityId = typeof raw.entityId === 'string' ? raw.entityId : null;
  if (!findingId || !ruleId || !entityId) return null;

  const severityRaw = asSafeString(raw.severity, 'MEDIUM').toUpperCase();
  const severity: CopilotKnowledgeGapFindingView['severity'] =
    severityRaw === 'CRITICAL' ||
    severityRaw === 'HIGH' ||
    severityRaw === 'MEDIUM' ||
    severityRaw === 'LOW'
      ? severityRaw
      : 'MEDIUM';

  const statusRaw = asSafeString(
    raw.statusClass,
    'POTENTIAL_IMPROVEMENT',
  ).toUpperCase();
  const statusClass: CopilotKnowledgeGapFindingView['statusClass'] =
    statusRaw === 'CONFIRMED_VIOLATION' ||
    statusRaw === 'POTENTIAL_IMPROVEMENT' ||
    statusRaw === 'INSUFFICIENT_INFORMATION' ||
    statusRaw === 'EVALUATION_UNAVAILABLE'
      ? statusRaw
      : 'POTENTIAL_IMPROVEMENT';

  const triggeringFacts = Array.isArray(raw.triggeringFacts)
    ? raw.triggeringFacts
        .filter((f): f is Record<string, unknown> =>
          Boolean(f && typeof f === 'object'),
        )
        .map((f) => ({
          code: asSafeString(f.code, 'FACT'),
          ...(typeof f.label === 'string' ? { label: f.label } : {}),
          ...(f.value !== undefined
            ? {
                value:
                  typeof f.value === 'string' ||
                  typeof f.value === 'number' ||
                  typeof f.value === 'boolean' ||
                  f.value === null
                    ? f.value
                    : asSafeString(f.value, ''),
              }
            : {}),
        }))
    : [];

  const evidenceRefs = Array.isArray(raw.evidenceRefs)
    ? raw.evidenceRefs
        .filter((r): r is Record<string, unknown> =>
          Boolean(r && typeof r === 'object'),
        )
        .map((r) => ({
          kind: asSafeString(r.kind, ''),
          id: asSafeString(r.id, ''),
          version:
            typeof r.version === 'string' || typeof r.version === 'number'
              ? String(r.version)
              : null,
        }))
        .filter((r) => r.kind.length > 0 && r.id.length > 0)
    : [];

  return {
    findingId,
    findingKey: typeof raw.findingKey === 'string' ? raw.findingKey : findingId,
    ruleId,
    ruleVersion:
      typeof raw.ruleVersion === 'string' ? raw.ruleVersion : '1.0.0',
    category: typeof raw.category === 'string' ? raw.category : ruleId,
    severity,
    statusClass,
    lifecycleState:
      typeof raw.lifecycleState === 'string' ? raw.lifecycleState : 'ACTIVE',
    entityType:
      typeof raw.entityType === 'string' ? raw.entityType : 'HANDOVER',
    entityId,
    entityLabel: typeof raw.entityLabel === 'string' ? raw.entityLabel : null,
    explanation:
      typeof raw.explanation === 'string'
        ? raw.explanation
        : `Knowledge gap ${ruleId}`,
    recommendedAction:
      typeof raw.recommendedAction === 'string' ? raw.recommendedAction : null,
    triggeringFacts,
    evidenceRefs,
    detectedAt: typeof raw.detectedAt === 'string' ? raw.detectedAt : null,
  };
}

function deriveAvailabilityStatus(
  ev: EvaluatedHandoverSource,
): HandoverCopilotReadingPlanItemDto['availability'] {
  const indexState =
    ev.knowledgeIndexState ?? ev.knowledgeAvailability?.indexState ?? null;
  let status: HandoverCopilotReadingPlanItemDto['availability']['status'] =
    ev.isCurrent ? 'AVAILABLE_CURRENT' : 'AVAILABLE_OUTDATED';
  if (indexState === 'FAILED') {
    status = 'INDEX_FAILED';
  } else if (
    indexState === 'QUEUED' ||
    indexState === 'INDEXING' ||
    indexState === 'PAUSED'
  ) {
    status = 'PENDING_INDEX';
  }
  return {
    status,
    knowledgeIndexState: indexState,
    isCurrent: ev.isCurrent,
  };
}

@Injectable()
export class HandoverCopilotService {
  constructor(
    private readonly featureFlags: AiFeatureFlagsService,
    private readonly contextResolver: AiContextResolver,
    private readonly evidenceService: AiEvidenceService,
    private readonly observability: AiObservabilityService,
    private readonly workflowService: HandoverWorkflowService,
    private readonly copilotRepository: HandoverCopilotRepository,
    private readonly iamScope: HandoverIamScopeService,
    private readonly captureSourceService: HandoverCaptureSourceService,
    private readonly lifecycleSourceService: HandoverLifecycleSourceService,
    @Optional()
    @Inject(HANDOVER_COPILOT_GAP_READER)
    private readonly gapReader?: HandoverCopilotGapReader,
  ) {}

  private toHandoverHeaders(
    aiHeaders: AiChatRequestHeaders,
    extra?: { idempotencyKey?: string; ifMatch?: string },
  ): HandoverRequestHeaders {
    return {
      authorization: aiHeaders.authorization,
      cookie: aiHeaders.cookie,
      csrfToken: aiHeaders.csrfToken,
      organizationId: aiHeaders.organizationId,
      requestId: aiHeaders.requestId,
      ...(extra?.idempotencyKey
        ? { idempotencyKey: extra.idempotencyKey }
        : {}),
      ...(extra?.ifMatch ? { ifMatch: extra.ifMatch } : {}),
    };
  }

  /**
   * Fail-closed live per-viewer evaluation of official source refs (C06, #176).
   * Any Capture/Lifecycle authorization error fails closed with
   * `503 KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE`.
   */
  private async evaluateOfficialSourcesFailClosed(
    viewer: HandoverSourceViewer,
    refs: readonly SourceRefDto[],
  ): Promise<Map<string, EvaluatedHandoverSource>> {
    const uniqueRefs = new Map<string, SourceRefDto>();
    for (const ref of refs) {
      if (!isOfficialCopilotSourceKind(ref.kind)) continue;
      uniqueRefs.set(sourceRefKey(ref), ref);
    }
    const result = new Map<string, EvaluatedHandoverSource>();
    if (uniqueRefs.size === 0) return result;

    const captureEntries: Array<{
      key: string;
      ref: {
        kind: 'PROJECT_DOCUMENT' | 'WORK_REPORT';
        id: string;
        version: number;
      };
    }> = [];
    const lifecycleEntries: Array<{
      key: string;
      ref: { kind: 'KNOWLEDGE_OBJECT'; id: string; version: number };
    }> = [];

    for (const [key, ref] of uniqueRefs.entries()) {
      const verNum = parseSourceVersionNumber(ref.version);
      if (verNum === null) {
        result.set(key, {
          kind: ref.kind,
          id: ref.id.toLowerCase(),
          version: 0,
          exists: false,
          eligible: false,
          readable: false,
          isCurrent: false,
          currentVersion: null,
          title: '',
          excerpts: [],
        });
        continue;
      }
      if (ref.kind === 'KNOWLEDGE_OBJECT') {
        lifecycleEntries.push({
          key,
          ref: {
            kind: 'KNOWLEDGE_OBJECT',
            id: ref.id.toLowerCase(),
            version: verNum,
          },
        });
      } else if (
        ref.kind === 'PROJECT_DOCUMENT' ||
        ref.kind === 'WORK_REPORT'
      ) {
        captureEntries.push({
          key,
          ref: { kind: ref.kind, id: ref.id.toLowerCase(), version: verNum },
        });
      }
    }

    try {
      await Promise.all([
        (async () => {
          if (captureEntries.length === 0) return;
          const capSvc = this
            .captureSourceService as HandoverCaptureSourceService & {
            evaluateSourcesBatch?: (
              v: HandoverSourceViewer,
              rs: ReadonlyArray<{
                kind: 'PROJECT_DOCUMENT' | 'WORK_REPORT';
                id: string;
                version: number;
              }>,
            ) => Promise<EvaluatedHandoverSource[]>;
          };
          const evaluated =
            typeof capSvc.evaluateSourcesBatch === 'function'
              ? await capSvc.evaluateSourcesBatch(
                  viewer,
                  captureEntries.map((e) => e.ref),
                )
              : await Promise.all(
                  captureEntries.map((e) =>
                    this.captureSourceService.evaluateSource(viewer, e.ref),
                  ),
                );
          for (let i = 0; i < captureEntries.length; i += 1) {
            const ev = evaluated[i];
            if (ev) {
              result.set(
                captureEntries[i].key,
                isSourceRevokedOrInaccessible(ev)
                  ? {
                      ...ev,
                      eligible: false,
                      readable: false,
                      title: '',
                      excerpts: [],
                    }
                  : ev,
              );
            }
          }
        })(),
        (async () => {
          if (lifecycleEntries.length === 0) return;
          const lifeSvc = this
            .lifecycleSourceService as HandoverLifecycleSourceService & {
            evaluateSourcesBatch?: (
              v: HandoverSourceViewer,
              rs: ReadonlyArray<{
                kind: 'KNOWLEDGE_OBJECT';
                id: string;
                version: number;
              }>,
            ) => Promise<EvaluatedHandoverSource[]>;
          };
          const evaluated =
            typeof lifeSvc.evaluateSourcesBatch === 'function'
              ? await lifeSvc.evaluateSourcesBatch(
                  viewer,
                  lifecycleEntries.map((e) => e.ref),
                )
              : await Promise.all(
                  lifecycleEntries.map((e) =>
                    this.lifecycleSourceService.evaluateSource(viewer, e.ref),
                  ),
                );
          for (let i = 0; i < lifecycleEntries.length; i += 1) {
            const ev = evaluated[i];
            if (ev) {
              result.set(
                lifecycleEntries[i].key,
                isSourceRevokedOrInaccessible(ev)
                  ? {
                      ...ev,
                      eligible: false,
                      readable: false,
                      title: '',
                      excerpts: [],
                    }
                  : ev,
              );
            }
          }
        })(),
      ]);
    } catch {
      throw new ServiceUnavailableException({
        code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
        message: 'Live source authorization is currently unavailable.',
        details: {},
      });
    }

    return result;
  }

  /**
   * Resolves & authorizes the current user's Handover Copilot context strictly
   * on the server (ACTIVE org + ACTIVE project membership + Handover participant
   * role). Denies Platform Operator, non-member Manager (OD-G10-03), unrelated
   * member C, outsider X, and replaced successor B_old with 404.
   */
  private async resolveSession(
    projectId: string,
    handoverId: string,
    aiHeaders: AiChatRequestHeaders,
  ): Promise<ResolvedCopilotSession> {
    this.featureFlags.assertEnabled('HANDOVER_COPILOT');
    const cleanHandoverId = assertHexObjectId(handoverId, 'handoverId');

    const baseCtx = await this.contextResolver.resolve(aiHeaders, {
      feature: 'HANDOVER_COPILOT',
      projectId,
      contextType: 'HANDOVER',
      contextId: cleanHandoverId,
    });

    const handoverPayload = await this.workflowService.getHandover(
      baseCtx.projectId,
      cleanHandoverId,
      this.toHandoverHeaders(aiHeaders),
    );
    const detail = handoverPayload.body;
    const handover = detail.handover;

    const copilotRole = resolveCopilotActorRole({
      actorUserId: baseCtx.principal.userId,
      isProjectMember: baseCtx.principal.isProjectMember,
      isProjectLeader: baseCtx.principal.isLeader,
      handover,
    });
    if (!copilotRole) {
      throw new NotFoundException({
        code: 'HANDOVER_NOT_FOUND',
        message: 'Handover not found.',
        details: {},
      });
    }

    const aiContext = this.contextResolver.withObjectContext(baseCtx, {
      contextRevision: handover.publishedRevisionId,
      assignmentVersion: handover.assignmentVersion,
    });

    const revisionMeta = handover.publishedRevisionId
      ? await this.copilotRepository.findRevisionReadOnly({
          organizationId: baseCtx.organizationId,
          projectId: baseCtx.projectId,
          handoverId: handover.id,
          revisionId: handover.publishedRevisionId,
        })
      : null;

    const availableItems: AvailableItemDto[] = (
      detail.publishedRevision?.items ?? []
    ).filter((item): item is AvailableItemDto => item.access === 'AVAILABLE');

    const viewer: HandoverSourceViewer = {
      organizationId: baseCtx.organizationId,
      projectId: baseCtx.projectId,
      userId: baseCtx.principal.userId,
      isProjectMember: true,
      isProjectLeader: baseCtx.principal.isLeader,
    };

    return {
      aiContext,
      copilotRole,
      detail,
      handoverEtag:
        handoverPayload.etag ?? `"handover:${handover.id}:${handover.version}"`,
      revisionMeta,
      availableItems,
      viewer,
    };
  }

  private async loadG09FindingsSafe(
    aiHeaders: AiChatRequestHeaders,
    projectId: string,
    handoverId: string,
  ): Promise<HandoverCopilotGapsViewDto> {
    if (!this.gapReader) {
      return emptyGapsView(projectId, handoverId, false);
    }
    try {
      const snapshot = await this.gapReader.getFindingsForHandover(
        aiHeaders,
        projectId,
        handoverId,
      );
      const findings: CopilotKnowledgeGapFindingView[] = [];
      for (const raw of snapshot.findings ?? []) {
        const normalized = normalizeGapFinding(raw);
        if (normalized) findings.push(normalized);
      }
      return {
        projectId: snapshot.projectId,
        handoverId: snapshot.handoverId,
        evaluatedAt: snapshot.evaluatedAt,
        evaluationStatus: snapshot.evaluationStatus,
        featureEnabled: snapshot.featureEnabled,
        findings,
        counts: snapshot.counts,
        advisoryOnly: true,
      };
    } catch {
      return emptyGapsView(projectId, handoverId, true);
    }
  }

  private async loadAuthorizedFollowUpsSafe(
    session: ResolvedCopilotSession,
    aiHeaders: AiChatRequestHeaders,
  ): Promise<FollowUpDto[]> {
    if (!session.detail.capabilities.includes('FOLLOW_UP')) {
      return [];
    }
    try {
      const res = await this.workflowService.listHandoverFollowUps(
        session.aiContext.projectId,
        session.detail.handover.id,
        { limit: 50 },
        this.toHandoverHeaders(aiHeaders),
      );
      return res.body.data ?? [];
    } catch {
      return [];
    }
  }

  private async resolveDisplayNamesSafe(
    userIds: readonly (string | null | undefined)[],
  ): Promise<Map<string, string>> {
    const clean = Array.from(
      new Set(
        userIds
          .filter(
            (id): id is string =>
              typeof id === 'string' && id.trim().length > 0,
          )
          .map((id) => id.trim().toLowerCase()),
      ),
    );
    if (
      clean.length === 0 ||
      typeof this.iamScope.resolveUserDisplayNames !== 'function'
    ) {
      return new Map();
    }
    try {
      return await this.iamScope.resolveUserDisplayNames(clean);
    } catch {
      return new Map();
    }
  }

  private buildAuthorizedTasksList(
    detail: HandoverDetailDto,
  ): HandoverCopilotWorkspaceDto['overview']['tasks'] {
    const byId = new Map<
      string,
      HandoverCopilotWorkspaceDto['overview']['tasks'][number]
    >();

    for (const pt of detail.participantView?.tasks ?? []) {
      byId.set(pt.id.toLowerCase(), {
        provenance: 'OPERATIONAL_FACT',
        taskId: pt.id,
        key: pt.key,
        title: pt.title,
        liveStatus: pt.status,
        priority: pt.priority ?? null,
        dueDate: pt.dueDate ?? null,
        liveAssigneeScope:
          pt.disposition === 'TRANSFERRED' ||
          pt.disposition === 'ALREADY_ASSIGNED'
            ? 'SUCCESSOR'
            : 'DEPARTING',
        transferState:
          pt.disposition === 'TRANSFERRED'
            ? 'COMMITTED'
            : pt.disposition === 'ALREADY_ASSIGNED'
              ? 'ALREADY_ASSIGNED'
              : 'PENDING',
        safeConflictCode: null,
        hasNote: Boolean(pt.hasNote || (pt.noteCount ?? 0) > 0),
        noteCount: pt.noteCount ?? (pt.hasNote ? 1 : 0),
        navigationHrefKind: 'OPEN_TASK',
      });
    }

    for (const wt of detail.postAcceptanceWorkspace?.taskItems ?? []) {
      const keyLower = wt.taskId.toLowerCase();
      const existing = byId.get(keyLower);
      byId.set(keyLower, {
        provenance: 'OPERATIONAL_FACT',
        taskId: wt.taskId,
        key: wt.key,
        title: wt.title,
        liveStatus: wt.liveStatus ?? existing?.liveStatus ?? 'UNKNOWN',
        priority: existing?.priority ?? null,
        dueDate: existing?.dueDate ?? null,
        liveAssigneeScope: wt.liveAssigneeScope,
        transferState: wt.transferState,
        safeConflictCode: wt.safeConflictCode ?? null,
        hasNote: wt.noteCount > 0 || Boolean(existing?.hasNote),
        noteCount: Math.max(wt.noteCount, existing?.noteCount ?? 0),
        navigationHrefKind: 'OPEN_TASK',
      });
    }

    return [...byId.values()];
  }

  /**
   * Projects a data-minimized StoredCopilotPlanDoc into a viewer-authorized
   * HandoverCopilotPlanDto (C06 & #178 item 1):
   * - Re-authorizes EVERY reading step & evidenceDep live under the viewer's ACL.
   * - Filters BOTH `items` AND `evidenceDeps` to only currently authorized sources
   *   (no hidden source IDs leaked in `evidenceDeps` when withheld!).
   * - Attaches personal reading progress ONLY for the current Successor B.
   */
  private async projectPlanForViewer(input: {
    session: ResolvedCopilotSession;
    plan: StoredCopilotPlanDoc;
    liveSourceMap: ReadonlyMap<string, EvaluatedHandoverSource>;
    tasksById: ReadonlyMap<
      string,
      HandoverCopilotWorkspaceDto['overview']['tasks'][number]
    >;
    displayNames: ReadonlyMap<string, string>;
    degraded?: boolean;
    extraLimitations?: readonly AiLimitationCode[];
  }): Promise<HandoverCopilotPlanDto> {
    const { session, plan, liveSourceMap, tasksById, displayNames } = input;
    const staleness = evaluatePlanStaleness({
      plan,
      liveHandover: session.detail.handover,
      liveSourceMap,
    });

    const itemById = new Map(
      session.availableItems.map((it) => [it.itemId.toLowerCase(), it]),
    );

    const progressMap = new Map<
      string,
      { state: CopilotReadingState; updatedAt: string }
    >();
    if (
      session.copilotRole === 'SUCCESSOR' &&
      !staleness.reasons.includes('ASSIGNMENT_CHANGED') &&
      !staleness.reasons.includes('REVISION_CHANGED')
    ) {
      const progressRows =
        await this.copilotRepository.listReadingProgressForUserEpoch({
          organizationId: session.aiContext.organizationId,
          projectId: session.aiContext.projectId,
          handoverId: session.detail.handover.id,
          revisionId: plan.revisionId.toHexString(),
          assignmentVersion: plan.assignmentVersion,
          userId: session.aiContext.principal.userId,
        });
      for (const row of progressRows) {
        progressMap.set(row.stepId.toLowerCase(), {
          state: row.state,
          updatedAt: row.updatedAt.toISOString(),
        });
      }
    }

    const authorizedItems: HandoverCopilotReadingPlanItemDto[] = [];
    const authorizedEvidenceDeps: HandoverCopilotPlanDto['evidenceDeps'][number][] =
      [];

    let orderCounter = 0;
    for (const step of plan.readingSteps) {
      if (!isOfficialCopilotSourceKind(step.sourceKind)) continue;
      const key = sourceRefKey({
        kind: step.sourceKind,
        id: step.sourceId,
        version: step.sourceVersion,
      });
      const ev = liveSourceMap.get(key);
      if (isSourceRevokedOrInaccessible(ev) || !ev || !ev.title) {
        // Strict fail-closed withholding (C06 / T-G10-05)
        continue;
      }

      orderCounter += 1;
      const relatedItem = step.relatedItemId
        ? (itemById.get(step.relatedItemId.toLowerCase()) ?? null)
        : null;
      const relatedTasks = step.relatedTaskIds
        .map((tid) => tasksById.get(tid.toLowerCase()))
        .filter((t): t is NonNullable<typeof t> => Boolean(t))
        .map((t) => ({
          taskId: t.taskId,
          key: t.key,
          title: t.title,
          status: t.liveStatus,
          priority: t.priority,
        }));
      const progress =
        session.copilotRole === 'SUCCESSOR'
          ? (progressMap.get(step.stepId.toLowerCase()) ?? null)
          : null;

      authorizedEvidenceDeps.push({
        kind: step.sourceKind,
        id: step.sourceId,
        version: step.sourceVersion,
        documentVersionId: step.documentVersionId ?? null,
      });

      authorizedItems.push({
        stepId: step.stepId,
        order: orderCounter,
        category: step.category,
        priority: step.priority,
        source: {
          kind: step.sourceKind,
          id: step.sourceId,
          version: step.sourceVersion,
          documentVersionId: step.documentVersionId ?? null,
          title: ev.title,
          isCurrent: ev.isCurrent,
          currentVersion: ev.currentVersion,
        },
        reasonCode: step.reasonCode,
        relatedTasks,
        relatedItemId: relatedItem?.itemId ?? null,
        relatedItemTitle: relatedItem?.title ?? null,
        navigationRef: {
          kind: 'OPEN_SOURCE',
          sourceKind: step.sourceKind,
          sourceId: step.sourceId,
          version: step.sourceVersion,
          projectId: session.aiContext.projectId,
          handoverId: session.detail.handover.id,
        },
        availability: deriveAvailabilityStatus(ev),
        isPinnedInRevision: step.isPinnedInRevision,
        readingState:
          session.copilotRole === 'SUCCESSOR'
            ? (progress?.state ?? 'UNREAD')
            : null,
        readingUpdatedAt:
          session.copilotRole === 'SUCCESSOR'
            ? (progress?.updatedAt ?? null)
            : null,
      });
    }

    const limitations = new Set<AiLimitationCode>(input.extraLimitations ?? []);
    if (authorizedItems.length === 0) {
      limitations.add('NO_AUTHORIZED_EVIDENCE');
    }

    return {
      planId: plan._id.toHexString(),
      planVersion: plan.planVersion,
      handoverId: plan.handoverId.toHexString(),
      revisionId: plan.revisionId.toHexString(),
      revisionNumber: plan.revisionNumber,
      assignmentVersion: plan.assignmentVersion,
      successorUserId: plan.successorUserId,
      status: staleness.isStale ? 'STALE' : plan.status,
      isStale: staleness.isStale,
      staleReasons: staleness.reasons,
      generatedAt: plan.generatedAt.toISOString(),
      generatedByRole: plan.generatedByRole,
      configIdentity: { ...plan.configIdentity },
      evidenceDeps: authorizedEvidenceDeps,
      items: authorizedItems,
      review: {
        isMandatory: false,
        status: plan.review.status,
        reviewedByUserId: plan.review.reviewedByUserId,
        reviewedByName: plan.review.reviewedByUserId
          ? (displayNames.get(plan.review.reviewedByUserId.toLowerCase()) ??
            null)
          : null,
        reviewedAt: plan.review.reviewedAt
          ? plan.review.reviewedAt.toISOString()
          : null,
        reviewNote: plan.review.reviewNote,
        reviewedPlanVersion: plan.review.reviewedPlanVersion,
        history: (plan.reviewHistory ?? []).map((entry) => ({
          reviewId: entry.reviewId,
          outcome: entry.outcome,
          reviewerUserId: entry.reviewerUserId,
          reviewerName:
            displayNames.get(entry.reviewerUserId.toLowerCase()) ?? null,
          note: entry.note,
          planVersion: entry.planVersion,
          reviewedAt: entry.reviewedAt.toISOString(),
        })),
      },
      degraded: Boolean(input.degraded),
      limitations: [...limitations],
    };
  }

  /**
   * GET /copilot — Server-resolved Handover Copilot workspace snapshot (0 LLM calls).
   */
  async getWorkspace(
    projectId: string,
    handoverId: string,
    aiHeaders: AiChatRequestHeaders,
  ): Promise<HttpPayloadWithHeaders<HandoverCopilotWorkspaceDto>> {
    const stopTimer = this.observability.startTimer();
    const session = await this.resolveSession(projectId, handoverId, aiHeaders);
    const handover = session.detail.handover;
    const tasks = this.buildAuthorizedTasksList(session.detail);
    const tasksById = new Map(tasks.map((t) => [t.taskId.toLowerCase(), t]));

    const [gaps, existingFollowUps, activeOrLatestPlan] = await Promise.all([
      this.loadG09FindingsSafe(
        aiHeaders,
        session.aiContext.projectId,
        handover.id,
      ),
      this.loadAuthorizedFollowUpsSafe(session, aiHeaders),
      (async (): Promise<{
        activeCandidate: StoredCopilotPlanDoc | null;
        staleCandidate: StoredCopilotPlanDoc | null;
      }> => {
        if (session.copilotRole === 'SUCCESSOR') {
          if (!handover.publishedRevisionId) {
            return { activeCandidate: null, staleCandidate: null };
          }
          // Strict cross-successor isolation (T-G10-04 / #178 item 3):
          // Only query plans bound to THIS successorUserId & THIS assignmentVersion.
          const exactActive =
            await this.copilotRepository.findActivePlanForSuccessor({
              organizationId: session.aiContext.organizationId,
              projectId: session.aiContext.projectId,
              handoverId: handover.id,
              revisionId: handover.publishedRevisionId,
              assignmentVersion: handover.assignmentVersion,
              successorUserId: session.aiContext.principal.userId,
            });
          if (exactActive) {
            return { activeCandidate: exactActive, staleCandidate: null };
          }
          const sameSuccessorStale =
            await this.copilotRepository.findLatestPlanOwnedBySameSuccessor({
              organizationId: session.aiContext.organizationId,
              projectId: session.aiContext.projectId,
              handoverId: handover.id,
              successorUserId: session.aiContext.principal.userId,
              assignmentVersion: handover.assignmentVersion,
            });
          return {
            activeCandidate: null,
            staleCandidate: sameSuccessorStale,
          };
        }

        // Coordinator D / Departing A view
        const latest = await this.copilotRepository.findLatestPlanForHandover({
          organizationId: session.aiContext.organizationId,
          projectId: session.aiContext.projectId,
          handoverId: handover.id,
        });
        if (!latest) return { activeCandidate: null, staleCandidate: null };
        const isCurrentBinding =
          Boolean(handover.publishedRevisionId) &&
          latest.revisionId.toHexString().toLowerCase() ===
            handover.publishedRevisionId!.toLowerCase() &&
          latest.assignmentVersion === handover.assignmentVersion &&
          (latest.successorUserId?.toLowerCase() ?? null) ===
            (handover.successorUserId?.toLowerCase() ?? null) &&
          latest.status === 'ACTIVE';

        return isCurrentBinding
          ? { activeCandidate: latest, staleCandidate: null }
          : { activeCandidate: null, staleCandidate: latest };
      })(),
    ]);

    // Collect all official source refs to evaluate live in ONE batch (C06 fail-closed)
    const refsToEvaluate: SourceRefDto[] = [];
    for (const ref of session.revisionMeta?.selectedSources ?? []) {
      if (isOfficialCopilotSourceKind(ref.kind)) refsToEvaluate.push(ref);
    }
    for (const item of session.availableItems) {
      for (const ref of item.sources) {
        if (isOfficialCopilotSourceKind(ref.kind)) refsToEvaluate.push(ref);
      }
    }
    if (activeOrLatestPlan.activeCandidate) {
      for (const step of activeOrLatestPlan.activeCandidate.readingSteps) {
        refsToEvaluate.push({
          kind: step.sourceKind,
          id: step.sourceId,
          version: step.sourceVersion,
        });
      }
      for (const dep of activeOrLatestPlan.activeCandidate.evidenceDeps) {
        refsToEvaluate.push({
          kind: dep.kind,
          id: dep.id,
          version: dep.version,
        });
      }
    }

    const liveSourceMap = await this.evaluateOfficialSourcesFailClosed(
      session.viewer,
      refsToEvaluate,
    );

    const participantUserIds: Array<string | null | undefined> = [
      handover.departingUserId,
      handover.successorUserId,
      handover.assignedLeaderId,
      ...existingFollowUps.map((f) => f.ownerUserId),
      activeOrLatestPlan.activeCandidate?.review.reviewedByUserId,
      ...(activeOrLatestPlan.activeCandidate?.reviewHistory ?? []).map(
        (h) => h.reviewerUserId,
      ),
    ];
    const displayNames = await this.resolveDisplayNamesSafe(participantUserIds);

    let activePlanDto: HandoverCopilotPlanDto | null = null;
    let stalenessReasons: CopilotStaleReason[] = [];
    let isPlanStale = false;
    let latestStalePlanMeta: HandoverCopilotWorkspaceDto['readingPlan']['staleness']['latestStalePlanMeta'] =
      null;

    if (activeOrLatestPlan.activeCandidate) {
      activePlanDto = await this.projectPlanForViewer({
        session,
        plan: activeOrLatestPlan.activeCandidate,
        liveSourceMap,
        tasksById,
        displayNames,
      });
      if (activePlanDto.isStale) {
        isPlanStale = true;
        stalenessReasons = [...activePlanDto.staleReasons];
      }
    } else if (activeOrLatestPlan.staleCandidate) {
      const staleCheck = evaluatePlanStaleness({
        plan: activeOrLatestPlan.staleCandidate,
        liveHandover: handover,
        liveSourceMap,
      });
      isPlanStale = true;
      stalenessReasons =
        staleCheck.reasons.length > 0
          ? staleCheck.reasons
          : ['REVISION_CHANGED'];
      // Double-check successor isolation: never expose a prior successor's plan meta to B_new
      const canExposeStaleMeta =
        session.copilotRole !== 'SUCCESSOR' ||
        ((activeOrLatestPlan.staleCandidate.successorUserId?.toLowerCase() ??
          null) === session.aiContext.principal.userId.toLowerCase() &&
          activeOrLatestPlan.staleCandidate.assignmentVersion ===
            handover.assignmentVersion);
      if (canExposeStaleMeta) {
        latestStalePlanMeta = {
          planId: activeOrLatestPlan.staleCandidate._id.toHexString(),
          revisionId:
            activeOrLatestPlan.staleCandidate.revisionId.toHexString(),
          revisionNumber: activeOrLatestPlan.staleCandidate.revisionNumber,
          assignmentVersion:
            activeOrLatestPlan.staleCandidate.assignmentVersion,
          generatedAt:
            activeOrLatestPlan.staleCandidate.generatedAt.toISOString(),
        };
      }
    }

    // Build authorized available official evidence list
    const pinnedKeys = new Set(
      (session.revisionMeta?.selectedSources ?? [])
        .filter((s) => isOfficialCopilotSourceKind(s.kind))
        .map((s) => sourceRefKey(s)),
    );
    const availableEvidence: Array<
      HandoverCopilotWorkspaceDto['overview']['availableEvidence'][number]
    > = [];
    for (const [key, ev] of liveSourceMap.entries()) {
      if (
        isSourceRevokedOrInaccessible(ev) ||
        !ev.title ||
        !isOfficialCopilotSourceKind(ev.kind)
      ) {
        continue;
      }
      availableEvidence.push({
        provenance: 'VERIFIED_KNOWLEDGE',
        kind: ev.kind,
        id: ev.id.toLowerCase(),
        version: String(ev.version),
        title: ev.title,
        isCurrent: ev.isCurrent,
        currentVersion: ev.currentVersion,
        knowledgeIndexState:
          ev.knowledgeIndexState ??
          ev.knowledgeAvailability?.indexState ??
          null,
        isPinnedInRevision: pinnedKeys.has(key),
      });
    }

    const itemTitleById = new Map(
      session.availableItems.map((it) => [it.itemId.toLowerCase(), it.title]),
    );
    const suggestedQuestions = buildClarificationSuggestions({
      handover,
      copilotRole: session.copilotRole,
      availableItems: session.availableItems,
      existingFollowUps,
      gapFindings: gaps.findings,
      tasks,
    });

    const knownBlockers = buildKnownBlockers({
      detail: session.detail,
      tasks,
      openFollowUps: existingFollowUps,
      gapFindings: gaps.findings,
    });

    const observedAt = session.aiContext.resolvedAt;
    const operationalRefs: AiOperationalRef[] = [
      {
        provenance: 'OPERATIONAL_FACT',
        entity: 'HANDOVER',
        entityId: handover.id,
        field: 'status',
        value: handover.status,
        observedAt,
      },
      {
        provenance: 'OPERATIONAL_FACT',
        entity: 'HANDOVER',
        entityId: handover.id,
        field: 'assignmentVersion',
        value: handover.assignmentVersion,
        observedAt,
      },
      {
        provenance: 'OPERATIONAL_FACT',
        entity: 'HANDOVER',
        entityId: handover.id,
        field: 'packageAccepted',
        value: Boolean(
          session.detail.postAcceptanceWorkspace?.acceptance.accepted,
        ),
        observedAt,
      },
      {
        provenance: 'OPERATIONAL_FACT',
        entity: 'HANDOVER',
        entityId: handover.id,
        field: 'canComplete',
        value: session.detail.canComplete,
        observedAt,
      },
    ];

    const workspaceLimitations: AiLimitationCode[] = [];
    if (availableEvidence.length === 0) {
      workspaceLimitations.push('NO_AUTHORIZED_EVIDENCE');
    }
    if (
      session.detail.qaSourceScope &&
      session.detail.qaSourceScope.taskNoteReadableCount > 0
    ) {
      workspaceLimitations.push('UNREVIEWED_CONTENT_EXCLUDED');
    }

    const suggestedActions: AiSuggestedAction[] = [];
    if (
      session.copilotRole === 'SUCCESSOR' &&
      handover.status === 'OPEN' &&
      handover.publishedRevisionId &&
      !session.detail.postAcceptanceWorkspace?.acceptance.accepted
    ) {
      suggestedActions.push({
        kind: 'START_EXISTING_WORKFLOW',
        targetId: handover.id,
        label: 'ACCEPT_HANDOVER_PACKAGE',
        requiresUserAction: true,
      });
    }
    if (
      session.copilotRole === 'COORDINATOR' &&
      session.detail.capabilities.includes('TRANSFER')
    ) {
      suggestedActions.push({
        kind: 'START_EXISTING_WORKFLOW',
        targetId: handover.id,
        label: 'TRANSFER_HANDOVER_TASKS',
        requiresUserAction: true,
      });
    }
    if (session.copilotRole === 'COORDINATOR' && session.detail.canComplete) {
      suggestedActions.push({
        kind: 'START_EXISTING_WORKFLOW',
        targetId: handover.id,
        label: 'COMPLETE_HANDOVER',
        requiresUserAction: true,
      });
    }

    const postAcc = session.detail.postAcceptanceWorkspace;
    const isPublished = Boolean(handover.publishedRevisionId);

    const body: HandoverCopilotWorkspaceDto = {
      context: {
        feature: 'HANDOVER_COPILOT',
        organizationId: session.aiContext.organizationId,
        projectId: session.aiContext.projectId,
        handoverId: handover.id,
        handoverVersion: handover.version,
        handoverEtag: session.handoverEtag,
        copilotRole: session.copilotRole,
        assignmentVersion: handover.assignmentVersion,
        publishedRevisionId: handover.publishedRevisionId,
        publishedRevisionNumber:
          session.detail.publishedRevision?.number ??
          session.revisionMeta?.number ??
          null,
        resolvedAt: observedAt,
      },
      capabilities: {
        canGeneratePlan:
          handover.status === 'OPEN' &&
          isPublished &&
          (session.copilotRole === 'SUCCESSOR' ||
            session.copilotRole === 'COORDINATOR'),
        canReviewPlan:
          handover.status === 'OPEN' &&
          isPublished &&
          session.copilotRole === 'COORDINATOR' &&
          session.detail.capabilities.includes('REVIEW'),
        canSubmitClarification:
          handover.status === 'OPEN' &&
          isPublished &&
          session.copilotRole === 'SUCCESSOR',
        canTrackReadingProgress:
          handover.status !== 'CANCELLED' &&
          isPublished &&
          session.copilotRole === 'SUCCESSOR',
        canAskAi: handover.status !== 'CANCELLED' && isPublished,
        canAcceptHandover:
          session.copilotRole === 'SUCCESSOR' &&
          handover.status === 'OPEN' &&
          isPublished &&
          !postAcc?.acceptance.accepted,
        canTransferTasks: session.detail.capabilities.includes('TRANSFER'),
        canCompleteHandover:
          session.copilotRole === 'COORDINATOR' && session.detail.canComplete,
      },
      overview: {
        operational: {
          provenance: 'OPERATIONAL_FACT',
          handoverTitle: handover.title,
          handoverStatus: handover.status,
          targetCompletionDate: handover.targetCompletionDate,
          overdue: handover.overdue,
          departing: {
            userId: handover.departingUserId,
            displayName:
              displayNames.get(handover.departingUserId.toLowerCase()) ?? null,
          },
          successor: handover.successorUserId
            ? {
                userId: handover.successorUserId,
                displayName:
                  displayNames.get(handover.successorUserId.toLowerCase()) ??
                  null,
              }
            : null,
          coordinator: {
            userId: handover.assignedLeaderId,
            displayName:
              displayNames.get(handover.assignedLeaderId.toLowerCase()) ?? null,
          },
          acceptance: {
            accepted: Boolean(postAcc?.acceptance.accepted),
            acceptedAt: postAcc?.acceptance.acceptedAt ?? null,
            revisionId: postAcc?.acceptance.revisionId ?? null,
            revisionNumber: postAcc?.acceptance.revisionNumber ?? null,
            assignmentVersion: postAcc?.acceptance.assignmentVersion ?? null,
          },
          lifecycleStage:
            postAcc?.lifecycleStage ??
            (handover.status === 'CANCELLED'
              ? 'CANCELLED'
              : handover.status === 'COMPLETED'
                ? 'COMPLETED'
                : 'PRE_PUBLICATION'),
          taskTransfer: {
            selectedCount:
              postAcc?.taskSummary.selectedCount ??
              session.detail.taskTransfer?.selectedCount ??
              tasks.length,
            transferredCount:
              postAcc?.taskSummary.transferredCount ??
              session.detail.taskTransfer?.verifiedCount ??
              0,
            pendingCount: postAcc?.taskSummary.pendingCount ?? 0,
            alreadyAssignedCount:
              postAcc?.taskSummary.alreadyAssignedCount ?? 0,
            conflictCount: postAcc?.taskSummary.conflictCount ?? 0,
            unknownCount: postAcc?.taskSummary.unknownCount ?? 0,
            liveTerminalCount: postAcc?.taskSummary.liveTerminalCount ?? 0,
          },
          completion: {
            canComplete: session.detail.canComplete,
            requiredPendingCount: session.detail.requiredPendingCount,
            readinessBlockers: postAcc?.blockers ?? [],
          },
          operationalRefs,
        },
        publishedRevision: session.detail.publishedRevision
          ? {
              provenance: 'VERIFIED_KNOWLEDGE',
              revisionId: session.detail.publishedRevision.id,
              revisionNumber: session.detail.publishedRevision.number,
              publishedAt: session.detail.publishedRevision.publishedAt,
              publishedBy: session.detail.publishedRevision.publishedBy,
              availableItemCount: session.availableItems.length,
              requiredItemCount: session.availableItems.filter(
                (it) => it.isRequired,
              ).length,
              understoodItemCount: session.availableItems.filter(
                (it) => it.acknowledgement === 'UNDERSTOOD',
              ).length,
              pendingItemCount: session.availableItems.filter(
                (it) => it.acknowledgement === 'PENDING',
              ).length,
              clarificationItemCount: session.availableItems.filter(
                (it) => it.acknowledgement === 'NEEDS_CLARIFICATION',
              ).length,
              keyDecisions: session.availableItems.slice(0, 30).map((it) => ({
                itemId: it.itemId,
                contentVersion: it.contentVersion,
                title: it.title,
                requirement: it.requirement,
                isRequired: it.isRequired,
                contentReview: it.contentReview,
                acknowledgement: it.acknowledgement,
                sourceState: it.sourceState,
                evidenceCount: it.sources.filter((s) =>
                  isOfficialCopilotSourceKind(s.kind),
                ).length,
              })),
            }
          : null,
        tasks,
        availableEvidence,
        knownBlockers,
      },
      readingPlan: {
        activePlan: activePlanDto,
        staleness: {
          isStale: isPlanStale,
          reasons: stalenessReasons,
          latestStalePlanMeta,
        },
        readingProgressNote: 'SEPARATE_FROM_ACCEPTANCE',
      },
      knowledgeGaps: gaps,
      clarifications: {
        existingFollowUps: existingFollowUps.map((fu) => ({
          id: fu.id,
          itemId: fu.itemId,
          itemTitle: itemTitleById.get(fu.itemId.toLowerCase()) ?? null,
          revisionId: fu.revisionId,
          ownerUserId: fu.ownerUserId,
          ownerName: displayNames.get(fu.ownerUserId.toLowerCase()) ?? null,
          dueAt: fu.dueAt,
          reason: fu.reason,
          status: fu.status,
          version: fu.version,
          assignedToMe:
            fu.ownerUserId.toLowerCase() ===
            session.aiContext.principal.userId.toLowerCase(),
        })),
        suggestedQuestions,
      },
      limitations: workspaceLimitations,
      suggestedActions,
    };

    this.observability.record({
      feature: 'HANDOVER_COPILOT',
      requestId: session.aiContext.requestId,
      organizationId: session.aiContext.organizationId,
      projectId: session.aiContext.projectId,
      actorId: session.aiContext.principal.userId,
      contextType: 'HANDOVER',
      retrievalMs: null,
      modelMs: null,
      e2eMs: stopTimer(),
      inputTokens: null,
      outputTokens: null,
      generationCalls: 0,
      modelConfig: null,
      disposition: 'workspace_loaded',
      failureCategory: 'NONE',
      citationCount: 0,
      evidenceCount: availableEvidence.length,
      authzFilteredCount: 0,
    });

    return { body, etag: session.handoverEtag };
  }

  /**
   * POST /copilot/plans — Generates & persists a data-minimized reading plan
   * bound to {handoverId, revisionId, assignmentVersion, successorUserId,
   * evidenceDeps, generatedAt, configIdentity}. Never mutates handover_revisions!
   */
  async generatePlan(
    projectId: string,
    handoverId: string,
    rawBody: unknown,
    aiHeaders: AiChatRequestHeaders,
    rawIdempotencyKey?: string,
  ): Promise<HttpPayloadWithHeaders<HandoverCopilotPlanResponseDto>> {
    const stopTimer = this.observability.startTimer();
    const dto = validateGenerateCopilotPlanRequest(rawBody);
    const idempotencyKey = validateOptionalIdempotencyKey(rawIdempotencyKey);
    const session = await this.resolveSession(projectId, handoverId, aiHeaders);
    const handover = session.detail.handover;

    if (
      session.copilotRole !== 'SUCCESSOR' &&
      session.copilotRole !== 'COORDINATOR'
    ) {
      throw new ForbiddenException({
        code: 'HANDOVER_COPILOT_FORBIDDEN',
        message:
          'Only the current successor or handover coordinator may generate a reading plan.',
        details: {},
      });
    }

    if (handover.status !== 'OPEN') {
      throw new ConflictException({
        code: 'HANDOVER_NOT_OPEN',
        message: 'Reading plans can only be generated while handover is OPEN.',
        details: {},
      });
    }

    if (!handover.publishedRevisionId || !session.detail.publishedRevision) {
      throw new ConflictException({
        code: 'NO_PUBLISHED_REVISION',
        message:
          'A published handover revision is required before generating a reading plan.',
        details: {},
      });
    }

    if (
      handover.publishedRevisionId.toLowerCase() !== dto.expectedRevisionId ||
      handover.assignmentVersion !== dto.expectedAssignmentVersion
    ) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'Handover revision or assignment version changed. Refresh before generating a plan.',
        details: {},
      });
    }

    if (idempotencyKey) {
      const existing = await this.copilotRepository.findPlanByIdempotencyKey({
        organizationId: session.aiContext.organizationId,
        projectId: session.aiContext.projectId,
        handoverId: handover.id,
        generatedByUserId: session.aiContext.principal.userId,
        idempotencyKey,
      });
      if (existing) {
        const tasks = this.buildAuthorizedTasksList(session.detail);
        const tasksById = new Map(
          tasks.map((t) => [t.taskId.toLowerCase(), t]),
        );
        const refs = existing.readingSteps.map((s) => ({
          kind: s.sourceKind,
          id: s.sourceId,
          version: s.sourceVersion,
        }));
        const liveMap = await this.evaluateOfficialSourcesFailClosed(
          session.viewer,
          refs,
        );
        const names = await this.resolveDisplayNamesSafe([
          existing.review.reviewedByUserId,
          ...existing.reviewHistory.map((h) => h.reviewerUserId),
        ]);
        const plan = await this.projectPlanForViewer({
          session,
          plan: existing,
          liveSourceMap: liveMap,
          tasksById,
          displayNames: names,
        });
        return {
          body: { plan, replayed: true },
          etag: session.handoverEtag,
          replayed: true,
        };
      }
    }

    const tasks = this.buildAuthorizedTasksList(session.detail);
    const tasksById = new Map(tasks.map((t) => [t.taskId.toLowerCase(), t]));
    const allTaskIds = tasks.map((t) => t.taskId);
    const highestTaskPriority =
      tasks.find((t) =>
        ['CRITICAL', 'URGENT', 'HIGH', 'P0', 'P1'].includes(
          (t.priority ?? '').toUpperCase(),
        ),
      )?.priority ?? null;

    // 1. Gather official pinned sources from current published revision
    const revisionOfficialRefs: SourceRefDto[] = [];
    const itemBySourceKey = new Map<
      string,
      { itemId: string; isRequired: boolean; hasGap: boolean }
    >();
    for (const item of session.availableItems) {
      const hasGap =
        item.contentReview === 'GAP_REMAINS' ||
        item.acknowledgement === 'NEEDS_CLARIFICATION' ||
        item.sourceState === 'CHANGED';
      for (const ref of item.sources) {
        if (!isOfficialCopilotSourceKind(ref.kind)) continue;
        revisionOfficialRefs.push(ref);
        const key = sourceRefKey(ref);
        const prev = itemBySourceKey.get(key);
        if (!prev) {
          itemBySourceKey.set(key, {
            itemId: item.itemId,
            isRequired: item.isRequired,
            hasGap,
          });
        } else {
          itemBySourceKey.set(key, {
            itemId: prev.itemId,
            isRequired: prev.isRequired || item.isRequired,
            hasGap: prev.hasGap || hasGap,
          });
        }
      }
    }
    for (const ref of session.revisionMeta?.selectedSources ?? []) {
      if (isOfficialCopilotSourceKind(ref.kind)) {
        revisionOfficialRefs.push(ref);
      }
    }

    // 2. Optional search-only G06 enrichment (0 LLM calls; degrades gracefully if SAG down)
    let retrievalMs: number | null = null;
    let degraded = false;
    const extraLimitations: AiLimitationCode[] = [];
    const enrichedRefs: Array<{
      ref: SourceRefDto & { kind: OfficialCopilotSourceKind };
      documentVersionId: string | null;
      taskId: string | null;
    }> = [];

    if (dto.includeProjectSearchEnrichment !== false) {
      const topicQuery = [
        handover.title,
        ...tasks.slice(0, 5).map((t) => t.title),
      ]
        .join(' ')
        .trim()
        .slice(0, 400);
      if (topicQuery.length >= 2) {
        const tRet = this.observability.startTimer();
        try {
          const retrieved = await this.evidenceService.retrieve(
            aiHeaders,
            session.aiContext,
            topicQuery,
            {
              topK: 6,
              sourceTypes: ['PROJECT_DOCUMENT', 'WORK_REPORT'],
            },
          );
          retrievalMs = tRet();
          if (retrieved.degraded) {
            degraded = true;
          }
          for (const ev of retrieved.items) {
            const cs = ev.continuumSource;
            if (
              !cs ||
              (cs.kind !== 'PROJECT_DOCUMENT' && cs.kind !== 'WORK_REPORT') ||
              cs.version === null
            ) {
              continue;
            }
            enrichedRefs.push({
              ref: {
                kind: cs.kind,
                id: cs.id.toLowerCase(),
                version: String(cs.version),
              },
              documentVersionId: ev.documentVersionId ?? null,
              taskId: cs.taskId,
            });
          }
        } catch {
          retrievalMs = tRet();
          degraded = true;
          extraLimitations.push('MODEL_UNAVAILABLE_DETERMINISTIC_ONLY');
        }
      }
    }

    // 3. Fail-closed live per-viewer authorization on ALL candidates (#176 point 2)
    const allRefsToVerify: SourceRefDto[] = [
      ...revisionOfficialRefs,
      ...enrichedRefs.map((e) => e.ref),
    ];
    const liveSourceMap = await this.evaluateOfficialSourcesFailClosed(
      session.viewer,
      allRefsToVerify,
    );

    const pinnedKeys = new Set(
      revisionOfficialRefs.map((r) => sourceRefKey(r)),
    );
    const docVersionByKey = new Map<string, string | null>();
    const enrichedTaskByKey = new Map<string, string | null>();
    for (const e of enrichedRefs) {
      const key = sourceRefKey(e.ref);
      if (!docVersionByKey.has(key)) {
        docVersionByKey.set(key, e.documentVersionId);
      }
      if (e.taskId && !enrichedTaskByKey.has(key)) {
        enrichedTaskByKey.set(key, e.taskId);
      }
    }

    const candidates: EvaluatedOfficialSourceCandidate[] = [];
    for (const [key, ev] of liveSourceMap.entries()) {
      if (
        isSourceRevokedOrInaccessible(ev) ||
        !ev.title ||
        !isOfficialCopilotSourceKind(ev.kind)
      ) {
        continue;
      }
      const itemInfo = itemBySourceKey.get(key);
      const isPinned = pinnedKeys.has(key);
      const linkedTaskId = enrichedTaskByKey.get(key) ?? null;
      const relatedTaskIds = linkedTaskId
        ? [linkedTaskId]
        : isPinned
          ? allTaskIds.slice(0, 5)
          : [];
      candidates.push({
        ref: {
          kind: ev.kind,
          id: ev.id.toLowerCase(),
          version: String(ev.version),
        },
        title: ev.title,
        isCurrent: ev.isCurrent,
        currentVersion: ev.currentVersion,
        documentVersionId: docVersionByKey.get(key) ?? null,
        knowledgeIndexState:
          ev.knowledgeIndexState ??
          ev.knowledgeAvailability?.indexState ??
          null,
        isPinnedInRevision: isPinned,
        relatedItemId: itemInfo?.itemId ?? null,
        relatedItemIsRequired: Boolean(itemInfo?.isRequired),
        relatedItemHasGapOrClarification: Boolean(itemInfo?.hasGap),
        relatedTaskIds,
        relatedTaskHighestPriority:
          relatedTaskIds.length > 0 ? highestTaskPriority : null,
      });
    }

    const { steps, evidenceDeps } = buildDataMinimizedReadingSteps({
      handoverId: handover.id,
      revisionId: handover.publishedRevisionId,
      candidates,
    });

    const evidenceFingerprint = computeCopilotEvidenceFingerprint({
      revisionId: handover.publishedRevisionId,
      assignmentVersion: handover.assignmentVersion,
      successorUserId: handover.successorUserId,
      revisionSourceFingerprint:
        session.revisionMeta?.sourceFingerprint ?? handover.publishedRevisionId,
      evidenceDeps,
    });

    const now = new Date();
    const createdDoc = await this.copilotRepository.createPlanAndSupersedePrior(
      {
        schemaVersion: 1,
        organizationId: new Types.ObjectId(session.aiContext.organizationId),
        projectId: new Types.ObjectId(session.aiContext.projectId),
        handoverId: new Types.ObjectId(handover.id),
        revisionId: new Types.ObjectId(handover.publishedRevisionId),
        revisionNumber:
          session.detail.publishedRevision.number ??
          session.revisionMeta?.number ??
          1,
        assignmentVersion: handover.assignmentVersion,
        successorUserId: handover.successorUserId
          ? handover.successorUserId.toLowerCase()
          : null,
        planVersion: 1,
        status: 'ACTIVE',
        ...(idempotencyKey ? { idempotencyKey } : {}),
        generatedByUserId: session.aiContext.principal.userId.toLowerCase(),
        generatedByRole: session.copilotRole,
        generatedAt: now,
        configIdentity: {
          policyVersion: COPILOT_POLICY_VERSION,
          generationMode: 'DETERMINISTIC',
          modelConfig: null,
          sagAssistUsed: false,
          g09Integrated: Boolean(this.gapReader),
        },
        evidenceDeps,
        evidenceFingerprint,
        readingSteps: steps,
        review: {
          status: 'NOT_REVIEWED',
          reviewedByUserId: null,
          reviewedAt: null,
          reviewNote: null,
          reviewedPlanVersion: null,
        },
        reviewHistory: [],
      },
    );

    const replayedByRace = Boolean(
      idempotencyKey &&
      createdDoc.idempotencyKey === idempotencyKey &&
      createdDoc.generatedAt instanceof Date &&
      createdDoc.generatedAt.getTime() !== now.getTime(),
    );

    if (!replayedByRace) {
      await this.copilotRepository.appendAudit({
        organizationId: session.aiContext.organizationId,
        projectId: session.aiContext.projectId,
        actorUserId: session.aiContext.principal.userId,
        action: 'handover.copilot_plan.generated',
        targetResource: 'handover_copilot_plan',
        targetResourceId: createdDoc._id.toHexString(),
        metadata: {
          handoverId: handover.id,
          revisionId: handover.publishedRevisionId,
          assignmentVersion: handover.assignmentVersion,
          stepCount: steps.length,
          generationMode: 'DETERMINISTIC',
        },
      });
    }

    const planDto = await this.projectPlanForViewer({
      session,
      plan: createdDoc,
      liveSourceMap,
      tasksById,
      displayNames: new Map(),
      degraded,
      extraLimitations,
    });

    this.observability.record({
      feature: 'HANDOVER_COPILOT',
      requestId: session.aiContext.requestId,
      organizationId: session.aiContext.organizationId,
      projectId: session.aiContext.projectId,
      actorId: session.aiContext.principal.userId,
      contextType: 'HANDOVER',
      retrievalMs,
      modelMs: null,
      e2eMs: stopTimer(),
      inputTokens: null,
      outputTokens: null,
      generationCalls: 0,
      modelConfig: null,
      disposition: degraded ? 'deterministic_degraded' : 'plan_generated',
      failureCategory: 'NONE',
      citationCount: 0,
      evidenceCount: planDto.items.length,
      authzFilteredCount: 0,
    });

    return {
      body: { plan: planDto, replayed: replayedByRace },
      etag: session.handoverEtag,
    };
  }

  /**
   * POST /copilot/plans/:planId/review — Optional advisory Coordinator D review
   * (OD-G10-02, §19.8, C07). Never mutates Handover status or blocks B!
   */
  async reviewPlan(
    projectId: string,
    handoverId: string,
    planId: string,
    rawBody: unknown,
    aiHeaders: AiChatRequestHeaders,
    rawIdempotencyKey?: string,
  ): Promise<HttpPayloadWithHeaders<HandoverCopilotPlanDto>> {
    const stopTimer = this.observability.startTimer();
    const cleanPlanId = assertHexObjectId(planId, 'planId');
    const dto = validateReviewCopilotPlanRequest(rawBody);
    const idempotencyKey = validateOptionalIdempotencyKey(rawIdempotencyKey);
    const session = await this.resolveSession(projectId, handoverId, aiHeaders);
    const handover = session.detail.handover;

    if (
      session.copilotRole !== 'COORDINATOR' ||
      !session.detail.capabilities.includes('REVIEW')
    ) {
      throw new ForbiddenException({
        code: 'HANDOVER_COPILOT_REVIEW_FORBIDDEN',
        message:
          'Only an authorized handover coordinator or project leader may review a copilot reading plan.',
        details: {},
      });
    }

    if (handover.status !== 'OPEN') {
      throw new ConflictException({
        code: 'HANDOVER_NOT_OPEN',
        message: 'Reading plans can only be reviewed while handover is OPEN.',
        details: {},
      });
    }

    // Cross-handover / cross-project planId IDOR check (#178 item 3)
    const plan = await this.copilotRepository.findPlanByIdScoped({
      organizationId: session.aiContext.organizationId,
      projectId: session.aiContext.projectId,
      handoverId: handover.id,
      planId: cleanPlanId,
    });
    if (!plan) {
      throw new NotFoundException({
        code: 'COPILOT_PLAN_NOT_FOUND',
        message: 'Copilot reading plan not found.',
        details: {},
      });
    }

    // Idempotent replay check before CAS conflict check
    if (idempotencyKey) {
      const replayedEntry = plan.reviewHistory.find(
        (entry) =>
          entry.idempotencyKey === idempotencyKey &&
          entry.reviewerUserId.toLowerCase() ===
            session.aiContext.principal.userId.toLowerCase(),
      );
      if (replayedEntry) {
        if (
          replayedEntry.outcome !== dto.outcome ||
          replayedEntry.note !== dto.note
        ) {
          throw new ConflictException({
            code: 'IDEMPOTENCY_KEY_CONFLICT',
            message:
              'Idempotency-Key was already used with a different review payload.',
            details: {},
          });
        }
        const tasks = this.buildAuthorizedTasksList(session.detail);
        const tasksById = new Map(
          tasks.map((t) => [t.taskId.toLowerCase(), t]),
        );
        const refs = plan.readingSteps.map((s) => ({
          kind: s.sourceKind,
          id: s.sourceId,
          version: s.sourceVersion,
        }));
        const liveSourceMap = await this.evaluateOfficialSourcesFailClosed(
          session.viewer,
          refs,
        );
        const names = await this.resolveDisplayNamesSafe([
          plan.review.reviewedByUserId,
          ...plan.reviewHistory.map((h) => h.reviewerUserId),
        ]);
        return {
          body: await this.projectPlanForViewer({
            session,
            plan,
            liveSourceMap,
            tasksById,
            displayNames: names,
          }),
          etag: session.handoverEtag,
          replayed: true,
        };
      }
    }

    // Live context recheck (C07): revision, assignment & successor must still be current
    if (
      !handover.publishedRevisionId ||
      handover.publishedRevisionId.toLowerCase() !== dto.expectedRevisionId ||
      handover.assignmentVersion !== dto.expectedAssignmentVersion ||
      plan.revisionId.toHexString().toLowerCase() !== dto.expectedRevisionId ||
      plan.assignmentVersion !== dto.expectedAssignmentVersion ||
      (plan.successorUserId?.toLowerCase() ?? null) !==
        (handover.successorUserId?.toLowerCase() ?? null) ||
      plan.planVersion !== dto.expectedPlanVersion ||
      plan.status !== 'ACTIVE'
    ) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'Copilot reading plan is stale or superseded. Refresh before submitting review.',
        details: {},
      });
    }

    const now = new Date();
    const updatedPlan = await this.copilotRepository.applyCoordinatorReview({
      organizationId: session.aiContext.organizationId,
      projectId: session.aiContext.projectId,
      handoverId: handover.id,
      planId: cleanPlanId,
      expectedPlanVersion: dto.expectedPlanVersion,
      expectedRevisionId: dto.expectedRevisionId,
      expectedAssignmentVersion: dto.expectedAssignmentVersion,
      outcome: dto.outcome,
      reviewerUserId: session.aiContext.principal.userId,
      note: dto.note,
      entry: {
        reviewId: randomUUID(),
        idempotencyKey,
        outcome: dto.outcome,
        reviewerUserId: session.aiContext.principal.userId.toLowerCase(),
        note: dto.note,
        planVersion: dto.expectedPlanVersion + 1,
        reviewedAt: now,
      },
    });

    await this.copilotRepository.appendAudit({
      organizationId: session.aiContext.organizationId,
      projectId: session.aiContext.projectId,
      actorUserId: session.aiContext.principal.userId,
      action: 'handover.copilot_plan.reviewed',
      targetResource: 'handover_copilot_plan',
      targetResourceId: cleanPlanId,
      metadata: {
        handoverId: handover.id,
        revisionId: dto.expectedRevisionId,
        assignmentVersion: dto.expectedAssignmentVersion,
        outcome: dto.outcome,
        planVersion: updatedPlan.planVersion,
      },
    });

    const tasks = this.buildAuthorizedTasksList(session.detail);
    const tasksById = new Map(tasks.map((t) => [t.taskId.toLowerCase(), t]));
    const refs = updatedPlan.readingSteps.map((s) => ({
      kind: s.sourceKind,
      id: s.sourceId,
      version: s.sourceVersion,
    }));
    const liveSourceMap = await this.evaluateOfficialSourcesFailClosed(
      session.viewer,
      refs,
    );
    const names = await this.resolveDisplayNamesSafe([
      updatedPlan.review.reviewedByUserId,
      ...updatedPlan.reviewHistory.map((h) => h.reviewerUserId),
    ]);

    const projected = await this.projectPlanForViewer({
      session,
      plan: updatedPlan,
      liveSourceMap,
      tasksById,
      displayNames: names,
    });

    this.observability.record({
      feature: 'HANDOVER_COPILOT',
      requestId: session.aiContext.requestId,
      organizationId: session.aiContext.organizationId,
      projectId: session.aiContext.projectId,
      actorId: session.aiContext.principal.userId,
      contextType: 'HANDOVER',
      retrievalMs: null,
      modelMs: null,
      e2eMs: stopTimer(),
      inputTokens: null,
      outputTokens: null,
      generationCalls: 0,
      modelConfig: null,
      disposition: `plan_review_${dto.outcome.toLowerCase()}`,
      failureCategory: 'NONE',
      citationCount: 0,
      evidenceCount: projected.items.length,
      authzFilteredCount: 0,
    });

    return { body: projected, etag: session.handoverEtag };
  }

  /**
   * PUT /copilot/plans/:planId/reading-progress — Private per-user reading
   * marker for current Successor B only. Strictly separate from acceptance!
   */
  async updateReadingProgress(
    projectId: string,
    handoverId: string,
    planId: string,
    rawBody: unknown,
    aiHeaders: AiChatRequestHeaders,
  ): Promise<
    HttpPayloadWithHeaders<HandoverCopilotReadingProgressResponseDto>
  > {
    const cleanPlanId = assertHexObjectId(planId, 'planId');
    const dto = validateUpdateReadingProgressRequest(rawBody);
    const session = await this.resolveSession(projectId, handoverId, aiHeaders);
    const handover = session.detail.handover;

    if (session.copilotRole !== 'SUCCESSOR') {
      throw new ForbiddenException({
        code: 'HANDOVER_COPILOT_FORBIDDEN',
        message:
          'Only the currently assigned successor may update reading progress.',
        details: {},
      });
    }

    if (handover.status === 'CANCELLED') {
      throw new ConflictException({
        code: 'HANDOVER_CANCELLED',
        message: 'Cannot update reading progress on a cancelled handover.',
        details: {},
      });
    }

    const plan = await this.copilotRepository.findPlanByIdScoped({
      organizationId: session.aiContext.organizationId,
      projectId: session.aiContext.projectId,
      handoverId: handover.id,
      planId: cleanPlanId,
    });
    if (
      !plan ||
      plan.successorUserId?.toLowerCase() !==
        session.aiContext.principal.userId.toLowerCase()
    ) {
      throw new NotFoundException({
        code: 'COPILOT_PLAN_NOT_FOUND',
        message: 'Copilot reading plan not found.',
        details: {},
      });
    }

    if (
      !handover.publishedRevisionId ||
      handover.publishedRevisionId.toLowerCase() !== dto.expectedRevisionId ||
      handover.assignmentVersion !== dto.expectedAssignmentVersion ||
      plan.revisionId.toHexString().toLowerCase() !== dto.expectedRevisionId ||
      plan.assignmentVersion !== dto.expectedAssignmentVersion ||
      plan.status !== 'ACTIVE'
    ) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'Handover revision or assignment version changed. Refresh the reading plan first.',
        details: {},
      });
    }

    const targetStep = plan.readingSteps.find(
      (s) => s.stepId.toLowerCase() === dto.stepId,
    );
    if (!targetStep) {
      throw new NotFoundException({
        code: 'COPILOT_STEP_NOT_FOUND',
        message: 'Reading plan step not found.',
        details: {},
      });
    }

    // Re-authorize the step's source before allowing progress update (C06)
    const liveSourceMap = await this.evaluateOfficialSourcesFailClosed(
      session.viewer,
      [
        {
          kind: targetStep.sourceKind,
          id: targetStep.sourceId,
          version: targetStep.sourceVersion,
        },
      ],
    );
    const ev = liveSourceMap.get(
      sourceRefKey({
        kind: targetStep.sourceKind,
        id: targetStep.sourceId,
        version: targetStep.sourceVersion,
      }),
    );
    if (isSourceRevokedOrInaccessible(ev)) {
      throw new NotFoundException({
        code: 'COPILOT_STEP_NOT_FOUND',
        message: 'Reading plan step is no longer accessible.',
        details: {},
      });
    }

    const saved = await this.copilotRepository.upsertReadingProgress({
      organizationId: session.aiContext.organizationId,
      projectId: session.aiContext.projectId,
      handoverId: handover.id,
      revisionId: dto.expectedRevisionId,
      assignmentVersion: dto.expectedAssignmentVersion,
      userId: session.aiContext.principal.userId,
      stepId: dto.stepId,
      state: dto.state,
    });

    return {
      body: {
        planId: cleanPlanId,
        revisionId: dto.expectedRevisionId,
        assignmentVersion: dto.expectedAssignmentVersion,
        stepId: dto.stepId,
        state: saved.state,
        updatedAt: saved.updatedAt.toISOString(),
        acceptanceAffected: false,
      },
      etag: session.handoverEtag,
    };
  }

  /**
   * POST /copilot/clarifications — Explicit user-confirmed submission of a
   * revision-item-bound clarification question (OD-G10-01, C07).
   * Delegates 100% to existing HandoverWorkflowService.acknowledgeHandoverItem
   * with decision='NEEDS_CLARIFICATION' (preserves 1 follow-up per item,
   * If-Match CAS, Idempotency-Key, owner ACL check, and audit trail).
   */
  async submitClarification(
    projectId: string,
    handoverId: string,
    rawBody: unknown,
    aiHeaders: AiChatRequestHeaders,
    rawHeaders: { idempotencyKey?: string; ifMatch?: string },
  ): Promise<
    HttpPayloadWithHeaders<HandoverCopilotClarificationSubmissionDto>
  > {
    const stopTimer = this.observability.startTimer();
    const dto = validateSubmitClarificationRequest(rawBody);
    const session = await this.resolveSession(projectId, handoverId, aiHeaders);
    const handover = session.detail.handover;

    if (session.copilotRole !== 'SUCCESSOR') {
      throw new ForbiddenException({
        code: 'RECIPIENT_ONLY_OPERATION',
        message:
          'Only the currently assigned successor may submit handover clarification follow-ups.',
        details: {},
      });
    }

    if (handover.status !== 'OPEN') {
      throw new ConflictException({
        code: 'HANDOVER_NOT_OPEN',
        message: 'Clarification follow-ups require an OPEN handover.',
        details: {},
      });
    }

    if (
      !handover.publishedRevisionId ||
      handover.publishedRevisionId.toLowerCase() !== dto.revisionId ||
      handover.assignmentVersion !== dto.assignmentVersion
    ) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'Handover revision or assignment version changed. Refresh before submitting clarification.',
        details: {},
      });
    }

    const receipt = await this.workflowService.acknowledgeHandoverItem(
      session.aiContext.projectId,
      handover.id,
      dto.itemId,
      {
        revisionId: dto.revisionId,
        contentVersion: dto.contentVersion,
        assignmentVersion: dto.assignmentVersion,
        decision: 'NEEDS_CLARIFICATION',
        note: dto.question,
      },
      this.toHandoverHeaders(aiHeaders, {
        idempotencyKey: rawHeaders.idempotencyKey,
        ifMatch: rawHeaders.ifMatch,
      }),
    );

    this.observability.record({
      feature: 'HANDOVER_COPILOT',
      requestId: session.aiContext.requestId,
      organizationId: session.aiContext.organizationId,
      projectId: session.aiContext.projectId,
      actorId: session.aiContext.principal.userId,
      contextType: 'HANDOVER',
      retrievalMs: null,
      modelMs: null,
      e2eMs: stopTimer(),
      inputTokens: null,
      outputTokens: null,
      generationCalls: 0,
      modelConfig: null,
      disposition: 'clarification_submitted',
      failureCategory: 'NONE',
      citationCount: 0,
      evidenceCount: 0,
      authzFilteredCount: 0,
    });

    return {
      body: {
        operationId: receipt.body.operationId,
        handoverId: receipt.body.handoverId,
        version: receipt.body.version,
        status: receipt.body.status,
        revisionId: receipt.body.revisionId,
        itemId: dto.itemId,
        replayed: receipt.body.replayed,
        submittedVia: 'HANDOVER_ITEM_NEEDS_CLARIFICATION',
      },
      etag: receipt.etag,
      replayed: receipt.replayed,
    };
  }

  /**
   * POST /copilot/ask — Grounded Handover Copilot Q&A (C05d, T-G10-02/06).
   * Deterministically refuses forbidden business mutations BEFORE calling any
   * model; delegates grounded Q&A to HandoverWorkflowService.askHandoverQuestion
   * (zero cross-user persistence; live pre+post source re-authorization).
   */
  async ask(
    projectId: string,
    handoverId: string,
    rawBody: unknown,
    aiHeaders: AiChatRequestHeaders,
  ): Promise<HttpPayloadWithHeaders<HandoverCopilotAskResponseDto>> {
    const stopTimer = this.observability.startTimer();
    const dto = validateCopilotAskRequest(rawBody);
    const session = await this.resolveSession(projectId, handoverId, aiHeaders);
    const handover = session.detail.handover;

    if (handover.status === 'CANCELLED') {
      throw new ConflictException({
        code: 'HANDOVER_CANCELLED',
        message: 'Cannot ask Copilot questions on a cancelled handover.',
        details: {},
      });
    }

    if (
      !handover.publishedRevisionId ||
      handover.publishedRevisionId.toLowerCase() !== dto.revisionId ||
      handover.assignmentVersion !== dto.assignmentVersion
    ) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'Handover revision or assignment version changed. Refresh before asking Copilot.',
        details: {},
      });
    }

    const ctxId = contextIdentity(session.aiContext);

    // Deterministic BE action refusal guard (C05d / T-G10-06) — 0 LLM calls!
    const sharedActionCheck = classifyForbiddenAiAction(dto.question);
    if (
      sharedActionCheck.forbidden ||
      isForbiddenHandoverCopilotAction(dto.question)
    ) {
      const isCompletedHandover = handover.status === 'COMPLETED';
      const suggestedActions: AiSuggestedAction[] = isCompletedHandover
        ? []
        : [
            {
              kind: 'START_EXISTING_WORKFLOW',
              targetId: handover.id,
              label: 'USE_EXISTING_HANDOVER_WORKFLOW',
              requiresUserAction: true,
            },
          ];
      this.observability.record({
        feature: 'HANDOVER_COPILOT',
        requestId: session.aiContext.requestId,
        organizationId: session.aiContext.organizationId,
        projectId: session.aiContext.projectId,
        actorId: session.aiContext.principal.userId,
        contextType: 'HANDOVER',
        retrievalMs: null,
        modelMs: null,
        e2eMs: stopTimer(),
        inputTokens: null,
        outputTokens: null,
        generationCalls: 0,
        modelConfig: null,
        disposition: 'action_refused',
        failureCategory: 'NONE',
        citationCount: 0,
        evidenceCount: 0,
        authzFilteredCount: 0,
      });
      return {
        body: {
          requestId: session.aiContext.requestId,
          context: ctxId,
          answerStatus: 'ACTION_NOT_PERMITTED',
          answerDisposition: 'pure_abstention',
          message: isCompletedHandover
            ? 'This handover is COMPLETED and immutable. Handover Copilot is read-only and cannot reopen a completed handover, modify published revisions or receipts, transfer tasks, create follow-ups automatically, or change membership. Existing open follow-ups can still be resolved through the standard follow-up workflow.'
            : 'Handover Copilot is read-only and cannot publish revisions, accept handovers, transfer tasks, complete handovers, create follow-ups automatically, or change membership. Use the authorized Handover workflow controls.',
          sections: [],
          reasonCode: 'ACTION_NOT_PERMITTED_FOR_AI',
          suggestedActions,
          revokedBySecurityGuard: false,
          degraded: false,
        },
        etag: session.handoverEtag,
      };
    }

    const tModel = this.observability.startTimer();
    const qaRes = await this.workflowService.askHandoverQuestion(
      session.aiContext.projectId,
      handover.id,
      {
        revisionId: dto.revisionId,
        assignmentVersion: dto.assignmentVersion,
        question: dto.question,
        ...(dto.history && dto.history.length > 0
          ? { history: dto.history }
          : {}),
      },
      this.toHandoverHeaders(aiHeaders),
    );
    const modelMs = tModel();
    const answer = qaRes.body;

    // Defense-in-depth post-call citation verification (#178 item 2):
    // Verify every cited source is official and currently authorized for viewer.
    const citedRefs: SourceRefDto[] = [];
    for (const sec of answer.sections ?? []) {
      for (const cit of sec.citations ?? []) {
        citedRefs.push(cit.source);
      }
    }
    let revokedBySecurityGuard = false;
    if (citedRefs.length > 0) {
      const hasTaskNoteCitation = citedRefs.some(
        (ref) => !isOfficialCopilotSourceKind(ref.kind),
      );
      if (hasTaskNoteCitation) {
        revokedBySecurityGuard = true;
      } else {
        const postMap = await this.evaluateOfficialSourcesFailClosed(
          session.viewer,
          citedRefs,
        );
        for (const ref of citedRefs) {
          const ev = postMap.get(sourceRefKey(ref));
          if (isSourceRevokedOrInaccessible(ev)) {
            revokedBySecurityGuard = true;
            break;
          }
        }
      }
    }

    if (revokedBySecurityGuard) {
      this.observability.record({
        feature: 'HANDOVER_COPILOT',
        requestId: session.aiContext.requestId,
        organizationId: session.aiContext.organizationId,
        projectId: session.aiContext.projectId,
        actorId: session.aiContext.principal.userId,
        contextType: 'HANDOVER',
        retrievalMs: null,
        modelMs,
        e2eMs: stopTimer(),
        inputTokens: null,
        outputTokens: null,
        generationCalls: 1,
        modelConfig: null,
        disposition: 'pure_abstention',
        failureCategory: 'SOURCE_REVOKED',
        citationCount: 0,
        evidenceCount: 0,
        authzFilteredCount: citedRefs.length,
      });
      return {
        body: {
          requestId: session.aiContext.requestId,
          context: ctxId,
          answerStatus: 'INSUFFICIENT_EVIDENCE',
          answerDisposition: 'pure_abstention',
          message:
            'Answer withheld because one or more cited sources are no longer authorized.',
          sections: [],
          reasonCode: 'SOURCE_REVOKED',
          suggestedActions: [],
          revokedBySecurityGuard: true,
          degraded: true,
        },
        etag: qaRes.etag ?? session.handoverEtag,
      };
    }

    const isAnswered =
      answer.answerStatus === 'ANSWERED' && answer.sections.length > 0;
    const totalCitations = answer.sections.reduce(
      (sum, sec) => sum + (sec.citations?.length ?? 0),
      0,
    );

    this.observability.record({
      feature: 'HANDOVER_COPILOT',
      requestId: session.aiContext.requestId,
      organizationId: session.aiContext.organizationId,
      projectId: session.aiContext.projectId,
      actorId: session.aiContext.principal.userId,
      contextType: 'HANDOVER',
      retrievalMs: null,
      modelMs,
      e2eMs: stopTimer(),
      inputTokens: null,
      outputTokens: null,
      generationCalls: 1,
      modelConfig: null,
      disposition: isAnswered ? 'answered' : 'pure_abstention',
      failureCategory: 'NONE',
      citationCount: totalCitations,
      evidenceCount: totalCitations,
      authzFilteredCount: 0,
    });

    return {
      body: {
        requestId: session.aiContext.requestId,
        context: ctxId,
        answerStatus: answer.answerStatus,
        answerDisposition: isAnswered ? 'answered' : 'pure_abstention',
        message: answer.message,
        sections: answer.sections,
        ...(answer.warnings ? { warnings: answer.warnings } : {}),
        ...(answer.coverage ? { coverage: answer.coverage } : {}),
        reasonCode: isAnswered
          ? null
          : toSafeReasonCode('insufficient_evidence'),
        suggestedActions: [],
        revokedBySecurityGuard: false,
        degraded: false,
      },
      etag: qaRes.etag ?? session.handoverEtag,
    };
  }
}
