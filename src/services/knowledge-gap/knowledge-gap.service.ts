import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { AiChatRequestHeaders } from '../../integrations/ai-engine/ai-chat.types';
import {
  AiContextResolver,
  AiFeatureFlagsService,
  AiObservabilityService,
  type AiResolvedContext,
} from '../../integrations/ai-engine/shared-ai';
import {
  HandoverCaptureSourceService,
  type HandoverSourceViewer,
} from '../capture/application/handover-capture-source.service';
import { WorkNotesService } from '../capture/application/work-notes.service';
import type { CaptureRequestHeaders } from '../capture/application/work-notes.types';
import { HandoverWorkflowService } from '../handover/application/handover-workflow.service';
import type { HandoverRequestHeaders } from '../handover/application/handover.types';
import { HandoverIamScopeService } from '../iam/application/projects/handover-iam-scope.service';
import { HandoverLifecycleSourceService } from '../lifecycle/application/handover-lifecycle-source.service';
import { TaskWorkspaceService } from '../task/workspace/task-workspace.service';
import {
  KnowledgeGapDataCollector,
  type CollectedDisplayMetadata,
} from './knowledge-gap-data.collector';
import { KnowledgeGapExplanationService } from './knowledge-gap-explanation.service';
import {
  KNOWLEDGE_GAP_REPOSITORY,
  type KnowledgeGapRepositoryPort,
} from './knowledge-gap.repository';
import { evaluateKnowledgeGapRules } from './knowledge-gap.rules';
import {
  KNOWLEDGE_GAP_FINDING_STATES,
  KNOWLEDGE_GAP_RULE_CATALOG,
  KNOWLEDGE_GAP_SEVERITIES,
  KNOWLEDGE_GAP_STATUS_CLASSES,
  KNOWLEDGE_GAP_SUPPORTED_RULE_IDS,
  type Datn413GapReason,
  type Datn413GapRecordDto,
  type Datn413GapReference,
  type Datn413GapSourceKind,
  type Datn413GapStatus,
  type Datn413ProjectedReference,
  type HandoverKnowledgeGapsSnapshot,
  type KnowledgeGapAuthorizedAction,
  type KnowledgeGapDetectionRunResponseDto,
  type KnowledgeGapEntityType,
  type KnowledgeGapEvaluationStatus,
  type KnowledgeGapExplanationResponseDto,
  type KnowledgeGapFilterParams,
  type KnowledgeGapFindingDto,
  type KnowledgeGapFindingLifecycleState,
  type KnowledgeGapListResponseDto,
  type KnowledgeGapRecheckResponseDto,
  type KnowledgeGapRemediationActionType,
  type KnowledgeGapRemediationResponseDto,
  type KnowledgeGapRuleId,
  type KnowledgeGapSeverity,
  type KnowledgeGapStatusClass,
  type KnowledgeGapSummaryDto,
  type StoredDatn413GapRecord,
  type StoredKnowledgeGapFinding,
} from './knowledge-gap.types';

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const VALID_DATN413_REASONS = new Set<Datn413GapReason>([
  'INSUFFICIENT_EVIDENCE',
  'REQUIRED_KNOWLEDGE_MISSING',
  'REQUIRED_KNOWLEDGE_OVERDUE',
]);
const VALID_DATN413_SOURCE_KINDS = new Set<Datn413GapSourceKind>([
  'GAP_FINDING',
  'ASSISTANT_INSUFFICIENT_EVIDENCE',
  'REQUIRED_KNOWLEDGE_FOLLOW_UP',
]);
const VALID_REFERENCE_KINDS = new Set<Datn413GapReference['kind']>([
  'TASK',
  'PROJECT_DOCUMENT',
  'WORK_REPORT',
  'WORK_NOTE',
  'HANDOVER',
  'KNOWLEDGE_OBJECT',
]);
const VALID_ENTITY_TYPES = new Set<KnowledgeGapEntityType>([
  'TASK',
  'PROJECT_DOCUMENT',
  'WORK_REPORT',
  'WORK_NOTE',
  'HANDOVER',
  'HANDOVER_ITEM',
  'HANDOVER_FOLLOW_UP',
  'CONFLICT',
  'PROJECT',
]);
const FORBIDDEN_SPOOF_FIELDS = new Set([
  'role',
  'roles',
  'organizationId',
  'projectId',
  'allowedProjectIds',
  'isLeader',
  'isManager',
]);

function assertNoSpoofedBodyFields(raw: Record<string, unknown>): void {
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_SPOOF_FIELDS.has(key)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: `Unsupported or restricted field: ${key}.`,
      });
    }
  }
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

function toHandoverHeaders(
  headers: AiChatRequestHeaders,
): HandoverRequestHeaders {
  return {
    authorization: headers.authorization,
    cookie: headers.cookie,
    csrfToken: headers.csrfToken,
    organizationId: headers.organizationId,
    expectedOrganizationId: headers.organizationId,
    requestId: headers.requestId,
  };
}

function computeSummary(
  findings: readonly Pick<
    StoredKnowledgeGapFinding,
    'lifecycleState' | 'statusClass' | 'severity' | 'ruleId'
  >[],
): KnowledgeGapSummaryDto {
  const byStatusClass: Record<KnowledgeGapStatusClass, number> = {
    CONFIRMED_VIOLATION: 0,
    POTENTIAL_IMPROVEMENT: 0,
    INSUFFICIENT_INFORMATION: 0,
    EVALUATION_UNAVAILABLE: 0,
  };
  const bySeverity: Record<KnowledgeGapSeverity, number> = {
    CRITICAL: 0,
    HIGH: 0,
    MEDIUM: 0,
    LOW: 0,
  };
  const byRuleId: Partial<Record<KnowledgeGapRuleId, number>> = {};

  let active = 0;
  let reopened = 0;
  let cleared = 0;

  for (const f of findings) {
    if (f.lifecycleState === 'ACTIVE') active += 1;
    else if (f.lifecycleState === 'REOPENED') reopened += 1;
    else if (f.lifecycleState === 'CLEARED') cleared += 1;

    if (f.lifecycleState !== 'CLEARED') {
      byStatusClass[f.statusClass] = (byStatusClass[f.statusClass] ?? 0) + 1;
      bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
      byRuleId[f.ruleId] = (byRuleId[f.ruleId] ?? 0) + 1;
    }
  }

  return {
    total: findings.length,
    active,
    reopened,
    cleared,
    byStatusClass,
    bySeverity,
    byRuleId,
  };
}

function defaultReasonForRule(ruleId: KnowledgeGapRuleId): Datn413GapReason {
  if (ruleId === 'GAP-09' || ruleId === 'GAP-04') {
    return 'REQUIRED_KNOWLEDGE_OVERDUE';
  }
  if (ruleId === 'GAP-07' || ruleId === 'GAP-05') {
    return 'INSUFFICIENT_EVIDENCE';
  }
  return 'REQUIRED_KNOWLEDGE_MISSING';
}

@Injectable()
export class KnowledgeGapService {
  constructor(
    private readonly featureFlags: AiFeatureFlagsService,
    private readonly contextResolver: AiContextResolver,
    @Inject(KNOWLEDGE_GAP_REPOSITORY)
    private readonly repository: KnowledgeGapRepositoryPort,
    private readonly collector: KnowledgeGapDataCollector,
    private readonly explanationService: KnowledgeGapExplanationService,
    @Optional() private readonly observability?: AiObservabilityService,
    @Optional()
    @Inject(forwardRef(() => HandoverWorkflowService))
    private readonly handoverWorkflow?: HandoverWorkflowService,
    @Optional() private readonly workNotes?: WorkNotesService,
    @Optional()
    private readonly captureSources?: HandoverCaptureSourceService,
    @Optional()
    private readonly lifecycleSources?: HandoverLifecycleSourceService,
    @Optional() private readonly taskWorkspace?: TaskWorkspaceService,
    @Optional() private readonly iamScope?: HandoverIamScopeService,
  ) {}

  // =========================================================================
  // 1. LIST & FILTER FINDINGS (with live per-viewer re-authorization C06)
  // =========================================================================

  async listFindings(
    headers: AiChatRequestHeaders,
    projectId: string,
    rawQuery: Record<string, unknown>,
  ): Promise<KnowledgeGapListResponseDto> {
    this.featureFlags.assertEnabled('KNOWLEDGE_GAP');
    const stopTimer = this.observability?.startTimer();
    const context = await this.contextResolver.resolve(headers, {
      feature: 'KNOWLEDGE_GAP',
      projectId,
      contextType: rawQuery.handoverId ? 'HANDOVER' : 'PROJECT',
      contextId:
        typeof rawQuery.handoverId === 'string' ? rawQuery.handoverId : null,
    });

    const filters = this.parseFindingFilters(rawQuery);
    const [storedFindings, latestRun, linkedRecords] = await Promise.all([
      this.repository.listFindings(context.organizationId, context.projectId, {
        ...filters,
        lifecycleState: filters.lifecycleState ?? 'ALL',
      }),
      this.repository.getLatestRun(
        context.organizationId,
        context.projectId,
        filters.handoverId ?? null,
      ),
      this.repository.listGapRecords(context.organizationId, context.projectId),
    ]);

    const { visibleDtos, authzFilteredCount } =
      await this.reauthorizeAndProjectFindings({
        headers,
        context,
        findings: storedFindings,
        linkedRecords,
      });

    const visibleSummary = computeSummary(visibleDtos);
    const evaluationStatus: KnowledgeGapEvaluationStatus = latestRun
      ? latestRun.evaluationStatus
      : storedFindings.length > 0
        ? storedFindings.some((f) => f.statusClass === 'EVALUATION_UNAVAILABLE')
          ? 'PARTIAL_UNAVAILABLE'
          : 'VERIFIED'
        : 'NEVER_RUN';

    this.observability?.record({
      feature: 'KNOWLEDGE_GAP',
      requestId: context.requestId,
      organizationId: context.organizationId,
      projectId: context.projectId,
      actorId: context.principal.userId,
      contextType: context.contextType,
      retrievalMs: null,
      modelMs: null,
      e2eMs: stopTimer ? stopTimer() : 0,
      inputTokens: null,
      outputTokens: null,
      generationCalls: 0,
      modelConfig: null,
      disposition: evaluationStatus,
      failureCategory: 'NONE',
      citationCount: 0,
      evidenceCount: visibleDtos.length,
      authzFilteredCount,
    });

    return {
      projectId: context.projectId,
      handoverId: filters.handoverId ?? null,
      scopeLevel: context.principal.isLeader ? 'PROJECT' : 'ENTITY_SCOPED',
      evaluationStatus,
      lastEvaluatedAt: latestRun?.completedAt ?? latestRun?.startedAt ?? null,
      canRunDetection: context.principal.isLeader,
      explanationFeatureEnabled: this.featureFlags.isEnabled(
        'KNOWLEDGE_GAP_EXPLANATION',
      ),
      // Non-Leader Members NEVER receive inaccessible Project-level statistics (G09-R06, T-ALL-05).
      projectSummary: context.principal.isLeader ? visibleSummary : null,
      visibleSummary,
      supportedRules: KNOWLEDGE_GAP_RULE_CATALOG,
      findings: visibleDtos,
    };
  }

