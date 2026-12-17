import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { InjectConnection } from '@nestjs/mongoose';
import { Types, type Connection } from 'mongoose';
import { EXPECTED_ORGANIZATION_ID_HEADER } from '../../../../common/http/organization-header';
import {
  WorkReportTaskEvidenceService,
  type WorkReportTaskEvidenceSnapshot,
} from '../../../task/workspace/work-report-task-evidence.service';
import { CAPTURE_PERSISTENCE } from '../../infrastructure/persistence';
import type { CaptureRequestHeaders } from '../work-notes.types';
import type {
  WorkReportCollectedEvidence,
  WorkReportEvidenceSummary,
  WorkReportNoteEvidenceItem,
  WorkReportPreviousReportItem,
  WorkReportTaskEvidenceStatus,
} from './work-report-ai.types';

const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;
const MAX_TASK_NOTES = 80;
const NOTE_EXCERPT_LIMIT = 360;

function shortNoteCode(noteId: string): string {
  return `NOTE-${noteId.slice(-6).toUpperCase()}`;
}

function trimExcerpt(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > NOTE_EXCERPT_LIMIT
    ? `${cleaned.slice(0, NOTE_EXCERPT_LIMIT - 1)}…`
    : cleaned;
}

/**
 * Checks whether an ISO timestamp or Date falls strictly within the half-open
 * reporting window `[periodStart, periodEnd)` (start inclusive, end exclusive).
 */
export function isWithinHalfOpenPeriod(
  timestamp: string | Date | null | undefined,
  periodStart: Date,
  periodEnd: Date,
): boolean {
  if (!timestamp) return false;
  const ms =
    timestamp instanceof Date ? timestamp.getTime() : Date.parse(timestamp);
  if (!Number.isFinite(ms)) return false;
  return ms >= periodStart.getTime() && ms < periodEnd.getTime();
}

