import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectConnection } from '@nestjs/mongoose';
import { Types, type Connection } from 'mongoose';
import { AiFeatureFlagsService } from '../../../../integrations/ai-engine/shared-ai/ai-feature-flags.service';
import { OUTBOX_COLLECTION } from '../../infrastructure/mongodb/mongodb.schemas';
import {
  WORK_REPORT_VERIFIED_TASK_LINKS_REASON,
  computeVerifiedTaskIdsHash,
} from '../../infrastructure/outbox/knowledge-outbox.consumer';
import { CAPTURE_PERSISTENCE } from '../../infrastructure/persistence';
import {
  CAPTURE_QUEUE_RUNTIME,
  QUEUE_NAMES,
  type CaptureQueuePublisher,
} from '../../infrastructure/queues/queue.names';
import { buildKnowledgeIngestionJobId } from '../../infrastructure/queues/queue.policy';
import { SensitiveDataBlockedException } from '../work-note-agent/security/llm-security-gateway';
import { WorkNotesAuthorizationService } from '../work-notes-authorization.service';
import {
  canViewWorkReport,
  isWorkNotesActorLeader,
  isWorkNotesActorManager,
} from '../work-report-access.policy';
import type {
  CaptureRequestHeaders,
  WorkNotesActor,
} from '../work-notes.types';
import { WorkReportDraftSynthesizer } from './work-report-draft.synthesizer';
import { WorkReportDriftVerifier } from './work-report-drift.verifier';
import { WorkReportEvidenceCollector } from './work-report-evidence.collector';
import { WorkReportPeriodPulseService } from './work-report-period-pulse.service';
import type {
  MemberReportPulseSource,
  PeriodPulseResult,
  WorkReportAiLanguage,
  WorkReportAutoDraftResult,
  WorkReportCollectedEvidence,
  WorkReportVerificationRecord,
  WorkReportVerificationSummary,
} from './work-report-ai.types';

const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;
const MAX_AI_PULSE_REPORTS = 100;
const DEFAULT_VERIFY_MAX_ATTEMPTS = 3;
const DEFAULT_VERIFY_RETRY_BASE_MS = 250;

export const WORK_REPORT_AI_VERIFICATIONS_COLLECTION =
  'work_report_ai_verifications';

interface StoredWorkReportDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  projectId: Types.ObjectId;
  memberUserId: Types.ObjectId;
  memberName?: string;
  reportScope?: 'MEMBER' | 'LEADER';
  frequency?: string;
  periodStart: Date;
  periodEnd: Date;
  dueAt?: Date;
  status: string;
  title?: string;
  contentMarkdown?: string;
  contentSchemaVersion?: number;
  currentVersionNumber?: number;
  accomplishments?: string;
  approach?: string;
  reason?: string;
  blockers?: string;
  nextSteps?: string;
  provenance?: Record<string, unknown>;
}

interface StoredVerificationDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  projectId: Types.ObjectId;
  reportId: Types.ObjectId;
  memberUserId: Types.ObjectId;
  reportVersion: number;
  status: WorkReportVerificationRecord['status'];
  overallVerdict: WorkReportVerificationRecord['overallVerdict'];
  mode?: WorkReportVerificationRecord['mode'];
  counts: WorkReportVerificationRecord['counts'];
  claims: WorkReportVerificationRecord['claims'];
  hiddenBlockers: WorkReportVerificationRecord['hiddenBlockers'];
  verifiedTaskIds: string[];
  evidenceSummary: WorkReportVerificationRecord['evidenceSummary'];
  embeddingBackend: WorkReportVerificationRecord['embeddingBackend'];
  security?: WorkReportVerificationRecord['security'];
  queuedAt?: Date;
  completedAt?: Date;
  errorCode?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface WorkReportAiRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
}

function isObjectId(value: string): boolean {
  return OBJECT_ID_REGEX.test(value.trim());
}

function asDate(value: unknown, fallback: Date): Date {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (Number.isFinite(parsed.getTime())) return parsed;
  }
  return fallback;
}