  // =========================================================================
  // 2. RUN DETERMINISTIC DETECTION (OD-G09-03: Leader / Coordinator D only)
  // =========================================================================

  async runDetection(
    headers: AiChatRequestHeaders,
    projectId: string,
    rawBody: unknown,
  ): Promise<KnowledgeGapDetectionRunResponseDto> {
    this.featureFlags.assertEnabled('KNOWLEDGE_GAP');
    const stopTimer = this.observability?.startTimer();
    const bodyObj = this.parseOptionalObjectBody(rawBody);
    assertNoSpoofedBodyFields(bodyObj);

    const handoverId = this.parseOptionalHexId(
      bodyObj.handoverId,
      'handoverId',
    );
    const context = await this.contextResolver.resolve(headers, {
      feature: 'KNOWLEDGE_GAP',
      projectId,
      contextType: handoverId ? 'HANDOVER' : 'PROJECT',
      contextId: handoverId,
    });

    if (!context.principal.isLeader) {
      await this.repository.appendAudit({
        organizationId: context.organizationId,
        projectId: context.projectId,
        actorUserId: context.principal.userId,
        action: 'knowledge_gap.detection.run',
        targetResource: 'project',
        targetResourceId: context.projectId,
        outcome: 'DENY',
        correlationId: context.requestId,
        metadata: { reason: 'LEADER_AUTHORITY_REQUIRED' },
      });
      throw new ForbiddenException({
        code: 'KNOWLEDGE_GAP_DETECT_FORBIDDEN',
        message:
          'Only an active Project Team Leader or Handover Coordinator can trigger Knowledge Gap detection.',
      });
    }

    const evaluatedAt = new Date().toISOString();
    const lease = await this.repository.acquireDetectionLease({
      organizationId: context.organizationId,
      projectId: context.projectId,
      handoverId,
      triggeredByUserId: context.principal.userId,
      startedAt: evaluatedAt,
    });

    try {
      const collected = await this.collector.collectForProject({
        headers,
        context,
        scopedHandoverId: handoverId,
        evaluatedAt,
      });

      const evaluated = evaluateKnowledgeGapRules(collected.input);

      const stats = await this.repository.syncEvaluatedFindings({
        organizationId: context.organizationId,
        projectId: context.projectId,
        scopedHandoverId: handoverId,
        runId: lease.id,
        evaluatedAt,
        candidates: evaluated.candidates,
        evaluatedRuleFamilies: evaluated.evaluatedRuleFamilies,
      });

      const completedAt = new Date().toISOString();
      await this.repository.completeDetectionRun({
        runId: lease.id,
        state: 'COMPLETED',
        evaluationStatus: evaluated.evaluationStatus,
        sourceAvailability: collected.input.sourceAvailability,
        completedAt,
      });

      await this.repository.appendAudit({
        organizationId: context.organizationId,
        projectId: context.projectId,
        actorUserId: context.principal.userId,
        action: 'knowledge_gap.detection.run',
        targetResource: handoverId ? 'handover' : 'project',
        targetResourceId: handoverId ?? context.projectId,
        outcome: 'ALLOW',
        correlationId: context.requestId,
        metadata: {
          runId: lease.id,
          evaluationStatus: evaluated.evaluationStatus,
          detected: evaluated.candidates.length,
          created: stats.created,
          reopened: stats.reopened,
          cleared: stats.cleared,
        },
      });

      const [storedFindings, linkedRecords] = await Promise.all([
        this.repository.listFindings(
          context.organizationId,
          context.projectId,
          {
            ...(handoverId ? { handoverId } : {}),
            lifecycleState: 'ALL',
          },
        ),
        this.repository.listGapRecords(
          context.organizationId,
          context.projectId,
        ),
      ]);

      const { visibleDtos, authzFilteredCount } =
        await this.reauthorizeAndProjectFindings({
          headers,
          context,
          findings: storedFindings,
          linkedRecords,
          prefetchedMetadata: collected.metadata,
        });

      const visibleSummary = computeSummary(visibleDtos);

      this.observability?.record({
        feature: 'KNOWLEDGE_GAP',
        requestId: context.requestId,
        organizationId: context.organizationId,
        projectId: context.projectId,
        actorId: context.principal.userId,
        contextType: context.contextType,
        retrievalMs: null,
        modelMs: null,
        e2eMs: stopTimer ? stopTimer() : 0,
        inputTokens: null,
        outputTokens: null,
        generationCalls: 0,
        modelConfig: null,
        disposition: evaluated.evaluationStatus,
        failureCategory: 'NONE',
        citationCount: 0,
        evidenceCount: visibleDtos.length,
        authzFilteredCount,
      });

      return {
        runId: lease.id,
        projectId: context.projectId,
        handoverId,
        evaluatedAt: completedAt,
        evaluationStatus: evaluated.evaluationStatus,
        sourceAvailability: collected.input.sourceAvailability,
        stats: {
          detected: evaluated.candidates.length,
          ...stats,
        },
        generationCalls: 0,
        list: {
          projectId: context.projectId,
          handoverId,
          scopeLevel: 'PROJECT',
          evaluationStatus: evaluated.evaluationStatus,
          lastEvaluatedAt: completedAt,
          canRunDetection: true,
          explanationFeatureEnabled: this.featureFlags.isEnabled(
            'KNOWLEDGE_GAP_EXPLANATION',
          ),
          projectSummary: visibleSummary,
          visibleSummary,
          supportedRules: KNOWLEDGE_GAP_RULE_CATALOG,
          findings: visibleDtos,
        },
      };
    } catch (err) {
      await this.repository.completeDetectionRun({
        runId: lease.id,
        state: 'FAILED',
        evaluationStatus: 'UNAVAILABLE',
        sourceAvailability: {
          HANDOVER: 'UNAVAILABLE',
          CAPTURE: 'UNAVAILABLE',
          CONFLICTS: 'UNAVAILABLE',
        },
        completedAt: new Date().toISOString(),
      });
      throw err;
    }
  }

  // =========================================================================
  // 3. FINDING DETAIL, LIVE RECHECK & OPTIONAL AI EXPLANATION
  // =========================================================================

  async getFindingDetail(
    headers: AiChatRequestHeaders,
    projectId: string,
    findingId: string,
  ): Promise<KnowledgeGapFindingDto> {
    this.featureFlags.assertEnabled('KNOWLEDGE_GAP');
    const context = await this.contextResolver.resolve(headers, {
      feature: 'KNOWLEDGE_GAP',
      projectId,
      contextType: 'PROJECT',
    });

    const { dto } = await this.loadAuthorizedFindingOrNotFound(
      headers,
      context,
      findingId,
    );
    return dto;
  }

  async recheckFinding(
    headers: AiChatRequestHeaders,
    projectId: string,
    findingId: string,
  ): Promise<KnowledgeGapRecheckResponseDto> {
    this.featureFlags.assertEnabled('KNOWLEDGE_GAP');
    const context = await this.contextResolver.resolve(headers, {
      feature: 'KNOWLEDGE_GAP',
      projectId,
      contextType: 'PROJECT',
    });

    const { stored } = await this.loadAuthorizedFindingOrNotFound(
      headers,
      context,
      findingId,
    );

    const checkedAt = new Date().toISOString();
    const collected = await this.collector.collectForProject({
      headers,
      context,
      scopedHandoverId: stored.handoverId,
      evaluatedAt: checkedAt,
    });
    const evaluated = evaluateKnowledgeGapRules(collected.input);

    const familyAvailable =
      collected.input.sourceAvailability[stored.ruleFamily] === 'AVAILABLE';

    // Non-leader safeguard: pre-publish handover preflight is Leader-only, so never
    // falsely clear a HANDOVER finding if the viewer's collected handover snapshot
    // did not have authoritative coverage of the target entity/preflight state.
    let hasAuthoritativeCoverage = familyAvailable;
    if (
      hasAuthoritativeCoverage &&
      !context.principal.isLeader &&
      stored.ruleFamily === 'HANDOVER' &&
      stored.handoverId !== null
    ) {
      const hoSnap = collected.input.handovers.find(
        (h) => h.handoverId === stored.handoverId,
      );
      if (!hoSnap) {
        hasAuthoritativeCoverage = false;
      } else if (
        hoSnap.publishedRevisionId === null &&
        stored.ruleId === 'GAP-01' &&
        stored.entityType === 'TASK' &&
        !hoSnap.selectedTasks.some((t) => t.taskId === stored.entityId)
      ) {
        hasAuthoritativeCoverage = false;
      } else if (
        hoSnap.publishedRevisionId === null &&
        stored.ruleId === 'GAP-06'
      ) {
        hasAuthoritativeCoverage = false;
      }
    }

    if (!hasAuthoritativeCoverage) {
      // Never clear a finding when its authoritative data source is unavailable!
      const linkedRecords = await this.repository.listGapRecords(
        context.organizationId,
        context.projectId,
        { sourceFindingId: stored.id },
      );
      const { visibleDtos } = await this.reauthorizeAndProjectFindings({
        headers,
        context,
        findings: [stored],
        linkedRecords,
        prefetchedMetadata: collected.metadata,
      });
      return {
        finding: visibleDtos[0],
        previousState: stored.lifecycleState,
        currentState: stored.lifecycleState,
        conditionStillPresent: stored.lifecycleState !== 'CLEARED',
        evaluationAvailable: false,
        checkedAt,
      };
    }

    const matchedCandidate =
      evaluated.candidates.find((c) => c.findingKey === stored.findingKey) ??
      null;

    const updated = await this.repository.updateFindingAfterRecheck({
      organizationId: context.organizationId,
      projectId: context.projectId,
      findingId: stored.id,
      expectedVersion: stored.version,
      candidate: matchedCandidate,
      checkedAt,
    });

    const linkedRecords = await this.repository.listGapRecords(
      context.organizationId,
      context.projectId,
      { sourceFindingId: updated.id },
    );
    const { visibleDtos } = await this.reauthorizeAndProjectFindings({
      headers,
      context,
      findings: [updated],
      linkedRecords,
      prefetchedMetadata: collected.metadata,
    });

    return {
      finding: visibleDtos[0],
      previousState: stored.lifecycleState,
      currentState: updated.lifecycleState,
      conditionStillPresent: Boolean(matchedCandidate),
      evaluationAvailable: true,
      checkedAt,
    };
  }