export function summarizeEvidence(
  evidence: WorkReportCollectedEvidence,
  authorUserId?: string | null,
): WorkReportEvidenceSummary {
  const normalizedAuthor = authorUserId?.trim().toLowerCase() ?? null;
  const periodStart = new Date(evidence.taskSnapshot.periodStart);
  const periodEnd = new Date(evidence.taskSnapshot.periodEnd);
  const validWindow =
    Number.isFinite(periodStart.getTime()) &&
    Number.isFinite(periodEnd.getTime()) &&
    periodEnd.getTime() > periodStart.getTime();

  const scopedEvents = evidence.taskSnapshot.events.filter((evt) => {
    if (
      normalizedAuthor &&
      evt.actorId &&
      evt.actorId.toLowerCase() !== normalizedAuthor
    ) {
      return false;
    }
    return validWindow
      ? isWithinHalfOpenPeriod(evt.occurredAt, periodStart, periodEnd)
      : true;
  });
  const scopedWorklogs = evidence.taskSnapshot.worklogs.filter((wl) => {
    if (
      normalizedAuthor &&
      wl.authorId &&
      wl.authorId.toLowerCase() !== normalizedAuthor
    ) {
      return false;
    }
    return validWindow
      ? isWithinHalfOpenPeriod(wl.loggedAt, periodStart, periodEnd)
      : true;
  });
  const scopedNotes = evidence.taskNotes.filter((note) =>
    validWindow
      ? isWithinHalfOpenPeriod(note.createdAt, periodStart, periodEnd)
      : true,
  );

  const authorActiveTaskIds = new Set<string>();
  const completedEventTaskIds = new Set<string>();
  for (const evt of scopedEvents) {
    authorActiveTaskIds.add(evt.taskId);
    if (evt.toStatus === 'DONE') completedEventTaskIds.add(evt.taskId);
  }
  for (const wl of scopedWorklogs) {
    authorActiveTaskIds.add(wl.taskId);
  }
  for (const note of scopedNotes) {
    authorActiveTaskIds.add(note.taskId);
  }

  const assignedOrActiveTasks = evidence.taskSnapshot.tasks.filter(
    (t) =>
      !normalizedAuthor ||
      t.assigneeId === normalizedAuthor ||
      authorActiveTaskIds.has(t.id),
  );

  const completedIds = new Set<string>(completedEventTaskIds);
  for (const t of assignedOrActiveTasks) {
    if (t.status !== 'DONE') continue;
    const completedInWindow =
      !validWindow ||
      isWithinHalfOpenPeriod(t.completedAt, periodStart, periodEnd);
    const hasAuthorProof = !normalizedAuthor || authorActiveTaskIds.has(t.id);
    if (completedInWindow && hasAuthorProof) {
      completedIds.add(t.id);
    }
  }

  const activeInProgress = assignedOrActiveTasks.filter(
    (t) =>
      (t.status === 'IN_PROGRESS' || t.status === 'IN_REVIEW') &&
      (!normalizedAuthor || authorActiveTaskIds.has(t.id)),
  );
  const unrecordedAssigned = normalizedAuthor
    ? assignedOrActiveTasks.filter(
        (t) =>
          t.assigneeId === normalizedAuthor &&
          (t.status === 'IN_PROGRESS' || t.status === 'IN_REVIEW') &&
          !authorActiveTaskIds.has(t.id),
      )
    : [];
  const plannedTasks = assignedOrActiveTasks.filter(
    (t) => t.status === 'TODO' && !t.isOverdue,
  );
  const totalLoggedMinutes = scopedWorklogs.reduce(
    (sum, wl) => sum + Math.max(0, wl.minutes),
    0,
  );

  return {
    tasksTouchedCount:
      authorActiveTaskIds.size > 0
        ? new Set([
            ...authorActiveTaskIds,
            ...assignedOrActiveTasks
              .filter((t) => t.isBlocked || t.isOverdue)
              .map((t) => t.id),
          ]).size
        : assignedOrActiveTasks.filter((t) => t.isBlocked || t.isOverdue)
            .length,
    tasksCompletedCount: completedIds.size,
    tasksInProgressCount: activeInProgress.length,
    tasksBlockedCount: evidence.taskSnapshot.blockedTasks.length,
    tasksOverdueCount: evidence.taskSnapshot.overdueTasks.length,
    tasksPlannedCount: plannedTasks.length,
    tasksUnrecordedAssignedCount: unrecordedAssigned.length,
    eventsCount: scopedEvents.length,
    worklogsCount: scopedWorklogs.length,
    totalLoggedMinutes,
    taskNotesCount: scopedNotes.length,
    verifiedKnowledgeCount: evidence.verifiedKnowledge?.length ?? 0,
    previousReportsCount: evidence.previousReports?.length ?? 0,
  };
}

@Injectable()
export class WorkReportEvidenceCollector {
  private readonly logger = new Logger(WorkReportEvidenceCollector.name);
  private resolvedTaskEvidence?: WorkReportTaskEvidenceService | null;

  constructor(
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional()
    @InjectConnection(CAPTURE_PERSISTENCE.databaseName)
    private readonly captureConnection?: Connection,
    @Optional() taskEvidenceOverride?: WorkReportTaskEvidenceService,
    @Optional() private readonly fetcher: typeof fetch = fetch,
  ) {
    if (taskEvidenceOverride) {
      this.resolvedTaskEvidence = taskEvidenceOverride;
    }
  }

  private getTaskEvidenceService(): WorkReportTaskEvidenceService | null {
    if (this.resolvedTaskEvidence !== undefined) {
      return this.resolvedTaskEvidence;
    }
    if (!this.moduleRef) {
      this.resolvedTaskEvidence = null;
      return null;
    }
    try {
      this.resolvedTaskEvidence =
        this.moduleRef.get(WorkReportTaskEvidenceService, { strict: false }) ??
        null;
    } catch {
      this.resolvedTaskEvidence = null;
    }
    return this.resolvedTaskEvidence;
  }

