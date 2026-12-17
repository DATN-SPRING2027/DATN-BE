import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectConnection } from '@nestjs/mongoose';
import { Types, type Connection } from 'mongoose';
import type { AiChatRequestHeaders } from '../../../integrations/ai-engine/ai-chat.types';
import {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiObservabilityService,
  type AiEvidenceItem,
  type AiLimitationCode,
  type AiOperationalRef,
  type AiUserProvidedRef,
} from '../../../integrations/ai-engine/shared-ai';
import { WorkReportDraftSynthesizer } from '../application/work-report-ai/work-report-draft.synthesizer';
import { WorkReportEvidenceCollector } from '../application/work-report-ai/work-report-evidence.collector';
import type {
  WorkReportCollectedEvidence,
  WorkReportVerifiedKnowledgeItem,
} from '../application/work-report-ai/work-report-ai.types';
import { CAPTURE_PERSISTENCE } from '../infrastructure/persistence';
import { CaptureAssistantProposalStore } from './capture-assistant.proposal-store';
import {
  computePayloadHash,
  computeWorkReportContentHash,
  validationError,
  type CaptureAssistantLanguage,
  type ProposalDiscardResponse,
  type WorkReportApplyInput,
  type WorkReportApplyResponse,
  type WorkReportPreviousReportRef,
  type WorkReportProposeInput,
  type WorkReportProposeResponse,
  type WorkReportSectionId,
  type WorkReportSectionProposal,
  type WorkReportVerifiedKnowledgeRef,
} from './capture-assistant.types';

const MAX_CADENCE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const VIETNAMESE_DIACRITICS_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

interface StoredWorkReportRow {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  projectId: Types.ObjectId;
  memberUserId: Types.ObjectId;
  memberName?: string;
  reportScope?: 'MEMBER' | 'LEADER';
  frequency?: string;
  periodStart: Date;
  periodEnd: Date;
  status: string;
  title?: string;
  contentMarkdown?: string;
  currentVersionNumber?: number;
  accomplishments?: string;
  approach?: string;
  reason?: string;
  blockers?: string;
  nextSteps?: string;
}

function oid(id: string): Types.ObjectId {
  return new Types.ObjectId(id.toLowerCase());
}

function toCaptureHeaders(headers: AiChatRequestHeaders) {
  return {
    authorization: headers.authorization,
    cookie: headers.cookie,
    csrfToken: headers.csrfToken,
    organizationId: headers.organizationId,
    requestId: headers.requestId,
  };
}

function reportVersionOf(row: { currentVersionNumber?: unknown }): number {
  const n = Number(row.currentVersionNumber ?? 1);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function extractReportBodyText(row: StoredWorkReportRow): string {
  if (typeof row.contentMarkdown === 'string' && row.contentMarkdown.trim()) {
    return row.contentMarkdown.trim();
  }
  const parts: string[] = [];
  if (row.accomplishments?.trim()) parts.push(row.accomplishments.trim());
  if (row.approach?.trim()) parts.push(row.approach.trim());
  if (row.reason?.trim()) parts.push(row.reason.trim());
  if (row.blockers?.trim()) parts.push(`## Blockers\n${row.blockers.trim()}`);
  if (row.nextSteps?.trim()) {
    parts.push(`## Next Steps\n${row.nextSteps.trim()}`);
  }
  return parts.join('\n\n');
}

function detectLanguage(
  explicit: CaptureAssistantLanguage | undefined,
  text: string,
): CaptureAssistantLanguage {
  if (explicit === 'en' || explicit === 'vi') return explicit;
  return VIETNAMESE_DIACRITICS_RE.test(text) ? 'vi' : 'en';
}

function assertValidTimezone(raw?: string): string {
  const tz = raw?.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    throw validationError(
      `Invalid IANA timezone "${tz}".`,
      'INVALID_REPORT_PERIOD',
    );
  }
}