  async explainFinding(
    headers: AiChatRequestHeaders,
    projectId: string,
    findingId: string,
  ): Promise<KnowledgeGapExplanationResponseDto> {
    this.featureFlags.assertEnabled('KNOWLEDGE_GAP');
    const context = await this.contextResolver.resolve(headers, {
      feature: 'KNOWLEDGE_GAP_EXPLANATION',
      projectId,
      contextType: 'PROJECT',
    });

    const { stored } = await this.loadAuthorizedFindingOrNotFound(
      headers,
      context,
      findingId,
    );

    return this.explanationService.explainFinding({
      headers,
      context,
      finding: stored,
    });
  }

  // =========================================================================
  // 4. HUMAN-CONTROLLED REMEDIATION (existing permissions + CAS 409)
  // =========================================================================

  async remediateFinding(
    headers: AiChatRequestHeaders,
    projectId: string,
    findingId: string,
    rawBody: unknown,
    idempotencyKeyHeader?: string,
  ): Promise<KnowledgeGapRemediationResponseDto> {
    this.featureFlags.assertEnabled('KNOWLEDGE_GAP');
    const body = this.parseOptionalObjectBody(rawBody);
    assertNoSpoofedBodyFields(body);

    const action = body.action as KnowledgeGapRemediationActionType;
    if (
      action !== 'CREATE_GAP_RECORD' &&
      action !== 'CREATE_REMEDIATION_TASK' &&
      action !== 'RETRY_INDEXING'
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message:
          'action must be one of CREATE_GAP_RECORD, CREATE_REMEDIATION_TASK, or RETRY_INDEXING.',
      });
    }

    const expectedVersion = this.parseRequiredPositiveInt(
      body.expectedVersion,
      'expectedVersion',
    );

    const context = await this.contextResolver.resolve(headers, {
      feature: 'KNOWLEDGE_GAP',
      projectId,
      contextType: 'PROJECT',
    });

    const { stored } = await this.loadAuthorizedFindingOrNotFound(
      headers,
      context,
      findingId,
    );

    if (stored.version !== expectedVersion) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'Finding version changed before remediation confirmation. Refresh and retry.',
      });
    }

    if (action === 'CREATE_GAP_RECORD') {
      const title =
        typeof body.title === 'string' && body.title.trim().length > 0
          ? body.title.trim()
          : `[${stored.ruleId}] ${stored.explanation.slice(0, 140)}`;
      const description =
        typeof body.description === 'string' &&
        body.description.trim().length > 0
          ? body.description.trim()
          : stored.explanation;
      const reason: Datn413GapReason =
        typeof body.reason === 'string' &&
        VALID_DATN413_REASONS.has(body.reason as Datn413GapReason)
          ? (body.reason as Datn413GapReason)
          : defaultReasonForRule(stored.ruleId);

      // Atomic CAS bump prevents two concurrent confirm clicks from racing
      await this.repository.bumpFindingVersionCas({
        organizationId: context.organizationId,
        projectId: context.projectId,
        findingId: stored.id,
        expectedVersion,
      });

      const references: Datn413GapReference[] = stored.evidenceRefs
        .filter(
          (ref): ref is typeof ref & { kind: Datn413GapReference['kind'] } =>
            ref.available !== false &&
            VALID_REFERENCE_KINDS.has(ref.kind as Datn413GapReference['kind']),
        )
        .map((ref) => ({
          kind: ref.kind,
          id: ref.id,
          ...(ref.version ? { version: ref.version } : {}),
        }));

      const { record, replayed } = await this.createGapRecordInternal({
        headers,
        context,
        title,
        description,
        severity: stored.severity,
        reason,
        sourceKind: 'GAP_FINDING',
        sourceFindingId: stored.id,
        assignedToUserId:
          typeof body.assignedToUserId === 'string'
            ? body.assignedToUserId.trim() || null
            : null,
        references,
        idempotencyKey: idempotencyKeyHeader?.trim() || null,
      });

      return {
        findingId: stored.id,
        action,
        outcome: replayed ? 'REPLAYED' : 'CREATED',
        createdGapRecord: record,
      };
    }

    if (action === 'CREATE_REMEDIATION_TASK') {
      if (!context.principal.isLeader) {
        await this.repository.appendAudit({
          organizationId: context.organizationId,
          projectId: context.projectId,
          actorUserId: context.principal.userId,
          action: 'knowledge_gap.remediate.create_task',
          targetResource: 'knowledge_gap_finding',
          targetResourceId: stored.id,
          outcome: 'DENY',
          correlationId: context.requestId,
        });
        throw new ForbiddenException({
          code: 'KNOWLEDGE_GAP_REMEDIATION_FORBIDDEN',
          message:
            'Only an active Project Team Leader can create a remediation task from a Knowledge Gap finding.',
        });
      }
      if (!this.taskWorkspace) {
        throw new ServiceUnavailableException({
          code: 'TASK_SERVICE_UNAVAILABLE',
          message: 'Task Workspace service is temporarily unavailable.',
        });
      }

      const taskTitle =
        typeof body.title === 'string' && body.title.trim().length > 0
          ? body.title.trim().slice(0, 255)
          : `[Knowledge Gap ${stored.ruleId}] ${stored.recommendedRemediation.slice(0, 180)}`;
      const taskDescription =
        typeof body.description === 'string' &&
        body.description.trim().length > 0
          ? body.description.trim().slice(0, 5000)
          : `${stored.explanation}\n\nRecommended remediation: ${stored.recommendedRemediation}`;

      await this.repository.bumpFindingVersionCas({
        organizationId: context.organizationId,
        projectId: context.projectId,
        findingId: stored.id,
        expectedVersion,
      });

      const taskPriority =
        stored.severity === 'CRITICAL' || stored.severity === 'HIGH'
          ? 'HIGH'
          : stored.severity === 'LOW'
            ? 'LOW'
            : 'MEDIUM';

      const idempKey =
        idempotencyKeyHeader?.trim() ||
        createHash('sha256')
          .update(
            `kg-task:${stored.id}:v${expectedVersion}:${context.principal.userId}`,
          )
          .digest('hex')
          .slice(0, 36);

      const created = await this.taskWorkspace.createProjectTask({
        authorizationHeader: headers.authorization,
        cookieHeader: headers.cookie,
        csrfHeader: headers.csrfToken,
        idempotencyKeyHeader: idempKey,
        headerOrgId: headers.organizationId,
        correlationId: context.requestId ?? undefined,
        projectId: context.projectId,
        body: {
          title: taskTitle,
          description: taskDescription,
          type: 'TASK',
          priority: taskPriority,
          ...(typeof body.assigneeId === 'string' && body.assigneeId.trim()
            ? { assigneeId: body.assigneeId.trim() }
            : {}),
        },
      });

      const taskBody = (created.body ?? {}) as Record<string, unknown>;
      const createdTaskId = typeof taskBody.id === 'string' ? taskBody.id : '';
      const createdTaskKey =
        typeof taskBody.key === 'string' ? taskBody.key : '';
      const createdTaskTitle =
        typeof taskBody.title === 'string' ? taskBody.title : taskTitle;
      const createdTaskStatus =
        typeof taskBody.status === 'string' ? taskBody.status : 'TODO';

      await this.repository.appendAudit({
        organizationId: context.organizationId,
        projectId: context.projectId,
        actorUserId: context.principal.userId,
        action: 'knowledge_gap.remediate.create_task',
        targetResource: 'knowledge_gap_finding',
        targetResourceId: stored.id,
        outcome: 'ALLOW',
        correlationId: context.requestId,
        metadata: { createdTaskId },
      });

      return {
        findingId: stored.id,
        action,
        outcome: 'CREATED',
        createdTask: {
          id: createdTaskId,
          key: createdTaskKey,
          title: createdTaskTitle,
          status: createdTaskStatus,
        },
      };
    }

    // RETRY_INDEXING — strictly for GAP-05 on PROJECT_DOCUMENT / WORK_REPORT when live canRetry === true
    if (
      stored.ruleId !== 'GAP-05' ||
      (stored.entityType !== 'PROJECT_DOCUMENT' &&
        stored.entityType !== 'WORK_REPORT')
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message:
          'RETRY_INDEXING is supported only for GAP-05 findings on Project Documents or Work Reports.',
      });
    }
    if (!this.workNotes) {
      throw new ServiceUnavailableException({
        code: 'CAPTURE_SERVICE_UNAVAILABLE',
        message: 'Capture service is temporarily unavailable.',
      });
    }

    const captureHeaders = toCaptureHeaders(headers);
    const liveAvailability =
      stored.entityType === 'PROJECT_DOCUMENT'
        ? (
            await this.workNotes.getDocument(
              captureHeaders,
              context.projectId,
              stored.entityId,
            )
          ).knowledgeAvailability
        : (
            await this.workNotes.getWorkReport(
              captureHeaders,
              context.projectId,
              stored.entityId,
            )
          ).knowledgeAvailability;

    if (!liveAvailability?.canRetry) {
      throw new ForbiddenException({
        code: 'KNOWLEDGE_GAP_RETRY_NOT_ALLOWED',
        message:
          'Indexing retry is not permitted for your role or current source state.',
      });
    }

    await this.repository.bumpFindingVersionCas({
      organizationId: context.organizationId,
      projectId: context.projectId,
      findingId: stored.id,
      expectedVersion,
    });

    const syncRes =
      stored.entityType === 'PROJECT_DOCUMENT'
        ? await this.workNotes.syncDocumentToSag(
            captureHeaders,
            context.projectId,
            stored.entityId,
          )
        : await this.workNotes.syncWorkReportToSag(
            captureHeaders,
            context.projectId,
            stored.entityId,
          );

    await this.repository.appendAudit({
      organizationId: context.organizationId,
      projectId: context.projectId,
      actorUserId: context.principal.userId,
      action: 'knowledge_gap.remediate.retry_indexing',
      targetResource: stored.entityType,
      targetResourceId: stored.entityId,
      outcome: 'ALLOW',
      correlationId: context.requestId,
      metadata: { findingId: stored.id },
    });

    return {
      findingId: stored.id,
      action,
      outcome: 'TRIGGERED',
      retryResult: {
        sourceKind: stored.entityType,
        sourceId: stored.entityId,
        indexState: syncRes.knowledgeAvailability?.indexState ?? syncRes.status,
      },
    };
  }

  // =========================================================================
  // 5. FORMAL DATN-413 R0.8 HUMAN-OWNED KNOWLEDGE GAP RECORDS
  // =========================================================================

  async listGapRecords(
    headers: AiChatRequestHeaders,
    projectId: string,
    rawQuery: Record<string, unknown>,
  ): Promise<{ data: Datn413GapRecordDto[] }> {
    this.featureFlags.assertEnabled('KNOWLEDGE_GAP');
    const context = await this.contextResolver.resolve(headers, {
      feature: 'KNOWLEDGE_GAP',
      projectId,
      contextType: 'PROJECT',
    });

    let statusFilter: Datn413GapStatus | undefined;
    if (typeof rawQuery.status === 'string' && rawQuery.status.trim()) {
      const upper = rawQuery.status.trim().toUpperCase();
      if (upper !== 'OPEN' && upper !== 'IN_PROGRESS' && upper !== 'RESOLVED') {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message:
            'status filter must be OPEN, IN_PROGRESS, or RESOLVED (IGNORED is not supported per DATN-413 R0.8).',
        });
      }
      statusFilter = upper;
    }

    const sourceFindingId = this.parseOptionalHexId(
      rawQuery.sourceFindingId,
      'sourceFindingId',
    );

    const records = await this.repository.listGapRecords(
      context.organizationId,
      context.projectId,
      {
        ...(statusFilter ? { status: statusFilter } : {}),
        ...(sourceFindingId ? { sourceFindingId } : {}),
      },
    );

    const projected = await Promise.all(
      records.map((rec) =>
        this.projectGapRecordForViewer(headers, context, rec),
      ),
    );
    return { data: projected };
  }

  async createGapRecord(
    headers: AiChatRequestHeaders,
    projectId: string,
    rawBody: unknown,
    idempotencyKeyHeader?: string,
  ): Promise<{ record: Datn413GapRecordDto; replayed: boolean }> {
    this.featureFlags.assertEnabled('KNOWLEDGE_GAP');
    const body = this.parseOptionalObjectBody(rawBody);
    assertNoSpoofedBodyFields(body);

    const context = await this.contextResolver.resolve(headers, {
      feature: 'KNOWLEDGE_GAP',
      projectId,
      contextType: 'PROJECT',
    });

    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (title.length < 3 || title.length > 200) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'title is required and must be between 3 and 200 characters.',
      });
    }
    const description =
      typeof body.description === 'string' ? body.description.trim() : '';
    if (description.length < 3 || description.length > 2000) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message:
          'description is required and must be between 3 and 2000 characters.',
      });
    }

    const rawReason =
      typeof body.reason === 'string'
        ? body.reason.trim().toUpperCase()
        : 'REQUIRED_KNOWLEDGE_MISSING';
    if (!VALID_DATN413_REASONS.has(rawReason as Datn413GapReason)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message:
          'reason must be INSUFFICIENT_EVIDENCE, REQUIRED_KNOWLEDGE_MISSING, or REQUIRED_KNOWLEDGE_OVERDUE.',
      });
    }

    const rawSourceKind =
      typeof body.sourceKind === 'string'
        ? body.sourceKind.trim().toUpperCase()
        : body.sourceFindingId
          ? 'GAP_FINDING'
          : 'REQUIRED_KNOWLEDGE_FOLLOW_UP';
    if (
      !VALID_DATN413_SOURCE_KINDS.has(rawSourceKind as Datn413GapSourceKind)
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message:
          'sourceKind must be GAP_FINDING, ASSISTANT_INSUFFICIENT_EVIDENCE, or REQUIRED_KNOWLEDGE_FOLLOW_UP.',
      });
    }

    const rawSeverity =
      typeof body.severity === 'string'
        ? body.severity.trim().toUpperCase()
        : 'MEDIUM';
    if (
      !(KNOWLEDGE_GAP_SEVERITIES as readonly string[]).includes(rawSeverity)
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'severity must be CRITICAL, HIGH, MEDIUM, or LOW.',
      });
    }

    const sourceFindingId = this.parseOptionalHexId(
      body.sourceFindingId,
      'sourceFindingId',
    );
    if (sourceFindingId) {
      await this.loadAuthorizedFindingOrNotFound(
        headers,
        context,
        sourceFindingId,
      );
    }

    const references = this.parseGapReferences(body.references);
    const assignedToUserId =
      typeof body.assignedToUserId === 'string' && body.assignedToUserId.trim()
        ? body.assignedToUserId.trim()
        : null;

    if (assignedToUserId && !context.principal.isLeader) {
      throw new ForbiddenException({
        code: 'KNOWLEDGE_GAP_ASSIGN_FORBIDDEN',
        message:
          'Only an active Project Team Leader can assign a Knowledge Gap.',
      });
    }

    return this.createGapRecordInternal({
      headers,
      context,
      title,
      description,
      severity: rawSeverity as KnowledgeGapSeverity,
      reason: rawReason as Datn413GapReason,
      sourceKind: rawSourceKind as Datn413GapSourceKind,
      sourceFindingId,
      assignedToUserId,
      references,
      idempotencyKey: idempotencyKeyHeader?.trim() || null,
    });
  }

  async updateGapRecord(
    headers: AiChatRequestHeaders,
    projectId: string,
    recordId: string,
    rawBody: unknown,
  ): Promise<Datn413GapRecordDto> {
    this.featureFlags.assertEnabled('KNOWLEDGE_GAP');
    const body = this.parseOptionalObjectBody(rawBody);
    assertNoSpoofedBodyFields(body);

    const context = await this.contextResolver.resolve(headers, {
      feature: 'KNOWLEDGE_GAP',
      projectId,
      contextType: 'PROJECT',
    });

    const existing = await this.repository.findGapRecordById(
      context.organizationId,
      context.projectId,
      recordId,
    );
    if (!existing) {
      throw new NotFoundException({
        code: 'KNOWLEDGE_GAP_RECORD_NOT_FOUND',
        message: 'Knowledge gap record not found.',
      });
    }
    if (existing.status === 'RESOLVED') {
      throw new ConflictException({
        code: 'KNOWLEDGE_GAP_ALREADY_RESOLVED',
        message:
          'Resolved Knowledge Gap records cannot be modified or reopened (DATN-413 R0.8).',
      });
    }

    const expectedVersion = this.parseRequiredPositiveInt(
      body.expectedVersion,
      'expectedVersion',
    );

    const actorId = context.principal.userId;
    const isCreator = existing.reportedByUserId === actorId;
    const isAssignee = existing.assignedToUserId === actorId;
    const isLeader = context.principal.isLeader;

    // B03: Enforce actor-level update authorization BEFORE field checks so an
    // unauthorized read-only member can never mutate version/updatedAt or emit
    // an ALLOW audit via an empty or version-only PATCH payload.
    if (!isLeader && !isCreator && !isAssignee) {
      throw new ForbiddenException({
        code: 'KNOWLEDGE_GAP_UPDATE_FORBIDDEN',
        message:
          'Only the Project Team Leader, gap creator, or assigned member can update this Knowledge Gap record.',
      });
    }

    let nextTitle: string | undefined;
    let nextDescription: string | undefined;
    let nextStatus: 'OPEN' | 'IN_PROGRESS' | undefined;
    let nextAssignee: string | null | undefined;

    if (body.title !== undefined || body.description !== undefined) {
      if (!isCreator && !isLeader) {
        throw new ForbiddenException({
          code: 'KNOWLEDGE_GAP_UPDATE_FORBIDDEN',
          message:
            'Only the gap creator or Project Team Leader can edit the unresolved summary.',
        });
      }
      if (body.title !== undefined) {
        const trimmed = typeof body.title === 'string' ? body.title.trim() : '';
        if (trimmed.length < 3 || trimmed.length > 200) {
          throw new BadRequestException({
            code: 'VALIDATION_FAILED',
            message: 'title must be between 3 and 200 characters.',
          });
        }
        nextTitle = trimmed;
      }
      if (body.description !== undefined) {
        const trimmed =
          typeof body.description === 'string' ? body.description.trim() : '';
        if (trimmed.length < 3 || trimmed.length > 2000) {
          throw new BadRequestException({
            code: 'VALIDATION_FAILED',
            message: 'description must be between 3 and 2000 characters.',
          });
        }
        nextDescription = trimmed;
      }
    }

    if (body.status !== undefined) {
      const upper =
        typeof body.status === 'string' ? body.status.trim().toUpperCase() : '';
      if (upper === 'IGNORED') {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message:
            'IGNORED status is prohibited by DATN-413 R0.8. Use OPEN, IN_PROGRESS, or the explicit /resolve endpoint.',
        });
      }
      if (upper !== 'OPEN' && upper !== 'IN_PROGRESS') {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message:
            'PATCH status supports OPEN or IN_PROGRESS only; use /resolve to resolve.',
        });
      }
      if (!isAssignee && !isLeader) {
        throw new ForbiddenException({
          code: 'KNOWLEDGE_GAP_UPDATE_FORBIDDEN',
          message:
            'Only the assignee or Project Team Leader can update gap progress.',
        });
      }
      nextStatus = upper;
    }

    if (body.assignedToUserId !== undefined) {
      if (!isLeader) {
        throw new ForbiddenException({
          code: 'KNOWLEDGE_GAP_ASSIGN_FORBIDDEN',
          message:
            'Only an active Project Team Leader can assign or reassign a Knowledge Gap.',
        });
      }
      if (body.assignedToUserId === null || body.assignedToUserId === '') {
        nextAssignee = null;
      } else if (typeof body.assignedToUserId === 'string') {
        const targetId = body.assignedToUserId.trim();
        await this.assertEligibleActiveAssignee(
          context.organizationId,
          context.projectId,
          targetId,
        );
        nextAssignee = targetId;
      } else {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: 'assignedToUserId must be a valid user id string or null.',
        });
      }
    }

    if (
      nextTitle === undefined &&
      nextDescription === undefined &&
      nextStatus === undefined &&
      nextAssignee === undefined
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message:
          'At least one updatable field (title, description, status, or assignedToUserId) is required.',
      });
    }

    const updated = await this.repository.updateGapRecord({
      organizationId: context.organizationId,
      projectId: context.projectId,
      recordId: existing.id,
      expectedVersion,
      title: nextTitle,
      description: nextDescription,
      status: nextStatus,
      assignedToUserId: nextAssignee,
    });

    await this.repository.appendAudit({
      organizationId: context.organizationId,
      projectId: context.projectId,
      actorUserId: actorId,
      action: 'knowledge_gap.record.updated',
      targetResource: 'knowledge_gap',
      targetResourceId: updated.id,
      outcome: 'ALLOW',
      correlationId: context.requestId,
      metadata: {
        status: updated.status,
        version: updated.version,
      },
    });

    return this.projectGapRecordForViewer(headers, context, updated);
  }

  async resolveGapRecord(
    headers: AiChatRequestHeaders,
    projectId: string,
    recordId: string,
    rawBody: unknown,
  ): Promise<Datn413GapRecordDto> {
    this.featureFlags.assertEnabled('KNOWLEDGE_GAP');
    const body = this.parseOptionalObjectBody(rawBody);
    assertNoSpoofedBodyFields(body);

    const context = await this.contextResolver.resolve(headers, {
      feature: 'KNOWLEDGE_GAP',
      projectId,
      contextType: 'PROJECT',
    });

    const existing = await this.repository.findGapRecordById(
      context.organizationId,
      context.projectId,
      recordId,
    );
    if (!existing) {
      throw new NotFoundException({
        code: 'KNOWLEDGE_GAP_RECORD_NOT_FOUND',
        message: 'Knowledge gap record not found.',
      });
    }
    if (existing.status === 'RESOLVED') {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message: 'Knowledge gap record is already resolved.',
      });
    }

    const actorId = context.principal.userId;
    const isAssignee = existing.assignedToUserId === actorId;
    const isLeader = context.principal.isLeader;
    if (!isAssignee && !isLeader) {
      await this.repository.appendAudit({
        organizationId: context.organizationId,
        projectId: context.projectId,
        actorUserId: actorId,
        action: 'knowledge_gap.record.resolve',
        targetResource: 'knowledge_gap',
        targetResourceId: existing.id,
        outcome: 'DENY',
        correlationId: context.requestId,
      });
      throw new ForbiddenException({
        code: 'KNOWLEDGE_GAP_RESOLVE_FORBIDDEN',
        message:
          'Only the assigned owner or an active Project Team Leader can resolve a Knowledge Gap.',
      });
    }

    const expectedVersion = this.parseRequiredPositiveInt(
      body.expectedVersion,
      'expectedVersion',
    );
    const resolutionNote =
      typeof body.resolutionNote === 'string' ? body.resolutionNote.trim() : '';
    if (resolutionNote.length < 3 || resolutionNote.length > 2000) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message:
          'resolutionNote is required and must be between 3 and 2000 characters (DATN-413 D-07).',
      });
    }

    const resolutionReferences = this.parseGapReferences(
      body.references ?? body.resolutionReferences,
    );

    // DATN-413 D-07: require at least one valid reference unless note explicitly explains why none exists.
    if (resolutionReferences.length === 0 && resolutionNote.length < 15) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message:
          'At least one verified reference is required to resolve, or provide a resolutionNote (>= 15 chars) explaining why no reference exists.',
      });
    }

    if (resolutionReferences.length > 0) {
      await this.validateReferencesExistAndAuthorized(
        headers,
        context,
        resolutionReferences,
      );
    }

    const resolvedAt = new Date().toISOString();
    const resolved = await this.repository.resolveGapRecord({
      organizationId: context.organizationId,
      projectId: context.projectId,
      recordId: existing.id,
      expectedVersion,
      resolvedByUserId: actorId,
      resolutionNote,
      resolutionReferences,
      resolvedAt,
    });

    await this.repository.appendAudit({
      organizationId: context.organizationId,
      projectId: context.projectId,
      actorUserId: actorId,
      action: 'knowledge_gap.record.resolved',
      targetResource: 'knowledge_gap',
      targetResourceId: resolved.id,
      outcome: 'ALLOW',
      correlationId: context.requestId,
      metadata: {
        resolutionOutcome: 'RESOLVED',
        referenceCount: resolutionReferences.length,
        version: resolved.version,
      },
    });

    return this.projectGapRecordForViewer(headers, context, resolved);
  }

  // =========================================================================
  // 6. SINGLE SOURCE OF TRUTH EXPORT FOR G10 HANDOVER COPILOT (§19.7)
  // =========================================================================

  async getFindingsForHandover(
    headers: AiChatRequestHeaders,
    projectId: string,
    handoverId: string,
  ): Promise<HandoverKnowledgeGapsSnapshot> {
    if (!this.featureFlags.isEnabled('KNOWLEDGE_GAP')) {
      return {
        projectId,
        handoverId,
        evaluatedAt: null,
        evaluationStatus: 'UNAVAILABLE',
        featureEnabled: false,
        findings: [],
        counts: {
          total: 0,
          confirmedViolation: 0,
          potentialImprovement: 0,
          insufficientInformation: 0,
          evaluationUnavailable: 0,
          bySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 },
        },
      };
    }

    const cleanHandoverId = this.parseOptionalHexId(handoverId, 'handoverId');
    if (!cleanHandoverId) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Invalid handoverId.',
      });
    }

    const list = await this.listFindings(headers, projectId, {
      handoverId: cleanHandoverId,
      lifecycleState: 'ALL',
    });

    const activeFindings = list.findings.filter(
      (f) => f.lifecycleState !== 'CLEARED',
    );
    const summary = computeSummary(activeFindings);

    return {
      projectId: list.projectId,
      handoverId: cleanHandoverId,
      evaluatedAt: list.lastEvaluatedAt,
      evaluationStatus: list.evaluationStatus,
      featureEnabled: true,
      findings: activeFindings,
      counts: {
        total: activeFindings.length,
        confirmedViolation: summary.byStatusClass.CONFIRMED_VIOLATION,
        potentialImprovement: summary.byStatusClass.POTENTIAL_IMPROVEMENT,
        insufficientInformation: summary.byStatusClass.INSUFFICIENT_INFORMATION,
        evaluationUnavailable: summary.byStatusClass.EVALUATION_UNAVAILABLE,
        bySeverity: summary.bySeverity,
      },
    };
  }

  // =========================================================================
  // INTERNAL HELPERS — PER-VIEWER RE-AUTH (C06), REFERENCES & ACTIONS
  // =========================================================================

  private async createGapRecordInternal(input: {
    headers: AiChatRequestHeaders;
    context: AiResolvedContext;
    title: string;
    description: string;
    severity: KnowledgeGapSeverity;
    reason: Datn413GapReason;
    sourceKind: Datn413GapSourceKind;
    sourceFindingId: string | null;
    assignedToUserId: string | null;
    references: readonly Datn413GapReference[];
    idempotencyKey: string | null;
  }): Promise<{ record: Datn413GapRecordDto; replayed: boolean }> {
    if (input.assignedToUserId) {
      await this.assertEligibleActiveAssignee(
        input.context.organizationId,
        input.context.projectId,
        input.assignedToUserId,
      );
    }

    if (input.references.length > 0) {
      await this.validateReferencesExistAndAuthorized(
        input.headers,
        input.context,
        input.references,
      );
    }

    const { record, replayed } = await this.repository.createGapRecord({
      organizationId: input.context.organizationId,
      projectId: input.context.projectId,
      title: input.title,
      description: input.description,
      severity: input.severity,
      reason: input.reason,
      sourceKind: input.sourceKind,
      sourceFindingId: input.sourceFindingId,
      reportedByUserId: input.context.principal.userId,
      assignedToUserId: input.assignedToUserId,
      references: input.references,
      idempotencyKey: input.idempotencyKey,
    });

    if (!replayed) {
      await this.repository.appendAudit({
        organizationId: input.context.organizationId,
        projectId: input.context.projectId,
        actorUserId: input.context.principal.userId,
        action: 'knowledge_gap.record.created',
        targetResource: 'knowledge_gap',
        targetResourceId: record.id,
        outcome: 'ALLOW',
        correlationId: input.context.requestId,
        metadata: {
          reason: record.reason,
          sourceKind: record.sourceKind,
          sourceFindingId: record.sourceFindingId,
        },
      });
    }

    const projected = await this.projectGapRecordForViewer(
      input.headers,
      input.context,
      record,
    );
    return { record: projected, replayed };
  }

  private async loadAuthorizedFindingOrNotFound(
    headers: AiChatRequestHeaders,
    context: AiResolvedContext,
    findingId: string,
  ): Promise<{
    stored: StoredKnowledgeGapFinding;
    dto: KnowledgeGapFindingDto;
  }> {
    const cleanId = this.parseOptionalHexId(findingId, 'findingId');
    if (!cleanId) {
      throw new NotFoundException({
        code: 'KNOWLEDGE_GAP_FINDING_NOT_FOUND',
        message: 'Knowledge gap finding not found.',
      });
    }
    const stored = await this.repository.findFindingById(
      context.organizationId,
      context.projectId,
      cleanId,
    );
    if (!stored) {
      throw new NotFoundException({
        code: 'KNOWLEDGE_GAP_FINDING_NOT_FOUND',
        message: 'Knowledge gap finding not found.',
      });
    }

    const linkedRecords = await this.repository.listGapRecords(
      context.organizationId,
      context.projectId,
      { sourceFindingId: stored.id },
    );

    const { visibleDtos } = await this.reauthorizeAndProjectFindings({
      headers,
      context,
      findings: [stored],
      linkedRecords,
    });
    if (visibleDtos.length === 0) {
      // Uniform 404 prevents existence oracle (Security #170 item 3).
      throw new NotFoundException({
        code: 'KNOWLEDGE_GAP_FINDING_NOT_FOUND',
        message: 'Knowledge gap finding not found.',
      });
    }

    return { stored, dto: visibleDtos[0] };
  }

  private async reauthorizeAndProjectFindings(params: {
    headers: AiChatRequestHeaders;
    context: AiResolvedContext;
    findings: readonly StoredKnowledgeGapFinding[];
    linkedRecords: readonly StoredDatn413GapRecord[];
    prefetchedMetadata?: CollectedDisplayMetadata;
  }): Promise<{
    visibleDtos: KnowledgeGapFindingDto[];
    authzFilteredCount: number;
  }> {
    const { headers, context, findings, linkedRecords, prefetchedMetadata } =
      params;

    if (findings.length === 0) {
      return { visibleDtos: [], authzFilteredCount: 0 };
    }

    const viewer: HandoverSourceViewer = {
      organizationId: context.organizationId,
      projectId: context.projectId,
      userId: context.principal.userId,
      isProjectMember: true,
      isProjectLeader: context.principal.isLeader,
    };

    // 1. Live readable handovers for current viewer
    const readableHandoverIds = new Set<string>(
      prefetchedMetadata?.readableHandoverIds ?? [],
    );
    const handoverTitles = new Map<string, string>(
      prefetchedMetadata?.handoverTitles ?? [],
    );

    const needsHandoverCheck = findings.some((f) => f.handoverId !== null);
    if (
      needsHandoverCheck &&
      this.handoverWorkflow &&
      readableHandoverIds.size === 0
    ) {
      try {
        const res = await this.handoverWorkflow.listHandovers(
          context.projectId,
          { limit: 100 },
          toHandoverHeaders(headers),
        );
        for (const h of res.body.data) {
          readableHandoverIds.add(h.id.toLowerCase());
          handoverTitles.set(h.id.toLowerCase(), h.title);
        }
      } catch {
        // Fail-closed: if handover list fails, viewer has no verified handover reads
      }
    }

    // 2. Live Capture source ACL check for PROJECT_DOCUMENT / WORK_REPORT / WORK_NOTE findings
    const captureRefsToCheck: Array<{
      kind: 'PROJECT_DOCUMENT' | 'WORK_REPORT' | 'TASK_NOTE';
      id: string;
      version: number;
    }> = [];
    const seenCaptureCheckKeys = new Set<string>();
    for (const f of findings) {
      if (
        f.entityType === 'PROJECT_DOCUMENT' ||
        f.entityType === 'WORK_REPORT' ||
        f.entityType === 'WORK_NOTE'
      ) {
        const mappedKind =
          f.entityType === 'WORK_NOTE' ? 'TASK_NOTE' : f.entityType;
        const ver =
          f.evidenceRefs.find(
            (r) =>
              r.id.toLowerCase() === f.entityId.toLowerCase() &&
              typeof r.version === 'number',
          )?.version ?? 1;
        const k = `${mappedKind}:${f.entityId.toLowerCase()}:${ver}`;
        if (!seenCaptureCheckKeys.has(k) && OBJECT_ID_RE.test(f.entityId)) {
          seenCaptureCheckKeys.add(k);
          captureRefsToCheck.push({
            kind: mappedKind,
            id: f.entityId.toLowerCase(),
            version: ver,
          });
        }
      }
    }

    const captureReadableByKey = new Map<
      string,
      { readable: boolean; title: string; canRetry: boolean }
    >();
    if (captureRefsToCheck.length > 0) {
      if (this.workNotes) {
        const captureHeaders = toCaptureHeaders(headers);
        await Promise.all(
          captureRefsToCheck.map(async (ref) => {
            const mapKey = `${ref.kind}:${ref.id}`;
            try {
              if (ref.kind === 'PROJECT_DOCUMENT') {
                const doc = await this.workNotes!.getDocument(
                  captureHeaders,
                  context.projectId,
                  ref.id,
                );
                captureReadableByKey.set(mapKey, {
                  readable: true,
                  title: doc.title,
                  canRetry: Boolean(doc.knowledgeAvailability?.canRetry),
                });
              } else if (ref.kind === 'WORK_REPORT') {
                const rep = await this.workNotes!.getWorkReport(
                  captureHeaders,
                  context.projectId,
                  ref.id,
                );
                captureReadableByKey.set(mapKey, {
                  readable: true,
                  title: rep.title || `Work Report`,
                  canRetry: Boolean(rep.knowledgeAvailability?.canRetry),
                });
              } else {
                const note = await this.workNotes!.getProjectTaskNote(
                  captureHeaders,
                  context.projectId,
                  ref.id,
                );
                captureReadableByKey.set(mapKey, {
                  readable: true,
                  title: note.title,
                  canRetry: false,
                });
              }
            } catch (err: unknown) {
              const status = (
                err as { getStatus?: () => number } | null
              )?.getStatus?.();
              if (status === 403 || status === 404) {
                captureReadableByKey.set(mapKey, {
                  readable: false,
                  title: '',
                  canRetry: false,
                });
              } else if (!context.principal.isLeader) {
                throw new ServiceUnavailableException({
                  code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
                  message: 'Unable to verify knowledge source authorization.',
                });
              }
            }
          }),
        );
      } else if (this.captureSources) {
        try {
          const evaluated = await this.captureSources.evaluateSourcesBatch(
            viewer,
            captureRefsToCheck,
          );
          for (const ev of evaluated) {
            captureReadableByKey.set(`${ev.kind}:${ev.id.toLowerCase()}`, {
              readable: ev.readable,
              title: ev.title,
              canRetry: Boolean(ev.knowledgeAvailability?.canRetry),
            });
          }
        } catch {
          if (!context.principal.isLeader) {
            throw new ServiceUnavailableException({
              code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
              message: 'Unable to verify knowledge source authorization.',
            });
          }
        }
      }
    }

    // 3. Live SAG Conflict source authorization via WorkNotesService.resolveContinuumSourcesBySagDocumentIds (#170 item 1)
    const conflictSagDocIds = new Set<string>();
    for (const f of findings) {
      if (f.ruleId === 'GAP-07' && f.entityType === 'CONFLICT') {
        for (const ref of f.evidenceRefs) {
          if (ref.kind === 'PROJECT_DOCUMENT' && ref.id) {
            conflictSagDocIds.add(ref.id);
          }
        }
      }
    }

    const conflictDocAuthById = new Map<
      string,
      { allowed: boolean; title?: string }
    >();
    if (conflictSagDocIds.size > 0) {
      if (!this.workNotes) {
        if (!context.principal.isLeader) {
          throw new ServiceUnavailableException({
            code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
            message: 'Unable to verify conflict source authorization.',
          });
        }
      } else {
        try {
          const resolvedMap =
            await this.workNotes.resolveContinuumSourcesBySagDocumentIds({
              organizationId: context.organizationId,
              projectId: context.projectId,
              sagDocumentIds: [...conflictSagDocIds],
              viewer: {
                userId: context.principal.userId,
                isLeader: context.principal.isLeader,
                isManager: context.principal.isManager,
                isProjectMember: true,
              },
            });
          for (const sagId of conflictSagDocIds) {
            const outcome = resolvedMap.get(sagId);
            if (!outcome || outcome.outcome === 'DENIED') {
              conflictDocAuthById.set(sagId, { allowed: false });
            } else if (outcome.outcome === 'AUTHORIZED') {
              conflictDocAuthById.set(sagId, {
                allowed: !outcome.source.isRevoked,
                title: outcome.source.title,
              });
            } else {
              // NOT_CONTINUUM_SOURCE (native SAG upload in this project)
              conflictDocAuthById.set(sagId, { allowed: true });
            }
          }
        } catch {
          throw new ServiceUnavailableException({
            code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
            message: 'Unable to verify conflict source authorization.',
          });
        }
      }
    }

    const linkedRecordByFindingId = new Map<string, StoredDatn413GapRecord>();
    for (const rec of linkedRecords) {
      if (rec.sourceFindingId) {
        const existing = linkedRecordByFindingId.get(rec.sourceFindingId);
        if (!existing || rec.updatedAt > existing.updatedAt) {
          linkedRecordByFindingId.set(rec.sourceFindingId, rec);
        }
      }
    }

    const visibleDtos: KnowledgeGapFindingDto[] = [];
    let authzFilteredCount = 0;

    for (const f of findings) {
      // Handover-scoped findings require live Handover READ access
      if (f.handoverId !== null && !readableHandoverIds.has(f.handoverId)) {
        authzFilteredCount += 1;
        continue;
      }

      // Project-level EVALUATION_UNAVAILABLE health notices are Leader-only unless scoped to a readable handover
      if (
        f.entityType === 'PROJECT' &&
        !context.principal.isLeader &&
        f.handoverId === null
      ) {
        authzFilteredCount += 1;
        continue;
      }

      // Capture source findings require verified live readability for non-Leaders (fail-closed, S-G09-01)
      if (
        !context.principal.isLeader &&
        (f.entityType === 'PROJECT_DOCUMENT' ||
          f.entityType === 'WORK_REPORT' ||
          f.entityType === 'WORK_NOTE')
      ) {
        const mappedKind =
          f.entityType === 'WORK_NOTE' ? 'TASK_NOTE' : f.entityType;
        const evalResult = captureReadableByKey.get(
          `${mappedKind}:${f.entityId.toLowerCase()}`,
        );
        if (!evalResult || !evalResult.readable) {
          authzFilteredCount += 1;
          continue;
        }
      }

      // GAP-07 conflict findings: if any referenced source is DENIED/revoked/unverified for viewer, withhold (fail-closed, S-G09-01)
      if (f.ruleId === 'GAP-07' && f.entityType === 'CONFLICT') {
        const docRefs = f.evidenceRefs.filter(
          (r) => r.kind === 'PROJECT_DOCUMENT',
        );
        const hasDeniedOrUnverifiedSide = docRefs.some((r) => {
          const auth = conflictDocAuthById.get(r.id);
          return !auth || !auth.allowed;
        });
        if (hasDeniedOrUnverifiedSide && !context.principal.isLeader) {
          authzFilteredCount += 1;
          continue;
        }
      }

      const entityDisplayLabel = this.resolveEntityDisplayLabel(
        f,
        prefetchedMetadata,
        handoverTitles,
        captureReadableByKey,
      );

      const canRetry = this.resolveCanRetryForFinding(
        f,
        context.principal.isLeader,
        prefetchedMetadata,
        captureReadableByKey,
      );

      const authorizedActions = this.buildAuthorizedActionsForViewer(
        f,
        context,
        canRetry,
      );

      const linked = linkedRecordByFindingId.get(f.id) ?? null;

      visibleDtos.push({
        id: f.id,
        findingKey: f.findingKey,
        organizationId: f.organizationId,
        projectId: f.projectId,
        handoverId: f.handoverId,
        ruleId: f.ruleId,
        ruleVersion: f.ruleVersion,
        category: f.category,
        entityType: f.entityType,
        entityId: f.entityId,
        entityDisplayLabel,
        statusClass: f.statusClass,
        severity: f.severity,
        severityReasonCode: f.severityReasonCode,
        lifecycleState: f.lifecycleState,
        triggeringFacts: f.triggeringFacts,
        evidenceRefs: f.evidenceRefs.map((ref) => ({
          ...ref,
          displayLabel: this.resolveRefDisplayLabel(
            ref,
            prefetchedMetadata,
            handoverTitles,
            captureReadableByKey,
            conflictDocAuthById,
          ),
        })),
        explanationCode: f.explanationCode,
        explanationParams: f.explanationParams,
        explanation: f.explanation,
        recommendedRemediationCode: f.recommendedRemediationCode,
        recommendedRemediation: f.recommendedRemediation,
        firstDetectedAt: f.firstDetectedAt,
        lastDetectedAt: f.lastDetectedAt,
        clearedAt: f.clearedAt,
        reopenedAt: f.reopenedAt,
        occurrenceCount: f.occurrenceCount,
        version: f.version,
        authorizedActions,
        linkedGapRecord: linked
          ? {
              id: linked.id,
              status: linked.status,
              version: linked.version,
              assignedToUserId: linked.assignedToUserId,
              resolvedAt: linked.resolvedAt,
            }
          : null,
      });
    }

    return { visibleDtos, authzFilteredCount };
  }

  private resolveEntityDisplayLabel(
    finding: StoredKnowledgeGapFinding,
    metadata: CollectedDisplayMetadata | undefined,
    handoverTitles: ReadonlyMap<string, string>,
    captureReadableByKey: ReadonlyMap<
      string,
      { readable: boolean; title: string; canRetry: boolean }
    >,
  ): string {
    const idLower = finding.entityId.toLowerCase();
    if (finding.entityType === 'TASK') {
      const taskKey = finding.explanationParams.taskKey;
      return (
        metadata?.taskLabels.get(idLower) ??
        (typeof taskKey === 'string' && taskKey
          ? `Task ${taskKey}`
          : `Task #${idLower.slice(-6).toUpperCase()}`)
      );
    }
    if (finding.entityType === 'HANDOVER') {
      return (
        handoverTitles.get(idLower) ??
        `Handover #${idLower.slice(-6).toUpperCase()}`
      );
    }
    if (finding.entityType === 'HANDOVER_ITEM') {
      return `Handover Item #${idLower.slice(-6).toUpperCase()}`;
    }
    if (finding.entityType === 'HANDOVER_FOLLOW_UP') {
      return `Follow-up #${idLower.slice(-6).toUpperCase()}`;
    }
    if (finding.entityType === 'PROJECT_DOCUMENT') {
      return (
        metadata?.documentTitles.get(idLower) ??
        captureReadableByKey.get(`PROJECT_DOCUMENT:${idLower}`)?.title ??
        `Document #${idLower.slice(-6).toUpperCase()}`
      );
    }
    if (finding.entityType === 'WORK_REPORT') {
      return (
        metadata?.reportTitles.get(idLower) ??
        captureReadableByKey.get(`WORK_REPORT:${idLower}`)?.title ??
        `Work Report #${idLower.slice(-6).toUpperCase()}`
      );
    }
    if (finding.entityType === 'WORK_NOTE') {
      return `Work Note #${idLower.slice(-6).toUpperCase()}`;
    }
    if (finding.entityType === 'CONFLICT') {
      return `Conflict #${idLower.slice(-6).toUpperCase()}`;
    }
    return `Project #${idLower.slice(-6).toUpperCase()}`;
  }

  private resolveRefDisplayLabel(
    ref: StoredKnowledgeGapFinding['evidenceRefs'][number],
    metadata: CollectedDisplayMetadata | undefined,
    handoverTitles: ReadonlyMap<string, string>,
    captureReadableByKey: ReadonlyMap<
      string,
      { readable: boolean; title: string; canRetry: boolean }
    >,
    conflictDocAuthById: ReadonlyMap<
      string,
      { allowed: boolean; title?: string }
    >,
  ): string | null {
    const idLower = ref.id.toLowerCase();
    if (ref.kind === 'TASK') return metadata?.taskLabels.get(idLower) ?? null;
    if (ref.kind === 'HANDOVER') return handoverTitles.get(idLower) ?? null;
    if (ref.kind === 'PROJECT_DOCUMENT') {
      return (
        metadata?.documentTitles.get(idLower) ??
        captureReadableByKey.get(`PROJECT_DOCUMENT:${idLower}`)?.title ??
        conflictDocAuthById.get(ref.id)?.title ??
        null
      );
    }
    if (ref.kind === 'WORK_REPORT') {
      return (
        metadata?.reportTitles.get(idLower) ??
        captureReadableByKey.get(`WORK_REPORT:${idLower}`)?.title ??
        null
      );
    }
    return null;
  }

  private resolveCanRetryForFinding(
    finding: StoredKnowledgeGapFinding,
    isLeader: boolean,
    metadata: CollectedDisplayMetadata | undefined,
    captureReadableByKey: ReadonlyMap<
      string,
      { readable: boolean; title: string; canRetry: boolean }
    >,
  ): boolean {
    if (!isLeader || finding.ruleId !== 'GAP-05') return false;
    if (
      finding.entityType !== 'PROJECT_DOCUMENT' &&
      finding.entityType !== 'WORK_REPORT'
    ) {
      return false;
    }
    const key = `${finding.entityType}:${finding.entityId.toLowerCase()}`;
    if (metadata?.canRetryBySourceKey.has(key)) {
      return Boolean(metadata.canRetryBySourceKey.get(key));
    }
    if (captureReadableByKey.has(key)) {
      return Boolean(captureReadableByKey.get(key)?.canRetry);
    }
    const factCanRetry = finding.triggeringFacts.find(
      (tf) => tf.code === 'CAN_RETRY_INDEXING',
    );
    return factCanRetry?.value === true;
  }

  private buildAuthorizedActionsForViewer(
    finding: StoredKnowledgeGapFinding,
    context: AiResolvedContext,
    canRetry: boolean,
  ): KnowledgeGapAuthorizedAction[] {
    const actions: KnowledgeGapAuthorizedAction[] = [];

    if (finding.entityType === 'TASK') {
      actions.push({
        kind: 'OPEN_TASK',
        labelKey: 'actions.openTask',
        targetId: finding.entityId,
        targetKind: 'TASK',
        handoverId: finding.handoverId,
        requiresUserAction: true,
        isMutation: false,
      });
      actions.push({
        kind: 'OPEN_CAPTURE_EDITOR',
        labelKey: 'actions.openCaptureEditor',
        targetId: finding.entityId,
        targetKind: 'TASK',
        handoverId: finding.handoverId,
        requiresUserAction: true,
        isMutation: false,
      });
    }

    if (finding.entityType === 'PROJECT_DOCUMENT') {
      const version =
        finding.evidenceRefs.find((r) => r.kind === 'PROJECT_DOCUMENT')
          ?.version ?? null;
      const isIndexFailure =
        finding.ruleId === 'GAP-05' &&
        finding.triggeringFacts.some(
          (f) => f.code === 'KNOWLEDGE_INDEX_STATE_FAILED',
        );
      actions.push({
        kind: isIndexFailure ? 'OPEN_INDEXING_DETAIL' : 'OPEN_DOCUMENT_REVIEW',
        labelKey: isIndexFailure
          ? 'actions.openIndexingDetail'
          : 'actions.openDocumentReview',
        targetId: finding.entityId,
        targetKind: 'PROJECT_DOCUMENT',
        version,
        requiresUserAction: true,
        isMutation: false,
      });
      if (canRetry) {
        actions.push({
          kind: 'RETRY_INDEXING',
          labelKey: 'actions.retryIndexing',
          targetId: finding.entityId,
          targetKind: 'PROJECT_DOCUMENT',
          version,
          requiresUserAction: true,
          isMutation: true,
        });
      }
    }

    if (finding.entityType === 'WORK_REPORT') {
      actions.push({
        kind: 'OPEN_DOCUMENT_REVIEW',
        labelKey: 'actions.openWorkReport',
        targetId: finding.entityId,
        targetKind: 'WORK_REPORT',
        requiresUserAction: true,
        isMutation: false,
      });
      if (canRetry) {
        actions.push({
          kind: 'RETRY_INDEXING',
          labelKey: 'actions.retryIndexing',
          targetId: finding.entityId,
          targetKind: 'WORK_REPORT',
          requiresUserAction: true,
          isMutation: true,
        });
      }
    }

    if (finding.entityType === 'WORK_NOTE') {
      const taskRef = finding.evidenceRefs.find((r) => r.kind === 'TASK');
      actions.push({
        kind: 'OPEN_CAPTURE_EDITOR',
        labelKey: 'actions.openCaptureEditor',
        targetId: taskRef?.id ?? finding.entityId,
        targetKind: 'WORK_NOTE',
        requiresUserAction: true,
        isMutation: false,
      });
    }

    if (finding.handoverId) {
      actions.push({
        kind:
          finding.ruleId === 'GAP-09'
            ? 'OPEN_HANDOVER_FOLLOWUPS'
            : 'OPEN_HANDOVER',
        labelKey:
          finding.ruleId === 'GAP-09'
            ? 'actions.openHandoverFollowUps'
            : 'actions.openHandover',
        targetId: finding.handoverId,
        targetKind: 'HANDOVER',
        handoverId: finding.handoverId,
        requiresUserAction: true,
        isMutation: false,
      });
    }

    if (finding.entityType === 'CONFLICT') {
      actions.push({
        kind: 'OPEN_CONFLICT_RESOLUTION',
        labelKey: 'actions.openConflictResolution',
        targetId: finding.entityId,
        targetKind: 'CONFLICT',
        requiresUserAction: true,
        isMutation: false,
      });
    }

    // Active project members may explicitly submit a formal DATN-413 Gap record (not auto-created)
    if (
      finding.lifecycleState !== 'CLEARED' &&
      finding.statusClass !== 'EVALUATION_UNAVAILABLE'
    ) {
      actions.push({
        kind: 'CREATE_GAP_RECORD',
        labelKey: 'actions.createGapRecord',
        targetId: finding.id,
        targetKind: finding.entityType,
        requiresUserAction: true,
        isMutation: true,
      });
    }

    // Leaders may also explicitly create a remediation Task
    if (
      context.principal.isLeader &&
      finding.lifecycleState !== 'CLEARED' &&
      finding.statusClass !== 'EVALUATION_UNAVAILABLE'
    ) {
      actions.push({
        kind: 'CREATE_REMEDIATION_TASK',
        labelKey: 'actions.createRemediationTask',
        targetId: finding.id,
        targetKind: finding.entityType,
        requiresUserAction: true,
        isMutation: true,
      });
    }

    return actions;
  }

  private async validateReferencesExistAndAuthorized(
    headers: AiChatRequestHeaders,
    context: AiResolvedContext,
    references: readonly Datn413GapReference[],
  ): Promise<void> {
    const viewer: HandoverSourceViewer = {
      organizationId: context.organizationId,
      projectId: context.projectId,
      userId: context.principal.userId,
      isProjectMember: true,
      isProjectLeader: context.principal.isLeader,
    };

    for (const ref of references) {
      if (ref.kind === 'TASK') {
        if (!this.taskWorkspace) {
          throw new ServiceUnavailableException({
            code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
            message: 'Task service unavailable to verify reference.',
          });
        }
        await this.taskWorkspace.getProjectTask({
          authorizationHeader: headers.authorization,
          cookieHeader: headers.cookie,
          headerOrgId: headers.organizationId,
          projectId: context.projectId,
          taskId: ref.id,
        });
      } else if (ref.kind === 'HANDOVER') {
        if (!this.handoverWorkflow) {
          throw new ServiceUnavailableException({
            code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
            message: 'Handover service unavailable to verify reference.',
          });
        }
        await this.handoverWorkflow.getHandover(
          context.projectId,
          ref.id,
          toHandoverHeaders(headers),
        );
      } else if (ref.kind === 'KNOWLEDGE_OBJECT') {
        if (!this.lifecycleSources) {
          throw new ServiceUnavailableException({
            code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
            message: 'Lifecycle service unavailable to verify reference.',
          });
        }
        const ev = await this.lifecycleSources.evaluateSource(viewer, {
          kind: 'KNOWLEDGE_OBJECT',
          id: ref.id,
          version: ref.version ?? 1,
        });
        if (!ev.exists || !ev.readable) {
          throw new BadRequestException({
            code: 'VALIDATION_FAILED',
            message:
              'Referenced knowledge object does not exist or is not accessible in this project.',
          });
        }
      } else {
        if (this.workNotes) {
          const captureHeaders = toCaptureHeaders(headers);
          if (ref.kind === 'PROJECT_DOCUMENT') {
            await this.workNotes.getDocument(
              captureHeaders,
              context.projectId,
              ref.id,
            );
          } else if (ref.kind === 'WORK_REPORT') {
            await this.workNotes.getWorkReport(
              captureHeaders,
              context.projectId,
              ref.id,
            );
          } else {
            await this.workNotes.getProjectTaskNote(
              captureHeaders,
              context.projectId,
              ref.id,
            );
          }
        } else if (this.captureSources) {
          const captureKind = ref.kind === 'WORK_NOTE' ? 'TASK_NOTE' : ref.kind;
          const ev = await this.captureSources.evaluateSource(viewer, {
            kind: captureKind,
            id: ref.id,
            version: ref.version ?? 1,
          });
          if (!ev.exists || !ev.readable) {
            throw new BadRequestException({
              code: 'VALIDATION_FAILED',
              message:
                'Referenced source does not exist or is not accessible in this project.',
            });
          }
        } else {
          throw new ServiceUnavailableException({
            code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
            message: 'Capture service unavailable to verify reference.',
          });
        }
      }
    }
  }

  private async projectGapRecordForViewer(
    headers: AiChatRequestHeaders,
    context: AiResolvedContext,
    record: StoredDatn413GapRecord,
  ): Promise<Datn413GapRecordDto> {
    const projectRef = async (
      ref: Datn413GapReference,
    ): Promise<Datn413ProjectedReference> => {
      const viewer: HandoverSourceViewer = {
        organizationId: context.organizationId,
        projectId: context.projectId,
        userId: context.principal.userId,
        isProjectMember: true,
        isProjectLeader: context.principal.isLeader,
      };
      try {
        if (ref.kind === 'TASK' && this.taskWorkspace) {
          const res = await this.taskWorkspace.getProjectTask({
            authorizationHeader: headers.authorization,
            cookieHeader: headers.cookie,
            headerOrgId: headers.organizationId,
            projectId: context.projectId,
            taskId: ref.id,
          });
          const body = (res.body ?? {}) as Record<string, unknown>;
          return {
            ...ref,
            availability: 'AVAILABLE',
            displayLabel:
              typeof body.key === 'string' && body.key
                ? `${body.key}${typeof body.title === 'string' && body.title ? ` — ${body.title}` : ''}`
                : null,
          };
        }
        if (ref.kind === 'HANDOVER' && this.handoverWorkflow) {
          const res = await this.handoverWorkflow.getHandover(
            context.projectId,
            ref.id,
            toHandoverHeaders(headers),
          );
          return {
            ...ref,
            availability: 'AVAILABLE',
            displayLabel: res.body.handover.title,
          };
        }
        if (ref.kind === 'KNOWLEDGE_OBJECT' && this.lifecycleSources) {
          const ev = await this.lifecycleSources.evaluateSource(viewer, {
            kind: 'KNOWLEDGE_OBJECT',
            id: ref.id,
            version: ref.version ?? 1,
          });
          return {
            ...ref,
            availability:
              ev.exists && ev.readable ? 'AVAILABLE' : 'UNAVAILABLE',
            displayLabel: ev.exists && ev.readable ? ev.title || null : null,
          };
        }
        if (
          ref.kind === 'PROJECT_DOCUMENT' ||
          ref.kind === 'WORK_REPORT' ||
          ref.kind === 'WORK_NOTE'
        ) {
          if (this.workNotes) {
            const captureHeaders = toCaptureHeaders(headers);
            if (ref.kind === 'PROJECT_DOCUMENT') {
              const doc = await this.workNotes.getDocument(
                captureHeaders,
                context.projectId,
                ref.id,
              );
              return {
                ...ref,
                availability: 'AVAILABLE',
                displayLabel: doc.title || null,
              };
            }
            if (ref.kind === 'WORK_REPORT') {
              const rep = await this.workNotes.getWorkReport(
                captureHeaders,
                context.projectId,
                ref.id,
              );
              return {
                ...ref,
                availability: 'AVAILABLE',
                displayLabel: rep.title || 'Work Report',
              };
            }
            const note = await this.workNotes.getProjectTaskNote(
              captureHeaders,
              context.projectId,
              ref.id,
            );
            return {
              ...ref,
              availability: 'AVAILABLE',
              displayLabel: note.title || null,
            };
          }
          if (this.captureSources) {
            const captureKind =
              ref.kind === 'WORK_NOTE' ? 'TASK_NOTE' : ref.kind;
            const ev = await this.captureSources.evaluateSource(viewer, {
              kind: captureKind,
              id: ref.id,
              version: ref.version ?? 1,
            });
            return {
              ...ref,
              availability:
                ev.exists && ev.readable ? 'AVAILABLE' : 'UNAVAILABLE',
              displayLabel: ev.exists && ev.readable ? ev.title || null : null,
            };
          }
        }
      } catch {
        // Stale or unauthorized reference -> UNAVAILABLE shell with ZERO protected metadata (DATN-413 R0.7)
      }
      return {
        ...ref,
        availability: 'UNAVAILABLE',
        displayLabel: null,
      };
    };

    const [references, resolutionReferences] = await Promise.all([
      Promise.all(record.references.map(projectRef)),
      Promise.all(record.resolutionReferences.map(projectRef)),
    ]);

    const actorId = context.principal.userId;
    const isUnresolved = record.status !== 'RESOLVED';
    const isCreator = record.reportedByUserId === actorId;
    const isAssignee = record.assignedToUserId === actorId;
    const isLeader = context.principal.isLeader;

    return {
      id: record.id,
      organizationId: record.organizationId,
      projectId: record.projectId,
      title: record.title,
      description: record.description,
      severity: record.severity,
      status: record.status,
      reason: record.reason,
      sourceKind: record.sourceKind,
      sourceFindingId: record.sourceFindingId,
      reportedByUserId: record.reportedByUserId,
      assignedToUserId: record.assignedToUserId,
      references,
      resolutionOutcome: record.resolutionOutcome,
      resolutionNote: record.resolutionNote,
      resolvedByUserId: record.resolvedByUserId,
      resolvedAt: record.resolvedAt,
      resolutionReferences,
      version: record.version,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      permissions: {
        canEditSummary: isUnresolved && (isCreator || isLeader),
        canUpdateProgress: isUnresolved && (isAssignee || isLeader),
        canAssign: isUnresolved && isLeader,
        canResolve: isUnresolved && (isAssignee || isLeader),
      },
    };
  }

  private async assertEligibleActiveAssignee(
    organizationId: string,
    projectId: string,
    userId: string,
  ): Promise<void> {
    if (!OBJECT_ID_RE.test(userId)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'assignedToUserId must be a valid user identifier.',
      });
    }
    if (!this.iamScope) {
      throw new ServiceUnavailableException({
        code: 'IAM_SCOPE_UNAVAILABLE',
        message: 'Unable to verify target project membership.',
      });
    }
    await this.iamScope.assertEligibleActiveProjectMember(
      organizationId,
      projectId,
      userId,
      'GAP_ASSIGNEE_NOT_ELIGIBLE',
    );
  }

  private parseFindingFilters(
    raw: Record<string, unknown>,
  ): KnowledgeGapFilterParams {
    const handoverId = this.parseOptionalHexId(raw.handoverId, 'handoverId');

    let ruleId: KnowledgeGapRuleId | undefined;
    if (typeof raw.ruleId === 'string' && raw.ruleId.trim()) {
      const upper = raw.ruleId.trim().toUpperCase();
      if (
        !(KNOWLEDGE_GAP_SUPPORTED_RULE_IDS as readonly string[]).includes(upper)
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: `Unsupported ruleId filter: ${upper}.`,
        });
      }
      ruleId = upper as KnowledgeGapRuleId;
    }

    let severity: KnowledgeGapSeverity | undefined;
    if (typeof raw.severity === 'string' && raw.severity.trim()) {
      const upper = raw.severity.trim().toUpperCase();
      if (!(KNOWLEDGE_GAP_SEVERITIES as readonly string[]).includes(upper)) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: `Unsupported severity filter: ${upper}.`,
        });
      }
      severity = upper as KnowledgeGapSeverity;
    }

    let statusClass: KnowledgeGapStatusClass | undefined;
    if (typeof raw.statusClass === 'string' && raw.statusClass.trim()) {
      const upper = raw.statusClass.trim().toUpperCase();
      if (
        !(KNOWLEDGE_GAP_STATUS_CLASSES as readonly string[]).includes(upper)
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: `Unsupported statusClass filter: ${upper}.`,
        });
      }
      statusClass = upper as KnowledgeGapStatusClass;
    }

    let lifecycleState: KnowledgeGapFindingLifecycleState | 'ALL' | undefined;
    if (typeof raw.lifecycleState === 'string' && raw.lifecycleState.trim()) {
      const upper = raw.lifecycleState.trim().toUpperCase();
      if (
        upper !== 'ALL' &&
        !(KNOWLEDGE_GAP_FINDING_STATES as readonly string[]).includes(upper)
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: `Unsupported lifecycleState filter: ${upper}.`,
        });
      }
      lifecycleState = upper as KnowledgeGapFindingLifecycleState | 'ALL';
    }

    let entityType: KnowledgeGapEntityType | undefined;
    if (typeof raw.entityType === 'string' && raw.entityType.trim()) {
      const upper = raw.entityType.trim().toUpperCase();
      if (!VALID_ENTITY_TYPES.has(upper as KnowledgeGapEntityType)) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: `Unsupported entityType filter: ${upper}.`,
        });
      }
      entityType = upper as KnowledgeGapEntityType;
    }

    return {
      ...(handoverId ? { handoverId } : {}),
      ...(ruleId ? { ruleId } : {}),
      ...(severity ? { severity } : {}),
      ...(statusClass ? { statusClass } : {}),
      ...(lifecycleState ? { lifecycleState } : {}),
      ...(entityType ? { entityType } : {}),
    };
  }

  private parseOptionalObjectBody(raw: unknown): Record<string, unknown> {
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Request body must be a JSON object.',
      });
    }
    return raw as Record<string, unknown>;
  }

  private parseOptionalHexId(value: unknown, field: string): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || !OBJECT_ID_RE.test(value.trim())) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: `${field} must be a valid 24-hex identifier.`,
      });
    }
    return value.trim().toLowerCase();
  }

  private parseRequiredPositiveInt(value: unknown, field: string): number {
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 1
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: `${field} must be a positive integer.`,
      });
    }
    return value;
  }

  private parseGapReferences(raw: unknown): Datn413GapReference[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > 20) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'references must be an array of at most 20 reference objects.',
      });
    }
    const parsed: Datn413GapReference[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: 'Each reference must be an object with kind and id.',
        });
      }
      const rec = item as Record<string, unknown>;
      const kind =
        typeof rec.kind === 'string' ? rec.kind.trim().toUpperCase() : '';
      const id = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : '';
      if (
        !VALID_REFERENCE_KINDS.has(kind as Datn413GapReference['kind']) ||
        !OBJECT_ID_RE.test(id)
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: 'Malformed reference kind or identifier.',
        });
      }
      let version: number | null | undefined;
      if (rec.version !== undefined && rec.version !== null) {
        if (
          typeof rec.version !== 'number' ||
          !Number.isSafeInteger(rec.version) ||
          rec.version < 1
        ) {
          throw new BadRequestException({
            code: 'VALIDATION_FAILED',
            message: 'Reference version must be a positive integer.',
          });
        }
        version = rec.version;
      }
      parsed.push({
        kind: kind as Datn413GapReference['kind'],
        id,
        ...(version !== undefined ? { version } : {}),
      });
    }
    return parsed;
  }
}