  async collectForPeriod(params: {
    organizationId: string;
    projectId: string;
    authorUserId?: string | null;
    reportScope?: 'MEMBER' | 'LEADER';
    periodStart: Date;
    periodEnd: Date;
    headers?: CaptureRequestHeaders;
  }): Promise<WorkReportCollectedEvidence> {
    const [taskEvidenceResult, taskNotes, previousReports] = await Promise.all([
      this.fetchTaskEvidence(params),
      this.fetchAuthorTaskNotes(params),
      this.fetchAuthorizedPreviousReports(params),
    ]);
    const { snapshot: rawSnapshot, status: taskEvidenceStatus } =
      taskEvidenceResult;

    const normalizedAuthor = params.authorUserId?.trim().toLowerCase() ?? null;
    const filteredEvents = rawSnapshot.events.filter((evt) => {
      if (
        normalizedAuthor &&
        evt.actorId &&
        evt.actorId.toLowerCase() !== normalizedAuthor
      ) {
        return false;
      }
      return isWithinHalfOpenPeriod(
        evt.occurredAt,
        params.periodStart,
        params.periodEnd,
      );
    });
    const filteredWorklogs = rawSnapshot.worklogs.filter((wl) => {
      if (
        normalizedAuthor &&
        wl.authorId &&
        wl.authorId.toLowerCase() !== normalizedAuthor
      ) {
        return false;
      }
      return isWithinHalfOpenPeriod(
        wl.loggedAt,
        params.periodStart,
        params.periodEnd,
      );
    });
    const recomputedMinutes = filteredWorklogs.reduce(
      (sum, wl) => sum + Math.max(0, wl.minutes),
      0,
    );
    const taskSnapshot: WorkReportTaskEvidenceSnapshot = {
      ...rawSnapshot,
      events: filteredEvents,
      worklogs: filteredWorklogs,
      totalLoggedMinutes: recomputedMinutes,
    };

    const taskKeyById = new Map(taskSnapshot.tasks.map((t) => [t.id, t.key]));
    const enrichedNotes = taskNotes
      .filter((note) =>
        isWithinHalfOpenPeriod(
          note.createdAt,
          params.periodStart,
          params.periodEnd,
        ),
      )
      .map((note) => ({
        ...note,
        ...(note.taskKey
          ? {}
          : taskKeyById.has(note.taskId)
            ? { taskKey: taskKeyById.get(note.taskId) }
            : {}),
      }));

    return {
      taskSnapshot,
      taskNotes: enrichedNotes,
      taskEvidenceStatus,
      previousReports,
    };
  }