function resolveValidatedPeriodWindow(params: {
  reportPeriodStart: Date;
  reportPeriodEnd: Date;
  requestedStart?: string;
  requestedEnd?: string;
  timezone?: string;
}): { periodStart: Date; periodEnd: Date; timezone: string } {
  const timezone = assertValidTimezone(params.timezone);
  const authStart = params.reportPeriodStart;
  const authEnd = params.reportPeriodEnd;
  if (
    !Number.isFinite(authStart.getTime()) ||
    !Number.isFinite(authEnd.getTime()) ||
    authEnd.getTime() <= authStart.getTime()
  ) {
    throw validationError(
      'Report has an invalid authoritative reporting period.',
      'INVALID_REPORT_PERIOD',
    );
  }

  let periodStart = authStart;
  let periodEnd = authEnd;

  if (params.requestedStart !== undefined) {
    const parsed = new Date(params.requestedStart);
    if (!Number.isFinite(parsed.getTime())) {
      throw validationError(
        'periodStart must be a valid ISO-8601 timestamp.',
        'INVALID_REPORT_PERIOD',
      );
    }
    periodStart = parsed;
  }

  if (params.requestedEnd !== undefined) {
    const parsed = new Date(params.requestedEnd);
    if (!Number.isFinite(parsed.getTime())) {
      throw validationError(
        'periodEnd must be a valid ISO-8601 timestamp.',
        'INVALID_REPORT_PERIOD',
      );
    }
    periodEnd = parsed;
  }

  if (periodEnd.getTime() <= periodStart.getTime()) {
    throw validationError(
      'periodEnd must be strictly after periodStart.',
      'INVALID_REPORT_PERIOD',
    );
  }

  // Security T-G13-03: caller-provided bounds may never expand beyond the report's authoritative period window.
  if (
    periodStart.getTime() < authStart.getTime() ||
    periodEnd.getTime() > authEnd.getTime()
  ) {
    throw validationError(
      'Requested period falls outside the report’s authorized reporting window.',
      'INVALID_REPORT_PERIOD',
    );
  }

  if (periodEnd.getTime() - periodStart.getTime() > MAX_CADENCE_WINDOW_MS) {
    throw validationError(
      'Reporting period exceeds the maximum allowed cadence window (7 days).',
      'INVALID_REPORT_PERIOD',
    );
  }

  return { periodStart, periodEnd, timezone };
}

function isEligibleVerifiedKnowledge(item: AiEvidenceItem): boolean {
  if (item.sourceType === 'WORK_NOTE') return false;
  if (item.continuumSource) {
    if (item.continuumSource.kind === 'WORK_NOTE') return false;
    const status = item.continuumSource.status?.toUpperCase() ?? '';
    if (status && status !== 'APPROVED') return false;
  }
  return Boolean(item.sagDocumentId && item.documentVersionId);
}

function buildKnowledgeQueryFromEvidence(
  evidence: WorkReportCollectedEvidence,
): string {
  const keywords: string[] = [];
  for (const t of evidence.taskSnapshot.tasks.slice(0, 8)) {
    if (t.title.trim()) keywords.push(t.title.trim());
  }
  for (const n of evidence.taskNotes.slice(0, 4)) {
    if (n.title.trim()) keywords.push(n.title.trim());
  }
  return keywords.join(' ').replace(/\s+/g, ' ').trim().slice(0, 400);
}