function reportVersionOf(doc: { currentVersionNumber?: unknown }): number {
  const n = Number(doc.currentVersionNumber ?? 1);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function buildReportVersionMatch(
  reportVersion: number,
): Record<string, unknown> {
  if (reportVersion === 1) {
    return {
      $or: [
        { currentVersionNumber: 1 },
        { currentVersionNumber: { $exists: false } },
        { currentVersionNumber: null },
      ],
    };
  }
  return { currentVersionNumber: reportVersion };
}

function emptyCounts(): WorkReportVerificationRecord['counts'] {
  return {
    verified: 0,
    statusConflict: 0,
    hiddenBlocker: 0,
    lowEvidence: 0,
  };
}

function emptyEvidenceSummary(): WorkReportVerificationRecord['evidenceSummary'] {
  return {
    tasksTouchedCount: 0,
    tasksCompletedCount: 0,
    tasksInProgressCount: 0,
    tasksBlockedCount: 0,
    tasksOverdueCount: 0,
    eventsCount: 0,
    worklogsCount: 0,
    totalLoggedMinutes: 0,
    taskNotesCount: 0,
  };
}

function extractSummaryForVersion(
  provenance: Record<string, unknown> | undefined,
  reportVersion: number,
): WorkReportVerificationSummary | null {
  const raw = provenance?.aiVerification;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (Number(rec.reportVersion ?? 1) !== reportVersion) return null;
  if (typeof rec.status !== 'string') return null;
  return rec as unknown as WorkReportVerificationSummary;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const VIETNAMESE_DIACRITICS_REGEX =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ENGLISH_REPORT_STRUCTURE_REGEX =
  /\b(Periodic Work Report|Leader Summary Report)\b|^##\s+(Completed Work|In Progress|Blockers|Next Steps|Referenced Task Notes)\b/im;

function inferReportLanguage(doc: StoredWorkReportDoc): WorkReportAiLanguage {
  const sample = `${doc.title ?? ''}\n${extractReportBodyText(doc)}`;
  if (ENGLISH_REPORT_STRUCTURE_REGEX.test(sample)) {
    return 'en';
  }
  if (!VIETNAMESE_DIACRITICS_REGEX.test(sample) && /[a-z]{3,}/i.test(sample)) {
    return 'en';
  }
  return 'vi';
}

function extractReportBodyText(doc: StoredWorkReportDoc): string {
  if (typeof doc.contentMarkdown === 'string' && doc.contentMarkdown.trim()) {
    return doc.contentMarkdown.trim();
  }
  const parts: string[] = [];
  if (doc.accomplishments?.trim()) parts.push(doc.accomplishments.trim());
  if (doc.approach?.trim()) parts.push(doc.approach.trim());
  if (doc.reason?.trim()) parts.push(doc.reason.trim());
  if (doc.blockers?.trim()) parts.push(`## Blockers\n${doc.blockers.trim()}`);
  if (doc.nextSteps?.trim()) {
    parts.push(`## Next Steps\n${doc.nextSteps.trim()}`);
  }
  return parts.join('\n\n');
}

@Injectable()
export class WorkReportAiService {
  private readonly logger = new Logger(WorkReportAiService.name);
  private readonly activeAsyncJobs = new Set<Promise<void>>();
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private resolvedFeatureFlags?: AiFeatureFlagsService | null;

  constructor(
    private readonly authorization: WorkNotesAuthorizationService,
    private readonly evidenceCollector: WorkReportEvidenceCollector,
    private readonly draftSynthesizer: WorkReportDraftSynthesizer,
    private readonly driftVerifier: WorkReportDriftVerifier,
    private readonly periodPulse: WorkReportPeriodPulseService,
    @Optional()
    @InjectConnection(CAPTURE_PERSISTENCE.databaseName)
    private readonly captureConnection?: Connection,
    @Optional()
    @Inject(CAPTURE_QUEUE_RUNTIME)
    private readonly queueRuntime?: CaptureQueuePublisher,
    @Optional() retryOptions?: WorkReportAiRetryOptions,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() featureFlagsOverride?: AiFeatureFlagsService,
  ) {
    if (featureFlagsOverride) {
      this.resolvedFeatureFlags = featureFlagsOverride;
    }
    this.maxAttempts = Math.max(
      1,
      Math.min(5, retryOptions?.maxAttempts ?? DEFAULT_VERIFY_MAX_ATTEMPTS),
    );
    this.retryBaseDelayMs = Math.max(
      0,
      retryOptions?.baseDelayMs ?? DEFAULT_VERIFY_RETRY_BASE_MS,
    );
  }

  private getFeatureFlags(): AiFeatureFlagsService | null {
    if (this.resolvedFeatureFlags !== undefined) {
      return this.resolvedFeatureFlags;
    }
    if (!this.moduleRef) {
      this.resolvedFeatureFlags = null;
      return null;
    }
    try {
      this.resolvedFeatureFlags =
        this.moduleRef.get(AiFeatureFlagsService, { strict: false }) ?? null;
    } catch {
      this.resolvedFeatureFlags = null;
    }
    return this.resolvedFeatureFlags;
  }

  private get db() {
    if (!this.captureConnection?.db) {
      throw new ServiceUnavailableException({
        code: 'CAPTURE_DB_UNAVAILABLE',
        message: 'Capture database is currently unavailable.',
      });
    }
    return this.captureConnection.db;
  }

  private assertCanReadReport(
    actor: WorkNotesActor,
    report: StoredWorkReportDoc,
  ): void {
    if (!canViewWorkReport(actor, report)) {
      throw new NotFoundException({
        code: 'WORK_REPORT_NOT_FOUND',
        message: 'Work Report not found.',
      });
    }
  }

  private assertCanViewPeriodPulse(actor: WorkNotesActor): void {
    if (!isWorkNotesActorLeader(actor) && !isWorkNotesActorManager(actor)) {
      throw new ForbiddenException({
        code: 'PERIOD_PULSE_FORBIDDEN',
        message:
          'Only Team Leaders and Organization Managers can access Period Pulse.',
      });
    }
  }

  private async findScopedReport(
    actor: WorkNotesActor,
    projectId: string,
    reportId: string,
  ): Promise<StoredWorkReportDoc> {
    if (!isObjectId(reportId)) {
      throw new NotFoundException({
        code: 'WORK_REPORT_NOT_FOUND',
        message: 'Work Report not found.',
      });
    }
    const row = await this.db
      .collection<StoredWorkReportDoc>('work_reports')
      .findOne({
        _id: new Types.ObjectId(reportId.toLowerCase()),
        organizationId: new Types.ObjectId(actor.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(projectId.toLowerCase()),
      });
    if (!row) {
      throw new NotFoundException({
        code: 'WORK_REPORT_NOT_FOUND',
        message: 'Work Report not found.',
      });
    }
    return row;
  }

  /**
   * Capability 1: Evidence-Grounded Auto-Draft Synthesizer.
   * Only the report owner can synthesize a draft for an editable report.
   */
  async generateAutoDraft(
    headers: CaptureRequestHeaders,
    projectId: string,
    reportId: string,
    options: { language?: WorkReportAiLanguage } = {},
  ): Promise<WorkReportAutoDraftResult> {
    const featureFlags = this.getFeatureFlags();
    if (featureFlags) {
      featureFlags.assertEnabled('WORK_REPORT_ASSISTANT');
    }
    const actor = await this.authorization.resolveProject(headers, projectId);
    const report = await this.findScopedReport(actor, projectId, reportId);

    const isAuthor =
      report.memberUserId.toHexString().toLowerCase() ===
      actor.userId.toLowerCase();
    if (!isAuthor) {
      throw new ForbiddenException({
        code: 'WORK_REPORT_AUTO_DRAFT_FORBIDDEN',
        message: 'Only the report author can generate an AI draft.',
      });
    }

    if (!['DRAFT', 'OVERDUE', 'CHANGES_REQUESTED'].includes(report.status)) {
      throw new ConflictException({
        code: 'WORK_REPORT_NOT_EDITABLE',
        message:
          'Auto-draft can only be generated for editable reports (DRAFT, OVERDUE, or CHANGES_REQUESTED).',
      });
    }

    const now = new Date();
    const periodStart = asDate(report.periodStart, now);
    const periodEnd = asDate(report.periodEnd, now);
    if (periodEnd.getTime() <= periodStart.getTime()) {
      throw new BadRequestException({
        code: 'INVALID_REPORT_PERIOD',
        message: 'Work Report has an invalid reporting period window.',
      });
    }
    const reportScope = report.reportScope === 'LEADER' ? 'LEADER' : 'MEMBER';

    const evidence = await this.evidenceCollector.collectForPeriod({
      organizationId: actor.organizationId,
      projectId: actor.projectId,
      authorUserId: reportScope === 'LEADER' ? null : actor.userId,
      reportScope,
      periodStart,
      periodEnd,
      headers,
    });

    if (evidence.taskEvidenceStatus && !evidence.taskEvidenceStatus.available) {
      throw new ServiceUnavailableException({
        code:
          evidence.taskEvidenceStatus.errorCode ?? 'TASK_EVIDENCE_UNAVAILABLE',
        message:
          'Task evidence service is currently unavailable. Auto-draft cannot be grounded safely.',
      });
    }

    return this.draftSynthesizer.synthesize({
      reportId: report._id.toHexString().toLowerCase(),
      projectId: actor.projectId,
      authorUserId: actor.userId,
      authorName: actor.userName || report.memberName || 'Member',
      reportScope,
      frequency: report.frequency ?? 'WEEKLY',
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      language: options.language === 'en' ? 'en' : 'vi',
      evidence,
    });
  }

  /**
   * Capability 2A: Non-blocking hook invoked when a Work Report transitions to PENDING_REVIEW.
   * Persists a version-locked PENDING verification run immediately and dispatches
   * evidence collection + drift verification into a retryable background job so the
   * submit response never blocks on evidence fetch latency and never gets stuck in PENDING.
   */
  async triggerAsyncVerificationOnSubmit(params: {
    actor: WorkNotesActor;
    headers: CaptureRequestHeaders;
    projectId: string;
    reportId: string;
  }): Promise<void> {
    if (!this.captureConnection?.db) return;
    try {
      const report = await this.findScopedReport(
        params.actor,
        params.projectId,
        params.reportId,
      );
      const queuedAt = new Date();
      const verificationId = new Types.ObjectId();
      const reportVersion = reportVersionOf(report);

      await this.initializePendingVerificationRun({
        organizationId: params.actor.organizationId,
        projectId: params.projectId,
        report,
        reportVersion,
        verificationId,
        queuedAt,
      });

      const job: Promise<void> = this.runVerificationJobWithRetry({
        organizationId: params.actor.organizationId,
        projectId: params.projectId,
        report,
        reportVersion,
        verificationId,
        queuedAt,
        headers: params.headers,
        language: inferReportLanguage(report),
      })
        .then(() => undefined)
        .catch((err: unknown) => {
          this.logger.warn(
            `Async drift verification failed for report ${params.reportId}: ${err instanceof Error ? err.message : 'unknown'}`,
          );
        });

      this.activeAsyncJobs.add(job);
      void job.finally(() => this.activeAsyncJobs.delete(job));
    } catch (error) {
      this.logger.warn(
        `Could not enqueue async verification for report ${params.reportId}: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }

  /** Test helper to flush any in-flight async verification promises deterministically. */
  async waitForPendingVerifications(): Promise<void> {
    if (this.activeAsyncJobs.size === 0) return;
    await Promise.allSettled(Array.from(this.activeAsyncJobs));
  }

  /**
   * Capability 2B: Read latest verification result bound to the report's current version & active run ID.
   */
  async getVerification(
    headers: CaptureRequestHeaders,
    projectId: string,
    reportId: string,
  ): Promise<WorkReportVerificationRecord | null> {
    const actor = await this.authorization.resolveProject(headers, projectId);
    const report = await this.findScopedReport(actor, projectId, reportId);
    this.assertCanReadReport(actor, report);

    const orgObjId = new Types.ObjectId(actor.organizationId.toLowerCase());
    const projObjId = new Types.ObjectId(projectId.toLowerCase());
    const currentVersion = reportVersionOf(report);
    const verifications = this.db.collection<StoredVerificationDoc>(
      WORK_REPORT_AI_VERIFICATIONS_COLLECTION,
    );

    const activeSummary = extractSummaryForVersion(
      report.provenance,
      currentVersion,
    );
    if (
      activeSummary?.verificationId &&
      isObjectId(activeSummary.verificationId)
    ) {
      const exact = await verifications.findOne({
        _id: new Types.ObjectId(activeSummary.verificationId.toLowerCase()),
        organizationId: orgObjId,
        projectId: projObjId,
        reportId: report._id,
        reportVersion: currentVersion,
      });
      if (exact) {
        return this.serializeVerification(exact);
      }
    }

    const latestForVersion = await verifications.findOne(
      {
        organizationId: orgObjId,
        projectId: projObjId,
        reportId: report._id,
        reportVersion: currentVersion,
      },
      { sort: { queuedAt: -1, createdAt: -1, _id: -1 } },
    );

    if (!latestForVersion) return null;
    if (latestForVersion.reportVersion !== currentVersion) return null;
    return this.serializeVerification(latestForVersion);
  }

  /**
   * Capability 2C: On-demand (re-)run of Drift & Contradiction Verification against live Task state.
   */
  async runVerification(
    headers: CaptureRequestHeaders,
    projectId: string,
    reportId: string,
    options: { language?: WorkReportAiLanguage } = {},
  ): Promise<WorkReportVerificationRecord> {
    const actor = await this.authorization.resolveProject(headers, projectId);
    const report = await this.findScopedReport(actor, projectId, reportId);
    this.assertCanReadReport(actor, report);

    const queuedAt = new Date();
    const verificationId = new Types.ObjectId();
    const reportVersion = reportVersionOf(report);

    await this.initializePendingVerificationRun({
      organizationId: actor.organizationId,
      projectId: actor.projectId,
      report,
      reportVersion,
      verificationId,
      queuedAt,
    });

    return this.runVerificationJobWithRetry({
      organizationId: actor.organizationId,
      projectId: actor.projectId,
      report,
      reportVersion,
      verificationId,
      queuedAt,
      headers,
      language: options.language ?? inferReportLanguage(report),
      maxAttemptsOverride: 1,
    });
  }

  private async initializePendingVerificationRun(params: {
    organizationId: string;
    projectId: string;
    report: StoredWorkReportDoc;
    reportVersion: number;
    verificationId: Types.ObjectId;
    queuedAt: Date;
  }): Promise<void> {
    const verificationIdHex = params.verificationId.toHexString().toLowerCase();
    const pendingDoc: StoredVerificationDoc = {
      _id: params.verificationId,
      organizationId: new Types.ObjectId(params.organizationId.toLowerCase()),
      projectId: new Types.ObjectId(params.projectId.toLowerCase()),
      reportId: params.report._id,
      memberUserId: params.report.memberUserId,
      reportVersion: params.reportVersion,
      status: 'PENDING',
      overallVerdict: 'PENDING',
      counts: emptyCounts(),
      claims: [],
      hiddenBlockers: [],
      verifiedTaskIds: [],
      evidenceSummary: emptyEvidenceSummary(),
      embeddingBackend: 'LOCAL_HASHED_NGRAM',
      queuedAt: params.queuedAt,
      createdAt: params.queuedAt,
      updatedAt: params.queuedAt,
    };

    const verifications = this.db.collection<StoredVerificationDoc>(
      WORK_REPORT_AI_VERIFICATIONS_COLLECTION,
    );
    await verifications.insertOne(pendingDoc);

    const pendingSummary: WorkReportVerificationSummary = {
      verificationId: verificationIdHex,
      reportVersion: params.reportVersion,
      status: 'PENDING',
      overallVerdict: 'PENDING',
      counts: emptyCounts(),
      verifiedTaskIds: [],
      queuedAt: params.queuedAt.toISOString(),
    };

    await this.claimReportVerificationSummary({
      organizationId: params.organizationId,
      projectId: params.projectId,
      reportId: params.report._id.toHexString().toLowerCase(),
      reportVersion: params.reportVersion,
      summary: pendingSummary,
    });
  }

  private async runVerificationJobWithRetry(params: {
    organizationId: string;
    projectId: string;
    report: StoredWorkReportDoc;
    reportVersion: number;
    verificationId: Types.ObjectId;
    queuedAt: Date;
    headers: CaptureRequestHeaders;
    language: WorkReportAiLanguage;
    maxAttemptsOverride?: number;
  }): Promise<WorkReportVerificationRecord> {
    const attempts = Math.max(
      1,
      params.maxAttemptsOverride ?? this.maxAttempts,
    );
    const periodStart = asDate(params.report.periodStart, params.queuedAt);
    const periodEnd = asDate(params.report.periodEnd, params.queuedAt);
    const memberUserId = params.report.memberUserId.toHexString().toLowerCase();
    const reportScope =
      params.report.reportScope === 'LEADER' ? 'LEADER' : 'MEMBER';

    try {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        let evidence: WorkReportCollectedEvidence;
        try {
          evidence = await this.evidenceCollector.collectForPeriod({
            organizationId: params.organizationId,
            projectId: params.projectId,
            authorUserId: reportScope === 'LEADER' ? null : memberUserId,
            periodStart,
            periodEnd,
            headers: params.headers,
          });
        } catch (error) {
          this.logger.warn(
            `Evidence collection failed (attempt ${attempt}/${attempts}) for report ${params.report._id.toHexString()}: ${error instanceof Error ? error.message : 'unknown'}`,
          );
          if (attempt < attempts) {
            await sleep(this.retryBaseDelayMs * Math.pow(2, attempt - 1));
            continue;
          }
          return this.finalizeNonCompletedRun({
            organizationId: params.organizationId,
            projectId: params.projectId,
            report: params.report,
            reportVersion: params.reportVersion,
            verificationId: params.verificationId,
            queuedAt: params.queuedAt,
            status: 'FAILED',
            errorCode: 'EVIDENCE_COLLECTION_FAILED',
          });
        }

        if (
          evidence.taskEvidenceStatus &&
          !evidence.taskEvidenceStatus.available
        ) {
          const errorCode =
            evidence.taskEvidenceStatus.errorCode ??
            'TASK_EVIDENCE_UNAVAILABLE';
          if (evidence.taskEvidenceStatus.retryable && attempt < attempts) {
            await sleep(this.retryBaseDelayMs * Math.pow(2, attempt - 1));
            continue;
          }
          return this.finalizeNonCompletedRun({
            organizationId: params.organizationId,
            projectId: params.projectId,
            report: params.report,
            reportVersion: params.reportVersion,
            verificationId: params.verificationId,
            queuedAt: params.queuedAt,
            status: 'EVIDENCE_UNAVAILABLE',
            errorCode,
          });
        }

        try {
          const output = await this.driftVerifier.verify({
            authorUserId: memberUserId,
            title: params.report.title ?? '',
            contentMarkdown: params.report.contentMarkdown ?? '',
            language: params.language,
            legacyFields: {
              accomplishments: params.report.accomplishments,
              approach: params.report.approach,
              reason: params.report.reason,
              blockers: params.report.blockers,
              nextSteps: params.report.nextSteps,
            },
            evidence,
          });

          return await this.finalizeCompletedRun({
            organizationId: params.organizationId,
            projectId: params.projectId,
            report: params.report,
            reportVersion: params.reportVersion,
            verificationId: params.verificationId,
            queuedAt: params.queuedAt,
            output,
          });
        } catch (error) {
          if (error instanceof SensitiveDataBlockedException) {
            return this.finalizeNonCompletedRun({
              organizationId: params.organizationId,
              projectId: params.projectId,
              report: params.report,
              reportVersion: params.reportVersion,
              verificationId: params.verificationId,
              queuedAt: params.queuedAt,
              status: 'BLOCKED_SENSITIVE_DATA',
              errorCode: 'SENSITIVE_DATA_BLOCKED',
            });
          }
          if (attempt < attempts) {
            await sleep(this.retryBaseDelayMs * Math.pow(2, attempt - 1));
            continue;
          }
          return this.finalizeNonCompletedRun({
            organizationId: params.organizationId,
            projectId: params.projectId,
            report: params.report,
            reportVersion: params.reportVersion,
            verificationId: params.verificationId,
            queuedAt: params.queuedAt,
            status: 'FAILED',
            errorCode: 'VERIFICATION_FAILED',
          });
        }
      }
    } catch (unexpectedError) {
      this.logger.warn(
        `Unexpected verification failure for report ${params.report._id.toHexString()}: ${unexpectedError instanceof Error ? unexpectedError.message : 'unknown'}`,
      );
    }

    return this.finalizeNonCompletedRun({
      organizationId: params.organizationId,
      projectId: params.projectId,
      report: params.report,
      reportVersion: params.reportVersion,
      verificationId: params.verificationId,
      queuedAt: params.queuedAt,
      status: 'FAILED',
      errorCode: 'VERIFICATION_FAILED',
    });
  }

  private async upsertVerificationDocument(
    doc: StoredVerificationDoc,
  ): Promise<void> {
    const col = this.db.collection<StoredVerificationDoc>(
      WORK_REPORT_AI_VERIFICATIONS_COLLECTION,
    );
    if (typeof col.updateOne === 'function') {
      const { _id, ...rest } = doc;
      await col.updateOne({ _id }, { $set: rest }, { upsert: true });
      return;
    }
    await col.insertOne(doc);
  }

  private async finalizeCompletedRun(params: {
    organizationId: string;
    projectId: string;
    report: StoredWorkReportDoc;
    reportVersion: number;
    verificationId: Types.ObjectId;
    queuedAt: Date;
    output: Awaited<ReturnType<WorkReportDriftVerifier['verify']>>;
  }): Promise<WorkReportVerificationRecord> {
    const now = new Date();
    const reportId = params.report._id.toHexString().toLowerCase();
    const verificationIdHex = params.verificationId.toHexString().toLowerCase();

    const doc: StoredVerificationDoc = {
      _id: params.verificationId,
      organizationId: new Types.ObjectId(params.organizationId.toLowerCase()),
      projectId: new Types.ObjectId(params.projectId.toLowerCase()),
      reportId: params.report._id,
      memberUserId: params.report.memberUserId,
      reportVersion: params.reportVersion,
      status: 'COMPLETED',
      overallVerdict: params.output.overallVerdict,
      mode: params.output.mode,
      counts: params.output.counts,
      claims: params.output.claims,
      hiddenBlockers: params.output.hiddenBlockers,
      verifiedTaskIds: params.output.verifiedTaskIds,
      evidenceSummary: params.output.evidenceSummary,
      embeddingBackend: params.output.embeddingBackend,
      ...(params.output.security ? { security: params.output.security } : {}),
      queuedAt: params.queuedAt,
      completedAt: now,
      createdAt: params.queuedAt,
      updatedAt: now,
    };

    await this.upsertVerificationDocument(doc);

    const summary: WorkReportVerificationSummary = {
      verificationId: verificationIdHex,
      reportVersion: params.reportVersion,
      status: 'COMPLETED',
      overallVerdict: params.output.overallVerdict,
      mode: params.output.mode,
      counts: params.output.counts,
      verifiedTaskIds: params.output.verifiedTaskIds,
      queuedAt: params.queuedAt.toISOString(),
      completedAt: now.toISOString(),
    };

    const applied = await this.finalizeReportVerificationSummary({
      organizationId: params.organizationId,
      projectId: params.projectId,
      reportId,
      reportVersion: params.reportVersion,
      verificationId: verificationIdHex,
      summary,
    });

    if (applied && params.output.verifiedTaskIds.length > 0) {
      await this.enqueueLateVerifiedTaskLinksSyncIfApproved({
        organizationId: params.organizationId,
        projectId: params.projectId,
        reportId,
        reportVersion: params.reportVersion,
        verificationId: verificationIdHex,
        verifiedTaskIds: params.output.verifiedTaskIds,
      }).catch((err: unknown) => {
        this.logger.warn(
          `Failed to enqueue late SAG task links sync for report ${reportId}: ${err instanceof Error ? err.message : 'unknown'}`,
        );
      });
    }

    return this.serializeVerification(doc);
  }

  private async finalizeNonCompletedRun(params: {
    organizationId: string;
    projectId: string;
    report: StoredWorkReportDoc;
    reportVersion: number;
    verificationId: Types.ObjectId;
    queuedAt: Date;
    status: 'BLOCKED_SENSITIVE_DATA' | 'EVIDENCE_UNAVAILABLE' | 'FAILED';
    errorCode: string;
  }): Promise<WorkReportVerificationRecord> {
    const now = new Date();
    const reportId = params.report._id.toHexString().toLowerCase();
    const verificationIdHex = params.verificationId.toHexString().toLowerCase();

    const doc: StoredVerificationDoc = {
      _id: params.verificationId,
      organizationId: new Types.ObjectId(params.organizationId.toLowerCase()),
      projectId: new Types.ObjectId(params.projectId.toLowerCase()),
      reportId: params.report._id,
      memberUserId: params.report.memberUserId,
      reportVersion: params.reportVersion,
      status: params.status,
      overallVerdict: 'NEEDS_ATTENTION',
      counts: emptyCounts(),
      claims: [],
      hiddenBlockers: [],
      verifiedTaskIds: [],
      evidenceSummary: emptyEvidenceSummary(),
      embeddingBackend: 'LOCAL_HASHED_NGRAM',
      queuedAt: params.queuedAt,
      completedAt: now,
      errorCode: params.errorCode,
      createdAt: params.queuedAt,
      updatedAt: now,
    };

    await this.upsertVerificationDocument(doc).catch(() => undefined);

    await this.finalizeReportVerificationSummary({
      organizationId: params.organizationId,
      projectId: params.projectId,
      reportId,
      reportVersion: params.reportVersion,
      verificationId: verificationIdHex,
      summary: {
        verificationId: verificationIdHex,
        reportVersion: params.reportVersion,
        status: params.status,
        overallVerdict: 'NEEDS_ATTENTION',
        counts: doc.counts,
        verifiedTaskIds: [],
        queuedAt: params.queuedAt.toISOString(),
        completedAt: now.toISOString(),
        errorCode: params.errorCode,
      },
    }).catch(() => undefined);

    return this.serializeVerification(doc);
  }

  /**
   * Claims `work_reports.provenance.aiVerification` for a newly started run of `reportVersion`.
   * Rejects stale claims if the report has already moved to a newer version.
   */
  private async claimReportVerificationSummary(params: {
    organizationId: string;
    projectId: string;
    reportId: string;
    reportVersion: number;
    summary: WorkReportVerificationSummary;
  }): Promise<boolean> {
    const res = await this.db.collection('work_reports').updateOne(
      {
        _id: new Types.ObjectId(params.reportId.toLowerCase()),
        organizationId: new Types.ObjectId(params.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(params.projectId.toLowerCase()),
        $and: [
          buildReportVersionMatch(params.reportVersion),
          {
            $or: [
              { 'provenance.aiVerification': { $exists: false } },
              {
                'provenance.aiVerification.reportVersion': {
                  $lte: params.reportVersion,
                },
              },
            ],
          },
        ],
      },
      {
        $set: {
          'provenance.aiVerification': params.summary,
        },
      },
    );
    return (res?.matchedCount ?? res?.modifiedCount ?? 1) > 0;
  }

  /**
   * Atomically updates `work_reports.provenance.aiVerification` ONLY when the report is still
   * at `reportVersion` and this exact `verificationId` is still the active run.
   * Prevents slow/older runs from overwriting a newer run or newer report version.
   */
  private async finalizeReportVerificationSummary(params: {
    organizationId: string;
    projectId: string;
    reportId: string;
    reportVersion: number;
    verificationId: string;
    summary: WorkReportVerificationSummary;
  }): Promise<boolean> {
    const res = await this.db.collection('work_reports').updateOne(
      {
        _id: new Types.ObjectId(params.reportId.toLowerCase()),
        organizationId: new Types.ObjectId(params.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(params.projectId.toLowerCase()),
        $and: [
          buildReportVersionMatch(params.reportVersion),
          {
            'provenance.aiVerification.verificationId': params.verificationId,
            'provenance.aiVerification.reportVersion': params.reportVersion,
          },
        ],
      },
      {
        $set: {
          'provenance.aiVerification': params.summary,
        },
      },
    );
    return (res?.matchedCount ?? res?.modifiedCount ?? 1) > 0;
  }

  /**
   * Idempotent late-arrival SAG enrichment: if a verification for `reportVersion` completes
   * AFTER the report was already APPROVED at that same version, enqueue a deduplicated
   * KNOWLEDGE_SOURCE_REPLACED outbox event so SAG receives the verified ATTACHED_TO_TASK links.
   */
  private async enqueueLateVerifiedTaskLinksSyncIfApproved(params: {
    organizationId: string;
    projectId: string;
    reportId: string;
    reportVersion: number;
    verificationId: string;
    verifiedTaskIds: readonly string[];
  }): Promise<void> {
    const verifiedTaskLinksHash = computeVerifiedTaskIdsHash(
      params.verifiedTaskIds,
    );
    if (!verifiedTaskLinksHash) return;

    const liveReport = await this.db
      .collection<StoredWorkReportDoc>('work_reports')
      .findOne({
        _id: new Types.ObjectId(params.reportId.toLowerCase()),
        organizationId: new Types.ObjectId(params.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(params.projectId.toLowerCase()),
      });
    if (!liveReport) return;
    if (liveReport.status !== 'APPROVED') return;
    if (reportVersionOf(liveReport) !== params.reportVersion) return;

    const existingSync =
      liveReport.provenance?.knowledgeSync &&
      typeof liveReport.provenance.knowledgeSync === 'object' &&
      !Array.isArray(liveReport.provenance.knowledgeSync)
        ? (liveReport.provenance.knowledgeSync as Record<string, unknown>)
        : undefined;
    if (
      Number(existingSync?.version) === params.reportVersion &&
      existingSync?.verifiedTaskLinksHash === verifiedTaskLinksHash
    ) {
      return;
    }

    const outbox = this.db.collection(OUTBOX_COLLECTION);
    if (
      typeof outbox.findOne !== 'function' ||
      typeof outbox.insertOne !== 'function'
    ) {
      return;
    }

    const pendingApproved = await outbox.findOne({
      aggregateType: 'WORK_REPORT',
      aggregateId: params.reportId,
      eventName: 'KNOWLEDGE_SOURCE_APPROVED',
      'payload.version': params.reportVersion,
      status: 'PENDING',
    });
    if (pendingApproved) {
      // The pending approval event has not executed yet and will pick up verifiedTaskIds automatically.
      return;
    }

    const existingEnrichment = await outbox.findOne({
      aggregateType: 'WORK_REPORT',
      aggregateId: params.reportId,
      eventName: 'KNOWLEDGE_SOURCE_REPLACED',
      'payload.version': params.reportVersion,
      'payload.reason': WORK_REPORT_VERIFIED_TASK_LINKS_REASON,
      'payload.verifiedTaskLinksHash': verifiedTaskLinksHash,
      status: { $in: ['PENDING', 'PUBLISHED'] },
    });
    if (existingEnrichment) {
      return;
    }

    const now = new Date();
    await outbox.insertOne({
      eventName: 'KNOWLEDGE_SOURCE_REPLACED',
      aggregateType: 'WORK_REPORT',
      aggregateId: params.reportId,
      payload: {
        sourceType: 'PERIODIC_REPORT',
        sourceId: params.reportId,
        organizationId: params.organizationId,
        projectId: params.projectId,
        version: params.reportVersion,
        verificationId: params.verificationId,
        verifiedTaskLinksHash,
        reason: WORK_REPORT_VERIFIED_TASK_LINKS_REASON,
      },
      status: 'PENDING',
      occurredAt: now,
      createdAt: now,
      updatedAt: now,
    });

    if (this.queueRuntime) {
      await this.queueRuntime
        .add(
          QUEUE_NAMES.ingestion,
          'knowledge-outbox-sync',
          {
            event: 'KNOWLEDGE_SOURCE_REPLACED',
            payload: {
              projectId: params.projectId,
              documentId: params.reportId,
              version: params.reportVersion,
            },
          },
          {
            jobId: buildKnowledgeIngestionJobId({
              documentId: params.reportId,
              event: 'KNOWLEDGE_SOURCE_REPLACED',
              version: params.reportVersion,
              extraSegment: `links-${verifiedTaskLinksHash}`,
            }),
          },
        )
        .catch(() => undefined);
    }
  }

  /**
   * Computes exact full-period coverage in MongoDB without being capped by the AI input slice limit.
   */
  private async aggregatePeriodCoverage(
    periodFilter: Record<string, unknown>,
    fallbackDocs: readonly StoredWorkReportDoc[],
    fallbackVerifications: ReadonlyMap<string, WorkReportVerificationRecord>,
  ): Promise<PeriodPulseResult['coverage']> {
    const reportsCol = this.db.collection<StoredWorkReportDoc>('work_reports');
    if (typeof reportsCol.aggregate === 'function') {
      const rows = await reportsCol
        .aggregate<{
          totalReports?: number;
          approvedCount?: number;
          pendingReviewCount?: number;
          verifiedReportsCount?: number;
        }>([
          { $match: periodFilter },
          {
            $group: {
              _id: null,
              totalReports: { $sum: 1 },
              approvedCount: {
                $sum: { $cond: [{ $eq: ['$status', 'APPROVED'] }, 1, 0] },
              },
              pendingReviewCount: {
                $sum: {
                  $cond: [{ $eq: ['$status', 'PENDING_REVIEW'] }, 1, 0],
                },
              },
              verifiedReportsCount: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        {
                          $eq: [
                            '$provenance.aiVerification.status',
                            'COMPLETED',
                          ],
                        },
                        {
                          $eq: [
                            {
                              $ifNull: [
                                '$provenance.aiVerification.reportVersion',
                                1,
                              ],
                            },
                            { $ifNull: ['$currentVersionNumber', 1] },
                          ],
                        },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
            },
          },
        ])
        .toArray();
      const agg = rows[0];
      const totalReports = Number(agg?.totalReports ?? 0);
      const approvedCount = Number(agg?.approvedCount ?? 0);
      const pendingReviewCount = Number(agg?.pendingReviewCount ?? 0);
      const submittedCount = approvedCount + pendingReviewCount;
      const verifiedReportsCount = Number(agg?.verifiedReportsCount ?? 0);
      return {
        totalReports,
        submittedCount,
        approvedCount,
        pendingReviewCount,
        overdueOrDraftCount: Math.max(0, totalReports - submittedCount),
        verifiedReportsCount,
      };
    }

    const totalReports = fallbackDocs.length;
    const approvedCount = fallbackDocs.filter(
      (r) => r.status === 'APPROVED',
    ).length;
    const pendingReviewCount = fallbackDocs.filter(
      (r) => r.status === 'PENDING_REVIEW',
    ).length;
    const submittedCount = approvedCount + pendingReviewCount;
    const verifiedReportsCount = fallbackDocs.filter((r) => {
      const id = r._id.toHexString().toLowerCase();
      return fallbackVerifications.get(id)?.status === 'COMPLETED';
    }).length;
    return {
      totalReports,
      submittedCount,
      approvedCount,
      pendingReviewCount,
      overdueOrDraftCount: Math.max(0, totalReports - submittedCount),
      verifiedReportsCount,
    };
  }

  /**
   * Capability 3: Period Pulse & Leader Draft Seed (Leader & Manager only).
   */
  async getPeriodPulse(
    headers: CaptureRequestHeaders,
    projectId: string,
    options: {
      periodStart?: string;
      language?: WorkReportAiLanguage;
    } = {},
  ): Promise<PeriodPulseResult> {
    const actor = await this.authorization.resolveProject(headers, projectId);
    this.assertCanViewPeriodPulse(actor);

    const orgObjId = new Types.ObjectId(actor.organizationId.toLowerCase());
    const projObjId = new Types.ObjectId(actor.projectId.toLowerCase());

    let targetPeriodStart: Date | null = null;
    if (options.periodStart) {
      const parsed = new Date(options.periodStart);
      if (Number.isFinite(parsed.getTime())) {
        targetPeriodStart = parsed;
      }
    }

    if (!targetPeriodStart) {
      const latestReport = await this.db
        .collection<StoredWorkReportDoc>('work_reports')
        .findOne(
          {
            organizationId: orgObjId,
            projectId: projObjId,
            reportScope: 'MEMBER',
          },
          { sort: { periodStart: -1 } },
        );
      if (latestReport?.periodStart) {
        targetPeriodStart = asDate(latestReport.periodStart, new Date());
      }
    }

    const now = new Date();
    const fallbackPeriodStart = new Date(
      now.getTime() - 7 * 24 * 60 * 60 * 1000,
    );
    const effectiveStart = targetPeriodStart ?? fallbackPeriodStart;

    const periodFilter: Record<string, unknown> = {
      organizationId: orgObjId,
      projectId: projObjId,
      reportScope: 'MEMBER',
      ...(targetPeriodStart ? { periodStart: targetPeriodStart } : {}),
    };

    const memberReportDocs = (await this.db
      .collection<StoredWorkReportDoc>('work_reports')
      .find(periodFilter)
      .sort({ updatedAt: -1 })
      .limit(MAX_AI_PULSE_REPORTS)
      .toArray()) as StoredWorkReportDoc[];

    const effectiveEnd = memberReportDocs[0]?.periodEnd
      ? asDate(memberReportDocs[0].periodEnd, now)
      : now;

    // Fetch verifications strictly bound to each report's current version & active verificationId
    const expectedVersionByReportId = new Map<string, number>();
    const expectedVerificationIdByReportId = new Map<string, string>();
    const reportVersionOrFilter: Array<Record<string, unknown>> = [];

    for (const doc of memberReportDocs) {
      const rId = doc._id.toHexString().toLowerCase();
      const ver = reportVersionOf(doc);
      expectedVersionByReportId.set(rId, ver);
      const summary = extractSummaryForVersion(doc.provenance, ver);
      if (summary?.verificationId && isObjectId(summary.verificationId)) {
        expectedVerificationIdByReportId.set(
          rId,
          summary.verificationId.toLowerCase(),
        );
      }
      reportVersionOrFilter.push({ reportId: doc._id, reportVersion: ver });
    }

    const verificationRows =
      reportVersionOrFilter.length > 0
        ? ((await this.db
            .collection<StoredVerificationDoc>(
              WORK_REPORT_AI_VERIFICATIONS_COLLECTION,
            )
            .find({
              organizationId: orgObjId,
              projectId: projObjId,
              $or: reportVersionOrFilter,
            })
            .sort({ queuedAt: -1, createdAt: -1, _id: -1 })
            .toArray()) as StoredVerificationDoc[])
        : [];

    const latestVerificationByReportId = new Map<
      string,
      WorkReportVerificationRecord
    >();
    // Pass 1: exact match on active verificationId + current reportVersion
    for (const row of verificationRows) {
      const reportKey = row.reportId.toHexString().toLowerCase();
      const expectedVer = expectedVersionByReportId.get(reportKey);
      if (expectedVer === undefined || row.reportVersion !== expectedVer) {
        continue;
      }
      const expectedVid = expectedVerificationIdByReportId.get(reportKey);
      if (expectedVid && row._id.toHexString().toLowerCase() === expectedVid) {
        latestVerificationByReportId.set(
          reportKey,
          this.serializeVerification(row),
        );
      }
    }
    // Pass 2: fallback to newest verification matching current reportVersion when no verificationId pointer exists
    for (const row of verificationRows) {
      const reportKey = row.reportId.toHexString().toLowerCase();
      if (latestVerificationByReportId.has(reportKey)) continue;
      const expectedVer = expectedVersionByReportId.get(reportKey);
      if (expectedVer === undefined || row.reportVersion !== expectedVer) {
        continue;
      }
      latestVerificationByReportId.set(
        reportKey,
        this.serializeVerification(row),
      );
    }

    const fullPeriodCoverage = await this.aggregatePeriodCoverage(
      periodFilter,
      memberReportDocs,
      latestVerificationByReportId,
    );

    // Resolve member display names via roster (best-effort)
    const memberNameById = new Map<string, string>();
    try {
      const roster = await this.authorization.listActiveRoster(actor, headers);
      for (const m of [...roster.members, ...roster.leaders]) {
        memberNameById.set(m.userId.toLowerCase(), m.fullName);
      }
    } catch {
      // Fallback to stored memberName if roster read is unavailable
    }

    const projectEvidence = await this.evidenceCollector.collectForPeriod({
      organizationId: actor.organizationId,
      projectId: actor.projectId,
      authorUserId: null,
      periodStart: effectiveStart,
      periodEnd: effectiveEnd,
      headers,
    });

    const memberReports: MemberReportPulseSource[] = memberReportDocs.map(
      (doc) => {
        const reportId = doc._id.toHexString().toLowerCase();
        const memberId = doc.memberUserId.toHexString().toLowerCase();
        const memberName =
          memberNameById.get(memberId) ||
          (typeof doc.memberName === 'string' && doc.memberName.trim()) ||
          'Member';
        return {
          reportId,
          memberId,
          memberName,
          status: doc.status,
          title: doc.title ?? '',
          contentMarkdown: extractReportBodyText(doc),
          ...(doc.blockers ? { blockers: doc.blockers } : {}),
          verification: latestVerificationByReportId.get(reportId) ?? null,
        };
      },
    );

    return this.periodPulse.buildPeriodPulse({
      projectId: actor.projectId,
      periodStart: effectiveStart.toISOString(),
      periodEnd: effectiveEnd.toISOString(),
      language: options.language === 'en' ? 'en' : 'vi',
      memberReports,
      projectTasks: projectEvidence.taskSnapshot.tasks,
      coverageOverride: fullPeriodCoverage,
    });
  }

  private serializeVerification(
    doc: StoredVerificationDoc,
  ): WorkReportVerificationRecord {
    return {
      id: doc._id.toHexString().toLowerCase(),
      verificationId: doc._id.toHexString().toLowerCase(),
      organizationId: doc.organizationId.toHexString().toLowerCase(),
      projectId: doc.projectId.toHexString().toLowerCase(),
      reportId: doc.reportId.toHexString().toLowerCase(),
      memberUserId: doc.memberUserId.toHexString().toLowerCase(),
      reportVersion: doc.reportVersion,
      status: doc.status,
      overallVerdict: doc.overallVerdict,
      ...(doc.mode ? { mode: doc.mode } : {}),
      counts: doc.counts,
      claims: doc.claims ?? [],
      hiddenBlockers: doc.hiddenBlockers ?? [],
      verifiedTaskIds: doc.verifiedTaskIds ?? [],
      evidenceSummary: doc.evidenceSummary,
      embeddingBackend: doc.embeddingBackend ?? 'LOCAL_HASHED_NGRAM',
      ...(doc.security ? { security: doc.security } : {}),
      ...(doc.queuedAt ? { queuedAt: doc.queuedAt.toISOString() } : {}),
      ...(doc.completedAt
        ? { completedAt: doc.completedAt.toISOString() }
        : {}),
      ...(doc.errorCode ? { errorCode: doc.errorCode } : {}),
      createdAt: doc.createdAt.toISOString(),
      updatedAt: doc.updatedAt.toISOString(),
    };
  }
}
