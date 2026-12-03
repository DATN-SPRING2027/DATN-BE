import { createHash } from 'crypto';
import { MCP_TOOLS_CATALOG } from '../../../mcp/mcp-tools.catalog';
import type { McpToolDefinition } from '../../../mcp/mcp.types';

export type OperationalWritePolicy = 'read' | 'safe_write' | 'confirm';

/**
 * Hard denylist preventing recursive AI calls (SAG -> DATN-BE -> SAG), large
 * binary uploads exceeding sandbox memory/output limits, and org-wide write tools
 * that are always rejected under project-scoped Operational IPC capabilities.
 */
export const OPERATIONAL_TOOL_DENYLIST: ReadonlySet<string> = new Set([
  'continuum_search_knowledge',
  'continuum_ask_knowledge',
  'continuum_chat',
  'continuum_upload_document_file',
  'continuum_create_project',
]);

/**
 * Tools accessing personal inbox, cross-project listings, or role/participant-restricted
 * records (leader work reports, handovers, org-wide member candidates, actor context)
 * that ordinary project listeners in a shared meeting room may not be permitted to see.
 * These MUST NOT execute when a Run Capability is minted in shared `ROOM` voice mode;
 * route them strictly to `PRIVATE` mode instead.
 */
export const ROOM_VOICE_PERSONAL_TOOL_DENYLIST: ReadonlySet<string> = new Set([
  'continuum_notifications',
  'continuum_list_work_reports',
  'continuum_list_handovers',
  'continuum_get_handover',
  'continuum_preview_departing_handover',
  'continuum_manage_project_members',
  'continuum_get_context',
  'continuum_list_projects',
]);

/**
 * Narrow allowlist of low-blast-radius non-destructive single-record writes.
 */
export const SAFE_WRITE_ALLOWLIST: ReadonlySet<string> = new Set([
  'continuum_create_task',
  'continuum_add_task_comment',
  'continuum_create_work_note',
  'continuum_save_work_report_draft',
]);

export const OPERATIONAL_OUTPUT_HINTS: Readonly<Record<string, string>> = {
  continuum_get_context:
    '{actor: {id, email, name, organizationId, roles}, mcpGrant, server}',
  continuum_list_projects:
    '{data: [{id, name, code, status, visibility, activeMemberCount, effectiveLeaderCount}], pagination: {page, pageSize, totalItems, totalPages}}',
  continuum_get_project:
    '{id, name, code, description, status, visibility, activeMemberCount, leaders: [{userId, fullName, email}], memberPreviews}',
  continuum_list_project_members:
    '{projectId, leaders: [{userId, fullName, email, role, status}], members: [{id, userId, status, joinedAt, user: {id, fullName, email}}], pagination: {page, pageSize, totalItems, totalPages}}',
  continuum_manage_project_members:
    'LIST_CANDIDATES|LIST_LEADER_CANDIDATES (search by email) -> {data: [{userId, fullName, email}]}; writes -> {staged, ref, tool, policy, args}',
  continuum_list_tasks:
    '{items: [{id, key, title, status(TODO|IN_PROGRESS|IN_REVIEW|BLOCKED|DONE|CANCELLED), priority, type, assigneeId, sprintId, dueDate}], nextAfterId: str|None, nextCursor: str|None}',
  continuum_get_task:
    '{id, key, title, description, type, status, priority, assigneeId, sprintId, dueDate, labels, steps, subtaskCounts, version, etag?, comments?: {items, nextAfterId}, history?: {data, pagination}}',
  continuum_get_project_task_summary:
    '{asOf, total, overdue, unassignedOpen, dueNext7Days, completedLast7Days, createdLast7Days, byStatus: [{key(TODO|IN_PROGRESS|IN_REVIEW|BLOCKED|DONE|CANCELLED), count}], byPriority: [{key, count}], byType: [{key, count}], byAssignee: [{key, count}], openByAssignee: [{key, count}]}',
  continuum_list_sprints:
    '{items: [{id, name, status(PLANNED|ACTIVE|COMPLETED), startDate, endDate, counts: {totalTasks, doneTasks, inProgressTasks, todoTasks}}]}',
  continuum_list_work_notes:
    '{data: [{id, taskId, taskKey, taskTitle, authorId, authorName, title, reviewStatus(PENDING_REVIEW|APPROVED|CHANGES_REQUESTED|REJECTED), contentMarkdown?, accomplishments, approach, reason, createdAt}], pagination: {page, pageSize, totalItems, totalPages}}',
  continuum_get_work_note:
    '{id, taskId, taskKey, authorId, authorName, title, reviewStatus(PENDING_REVIEW|APPROVED|CHANGES_REQUESTED|REJECTED), contentMarkdown?, accomplishments, approach, reason, reviewComment?}',
  continuum_list_documents:
    '{data: [{id, title, type, version, status(DRAFT|PENDING_REVIEW|APPROVED|CHANGES_REQUESTED|REJECTED|ARCHIVED), updatedAt}], pagination: {page, pageSize, totalItems, totalPages}}',
  continuum_get_document:
    '{id, title, type, version, status(DRAFT|PENDING_REVIEW|APPROVED|CHANGES_REQUESTED|REJECTED|ARCHIVED), content, knowledgeStatus?: {status, searchReady, knowledgeReady, progress}}',
  continuum_list_work_reports:
    '{data: [{id, memberId, memberName, reportScope, frequency, status(DRAFT|PENDING_REVIEW|APPROVED|CHANGES_REQUESTED|REJECTED|OVERDUE), periodStart, periodEnd, dueAt, contentMarkdown?, accomplishments, blockers, nextSteps}], scope, summary, currentPeriod, roster, pagination: {page, pageSize, totalItems, totalPages}}',
  continuum_list_handovers:
    '{data: [{id, title, status(OPEN|COMPLETED|CANCELLED), departingUserId, assignedLeaderId, successorUserId, overdue, targetCompletionDate}], nextCursor: str|None}',
  continuum_get_handover:
    '{handover: {id, title, status(OPEN|COMPLETED|CANCELLED), departingUserId, assignedLeaderId, successorUserId, overdue, targetCompletionDate}, publishedRevision: {id, number, items}|None, capabilities, requiredPendingCount, canComplete, participantView?, taskTransfer?, etag?}',
  continuum_preview_departing_handover:
    '{departingUserId, projectId, relatedProjects, tasks: [{id, key, title, status, priority, assigneeId}], sources: [{kind, id, version, title, summary}]}',
  continuum_notifications:
    'LIST -> {items, nextCursor, unreadCount}; UNREAD_COUNT -> {count}; MARK_READ -> {staged, ref, tool, policy, args}',
};