function mergeSelectedReportSections(params: {
  currentDraft: { title: string; contentMarkdown: string };
  proposalTitle: string;
  applyTitle: boolean;
  proposalSections: readonly WorkReportSectionProposal[];
  selectedSectionIds: readonly WorkReportSectionId[];
  mode: 'replace_selected' | 'append_selected';
}): { title: string; contentMarkdown: string } {
  const {
    currentDraft,
    proposalTitle,
    applyTitle,
    proposalSections,
    selectedSectionIds,
    mode,
  } = params;
  const selectedSet = new Set(selectedSectionIds);
  const chosen = proposalSections.filter((s) => selectedSet.has(s.sectionId));
  const selectedMarkdown = chosen
    .map((s) => `## ${s.heading}\n${s.content}`)
    .join('\n\n')
    .trim();

  const nextTitle =
    applyTitle && proposalTitle.trim()
      ? proposalTitle.trim()
      : currentDraft.title.trim();

  const existingBody = currentDraft.contentMarkdown
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!existingBody) {
    return { title: nextTitle, contentMarkdown: selectedMarkdown };
  }

  if (mode === 'append_selected') {
    return {
      title: nextTitle,
      contentMarkdown: selectedMarkdown
        ? `${existingBody}\n\n${selectedMarkdown}`
        : existingBody,
    };
  }

  // replace_selected: replace matching ## headings in-place, preserve unselected headings/text untouched!
  const headingToSection = new Map<string, WorkReportSectionProposal>();
  for (const sec of chosen) {
    headingToSection.set(sec.heading.toLowerCase(), sec);
  }

  const lines = existingBody.split('\n');
  const blocks: { heading: string | null; lines: string[] }[] = [];
  let currentBlock: { heading: string | null; lines: string[] } = {
    heading: null,
    lines: [],
  };
  for (const line of lines) {
    const h = /^##\s+(.+)$/.exec(line.trim());
    if (h) {
      if (currentBlock.heading !== null || currentBlock.lines.length > 0) {
        blocks.push(currentBlock);
      }
      currentBlock = { heading: h[1].trim(), lines: [line] };
    } else {
      currentBlock.lines.push(line);
    }
  }
  if (currentBlock.heading !== null || currentBlock.lines.length > 0) {
    blocks.push(currentBlock);
  }

  const replacedIds = new Set<WorkReportSectionId>();
  const outBlocks: string[] = [];
  const allSelected =
    proposalSections.length > 0 &&
    proposalSections.every((s) => selectedSet.has(s.sectionId));
  const hasAnyHeadings = blocks.some((b) => b.heading !== null);

  if (!hasAnyHeadings && allSelected) {
    return { title: nextTitle, contentMarkdown: selectedMarkdown };
  }

  for (const block of blocks) {
    const match = block.heading
      ? headingToSection.get(block.heading.toLowerCase())
      : undefined;
    if (match) {
      outBlocks.push(`## ${match.heading}\n${match.content}`);
      replacedIds.add(match.sectionId);
    } else {
      const text = block.lines.join('\n').trim();
      if (text) outBlocks.push(text);
    }
  }

  for (const sec of chosen) {
    if (!replacedIds.has(sec.sectionId)) {
      outBlocks.push(`## ${sec.heading}\n${sec.content}`);
    }
  }

  return {
    title: nextTitle,
    contentMarkdown: outBlocks.join('\n\n').trim(),
  };
}

@Injectable()
export class WorkReportAssistantService {
  private readonly logger = new Logger(WorkReportAssistantService.name);
  private resolvedCollector?: WorkReportEvidenceCollector | null;
  private resolvedSynthesizer?: WorkReportDraftSynthesizer | null;

  constructor(
    private readonly featureFlags: AiFeatureFlagsService,
    private readonly contextResolver: AiContextResolver,
    private readonly evidenceService: AiEvidenceService,
    private readonly observability: AiObservabilityService,
    private readonly proposalStore: CaptureAssistantProposalStore,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional()
    @InjectConnection(CAPTURE_PERSISTENCE.databaseName)
    private readonly captureConnection?: Connection,
    @Optional() collectorOverride?: WorkReportEvidenceCollector,
    @Optional() synthesizerOverride?: WorkReportDraftSynthesizer,
  ) {
    if (collectorOverride) this.resolvedCollector = collectorOverride;
    if (synthesizerOverride) this.resolvedSynthesizer = synthesizerOverride;
  }

  private getCollector(): WorkReportEvidenceCollector {
    if (this.resolvedCollector) return this.resolvedCollector;
    if (this.moduleRef) {
      try {
        this.resolvedCollector =
          this.moduleRef.get(WorkReportEvidenceCollector, { strict: false }) ??
          null;
      } catch {
        this.resolvedCollector = null;
      }
    }
    if (!this.resolvedCollector) {
      throw new ServiceUnavailableException({
        code: 'TASK_EVIDENCE_UNAVAILABLE',
        message: 'Work Report evidence collector is unavailable.',
      });
    }
    return this.resolvedCollector;
  }

  private getSynthesizer(): WorkReportDraftSynthesizer {
    if (this.resolvedSynthesizer) return this.resolvedSynthesizer;
    if (this.moduleRef) {
      try {
        this.resolvedSynthesizer =
          this.moduleRef.get(WorkReportDraftSynthesizer, { strict: false }) ??
          null;
      } catch {
        this.resolvedSynthesizer = null;
      }
    }
    if (!this.resolvedSynthesizer) {
      throw new ServiceUnavailableException({
        code: 'AI_MODEL_UNAVAILABLE',
        message: 'Work Report synthesizer is unavailable.',
      });
    }
    return this.resolvedSynthesizer;
  }

