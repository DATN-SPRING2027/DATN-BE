import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Types, type Connection } from 'mongoose';
import { CAPTURE_PERSISTENCE } from '../../infrastructure/persistence';
import { SensitiveDataBlockedException } from '../work-note-agent/security/llm-security-gateway';
import { WorkNotesAuthorizationService } from '../work-notes-authorization.service';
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

  constructor(
    private readonly authorization: WorkNotesAuthorizationService,
    private readonly evidenceCollector: WorkReportEvidenceCollector,
    private readonly draftSynthesizer: WorkReportDraftSynthesizer,
    private readonly driftVerifier: WorkReportDriftVerifier,
    private readonly periodPulse: WorkReportPeriodPulseService,
    @Optional()
    @InjectConnection(CAPTURE_PERSISTENCE.databaseName)
    private readonly captureConnection?: Connection,
  ) {}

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
    const isAuthor =
      report.memberUserId.toHexString().toLowerCase() ===
      actor.userId.toLowerCase();
    if (isAuthor) return;
    if (actor.isManager || actor.isLeader || actor.canReview) return;
    throw new NotFoundException({
      code: 'WORK_REPORT_NOT_FOUND',
      message: 'Work Report not found.',
    });
  }

  private assertCanViewPeriodPulse(actor: WorkNotesActor): void {
    if (!actor.isLeader && !actor.isManager && !actor.canReview) {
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
    const reportScope = report.reportScope === 'LEADER' ? 'LEADER' : 'MEMBER';

    const evidence = await this.evidenceCollector.collectForPeriod({
      organizationId: actor.organizationId,
      projectId: actor.projectId,
      authorUserId: reportScope === 'LEADER' ? null : actor.userId,
      periodStart,
      periodEnd,
      headers,
    });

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
   * Captures ACL-scoped evidence immediately while caller context is valid, marks PENDING,
   * and executes Drift & Contradiction Verification asynchronously.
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
      const now = new Date();
      const periodStart = asDate(report.periodStart, now);
      const periodEnd = asDate(report.periodEnd, now);
      const reportVersion = Math.max(
        1,
        Number(report.currentVersionNumber ?? 1),
      );
      const memberUserId = report.memberUserId.toHexString().toLowerCase();

      const pendingSummary: WorkReportVerificationSummary = {
        reportVersion,
        status: 'PENDING',
        overallVerdict: 'PENDING',
        counts: {
          verified: 0,
          statusConflict: 0,
          hiddenBlocker: 0,
          lowEvidence: 0,
        },
        verifiedTaskIds: [],
        queuedAt: now.toISOString(),
      };

      await this.persistReportVerificationSummary(
        params.actor.organizationId,
        params.projectId,
        params.reportId,
        pendingSummary,
      );

      // Snapshot evidence synchronously under the caller's authorized session so
      // async execution has zero stale-credential risk and evaluates exact submission-time state.
      const evidenceSnapshot = await this.evidenceCollector.collectForPeriod({
        organizationId: params.actor.organizationId,
        projectId: params.projectId,
        authorUserId: memberUserId,
        periodStart,
        periodEnd,
        headers: params.headers,
      });

      const job: Promise<void> = this.executeAndPersistVerification({
        organizationId: params.actor.organizationId,
        projectId: params.projectId,
        report,
        evidence: evidenceSnapshot,
        queuedAt: now,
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
   * Capability 2B: Read latest verification result for a report.
   */
  async getVerification(
    headers: CaptureRequestHeaders,
    projectId: string,
    reportId: string,
  ): Promise<WorkReportVerificationRecord | null> {
    const actor = await this.authorization.resolveProject(headers, projectId);
    const report = await this.findScopedReport(actor, projectId, reportId);
    this.assertCanReadReport(actor, report);

    const latest = await this.db
      .collection<StoredVerificationDoc>(
        WORK_REPORT_AI_VERIFICATIONS_COLLECTION,
      )
      .findOne(
        {
          organizationId: new Types.ObjectId(
            actor.organizationId.toLowerCase(),
          ),
          projectId: new Types.ObjectId(projectId.toLowerCase()),
          reportId: report._id,
        },
        { sort: { createdAt: -1, _id: -1 } },
      );

    if (!latest) return null;
    return this.serializeVerification(latest);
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

    const now = new Date();
    const periodStart = asDate(report.periodStart, now);
    const periodEnd = asDate(report.periodEnd, now);
    const memberUserId = report.memberUserId.toHexString().toLowerCase();

    const evidence = await this.evidenceCollector.collectForPeriod({
      organizationId: actor.organizationId,
      projectId: actor.projectId,
      authorUserId: memberUserId,
      periodStart,
      periodEnd,
      headers,
    });

    return this.executeAndPersistVerification({
      organizationId: actor.organizationId,
      projectId: actor.projectId,
      report,
      evidence,
      queuedAt: now,
      language: options.language ?? inferReportLanguage(report),
    });
  }

  private async executeAndPersistVerification(params: {
    organizationId: string;
    projectId: string;
    report: StoredWorkReportDoc;
    evidence: WorkReportCollectedEvidence;
    queuedAt: Date;
    language?: WorkReportAiLanguage;
  }): Promise<WorkReportVerificationRecord> {
    const reportId = params.report._id.toHexString().toLowerCase();
    const memberUserId = params.report.memberUserId.toHexString().toLowerCase();
    const reportVersion = Math.max(
      1,
      Number(params.report.currentVersionNumber ?? 1),
    );
    const now = new Date();
    const verificationId = new Types.ObjectId();

    try {
      const output = await this.driftVerifier.verify({
        authorUserId: memberUserId,
        title: params.report.title ?? '',
        contentMarkdown: params.report.contentMarkdown ?? '',
        language: params.language ?? inferReportLanguage(params.report),
        legacyFields: {
          accomplishments: params.report.accomplishments,
          approach: params.report.approach,
          reason: params.report.reason,
          blockers: params.report.blockers,
          nextSteps: params.report.nextSteps,
        },
        evidence: params.evidence,
      });

      const doc: StoredVerificationDoc = {
        _id: verificationId,
        organizationId: new Types.ObjectId(params.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(params.projectId.toLowerCase()),
        reportId: params.report._id,
        memberUserId: params.report.memberUserId,
        reportVersion,
        status: 'COMPLETED',
        overallVerdict: output.overallVerdict,
        mode: output.mode,
        counts: output.counts,
        claims: output.claims,
        hiddenBlockers: output.hiddenBlockers,
        verifiedTaskIds: output.verifiedTaskIds,
        evidenceSummary: output.evidenceSummary,
        embeddingBackend: output.embeddingBackend,
        ...(output.security ? { security: output.security } : {}),
        queuedAt: params.queuedAt,
        completedAt: now,
        createdAt: now,
        updatedAt: now,
      };

      await this.db
        .collection<StoredVerificationDoc>(
          WORK_REPORT_AI_VERIFICATIONS_COLLECTION,
        )
        .insertOne(doc);

      const summary: WorkReportVerificationSummary = {
        verificationId: verificationId.toHexString().toLowerCase(),
        reportVersion,
        status: 'COMPLETED',
        overallVerdict: output.overallVerdict,
        mode: output.mode,
        counts: output.counts,
        verifiedTaskIds: output.verifiedTaskIds,
        queuedAt: params.queuedAt.toISOString(),
        completedAt: now.toISOString(),
      };

      await this.persistReportVerificationSummary(
        params.organizationId,
        params.projectId,
        reportId,
        summary,
      );

      return this.serializeVerification(doc);
    } catch (error) {
      const isSensitiveBlocked = error instanceof SensitiveDataBlockedException;
      const status: WorkReportVerificationRecord['status'] = isSensitiveBlocked
        ? 'BLOCKED_SENSITIVE_DATA'
        : 'FAILED';
      const errorCode = isSensitiveBlocked
        ? 'SENSITIVE_DATA_BLOCKED'
        : 'VERIFICATION_FAILED';

      const failedDoc: StoredVerificationDoc = {
        _id: verificationId,
        organizationId: new Types.ObjectId(params.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(params.projectId.toLowerCase()),
        reportId: params.report._id,
        memberUserId: params.report.memberUserId,
        reportVersion,
        status,
        overallVerdict: 'NEEDS_ATTENTION',
        counts: {
          verified: 0,
          statusConflict: 0,
          hiddenBlocker: 0,
          lowEvidence: 0,
        },
        claims: [],
        hiddenBlockers: [],
        verifiedTaskIds: [],
        evidenceSummary: {
          tasksTouchedCount: 0,
          tasksCompletedCount: 0,
          tasksInProgressCount: 0,
          tasksBlockedCount: 0,
          tasksOverdueCount: 0,
          eventsCount: 0,
          worklogsCount: 0,
          totalLoggedMinutes: 0,
          taskNotesCount: 0,
        },
        embeddingBackend: 'LOCAL_HASHED_NGRAM',
        queuedAt: params.queuedAt,
        completedAt: now,
        errorCode,
        createdAt: now,
        updatedAt: now,
      };

      await this.db
        .collection<StoredVerificationDoc>(
          WORK_REPORT_AI_VERIFICATIONS_COLLECTION,
        )
        .insertOne(failedDoc)
        .catch(() => undefined);

      await this.persistReportVerificationSummary(
        params.organizationId,
        params.projectId,
        reportId,
        {
          verificationId: verificationId.toHexString().toLowerCase(),
          reportVersion,
          status,
          overallVerdict: 'NEEDS_ATTENTION',
          counts: failedDoc.counts,
          verifiedTaskIds: [],
          queuedAt: params.queuedAt.toISOString(),
          completedAt: now.toISOString(),
          errorCode,
        },
      ).catch(() => undefined);

      return this.serializeVerification(failedDoc);
    }
  }

  private async persistReportVerificationSummary(
    organizationId: string,
    projectId: string,
    reportId: string,
    summary: WorkReportVerificationSummary,
  ): Promise<void> {
    await this.db.collection('work_reports').updateOne(
      {
        _id: new Types.ObjectId(reportId.toLowerCase()),
        organizationId: new Types.ObjectId(organizationId.toLowerCase()),
        projectId: new Types.ObjectId(projectId.toLowerCase()),
      },
      {
        $set: {
          'provenance.aiVerification': summary,
        },
      },
    );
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

    const memberReportDocs = (await this.db
      .collection<StoredWorkReportDoc>('work_reports')
      .find({
        organizationId: orgObjId,
        projectId: projObjId,
        reportScope: 'MEMBER',
        ...(targetPeriodStart ? { periodStart: targetPeriodStart } : {}),
      })
      .sort({ updatedAt: -1 })
      .limit(100)
      .toArray()) as StoredWorkReportDoc[];

    const effectiveEnd = memberReportDocs[0]?.periodEnd
      ? asDate(memberReportDocs[0].periodEnd, now)
      : now;

    // Fetch latest verification per member report
    const reportObjectIds = memberReportDocs.map((r) => r._id);
    const verificationRows =
      reportObjectIds.length > 0
        ? ((await this.db
            .collection<StoredVerificationDoc>(
              WORK_REPORT_AI_VERIFICATIONS_COLLECTION,
            )
            .find({
              organizationId: orgObjId,
              projectId: projObjId,
              reportId: { $in: reportObjectIds },
            })
            .sort({ createdAt: -1, _id: -1 })
            .toArray()) as StoredVerificationDoc[])
        : [];

    const latestVerificationByReportId = new Map<
      string,
      WorkReportVerificationRecord
    >();
    for (const row of verificationRows) {
      const key = row.reportId.toHexString().toLowerCase();
      if (!latestVerificationByReportId.has(key)) {
        latestVerificationByReportId.set(key, this.serializeVerification(row));
      }
    }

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