export interface OperationalCatalogToolEntry {
  name: string;
  summary: string;
  description: string;
  input_schema: Record<string, unknown>;
  read_only: boolean;
  destructive: boolean;
  write_policy: OperationalWritePolicy;
  required_scope: string;
  output_hint: string;
}

export interface OperationalCatalogPayload {
  hash: string;
  tools: OperationalCatalogToolEntry[];
}

function compactSummary(description: string): string {
  const first = description.split('.')[0]?.trim() ?? description.trim();
  return first.length <= 90 ? first : `${first.slice(0, 89).trimEnd()}…`;
}

export function classifyStaticWritePolicy(
  tool: McpToolDefinition,
): OperationalWritePolicy {
  if (tool.annotations.readOnlyHint) {
    return 'read';
  }
  if (
    !tool.annotations.destructiveHint &&
    SAFE_WRITE_ALLOWLIST.has(tool.name)
  ) {
    return 'safe_write';
  }
  return 'confirm';
}

export function effectiveOperationalWritePolicy(
  tool: McpToolDefinition,
  args: Record<string, unknown>,
): OperationalWritePolicy {
  if (tool.name === 'continuum_notifications') {
    const action =
      typeof args.action === 'string' ? args.action.toUpperCase() : '';
    if (action === 'LIST' || action === 'UNREAD_COUNT') {
      return 'read';
    }
    return 'confirm';
  }
  if (tool.name === 'continuum_manage_project_members') {
    const action =
      typeof args.action === 'string' ? args.action.toUpperCase() : '';
    if (action === 'LIST_CANDIDATES' || action === 'LIST_LEADER_CANDIDATES') {
      return 'read';
    }
    return 'confirm';
  }
  if (
    tool.name === 'continuum_save_work_report_draft' &&
    args.submit === true
  ) {
    return 'confirm';
  }
  return classifyStaticWritePolicy(tool);
}

let cachedCatalog: OperationalCatalogPayload | null = null;

export function buildOperationalCatalogPayload(): OperationalCatalogPayload {
  if (cachedCatalog) {
    return cachedCatalog;
  }
  const tools: OperationalCatalogToolEntry[] = MCP_TOOLS_CATALOG.filter(
    (tool) => !OPERATIONAL_TOOL_DENYLIST.has(tool.name),
  ).map((tool) => {
    const policy = classifyStaticWritePolicy(tool);
    return {
      name: tool.name,
      summary: compactSummary(tool.description),
      description: tool.description,
      input_schema: tool.inputSchema,
      read_only: Boolean(tool.annotations.readOnlyHint),
      destructive: Boolean(tool.annotations.destructiveHint),
      write_policy: policy,
      required_scope: tool.requiredScope,
      output_hint:
        OPERATIONAL_OUTPUT_HINTS[tool.name] ??
        (tool.annotations.readOnlyHint
          ? 'dict[str, Any]'
          : '{staged: True, ref: str, tool: str, policy: str, args: dict}'),
    };
  });

  const hash = createHash('sha256')
    .update(JSON.stringify(tools))
    .digest('hex')
    .slice(0, 16);

  cachedCatalog = { hash, tools };
  return cachedCatalog;
}