  private async findScopedReport(
    organizationId: string,
    projectId: string,
    reportId: string,
  ): Promise<StoredWorkReportRow> {
    const db = this.captureConnection?.db;
    if (!db) {
      throw new ServiceUnavailableException({
        code: 'CAPTURE_DB_UNAVAILABLE',
        message: 'Capture database is currently unavailable.',
      });
    }
    const row = await db
      .collection<StoredWorkReportRow>('work_reports')
      .findOne({
        _id: oid(reportId),
        organizationId: oid(organizationId),
        projectId: oid(projectId),
      });
    if (!row) {
      throw new NotFoundException({
        code: 'WORK_REPORT_NOT_FOUND',
        message: 'Work Report not found.',
      });
    }
    return row;
  }

  private assertEditableByAuthor(
    report: StoredWorkReportRow,
    actorUserId: string,
  ): void {
    const isAuthor =
      report.memberUserId.toHexString().toLowerCase() ===
      actorUserId.toLowerCase();
    if (!isAuthor) {
      throw new ForbiddenException({
        code: 'WORK_REPORT_AUTO_DRAFT_FORBIDDEN',
        message:
          'Only the report author can generate or apply an AI draft for this report.',
      });
    }
    if (!['DRAFT', 'OVERDUE', 'CHANGES_REQUESTED'].includes(report.status)) {
      throw new ConflictException({
        code: 'WORK_REPORT_NOT_EDITABLE',
        message:
          'AI draft proposals can only be generated or applied on editable reports (DRAFT, OVERDUE, or CHANGES_REQUESTED).',
      });
    }
  }

