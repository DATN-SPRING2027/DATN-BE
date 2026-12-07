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

export function summarizeEvidence(
  evidence: WorkReportCollectedEvidence,
  authorUserId?: string | null,
): WorkReportEvidenceSummary {
  const normalizedAuthor = authorUserId?.trim().toLowerCase() ?? null;
  const touchedTaskIds = new Set<string>();
  for (const evt of evidence.taskSnapshot.events) {
    touchedTaskIds.add(evt.taskId);
  }
  for (const wl of evidence.taskSnapshot.worklogs) {
    touchedTaskIds.add(wl.taskId);
  }
  for (const note of evidence.taskNotes) {
    touchedTaskIds.add(note.taskId);
  }
  for (const task of evidence.taskSnapshot.tasks) {
    if (
      !normalizedAuthor ||
      task.assigneeId === normalizedAuthor ||
      touchedTaskIds.has(task.id)
    ) {
      if (task.assigneeId === normalizedAuthor || !normalizedAuthor) {
        touchedTaskIds.add(task.id);
      }
    }
  }

  const relevantTasks = evidence.taskSnapshot.tasks.filter((t) =>
    touchedTaskIds.has(t.id),
  );
  const completedIds = new Set<string>();
  for (const t of relevantTasks) {
    if (t.status === 'DONE') completedIds.add(t.id);
  }
  for (const evt of evidence.taskSnapshot.events) {
    if (evt.toStatus === 'DONE') completedIds.add(evt.taskId);
  }

  return {
    tasksTouchedCount: relevantTasks.length,
    tasksCompletedCount: completedIds.size,
    tasksInProgressCount: relevantTasks.filter(
      (t) => t.status === 'IN_PROGRESS' || t.status === 'IN_REVIEW',
    ).length,
    tasksBlockedCount: evidence.taskSnapshot.blockedTasks.length,
    tasksOverdueCount: evidence.taskSnapshot.overdueTasks.length,
    eventsCount: evidence.taskSnapshot.events.length,
    worklogsCount: evidence.taskSnapshot.worklogs.length,
    totalLoggedMinutes: evidence.taskSnapshot.totalLoggedMinutes,
    taskNotesCount: evidence.taskNotes.length,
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
    periodStart: Date;
    periodEnd: Date;
    headers?: CaptureRequestHeaders;
  }): Promise<WorkReportCollectedEvidence> {
    const [taskEvidenceResult, taskNotes] = await Promise.all([
      this.fetchTaskEvidence(params),
      this.fetchAuthorTaskNotes(params),
    ]);
    const { snapshot: taskSnapshot, status: taskEvidenceStatus } =
      taskEvidenceResult;

    const taskKeyById = new Map(taskSnapshot.tasks.map((t) => [t.id, t.key]));
    const enrichedNotes = taskNotes.map((note) => ({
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
        $lte: params.periodEnd,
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
}
