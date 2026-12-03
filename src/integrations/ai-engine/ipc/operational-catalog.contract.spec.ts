import { MCP_TOOLS_CATALOG } from '../../../mcp/mcp-tools.catalog';
import {
  OPERATIONAL_OUTPUT_HINTS,
  OPERATIONAL_TOOL_DENYLIST,
  buildOperationalCatalogPayload,
  effectiveOperationalWritePolicy,
} from './operational-catalog.helpers';
import type {
  ProjectLeaderRecord,
  ProjectMembershipRecord,
} from '../../../services/iam/application/projects/project-access.repository';
import type {
  DepartingMemberPreviewDto,
  HandoverDetailDto,
} from '../../../services/handover/application/handover.types';
import type {
  TaskNoteRecord,
  WorkReportRecord,
} from '../../../services/capture/application/work-notes.types';

describe('Operational catalog contract & DTO fidelity', () => {
  it('excludes recursive, binary, and project-blocked org tools (31 tools)', () => {
    const payload = buildOperationalCatalogPayload();
    const names = new Set(payload.tools.map((t) => t.name));

    expect(payload.tools).toHaveLength(
      MCP_TOOLS_CATALOG.length - OPERATIONAL_TOOL_DENYLIST.size,
    );
    expect(names.has('continuum_search_knowledge')).toBe(false);
    expect(names.has('continuum_ask_knowledge')).toBe(false);
    expect(names.has('continuum_chat')).toBe(false);
    expect(names.has('continuum_upload_document_file')).toBe(false);
    expect(names.has('continuum_create_project')).toBe(false);
  });

  it('contains zero known stale/hallucinated keys in any output_hint', () => {
    const payload = buildOperationalCatalogPayload();
    const forbiddenPatterns = [
      /\bunfinishedTasks\b/,
      /\beligibleWorkNotes\b/,
      /\beligibleDocuments\b/,
      /\btaskCounts\b/,
      /\boverdueCount\b/,
      /preview:\s*dict/,
    ];
    for (const tool of payload.tools) {
      expect(tool.output_hint.length).toBeGreaterThan(0);
      for (const bad of forbiddenPatterns) {
        expect(tool.output_hint).not.toMatch(bad);
      }
    }
  });

  it('keeps OPERATIONAL_OUTPUT_HINTS aligned with real domain DTO keys (compile-time + runtime check)', () => {
    // 1. ProjectMembershipRecord vs ProjectLeaderRecord
    const sampleLeader: ProjectLeaderRecord = {
      userId: 'u1',
      fullName: 'Leader',
      email: 'leader@example.com',
      avatarUrl: null,
      role: 'TEAM_LEADER',
      status: 'ACTIVE',
    };
    const sampleMember: ProjectMembershipRecord = {
      id: 'm1',
      organizationId: 'o1',
      projectId: 'p1',
      userId: 'u2',
      status: 'ACTIVE',
      joinedAt: '2026-01-01T00:00:00Z',
      user: { id: 'u2', fullName: 'Member', email: 'm@example.com' },
    };
    const membersHint = OPERATIONAL_OUTPUT_HINTS.continuum_list_project_members;
    expect(membersHint).toContain('fullName');
    expect(membersHint).toContain('user: {id, fullName, email}');
    expect('fullName' in sampleLeader).toBe(true);
    expect('fullName' in sampleMember).toBe(false);
    expect(sampleMember.user?.fullName).toBe('Member');

    // 2. HandoverDetailDto & DepartingHandoverPreviewDto
    const handoverDetailKeys: Array<keyof HandoverDetailDto> = [
      'handover',
      'publishedRevision',
      'capabilities',
      'requiredPendingCount',
      'canComplete',
      'participantView',
      'taskTransfer',
    ];
    for (const key of handoverDetailKeys) {
      expect(OPERATIONAL_OUTPUT_HINTS.continuum_get_handover).toContain(key);
    }

    const previewKeys: Array<keyof DepartingMemberPreviewDto> = [
      'departingUserId',
      'projectId',
      'relatedProjects',
      'tasks',
      'sources',
    ];
    for (const key of previewKeys) {
      expect(
        OPERATIONAL_OUTPUT_HINTS.continuum_preview_departing_handover,
      ).toContain(key);
    }

    // 3. TaskNoteRecord & WorkReportRecord (including v2 contentMarkdown)
    const noteKeys: Array<keyof TaskNoteRecord> = [
      'id',
      'taskId',
      'taskKey',
      'authorId',
      'authorName',
      'title',
      'reviewStatus',
      'contentMarkdown',
    ];
    for (const key of noteKeys) {
      expect(OPERATIONAL_OUTPUT_HINTS.continuum_list_work_notes).toContain(key);
    }
    const reportKeys: Array<keyof WorkReportRecord> = [
      'id',
      'memberId',
      'memberName',
      'reportScope',
      'frequency',
      'status',
      'periodStart',
      'periodEnd',
      'contentMarkdown',
    ];
    for (const key of reportKeys) {
      expect(OPERATIONAL_OUTPUT_HINTS.continuum_list_work_reports).toContain(
        key,
      );
    }

    // 4. Tasks pagination (nextAfterId + nextCursor), Task comments/history envelopes, Summary openByAssignee, Sprints counts, Notifications {count}
    expect(OPERATIONAL_OUTPUT_HINTS.continuum_list_tasks).toContain(
      'nextAfterId',
    );
    expect(OPERATIONAL_OUTPUT_HINTS.continuum_list_tasks).toContain(
      'nextCursor',
    );
    expect(OPERATIONAL_OUTPUT_HINTS.continuum_get_task).toContain(
      'comments?: {items, nextAfterId}',
    );
    expect(OPERATIONAL_OUTPUT_HINTS.continuum_get_task).toContain(
      'history?: {data, pagination}',
    );
    expect(
      OPERATIONAL_OUTPUT_HINTS.continuum_get_project_task_summary,
    ).toContain('openByAssignee');
    expect(
      OPERATIONAL_OUTPUT_HINTS.continuum_get_project_task_summary,
    ).toContain('unassignedOpen');
    expect(OPERATIONAL_OUTPUT_HINTS.continuum_list_sprints).toContain(
      'counts: {totalTasks, doneTasks, inProgressTasks, todoTasks}',
    );
    expect(OPERATIONAL_OUTPUT_HINTS.continuum_notifications).toContain(
      'UNREAD_COUNT -> {count}',
    );
  });

  it('classifies dual-mode read actions cleanly and does not falsely escalate autoApprove on work notes', () => {
    const byName = new Map(MCP_TOOLS_CATALOG.map((t) => [t.name, t]));
    expect(
      effectiveOperationalWritePolicy(byName.get('continuum_notifications')!, {
        action: 'LIST',
      }),
    ).toBe('read');
    expect(
      effectiveOperationalWritePolicy(byName.get('continuum_notifications')!, {
        action: 'UNREAD_COUNT',
      }),
    ).toBe('read');
    expect(
      effectiveOperationalWritePolicy(byName.get('continuum_notifications')!, {
        action: 'MARK_READ',
      }),
    ).toBe('confirm');
    expect(
      effectiveOperationalWritePolicy(
        byName.get('continuum_manage_project_members')!,
        { action: 'LIST_CANDIDATES' },
      ),
    ).toBe('read');
    expect(
      effectiveOperationalWritePolicy(
        byName.get('continuum_manage_project_members')!,
        { action: 'LIST_LEADER_CANDIDATES' },
      ),
    ).toBe('read');
    // Server unconditionally forces PENDING_REVIEW; autoApprove is ignored and must not escalate policy
    expect(
      effectiveOperationalWritePolicy(
        byName.get('continuum_create_work_note')!,
        { autoApprove: true },
      ),
    ).toBe('safe_write');
    // submit=true on work reports DOES submit for review -> must remain confirm
    expect(
      effectiveOperationalWritePolicy(
        byName.get('continuum_save_work_report_draft')!,
        { submit: true },
      ),
    ).toBe('confirm');
  });
});