  async propose(
    headers: AiChatRequestHeaders,
    projectId: string,
    reportId: string,
    input: WorkReportProposeInput,
  ): Promise<WorkReportProposeResponse> {
    const e2eTimer = this.observability.startTimer();
    let actorId: string | null = null;
    let organizationId: string | null = null;
    let canonicalProjectId: string | null = null;

    try {
      this.featureFlags.assertEnabled('WORK_REPORT_ASSISTANT');

      const baseContext = await this.contextResolver.resolve(headers, {
        feature: 'WORK_REPORT_ASSISTANT',
        projectId,
        contextType: 'WORK_REPORT',
        contextId: reportId,
      });
      actorId = baseContext.principal.userId;
      organizationId = baseContext.organizationId;
      canonicalProjectId = baseContext.projectId;

      const report = await this.findScopedReport(
        baseContext.organizationId,
        baseContext.projectId,
        reportId,
      );
      this.assertEditableByAuthor(report, baseContext.principal.userId);

      const liveVersion = reportVersionOf(report);
      if (input.baseReportVersion !== liveVersion) {
        throw new ConflictException({
          code: 'STALE_CONTEXT',
          message:
            'The Work Report version changed. Reload the report before generating a proposal.',
        });
      }

      const originalDraft = {
        title: input.currentDraft?.title ?? report.title ?? '',
        contentMarkdown:
          input.currentDraft?.contentMarkdown ?? extractReportBodyText(report),
      };
      const computedHash = computeWorkReportContentHash(originalDraft);
      if (computedHash !== input.baseContentHash) {
        throw validationError(
          'baseContentHash does not match the current report draft content.',
        );
      }

      const periodWindow = resolveValidatedPeriodWindow({
        reportPeriodStart:
          report.periodStart instanceof Date
            ? report.periodStart
            : new Date(String(report.periodStart)),
        reportPeriodEnd:
          report.periodEnd instanceof Date
            ? report.periodEnd
            : new Date(String(report.periodEnd)),
        requestedStart: input.periodStart,
        requestedEnd: input.periodEnd,
        timezone: input.timezone,
      });

      const opScope = {
        userId: baseContext.principal.userId,
        organizationId: baseContext.organizationId,
        projectId: baseContext.projectId,
        kind: 'WORK_REPORT' as const,
        operationId: input.operationId,
      };
      const payloadHash = computePayloadHash({
        reportId,
        action: input.action,
        baseReportVersion: input.baseReportVersion,
        baseContentHash: input.baseContentHash,
        language: input.language ?? null,
        periodStart: periodWindow.periodStart.toISOString(),
        periodEnd: periodWindow.periodEnd.toISOString(),
        timezone: periodWindow.timezone,
      });
      const replay =
        this.proposalStore.findOperationReplay<WorkReportProposeResponse>(
          opScope,
          payloadHash,
        );
      if (replay) {
        return replay;
      }

      const reportScope = report.reportScope === 'LEADER' ? 'LEADER' : 'MEMBER';
      const language = detectLanguage(
        input.language,
        `${originalDraft.title}\n${originalDraft.contentMarkdown}`,
      );

      const evidence = await this.getCollector().collectForPeriod({
        organizationId: baseContext.organizationId,
        projectId: baseContext.projectId,
        authorUserId:
          reportScope === 'LEADER' ? null : baseContext.principal.userId,
        reportScope,
        periodStart: periodWindow.periodStart,
        periodEnd: periodWindow.periodEnd,
        headers: toCaptureHeaders(headers),
      });

      if (
        evidence.taskEvidenceStatus &&
        !evidence.taskEvidenceStatus.available
      ) {
        throw new ServiceUnavailableException({
          code:
            evidence.taskEvidenceStatus.errorCode ??
            'TASK_EVIDENCE_UNAVAILABLE',
          message:
            'Task evidence service is currently unavailable. Periodic report cannot be grounded safely.',
        });
      }

      const resolvedContext = this.contextResolver.withObjectContext(
        baseContext,
        {
          contextRevision: `${liveVersion}:${input.baseContentHash.slice(0, 8)}`,
        },
      );

      // Retrieve authorized approved Project knowledge (SAG answer_mode:"none", 0 LLM calls)
      const verifiedKnowledgeItems: WorkReportVerifiedKnowledgeItem[] = [];
      const verifiedKnowledgeRefs: WorkReportVerifiedKnowledgeRef[] = [];
      let retrievalMs: number | null = null;
      let authzFilteredCount = 0;
      const limitations: AiLimitationCode[] = ['UNREVIEWED_CONTENT_EXCLUDED'];
      let degraded = false;

      const knowledgeQuery = buildKnowledgeQueryFromEvidence(evidence);
      if (knowledgeQuery.length >= 3) {
        const rTimer = this.observability.startTimer();
        try {
          const retrieved = await this.evidenceService.retrieve(
            headers,
            resolvedContext,
            knowledgeQuery,
            {
              topK: 5,
              sourceTypes: ['PROJECT_DOCUMENT', 'WORK_REPORT', 'SAG_DOCUMENT'],
            },
          );
          retrievalMs = rTimer();
          authzFilteredCount = retrieved.authzFilteredCount;
          const approvedItems = retrieved.items
            .filter(isEligibleVerifiedKnowledge)
            .slice(0, 5);
          approvedItems.forEach((item, idx) => {
            const code = `DOC-${idx + 1}`;
            const title =
              item.continuumSource?.title ||
              item.documentName ||
              `Approved Source ${idx + 1}`;
            verifiedKnowledgeItems.push({
              code,
              sagDocumentId: item.sagDocumentId,
              documentVersionId: item.documentVersionId,
              versionNo: item.versionNo,
              sourceType:
                item.sourceType === 'WORK_NOTE'
                  ? 'SAG_DOCUMENT'
                  : item.sourceType,
              title,
              heading: item.heading,
              sectionPath: item.sectionPath,
              snippet: item.snippet.slice(0, 320),
            });
            verifiedKnowledgeRefs.push({
              code,
              provenance: 'VERIFIED_KNOWLEDGE',
              sourceType: item.sourceType,
              continuumSource: item.continuumSource,
              sagDocumentId: item.sagDocumentId,
              documentVersionId: item.documentVersionId,
              versionNo: item.versionNo,
              title,
              heading: item.heading,
              sectionPath: item.sectionPath,
              snippet: item.snippet.slice(0, 320),
            });
          });
        } catch (error) {
          retrievalMs = rTimer();
          this.logger.warn(
            `WorkReportAssistant verified-knowledge lookup degraded safely: ${error instanceof Error ? error.message : 'unknown'}`,
          );
          degraded = true;
          limitations.push('OPERATIONAL_DATA_ONLY');
        }
      } else {
        limitations.push('OPERATIONAL_DATA_ONLY');
      }

      const enrichedEvidence: WorkReportCollectedEvidence = {
        ...evidence,
        verifiedKnowledge: verifiedKnowledgeItems,
      };

      const mTimer = this.observability.startTimer();
      const synthesized = await this.getSynthesizer().synthesize({
        reportId: report._id.toHexString().toLowerCase(),
        projectId: baseContext.projectId,
        authorUserId: baseContext.principal.userId,
        authorName: report.memberName || 'Member',
        reportScope,
        frequency: report.frequency ?? 'WEEKLY',
        periodStart: periodWindow.periodStart.toISOString(),
        periodEnd: periodWindow.periodEnd.toISOString(),
        language,
        evidence: enrichedEvidence,
      });
      const modelMs = synthesized.mode === 'LLM_HYBRID' ? mTimer() : null;

      if (synthesized.insufficientActivity) {
        limitations.push('INFORMATION_NOT_RECORDED');
      }

      const sections: WorkReportSectionProposal[] = (
        synthesized.sections ?? []
      ).map((sec) => ({
        sectionId: sec.sectionId,
        category: sec.category,
        heading: sec.heading,
        content: sec.content,
        provenance: sec.provenance,
        hasEvidence: sec.hasEvidence,
        items: sec.items,
      }));

      const operationalRefs: AiOperationalRef[] = [];
      const observedAt = synthesized.generatedAt;
      const seenTaskIds = new Set<string>();
      for (const citation of synthesized.citations) {
        if (citation.kind !== 'TASK' || seenTaskIds.has(citation.refId)) {
          continue;
        }
        seenTaskIds.add(citation.refId);
        operationalRefs.push({
          provenance: 'OPERATIONAL_FACT',
          entity: 'TASK',
          entityId: citation.refId,
          field: 'status',
          value: citation.status ?? 'UNKNOWN',
          observedAt,
        });
      }

      const userProvidedRefs: AiUserProvidedRef[] = evidence.taskNotes.map(
        (n) => ({
          provenance: 'USER_PROVIDED',
          label: `${n.citationCode}: ${n.title}`,
          entityId: n.id,
        }),
      );
      if (originalDraft.contentMarkdown.trim()) {
        userProvidedRefs.unshift({
          provenance: 'USER_PROVIDED',
          label:
            language === 'vi'
              ? 'Nội dung nháp báo cáo tác giả nhập'
              : 'Author report draft input',
          entityId: reportId,
        });
      }

      const previousReportsSummary: WorkReportPreviousReportRef[] = (
        evidence.previousReports ?? []
      ).map((prev) => ({
        reportId: prev.reportId,
        periodStart: prev.periodStart,
        periodEnd: prev.periodEnd,
        status: prev.status,
        title: prev.title,
        provenance:
          prev.status === 'APPROVED' ? 'VERIFIED_KNOWLEDGE' : 'USER_PROVIDED',
      }));

      const stored = this.proposalStore.createWorkReportProposal({
        userId: resolvedContext.principal.userId,
        organizationId: resolvedContext.organizationId,
        projectId: resolvedContext.projectId,
        reportId: report._id.toHexString().toLowerCase(),
        language,
        periodStart: periodWindow.periodStart.toISOString(),
        periodEnd: periodWindow.periodEnd.toISOString(),
        baseReportVersion: liveVersion,
        baseContentHash: input.baseContentHash,
        proposedTitle: synthesized.title,
        sections,
      });

      const response: WorkReportProposeResponse = {
        requestId: resolvedContext.requestId,
        proposalId: stored.proposalId,
        reportId: stored.reportId,
        projectId: resolvedContext.projectId,
        action: input.action,
        mode: synthesized.mode,
        language,
        context: {
          feature: 'WORK_REPORT_ASSISTANT',
          projectId: resolvedContext.projectId,
          contextType: 'WORK_REPORT',
          contextId: stored.reportId,
          contextRevision: resolvedContext.contextRevision,
          assignmentVersion: null,
          resolvedAt: resolvedContext.resolvedAt,
        },
        periodWindow: {
          periodStart: periodWindow.periodStart.toISOString(),
          periodEnd: periodWindow.periodEnd.toISOString(),
          boundaryMode: 'HALF_OPEN_START_INCLUSIVE_END_EXCLUSIVE',
          timezone: periodWindow.timezone,
          frequency: report.frequency ?? 'WEEKLY',
        },
        baseReportVersion: liveVersion,
        baseContentHash: input.baseContentHash,
        expiresAt: new Date(stored.expiresAtMs).toISOString(),
        original: originalDraft,
        proposed: {
          title: synthesized.title,
          contentMarkdown: synthesized.contentMarkdown,
        },
        sections,
        citations: synthesized.citations.map((c) => ({
          code: c.code,
          kind: c.kind,
          refId: c.refId,
          label: c.label,
          status: c.status,
          provenance:
            c.provenance ??
            (c.kind === 'TASK'
              ? 'OPERATIONAL_FACT'
              : c.kind === 'KNOWLEDGE'
                ? 'VERIFIED_KNOWLEDGE'
                : 'USER_PROVIDED'),
          documentVersionId: c.documentVersionId ?? null,
          versionNo: c.versionNo ?? null,
        })),
        operationalRefs,
        verifiedKnowledgeRefs,
        userProvidedRefs,
        previousReportsSummary,
        evidenceSummary: {
          tasksTouchedCount: synthesized.evidenceSummary.tasksTouchedCount,
          tasksCompletedCount: synthesized.evidenceSummary.tasksCompletedCount,
          tasksInProgressCount:
            synthesized.evidenceSummary.tasksInProgressCount,
          tasksBlockedCount: synthesized.evidenceSummary.tasksBlockedCount,
          tasksOverdueCount: synthesized.evidenceSummary.tasksOverdueCount,
          tasksPlannedCount: synthesized.evidenceSummary.tasksPlannedCount ?? 0,
          tasksUnrecordedAssignedCount:
            synthesized.evidenceSummary.tasksUnrecordedAssignedCount ?? 0,
          eventsCount: synthesized.evidenceSummary.eventsCount,
          worklogsCount: synthesized.evidenceSummary.worklogsCount,
          totalLoggedMinutes: synthesized.evidenceSummary.totalLoggedMinutes,
          taskNotesCount: synthesized.evidenceSummary.taskNotesCount,
          verifiedKnowledgeCount: verifiedKnowledgeRefs.length,
          previousReportsCount: previousReportsSummary.length,
        },
        insufficientActivity: Boolean(synthesized.insufficientActivity),
        limitations: Array.from(new Set(limitations)),
        suggestedActions: [],
        reasonCode: degraded ? 'AI_MODEL_UNAVAILABLE' : null,
        degraded,
        requiresExplicitSave: true,
      };

      this.proposalStore.recordOperationReceipt(opScope, payloadHash, response);

      this.observability.record({
        feature: 'WORK_REPORT_ASSISTANT',
        requestId: resolvedContext.requestId,
        organizationId: resolvedContext.organizationId,
        projectId: resolvedContext.projectId,
        actorId: resolvedContext.principal.userId,
        contextType: 'WORK_REPORT',
        retrievalMs,
        modelMs,
        e2eMs: e2eTimer(),
        inputTokens: null,
        outputTokens: null,
        generationCalls: synthesized.mode === 'LLM_HYBRID' ? 1 : 0,
        modelConfig: synthesized.mode,
        disposition: synthesized.insufficientActivity
          ? 'INSUFFICIENT_ACTIVITY'
          : 'PROPOSAL_READY',
        failureCategory: degraded ? 'MODEL_UNAVAILABLE' : 'NONE',
        citationCount: verifiedKnowledgeRefs.length,
        evidenceCount:
          synthesized.evidenceSummary.tasksTouchedCount +
          verifiedKnowledgeRefs.length,
        authzFilteredCount,
      });

      return response;
    } catch (error) {
      this.observability.record({
        feature: 'WORK_REPORT_ASSISTANT',
        requestId: headers.requestId ?? null,
        organizationId,
        projectId: canonicalProjectId,
        actorId,
        contextType: 'WORK_REPORT',
        retrievalMs: null,
        modelMs: null,
        e2eMs: e2eTimer(),
        inputTokens: null,
        outputTokens: null,
        generationCalls: 0,
        modelConfig: null,
        disposition: null,
        failureCategory: this.classifyFailure(error),
        citationCount: 0,
        evidenceCount: 0,
        authzFilteredCount: 0,
      });
      throw error;
    }
  }

