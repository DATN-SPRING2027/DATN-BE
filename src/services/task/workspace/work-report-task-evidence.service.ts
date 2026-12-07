import {
  BadRequestException,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { Types } from 'mongoose';
import {
  TASK_WORKSPACE_IAM_BRIDGE,
  type TaskWorkspaceIamBridgePort,
} from './task-workspace-iam.bridge';
import {
  TASK_WORKSPACE_REPOSITORY,
  TaskWorkspaceRepository,
} from './task-workspace.repository';
import {
  WORKSPACE_TASKS_COLLECTION,
  WORKSPACE_TASK_EVENTS_COLLECTION,
  WORKSPACE_TASK_WORKLOGS_COLLECTION,
  type WorkspaceTaskDocument,
  type WorkspaceTaskEventRecord,
  type WorkspaceTaskPriority,
  type WorkspaceTaskStatus,
  type WorkspaceTaskType,
  type WorkspaceTaskWorklogDocument,
} from './task-workspace.types';

const OBJECT_ID_REGEX = /^[0-9a-f]{24}$/i;
const MAX_TASKS_PER_SNAPSHOT = 200;
const MAX_EVENTS_PER_SNAPSHOT = 300;
const MAX_WORKLOGS_PER_SNAPSHOT = 300;
const DESCRIPTION_EXCERPT_LIMIT = 400;

export interface WorkReportTaskEvidenceItem {
  id: string;
  key: string;
  title: string;
  descriptionExcerpt: string | null;
  status: WorkspaceTaskStatus;
  priority: WorkspaceTaskPriority;
  type: WorkspaceTaskType;
  assigneeId: string | null;
  dueDate: string | null;
  completedAt: string | null;
  updatedAt: string;
  isOverdue: boolean;
  isBlocked: boolean;
}

export interface WorkReportTaskEventEvidenceItem {
  id: string;
  taskId: string;
  taskKey: string;
  eventType: string;
  actorId: string;
  fromStatus?: WorkspaceTaskStatus;
  toStatus?: WorkspaceTaskStatus;
  reason?: string;
  changedFields?: string[];
  occurredAt: string;
}

export interface WorkReportTaskWorklogEvidenceItem {
  id: string;
  taskId: string;
  taskKey: string;
  authorId: string;
  minutes: number;
  note: string | null;
  loggedAt: string;
}

export interface WorkReportTaskEvidenceSnapshot {
  organizationId: string;
  projectId: string;
  authorUserId: string | null;
  periodStart: string;
  periodEnd: string;
  capturedAt: string;
  tasks: WorkReportTaskEvidenceItem[];
  events: WorkReportTaskEventEvidenceItem[];
  worklogs: WorkReportTaskWorklogEvidenceItem[];
  totalLoggedMinutes: number;
  overdueTasks: WorkReportTaskEvidenceItem[];
  blockedTasks: WorkReportTaskEvidenceItem[];
}

export interface CollectWorkReportTaskEvidenceInput {
  organizationId: string;
  projectId: string;
  authorUserId?: string | null;
  periodStart: Date;
  periodEnd: Date;
  asOf?: Date;
}

function toIso(value: unknown, fallback: Date): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
  }
  return fallback.toISOString();
}

function excerpt(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  return normalized.length > DESCRIPTION_EXCERPT_LIMIT
    ? `${normalized.slice(0, DESCRIPTION_EXCERPT_LIMIT - 1)}…`
    : normalized;
}

@Injectable()
export class WorkReportTaskEvidenceService {
  constructor(
    @Inject(TASK_WORKSPACE_REPOSITORY)
    private readonly repository: TaskWorkspaceRepository,
    @Optional()
    @Inject(TASK_WORKSPACE_IAM_BRIDGE)
    private readonly iamBridge?: TaskWorkspaceIamBridgePort,
  ) {}