  private async fetchTaskEvidence(params: {
    organizationId: string;
    projectId: string;
    authorUserId?: string | null;
    periodStart: Date;
    periodEnd: Date;
    headers?: CaptureRequestHeaders;
  }): Promise<{
    snapshot: WorkReportTaskEvidenceSnapshot;
    status: WorkReportTaskEvidenceStatus;
  }> {
    const emptySnapshot: WorkReportTaskEvidenceSnapshot = {
      organizationId: params.organizationId.toLowerCase(),
      projectId: params.projectId.toLowerCase(),
      authorUserId: params.authorUserId?.toLowerCase() ?? null,
      periodStart: params.periodStart.toISOString(),
      periodEnd: params.periodEnd.toISOString(),
      capturedAt: new Date().toISOString(),
      tasks: [],
      events: [],
      worklogs: [],
      totalLoggedMinutes: 0,
      overdueTasks: [],
      blockedTasks: [],
    };

    // ADR-003/ADR-010 boundary: use exported Task application contract in monolith mode.
    const taskEvidenceService = this.getTaskEvidenceService();
    if (taskEvidenceService) {
      try {
        const snapshot = await taskEvidenceService.collectEvidence({
          organizationId: params.organizationId,
          projectId: params.projectId,
          authorUserId: params.authorUserId ?? null,
          periodStart: params.periodStart,
          periodEnd: params.periodEnd,
        });
        return {
          snapshot,
          status: { available: true, source: 'MONOLITH_CONTRACT' },
        };
      } catch (error) {
        this.logger.warn(
          `Failed to collect task evidence via TaskWorkspace contract: ${error instanceof Error ? error.message : 'unknown'}`,
        );
        return {
          snapshot: emptySnapshot,
          status: {
            available: false,
            source: 'UNAVAILABLE',
            errorCode: 'TASK_EVIDENCE_CONTRACT_FAILED',
            retryable: true,
          },
        };
      }
    }

    // Standalone microservice fallback: call svc_task internal HTTP endpoint with caller credentials.
    const taskServiceUrl = this.config?.get<string>('TASK_SERVICE_URL')?.trim();
    if (!taskServiceUrl) {
      this.logger.warn(
        'Standalone Capture service missing TASK_SERVICE_URL; Task evidence is unavailable.',
      );
      return {
        snapshot: emptySnapshot,
        status: {
          available: false,
          source: 'UNAVAILABLE',
          errorCode: 'TASK_SERVICE_URL_NOT_CONFIGURED',
          retryable: false,
        },
      };
    }
    if (!params.headers) {
      return {
        snapshot: emptySnapshot,
        status: {
          available: false,
          source: 'UNAVAILABLE',
          errorCode: 'TASK_EVIDENCE_AUTH_MISSING',
          retryable: false,
        },
      };
    }

    try {
      const url = new URL(
        `/internal/tasks/projects/${encodeURIComponent(params.projectId)}/work-report-evidence`,
        `${taskServiceUrl.replace(/\/+$/, '')}/`,
      );
      url.searchParams.set('periodStart', params.periodStart.toISOString());
      url.searchParams.set('periodEnd', params.periodEnd.toISOString());
      if (params.authorUserId) {
        url.searchParams.set('authorUserId', params.authorUserId);
      }

      const headers: Record<string, string> = {
        Accept: 'application/json',
        [EXPECTED_ORGANIZATION_ID_HEADER]: params.organizationId,
      };
      if (params.headers.authorization) {
        headers.Authorization = params.headers.authorization;
      }
      if (params.headers.cookie) {
        headers.Cookie = params.headers.cookie;
      }

      const response = await this.fetcher(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const retryable = response.status >= 500 || response.status === 429;
        return {
          snapshot: emptySnapshot,
          status: {
            available: false,
            source: 'UNAVAILABLE',
            errorCode: `TASK_EVIDENCE_HTTP_${response.status}`,
            retryable,
          },
        };
      }
      const data = (await response.json()) as WorkReportTaskEvidenceSnapshot;
      if (!data || !Array.isArray(data.tasks)) {
        return {
          snapshot: emptySnapshot,
          status: {
            available: false,
            source: 'UNAVAILABLE',
            errorCode: 'TASK_EVIDENCE_RESPONSE_INVALID',
            retryable: true,
          },
        };
      }
      return {
        snapshot: data,
        status: { available: true, source: 'TASK_SERVICE_HTTP' },
      };
    } catch (error) {
      this.logger.warn(
        `Standalone task evidence HTTP call failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return {
        snapshot: emptySnapshot,
        status: {
          available: false,
          source: 'UNAVAILABLE',
          errorCode: 'TASK_EVIDENCE_FETCH_FAILED',
          retryable: true,
        },
      };
    }
  }

  private async fetchAuthorTaskNotes(params: {
    organizationId: string;
    projectId: string;
    authorUserId?: string | null;
    periodStart: Date;
    periodEnd: Date;
  }): Promise<WorkReportNoteEvidenceItem[]> {
    const db = this.captureConnection?.db;
    if (
      !db ||
      !OBJECT_ID_REGEX.test(params.organizationId) ||
      !OBJECT_ID_REGEX.test(params.projectId)
    ) {
      return [];
    }

    const filter: Record<string, unknown> = {
      organizationId: new Types.ObjectId(params.organizationId.toLowerCase()),
      projectId: new Types.ObjectId(params.projectId.toLowerCase()),
      status: 'CONFIRMED',
      deletedAt: { $in: [null, undefined] },
      createdAt: {
        $gte: params.periodStart,
        $lt: params.periodEnd,
      },
    };
    if (params.authorUserId && OBJECT_ID_REGEX.test(params.authorUserId)) {
      filter.authorUserId = new Types.ObjectId(
        params.authorUserId.toLowerCase(),
      );
    }

    const rows = await db
      .collection('work_notes')
      .find(filter, {
        projection: {
          _id: 1,
          taskId: 1,
          taskKey: 1,
          title: 1,
          contentMarkdown: 1,
          whatDone: 1,
          howSolved: 1,
          blocker: 1,
          nextStep: 1,
          createdAt: 1,
        },
      })
      .sort({ createdAt: -1 })
      .limit(MAX_TASK_NOTES)
      .toArray();

    return rows.map((row) => {
      const id = String(row._id).toLowerCase();
      const bodySource =
        typeof row.contentMarkdown === 'string' && row.contentMarkdown.trim()
          ? row.contentMarkdown
          : [row.whatDone, row.howSolved]
              .filter(
                (s): s is string =>
                  typeof s === 'string' && s.trim().length > 0,
              )
              .join(' — ');
      return {
        id,
        citationCode: shortNoteCode(id),
        taskId: String(row.taskId).toLowerCase(),
        ...(typeof row.taskKey === 'string' && row.taskKey.trim()
          ? { taskKey: row.taskKey.trim() }
          : {}),
        title: typeof row.title === 'string' ? row.title.trim() : 'Task Note',
        excerpt: trimExcerpt(bodySource),
        ...(typeof row.blocker === 'string' && row.blocker.trim()
          ? { blocker: trimExcerpt(row.blocker) }
          : {}),
        ...(typeof row.nextStep === 'string' && row.nextStep.trim()
          ? { nextStep: trimExcerpt(row.nextStep) }
          : {}),
        createdAt:
          row.createdAt instanceof Date
            ? row.createdAt.toISOString()
            : new Date().toISOString(),
      };
    });
  }

  /**
   * Collects strictly authorized previous periodic reports for continuity context only
   * (never counted as current-period work). Member scope sees only the author's own
   * prior reports; Leader scope sees only the leader's own prior LEADER reports.
   */
  private async fetchAuthorizedPreviousReports(params: {
    organizationId: string;
    projectId: string;
    authorUserId?: string | null;
    reportScope?: 'MEMBER' | 'LEADER';
    periodStart: Date;
  }): Promise<WorkReportPreviousReportItem[]> {
    const db = this.captureConnection?.db;
    if (
      !db ||
      !OBJECT_ID_REGEX.test(params.organizationId) ||
      !OBJECT_ID_REGEX.test(params.projectId) ||
      !params.authorUserId ||
      !OBJECT_ID_REGEX.test(params.authorUserId)
    ) {
      return [];
    }
    try {
      const scope = params.reportScope === 'LEADER' ? 'LEADER' : 'MEMBER';
      const filter: Record<string, unknown> = {
        organizationId: new Types.ObjectId(params.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(params.projectId.toLowerCase()),
        memberUserId: new Types.ObjectId(params.authorUserId.toLowerCase()),
        periodEnd: { $lte: params.periodStart },
        status: { $in: ['APPROVED', 'PENDING_REVIEW', 'DRAFT'] },
        ...(scope === 'LEADER'
          ? { reportScope: 'LEADER' }
          : {
              $or: [
                { reportScope: 'MEMBER' },
                { reportScope: { $exists: false } },
              ],
            }),
      };
      const rows = await db
        .collection('work_reports')
        .find(filter, {
          projection: {
            _id: 1,
            periodStart: 1,
            periodEnd: 1,
            status: 1,
            title: 1,
            contentMarkdown: 1,
            accomplishments: 1,
          },
        })
        .sort({ periodEnd: -1 })
        .limit(2)
        .toArray();
      return rows.map((row) => ({
        reportId: String(row._id).toLowerCase(),
        periodStart:
          row.periodStart instanceof Date
            ? row.periodStart.toISOString()
            : String(row.periodStart ?? ''),
        periodEnd:
          row.periodEnd instanceof Date
            ? row.periodEnd.toISOString()
            : String(row.periodEnd ?? ''),
        status: typeof row.status === 'string' ? row.status : 'DRAFT',
        title:
          typeof row.title === 'string' && row.title.trim()
            ? row.title.trim()
            : 'Previous Work Report',
        excerpt: trimExcerpt(row.contentMarkdown ?? row.accomplishments ?? ''),
      }));
    } catch {
      return [];
    }
  }
}