  async apply(
    headers: AiChatRequestHeaders,
    projectId: string,
    reportId: string,
    proposalId: string,
    input: WorkReportApplyInput,
  ): Promise<WorkReportApplyResponse> {
    this.featureFlags.assertEnabled('WORK_REPORT_ASSISTANT');

    const context = await this.contextResolver.resolve(headers, {
      feature: 'WORK_REPORT_ASSISTANT',
      projectId,
      contextType: 'WORK_REPORT',
      contextId: reportId,
    });

    const proposal = this.proposalStore.requireOwnedWorkReportProposal(
      proposalId,
      reportId,
      {
        userId: context.principal.userId,
        organizationId: context.organizationId,
        projectId: context.projectId,
      },
    );

    if (proposal.consumedByOperationId) {
      if (proposal.consumedByOperationId === input.operationId) {
        return proposal.consumedResult as WorkReportApplyResponse;
      }
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'This proposal has already been applied. Regenerate a new proposal.',
      });
    }

    // Confirm-time live DB re-verification (C07): report still exists, editable, owned by caller, same version
    const liveReport = await this.findScopedReport(
      context.organizationId,
      context.projectId,
      reportId,
    );
    this.assertEditableByAuthor(liveReport, context.principal.userId);
    const liveVersion = reportVersionOf(liveReport);
    const liveContentHash = computeWorkReportContentHash(input.currentDraft);

    if (
      liveVersion !== proposal.baseReportVersion ||
      input.expectedBaseReportVersion !== proposal.baseReportVersion ||
      input.currentReportVersion !== proposal.baseReportVersion ||
      input.currentContentHash !== proposal.baseContentHash ||
      liveContentHash !== proposal.baseContentHash
    ) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'The report draft changed after this proposal was generated. Keep your edits or regenerate the proposal.',
      });
    }

    if (input.selectedSectionIds.length === 0 && !input.applyTitle) {
      throw validationError(
        'Select at least one section or title change to apply.',
      );
    }

    const mergedDraft = mergeSelectedReportSections({
      currentDraft: input.currentDraft,
      proposalTitle: proposal.proposedTitle,
      applyTitle: Boolean(input.applyTitle),
      proposalSections: proposal.sections,
      selectedSectionIds: input.selectedSectionIds,
      mode: input.mode,
    });

    const response: WorkReportApplyResponse = {
      applied: true,
      proposalId: proposal.proposalId,
      reportId: proposal.reportId,
      nextContentHash: computeWorkReportContentHash(mergedDraft),
      appliedSectionIds: input.selectedSectionIds,
      mergedDraft,
      requiresExplicitSave: true,
    };

    this.proposalStore.markConsumed(proposal, input.operationId, response);
    return response;
  }

  async discard(
    headers: AiChatRequestHeaders,
    projectId: string,
    reportId: string,
    proposalId: string,
  ): Promise<ProposalDiscardResponse> {
    this.featureFlags.assertEnabled('WORK_REPORT_ASSISTANT');

    const context = await this.contextResolver.resolve(headers, {
      feature: 'WORK_REPORT_ASSISTANT',
      projectId,
      contextType: 'WORK_REPORT',
      contextId: reportId,
    });

    this.proposalStore.requireOwnedWorkReportProposal(proposalId, reportId, {
      userId: context.principal.userId,
      organizationId: context.organizationId,
      projectId: context.projectId,
    });
    this.proposalStore.deleteProposal(proposalId);

    return { discarded: true, proposalId };
  }

  private classifyFailure(
    error: unknown,
  ):
    | 'VALIDATION'
    | 'AUTHZ_DENIED'
    | 'FEATURE_DISABLED'
    | 'MODEL_UNAVAILABLE'
    | 'STALE_CONTEXT'
    | 'INTERNAL' {
    if (error instanceof ForbiddenException) return 'AUTHZ_DENIED';
    if (error instanceof ConflictException) return 'STALE_CONTEXT';
    if (error instanceof ServiceUnavailableException) {
      return 'MODEL_UNAVAILABLE';
    }
    if (error instanceof NotFoundException) {
      const resp = error.getResponse() as { code?: string };
      if (resp?.code === 'AI_FEATURE_DISABLED') return 'FEATURE_DISABLED';
      return 'AUTHZ_DENIED';
    }
    if (error instanceof Error && error.name === 'BadRequestException') {
      return 'VALIDATION';
    }
    return 'INTERNAL';
  }
}