  async collectForAuthorizedRequest(params: {
    authorizationHeader?: string;
    cookieHeader?: string;
    headerOrgId?: string;
    projectId: string;
    query: Record<string, unknown>;
  }): Promise<WorkReportTaskEvidenceSnapshot> {
    if (!this.iamBridge) {
      throw new BadRequestException({
        code: 'TASK_EVIDENCE_UNAVAILABLE',
        message: 'Task authorization bridge is unavailable.',
      });
    }
    const ctx = await this.iamBridge.resolveProjectContext(
      params.authorizationHeader,
      params.cookieHeader,
      params.projectId,
      params.headerOrgId,
    );

    const periodStartRaw =
      typeof params.query.periodStart === 'string'
        ? params.query.periodStart
        : '';
    const periodEndRaw =
      typeof params.query.periodEnd === 'string' ? params.query.periodEnd : '';
    const periodStart = new Date(periodStartRaw);
    const periodEnd = new Date(periodEndRaw);
    if (
      !Number.isFinite(periodStart.getTime()) ||
      !Number.isFinite(periodEnd.getTime()) ||
      periodEnd < periodStart
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message:
          'periodStart and periodEnd must be valid ISO-8601 timestamps with periodEnd >= periodStart.',
      });
    }

    let authorUserId: string | null = null;
    if (
      typeof params.query.authorUserId === 'string' &&
      params.query.authorUserId.trim().length > 0
    ) {
      const candidate = params.query.authorUserId.trim().toLowerCase();
      if (!OBJECT_ID_REGEX.test(candidate)) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: 'authorUserId must be a valid 24-hex ObjectId.',
        });
      }
      // Members may only query their own author-filtered evidence snapshot.
      if (
        ctx.actorRole === 'MEMBER' &&
        candidate !== ctx.actorId.toLowerCase()
      ) {
        authorUserId = ctx.actorId.toLowerCase();
      } else {
        authorUserId = candidate;
      }
    } else if (ctx.actorRole === 'MEMBER') {
      authorUserId = ctx.actorId.toLowerCase();
    }

    return this.collectEvidence({
      organizationId: ctx.organizationId,
      projectId: ctx.projectId,
      authorUserId,
      periodStart,
      periodEnd,
    });
  }

  async collectEvidence(
    input: CollectWorkReportTaskEvidenceInput,
  ): Promise<WorkReportTaskEvidenceSnapshot> {
    const normalizedOrgId = input.organizationId.trim().toLowerCase();
    const normalizedProjectId = input.projectId.trim().toLowerCase();
    const normalizedAuthorId =
      typeof input.authorUserId === 'string' &&
      OBJECT_ID_REGEX.test(input.authorUserId.trim())
        ? input.authorUserId.trim().toLowerCase()
        : null;

    const now = input.asOf ?? new Date();
    const referenceCutoff =
      input.periodEnd.getTime() > now.getTime() ? now : input.periodEnd;

    if (
      !OBJECT_ID_REGEX.test(normalizedOrgId) ||
      !OBJECT_ID_REGEX.test(normalizedProjectId)
    ) {
      return {
        organizationId: normalizedOrgId,
        projectId: normalizedProjectId,
        authorUserId: normalizedAuthorId,
        periodStart: input.periodStart.toISOString(),
        periodEnd: input.periodEnd.toISOString(),
        capturedAt: now.toISOString(),
        tasks: [],
        events: [],
        worklogs: [],
        totalLoggedMinutes: 0,
        overdueTasks: [],
        blockedTasks: [],
      };
    }

    const db = this.repository.db;
    const orgObjId = new Types.ObjectId(normalizedOrgId);
    const projectObjId = new Types.ObjectId(normalizedProjectId);
    const authorObjId = normalizedAuthorId
      ? new Types.ObjectId(normalizedAuthorId)
      : null;

    const taskFilter: Record<string, unknown> = {
      organizationId: orgObjId,
      projectId: projectObjId,
      isDeleted: { $ne: true },
      deletedAt: { $in: [null, undefined] },
    };

    const eventDateFilter = {
      $or: [
        {
          occurredAt: {
            $gte: input.periodStart,
            $lte: input.periodEnd,
          },
        },
        {
          occurredAt: { $exists: false },
          timestamp: {
            $gte: input.periodStart,
            $lte: input.periodEnd,
          },
        },
      ],
    };

    const eventFilter: Record<string, unknown> = {
      projectId: projectObjId,
      $and: [
        eventDateFilter,
        {
          $or: [
            { organizationId: orgObjId },
            { organizationId: { $exists: false } },
          ],
        },
      ],
      ...(authorObjId ? { actorId: authorObjId } : {}),
    };

    const worklogFilter: Record<string, unknown> = {
      organizationId: orgObjId,
      projectId: projectObjId,
      loggedAt: {
        $gte: input.periodStart,
        $lte: input.periodEnd,
      },
      ...(authorObjId ? { authorId: authorObjId } : {}),
    };

    const taskProjection = {
      _id: 1,
      organizationId: 1,
      projectId: 1,
      key: 1,
      title: 1,
      description: 1,
      status: 1,
      priority: 1,
      type: 1,
      assigneeId: 1,
      dueDate: 1,
      completedAt: 1,
      updatedAt: 1,
      isDeleted: 1,
      deletedAt: 1,
    };

    const [rawTasks, rawEvents, rawWorklogs] = await Promise.all([
      db
        .collection<WorkspaceTaskDocument>(WORKSPACE_TASKS_COLLECTION)
        .find(taskFilter, {
          projection: taskProjection,
        })
        .sort({ updatedAt: -1, _id: -1 })
        .limit(MAX_TASKS_PER_SNAPSHOT)
        .toArray(),
      db
        .collection<WorkspaceTaskEventRecord>(WORKSPACE_TASK_EVENTS_COLLECTION)
        .find(eventFilter)
        .sort({ _id: -1 })
        .limit(MAX_EVENTS_PER_SNAPSHOT)
        .toArray(),
      db
        .collection<WorkspaceTaskWorklogDocument>(
          WORKSPACE_TASK_WORKLOGS_COLLECTION,
        )
        .find(worklogFilter)
        .sort({ loggedAt: -1, _id: -1 })
        .limit(MAX_WORKLOGS_PER_SNAPSHOT)
        .toArray(),
    ]);

    const taskKeyById = new Map<string, string>();
    const tasks: WorkReportTaskEvidenceItem[] = [];

    const appendTaskRow = (row: WorkspaceTaskDocument) => {
      if (
        row.isDeleted ||
        row.deletedAt ||
        row.organizationId?.toHexString().toLowerCase() !== normalizedOrgId ||
        row.projectId?.toHexString().toLowerCase() !== normalizedProjectId
      ) {
        return;
      }
      const id = row._id.toHexString().toLowerCase();
      if (taskKeyById.has(id)) return;
      const key =
        typeof row.key === 'string' && row.key.trim().length > 0
          ? row.key.trim()
          : `TASK-${id.slice(-4).toUpperCase()}`;
      taskKeyById.set(id, key);

      const isTerminal = row.status === 'DONE' || row.status === 'CANCELLED';
      const dueMs =
        row.dueDate instanceof Date && Number.isFinite(row.dueDate.getTime())
          ? row.dueDate.getTime()
          : null;
      const isOverdue =
        !isTerminal &&
        dueMs !== null &&
        dueMs < Math.max(referenceCutoff.getTime(), input.periodEnd.getTime());
      const isBlocked = row.status === 'BLOCKED';

      tasks.push({
        id,
        key,
        title: row.title,
        descriptionExcerpt: excerpt(row.description),
        status: row.status,
        priority: row.priority ?? 'MEDIUM',
        type: row.type ?? 'TASK',
        assigneeId: row.assigneeId
          ? row.assigneeId.toHexString().toLowerCase()
          : null,
        dueDate:
          row.dueDate instanceof Date && Number.isFinite(row.dueDate.getTime())
            ? row.dueDate.toISOString()
            : null,
        completedAt:
          row.completedAt instanceof Date &&
          Number.isFinite(row.completedAt.getTime())
            ? row.completedAt.toISOString()
            : null,
        updatedAt: toIso(row.updatedAt, now),
        isOverdue,
        isBlocked,
      });
    };

    for (const row of rawTasks) {
      appendTaskRow(row);
    }

    // Resolve tasks referenced by period events/worklogs that fell outside the top-200 recently-updated tasks.
    const missingTaskIdMap = new Map<string, Types.ObjectId>();
    for (const evt of rawEvents) {
      const taskId = evt.taskId?.toHexString().toLowerCase();
      if (
        taskId &&
        !taskKeyById.has(taskId) &&
        !missingTaskIdMap.has(taskId) &&
        (!evt.organizationId ||
          evt.organizationId.toHexString().toLowerCase() === normalizedOrgId)
      ) {
        missingTaskIdMap.set(taskId, evt.taskId);
      }
    }
    for (const wl of rawWorklogs) {
      const taskId = wl.taskId?.toHexString().toLowerCase();
      if (
        taskId &&
        !taskKeyById.has(taskId) &&
        !missingTaskIdMap.has(taskId) &&
        wl.organizationId?.toHexString().toLowerCase() === normalizedOrgId
      ) {
        missingTaskIdMap.set(taskId, wl.taskId);
      }
    }
    if (missingTaskIdMap.size > 0) {
      const referencedCursor = db
        .collection<WorkspaceTaskDocument>(WORKSPACE_TASKS_COLLECTION)
        .find(
          {
            ...taskFilter,
            _id: { $in: Array.from(missingTaskIdMap.values()) },
          },
          { projection: taskProjection },
        );
      const referencedRows =
        typeof referencedCursor.toArray === 'function'
          ? await referencedCursor.toArray()
          : await referencedCursor
              .sort({ updatedAt: -1, _id: -1 })
              .limit(missingTaskIdMap.size)
              .toArray();
      for (const row of referencedRows) {
        appendTaskRow(row);
      }
    }

    const events: WorkReportTaskEventEvidenceItem[] = [];
    for (const evt of rawEvents) {
      const taskId = evt.taskId?.toHexString().toLowerCase();
      if (!taskId || !taskKeyById.has(taskId)) continue;
      if (
        evt.organizationId &&
        evt.organizationId.toHexString().toLowerCase() !== normalizedOrgId
      ) {
        continue;
      }
      const eventType = evt.eventType ?? evt.eventName ?? 'TASK_UPDATED';
      events.push({
        id: evt._id.toHexString().toLowerCase(),
        taskId,
        taskKey: taskKeyById.get(taskId)!,
        eventType,
        actorId: evt.actorId.toHexString().toLowerCase(),
        ...(evt.delta?.fromStatus ? { fromStatus: evt.delta.fromStatus } : {}),
        ...(evt.delta?.toStatus ? { toStatus: evt.delta.toStatus } : {}),
        ...(typeof evt.delta?.reason === 'string' && evt.delta.reason.trim()
          ? { reason: evt.delta.reason.trim() }
          : {}),
        ...(Array.isArray(evt.delta?.changedFields)
          ? { changedFields: evt.delta.changedFields }
          : Array.isArray(evt.changedFields)
            ? { changedFields: evt.changedFields }
            : {}),
        occurredAt: toIso(evt.occurredAt ?? evt.timestamp, now),
      });
    }

    const worklogs: WorkReportTaskWorklogEvidenceItem[] = [];
    let totalLoggedMinutes = 0;
    for (const wl of rawWorklogs) {
      const taskId = wl.taskId?.toHexString().toLowerCase();
      if (!taskId || !taskKeyById.has(taskId)) continue;
      if (wl.organizationId?.toHexString().toLowerCase() !== normalizedOrgId) {
        continue;
      }
      const minutes =
        typeof wl.minutes === 'number' && Number.isFinite(wl.minutes)
          ? Math.max(0, Math.round(wl.minutes))
          : 0;
      totalLoggedMinutes += minutes;
      worklogs.push({
        id: wl._id.toHexString().toLowerCase(),
        taskId,
        taskKey: taskKeyById.get(taskId)!,
        authorId: wl.authorId.toHexString().toLowerCase(),
        minutes,
        note: excerpt(wl.note),
        loggedAt: toIso(wl.loggedAt ?? wl.createdAt, now),
      });
    }

    const scopedTasksForAlerts = normalizedAuthorId
      ? tasks.filter((t) => t.assigneeId === normalizedAuthorId)
      : tasks;

    return {
      organizationId: normalizedOrgId,
      projectId: normalizedProjectId,
      authorUserId: normalizedAuthorId,
      periodStart: input.periodStart.toISOString(),
      periodEnd: input.periodEnd.toISOString(),
      capturedAt: now.toISOString(),
      tasks,
      events,
      worklogs,
      totalLoggedMinutes,
      overdueTasks: scopedTasksForAlerts.filter((t) => t.isOverdue),
      blockedTasks: scopedTasksForAlerts.filter((t) => t.isBlocked),
    };
  }
}
