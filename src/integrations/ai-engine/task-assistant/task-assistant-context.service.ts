import {
  forwardRef,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AiContextResolver,
  type AiContinuumSourceRef,
  type AiOperationalRef,
  type AiResolvedContext,
} from '../shared-ai';
import type { AiChatRequestHeaders } from '../ai-chat.types';
import { AuthenticationApplicationService } from '../../../services/iam/application/authentication/authentication.application.service';
import { ProjectAccessService } from '../../../services/iam/application/projects/project-access.service';
import { TaskWorkspaceService } from '../../../services/task/workspace/task-workspace.service';
import type {
  WorkspaceTaskPriority,
  WorkspaceTaskStatus,
  WorkspaceTaskType,
} from '../../../services/task/workspace/task-workspace.types';
import { WorkNotesService } from '../../../services/capture/application/work-notes.service';
import type { CaptureRequestHeaders } from '../../../services/capture/application/work-notes.types';
import { HandoverWorkflowService } from '../../../services/handover/application/handover-workflow.service';
import type {
  HandoverRequestHeaders,
  HandoverSummaryDto,
} from '../../../services/handover/application/handover.types';
import {
  buildTaskOperationalRefs,
  computeTaskContextRevision,
} from './task-assistant.policy';
import type {
  TaskAssistantActivityItem,
  TaskAssistantBlockerItem,
  TaskAssistantHandoverRelation,
  TaskAssistantOperationalSnapshot,
  TaskAssistantParentSummary,
  TaskAssistantSubtaskSummary,
} from './task-assistant.types';

const MAX_DESCRIPTION_CHARS = 1200;
const MAX_SUBTASKS = 10;
const MAX_ACTIVITY_ITEMS = 5;
const MAX_HANDOVERS = 5;
const MAX_LINKED_SOURCES = 10;

export type ResolvedTaskAssistantBundle = Readonly<{
  context: AiResolvedContext;
  task: TaskAssistantOperationalSnapshot;
  handoverRelations: readonly TaskAssistantHandoverRelation[];
  linkedSources: readonly AiContinuumSourceRef[];
  unreviewedNotesCount: number;
  operationalRefs: readonly AiOperationalRef[];
}>;

interface SerializedTaskBody {
  id?: unknown;
  projectId?: unknown;
  key?: unknown;
  title?: unknown;
  description?: unknown;
  type?: unknown;
  status?: unknown;
  priority?: unknown;
  assigneeId?: unknown;
  createdBy?: unknown;
  parentId?: unknown;
  labels?: unknown;
  steps?: unknown;
  subtaskCounts?: unknown;
  dueDate?: unknown;
  startDate?: unknown;
  completedAt?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  version?: unknown;
}

interface SerializedHistoryEntry {
  id?: unknown;
  type?: unknown;
  actor?: { id?: unknown; fullName?: unknown };
  occurredAt?: unknown;
  fromStatus?: unknown;
  toStatus?: unknown;
  reason?: unknown;
  changedFields?: unknown;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function truncateText(value: string | null, maxLen: number): string | null {
  if (!value) return null;
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen - 1).trimEnd()}…`;
}

function asTaskStatus(value: unknown): WorkspaceTaskStatus {
  const s = typeof value === 'string' ? value.toUpperCase() : '';
  if (
    s === 'TODO' ||
    s === 'IN_PROGRESS' ||
    s === 'IN_REVIEW' ||
    s === 'BLOCKED' ||
    s === 'DONE' ||
    s === 'CANCELLED'
  ) {
    return s;
  }
  return 'TODO';
}

function asTaskPriority(value: unknown): WorkspaceTaskPriority {
  const p = typeof value === 'string' ? value.toUpperCase() : '';
  if (p === 'LOW' || p === 'MEDIUM' || p === 'HIGH') {
    return p;
  }
  return 'MEDIUM';
}

function asTaskType(value: unknown): WorkspaceTaskType {
  const t = typeof value === 'string' ? value.toUpperCase() : '';
  if (t === 'TASK' || t === 'BUG' || t === 'STORY') {
    return t;
  }
  return 'TASK';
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

/**
 * Resolves authoritative, viewer-authorized Task operational context, linked eligible
 * sources, and authorized Handover relations for G12 Task Assistant (§12.2, T-G12-01..03).
 */
@Injectable()
export class TaskAssistantContextService {
  constructor(
    private readonly contextResolver: AiContextResolver,
    private readonly taskWorkspace: TaskWorkspaceService,
    private readonly auth: AuthenticationApplicationService,
    private readonly projectAccess: ProjectAccessService,
    private readonly workNotes: WorkNotesService,
    @Optional()
    @Inject(forwardRef(() => HandoverWorkflowService))
    private readonly handoverWorkflow?: HandoverWorkflowService,
  ) {}

  async resolveAuthorizedTaskContext(
    headers: AiChatRequestHeaders,
    baseContext: AiResolvedContext,
    taskId: string,
  ): Promise<ResolvedTaskAssistantBundle> {
    const projectId = baseContext.projectId;
    const taskRes = await this.taskWorkspace.getProjectTask({
      authorizationHeader: headers.authorization,
      cookieHeader: headers.cookie,
      headerOrgId: headers.organizationId,
      projectId,
      taskId,
    });
    const rawTask = (taskRes.body ?? {}) as SerializedTaskBody;
    const resolvedTaskId = asString(rawTask.id);
    const resolvedProjectId = asString(rawTask.projectId)?.toLowerCase();
    if (!resolvedTaskId || resolvedProjectId !== projectId) {
      throw new NotFoundException({
        code: 'TASK_NOT_FOUND',
        message: 'Task not found.',
      });
    }

    const parentId = asString(rawTask.parentId);
    const assigneeId = asString(rawTask.assigneeId);
    const createdById = asString(rawTask.createdBy) ?? '';
    const captureHeaders = toCaptureHeaders(headers);

    const [
      historyEntries,
      parentTask,
      subtasks,
      memberNames,
      linkedSources,
      unreviewedNotesCount,
      handoverRelations,
    ] = await Promise.all([
      this.loadOperationalHistory(headers, projectId, resolvedTaskId),
      parentId
        ? this.loadParentTask(headers, projectId, parentId)
        : Promise.resolve(null),
      parentId === null
        ? this.loadSubtasks(headers, projectId, resolvedTaskId)
        : Promise.resolve([]),
      this.loadProjectMemberDisplayNames(headers, projectId, [
        assigneeId,
        createdById,
      ]),
      this.loadExplicitLinkedApprovedSources(
        captureHeaders,
        projectId,
        resolvedTaskId,
      ),
      this.loadUnreviewedNotesCount(captureHeaders, projectId, resolvedTaskId),
      this.loadAuthorizedHandoverRelations(headers, projectId, resolvedTaskId),
    ]);

    const historyActorMap = new Map<string, string>();
    for (const entry of historyEntries) {
      const actorId = asString(entry.actor?.id);
      const fullName = asString(entry.actor?.fullName);
      if (actorId && fullName) {
        historyActorMap.set(actorId, fullName);
      }
    }

    const status = asTaskStatus(rawTask.status);
    const updatedAt = asString(rawTask.updatedAt) ?? baseContext.resolvedAt;
    const blockers = this.deriveBlockers(
      status,
      updatedAt,
      historyEntries,
      subtasks,
    );
    const recentActivity = this.deriveOperationalActivity(historyEntries);

    const rawSteps = Array.isArray(rawTask.steps) ? rawTask.steps : [];
    const doneSteps = rawSteps.filter(
      (s) =>
        s && typeof s === 'object' && (s as { done?: unknown }).done === true,
    ).length;

    const rawSubtaskCounts =
      rawTask.subtaskCounts && typeof rawTask.subtaskCounts === 'object'
        ? (rawTask.subtaskCounts as { total?: unknown; done?: unknown })
        : {};
    const subtaskTotal = Math.max(
      asNumber(rawSubtaskCounts.total, 0),
      subtasks.length,
    );
    const subtaskDone = Math.max(
      asNumber(rawSubtaskCounts.done, 0),
      subtasks.filter((s) => s.status === 'DONE').length,
    );

    const labels = Array.isArray(rawTask.labels)
      ? rawTask.labels
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
          .slice(0, 12)
      : [];

    const task: TaskAssistantOperationalSnapshot = {
      id: resolvedTaskId,
      key: asString(rawTask.key) ?? resolvedTaskId,
      title: asString(rawTask.title) ?? 'Untitled task',
      description: truncateText(
        asString(rawTask.description),
        MAX_DESCRIPTION_CHARS,
      ),
      type: asTaskType(rawTask.type),
      status,
      priority: asTaskPriority(rawTask.priority),
      assigneeId,
      assigneeName: assigneeId
        ? (memberNames.get(assigneeId) ??
          historyActorMap.get(assigneeId) ??
          null)
        : null,
      createdById,
      createdByName: createdById
        ? (memberNames.get(createdById) ??
          historyActorMap.get(createdById) ??
          null)
        : null,
      dueDate: asString(rawTask.dueDate),
      startDate: asString(rawTask.startDate),
      completedAt: asString(rawTask.completedAt),
      labels,
      stepsSummary: {
        total: rawSteps.length,
        done: doneSteps,
      },
      subtaskCounts: {
        total: subtaskTotal,
        done: subtaskDone,
      },
      parentTask,
      subtasks,
      blockers,
      recentActivity,
      version: Math.max(1, asNumber(rawTask.version, 1)),
      updatedAt,
    };

    const contextRevision = computeTaskContextRevision({
      task,
      handoverRelations,
      linkedSources,
    });
    const context = this.contextResolver.withObjectContext(baseContext, {
      contextRevision,
      preferTaskId: task.id,
      explicitSources: linkedSources,
    });
    const operationalRefs = buildTaskOperationalRefs({
      task,
      handoverRelations,
      observedAt: baseContext.resolvedAt,
    });

    return {
      context,
      task,
      handoverRelations,
      linkedSources,
      unreviewedNotesCount,
      operationalRefs,
    };
  }

  private async loadOperationalHistory(
    headers: AiChatRequestHeaders,
    projectId: string,
    taskId: string,
  ): Promise<readonly SerializedHistoryEntry[]> {
    try {
      const res = await this.taskWorkspace.listTaskHistory({
        authorizationHeader: headers.authorization,
        cookieHeader: headers.cookie,
        headerOrgId: headers.organizationId,
        projectId,
        taskId,
        query: { page: 1, limit: 10 },
      });
      const body = res.body as { data?: unknown } | undefined;
      return Array.isArray(body?.data)
        ? (body.data as SerializedHistoryEntry[])
        : [];
    } catch {
      return [];
    }
  }

  private async loadParentTask(
    headers: AiChatRequestHeaders,
    projectId: string,
    parentId: string,
  ): Promise<TaskAssistantParentSummary | null> {
    try {
      const res = await this.taskWorkspace.getProjectTask({
        authorizationHeader: headers.authorization,
        cookieHeader: headers.cookie,
        headerOrgId: headers.organizationId,
        projectId,
        taskId: parentId,
      });
      const body = (res.body ?? {}) as SerializedTaskBody;
      const id = asString(body.id);
      const parentProjectId = asString(body.projectId)?.toLowerCase();
      if (!id || parentProjectId !== projectId) return null;
      return {
        id,
        key: asString(body.key) ?? id,
        title: asString(body.title) ?? 'Parent task',
        status: asTaskStatus(body.status),
      };
    } catch {
      return null;
    }
  }

  private async loadSubtasks(
    headers: AiChatRequestHeaders,
    projectId: string,
    taskId: string,
  ): Promise<readonly TaskAssistantSubtaskSummary[]> {
    try {
      const res = await this.taskWorkspace.listProjectTasks({
        authorizationHeader: headers.authorization,
        cookieHeader: headers.cookie,
        headerOrgId: headers.organizationId,
        projectId,
        query: { parentId: taskId, limit: MAX_SUBTASKS },
      });
      const body = res.body as { items?: unknown; data?: unknown } | undefined;
      const rows = Array.isArray(body?.items)
        ? body.items
        : Array.isArray(body?.data)
          ? body.data
          : [];
      if (rows.length === 0) return [];
      const items: TaskAssistantSubtaskSummary[] = [];
      for (const raw of rows as SerializedTaskBody[]) {
        const id = asString(raw.id);
        const subProjectId = asString(raw.projectId)?.toLowerCase();
        if (!id || subProjectId !== projectId) continue;
        items.push({
          id,
          key: asString(raw.key) ?? id,
          title: asString(raw.title) ?? 'Subtask',
          status: asTaskStatus(raw.status),
          priority: asTaskPriority(raw.priority),
          assigneeId: asString(raw.assigneeId),
        });
      }
      return items.slice(0, MAX_SUBTASKS);
    } catch {
      return [];
    }
  }

  private async loadProjectMemberDisplayNames(
    headers: AiChatRequestHeaders,
    projectId: string,
    targetUserIds: readonly (string | null)[],
  ): Promise<ReadonlyMap<string, string>> {
    const needed = new Set(
      targetUserIds.filter((id): id is string => Boolean(id)),
    );
    if (needed.size === 0) return new Map();
    try {
      const identity = await this.auth.getCurrentIdentity(
        headers.authorization,
        headers.cookie,
      );
      const page = await this.projectAccess.listMembers(identity, projectId, {
        page: 1,
        pageSize: 100,
      });
      const map = new Map<string, string>();
      for (const member of page.data ?? []) {
        if (!needed.has(member.userId)) continue;
        const fullName = asString(member.user?.fullName);
        if (fullName) {
          map.set(member.userId, fullName);
        }
      }
      return map;
    } catch {
      return new Map();
    }
  }

  /**
   * Resolves ONLY APPROVED eligible WORK_REPORTs and referenced APPROVED PROJECT_DOCUMENTs
   * explicitly linked to this task under the caller's live Capture ACL.
   * Never includes unapproved drafts or Tier-4 WORK_NOTE/TASK_NOTE records (DEC-W4-D04).
   */
  private async loadExplicitLinkedApprovedSources(
    headers: CaptureRequestHeaders,
    projectId: string,
    taskId: string,
  ): Promise<readonly AiContinuumSourceRef[]> {
    try {
      const reportsPage = await this.workNotes.listWorkReports(
        headers,
        projectId,
        1,
        MAX_LINKED_SOURCES,
        'APPROVED',
        'MEMBER',
        { taskId },
      );
      const sources: AiContinuumSourceRef[] = [];
      const referencedDocIds = new Set<string>();

      for (const report of reportsPage.data ?? []) {
        if (report.status !== 'APPROVED') continue;
        const version =
          typeof report.currentVersionNumber === 'number' &&
          Number.isFinite(report.currentVersionNumber)
            ? report.currentVersionNumber
            : 1;
        sources.push({
          kind: 'WORK_REPORT',
          id: report.id,
          version,
          title: asString(report.title) ?? `Work Report (${report.memberName})`,
          taskId,
          status: report.status,
        });
        if (Array.isArray(report.documentIds)) {
          for (const docId of report.documentIds) {
            if (typeof docId === 'string' && docId.trim().length > 0) {
              referencedDocIds.add(docId.trim());
            }
          }
        }
      }

      if (referencedDocIds.size > 0 && sources.length < MAX_LINKED_SOURCES) {
        const docsPage = await this.workNotes.listDocuments(
          headers,
          projectId,
          1,
          50,
          'APPROVED',
        );
        for (const doc of docsPage.data ?? []) {
          if (!referencedDocIds.has(doc.id)) continue;
          if (doc.status === 'ARCHIVED') continue;
          const approvedVersion =
            typeof doc.approvedVersion === 'number'
              ? doc.approvedVersion
              : doc.status === 'APPROVED'
                ? doc.version
                : null;
          if (approvedVersion === null) continue;
          sources.push({
            kind: 'PROJECT_DOCUMENT',
            id: doc.id,
            version: approvedVersion,
            title: asString(doc.title),
            taskId,
            status: 'APPROVED',
          });
          if (sources.length >= MAX_LINKED_SOURCES) break;
        }
      }

      return sources.slice(0, MAX_LINKED_SOURCES);
    } catch {
      return [];
    }
  }

  /**
   * Counts confirmed Task Notes visible to this viewer on this Task (pageSize=1, count only).
   * Strictly ignores note titles and bodies so unreviewed note canaries can never leak (T-G12-03).
   */
  private async loadUnreviewedNotesCount(
    headers: CaptureRequestHeaders,
    projectId: string,
    taskId: string,
  ): Promise<number> {
    try {
      const page = await this.workNotes.listTaskNotes(
        headers,
        projectId,
        taskId,
        1,
        1,
      );
      const total = page.pagination?.totalItems;
      return typeof total === 'number' && Number.isFinite(total) && total > 0
        ? total
        : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Loads only Handovers linked to this Task that the authenticated viewer is authorized
   * to read (`HandoverWorkflowService.listHandovers` enforces viewer-scoped participant/leader filter).
   */
  private async loadAuthorizedHandoverRelations(
    headers: AiChatRequestHeaders,
    projectId: string,
    taskId: string,
  ): Promise<readonly TaskAssistantHandoverRelation[]> {
    if (!this.handoverWorkflow) return [];
    try {
      const res = await this.handoverWorkflow.listHandovers(
        projectId,
        { taskId, limit: MAX_HANDOVERS },
        toHandoverHeaders(headers),
      );
      const rows: readonly HandoverSummaryDto[] = Array.isArray(res.body?.data)
        ? res.body.data
        : [];
      return rows
        .filter((h) => h.projectId.toLowerCase() === projectId)
        .slice(0, MAX_HANDOVERS)
        .map((h) => ({
          id: h.id,
          title: h.title,
          status: h.status,
          assignmentVersion: h.assignmentVersion,
          publishedRevisionId: h.publishedRevisionId ?? null,
          targetCompletionDate: h.targetCompletionDate,
          overdue: Boolean(h.overdue),
        }));
    } catch {
      return [];
    }
  }

  private deriveBlockers(
    status: WorkspaceTaskStatus,
    updatedAt: string,
    historyEntries: readonly SerializedHistoryEntry[],
    subtasks: readonly TaskAssistantSubtaskSummary[],
  ): readonly TaskAssistantBlockerItem[] {
    const blockers: TaskAssistantBlockerItem[] = [];
    if (status === 'BLOCKED') {
      const latestBlockedTransition = historyEntries.find(
        (entry) =>
          entry.type === 'TASK_STATUS_TRANSITIONED' &&
          asTaskStatus(entry.toStatus) === 'BLOCKED',
      );
      const reason = asString(latestBlockedTransition?.reason);
      blockers.push({
        source: reason ? 'TRANSITION_REASON' : 'STATUS_BLOCKED',
        summary: reason
          ? `Task status is BLOCKED: ${reason}`
          : 'Task is currently marked BLOCKED (no blocker reason recorded).',
        observedAt: asString(latestBlockedTransition?.occurredAt) ?? updatedAt,
      });
    }

    for (const sub of subtasks) {
      if (sub.status === 'BLOCKED') {
        blockers.push({
          source: 'BLOCKED_SUBTASK',
          summary: `Subtask ${sub.key} (${sub.title}) is BLOCKED.`,
          observedAt: updatedAt,
        });
      }
    }

    return blockers;
  }

  private deriveOperationalActivity(
    historyEntries: readonly SerializedHistoryEntry[],
  ): readonly TaskAssistantActivityItem[] {
    const items: TaskAssistantActivityItem[] = [];
    for (const entry of historyEntries) {
      const type = asString(entry.type);
      if (
        type !== 'TASK_CREATED' &&
        type !== 'TASK_STATUS_TRANSITIONED' &&
        type !== 'TASK_UPDATED'
      ) {
        // Explicitly skip comment/worklog entries (G12-R03: never pass comment bodies).
        continue;
      }
      const id = asString(entry.id);
      const occurredAt = asString(entry.occurredAt);
      if (!id || !occurredAt) continue;
      const actorName = asString(entry.actor?.fullName) ?? 'Team member';
      let summary: string;
      if (type === 'TASK_CREATED') {
        summary = 'Task created';
      } else if (type === 'TASK_STATUS_TRANSITIONED') {
        const from = asTaskStatus(entry.fromStatus);
        const to = asTaskStatus(entry.toStatus);
        const reason = asString(entry.reason);
        summary = reason
          ? `Status changed ${from} → ${to} (${reason})`
          : `Status changed ${from} → ${to}`;
      } else {
        const fields = Array.isArray(entry.changedFields)
          ? entry.changedFields
              .filter((f): f is string => typeof f === 'string')
              .slice(0, 5)
          : [];
        summary =
          fields.length > 0
            ? `Updated fields: ${fields.join(', ')}`
            : 'Task updated';
      }
      items.push({ id, type, actorName, occurredAt, summary });
      if (items.length >= MAX_ACTIVITY_ITEMS) break;
    }
    return items;
  }
}
