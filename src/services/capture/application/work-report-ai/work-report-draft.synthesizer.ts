import { Injectable } from '@nestjs/common';
import type { WorkReportTaskEvidenceItem } from '../../../task/workspace/work-report-task-evidence.service';
import type { AgentMessage } from '../work-note-agent/work-note-agent.types';
import { summarizeEvidence } from './work-report-evidence.collector';
import { WorkReportLlmClient } from './work-report-llm.client';
import type {
  WorkReportAiLanguage,
  WorkReportAutoDraftResult,
  WorkReportCollectedEvidence,
  WorkReportDraftCitation,
} from './work-report-ai.types';

export interface SynthesizeAutoDraftInput {
  reportId: string;
  projectId: string;
  authorUserId: string;
  authorName: string;
  reportScope: 'MEMBER' | 'LEADER';
  frequency: string;
  periodStart: string;
  periodEnd: string;
  language: WorkReportAiLanguage;
  evidence: WorkReportCollectedEvidence;
}

function formatHours(minutes: number): string {
  if (minutes <= 0) return '0h';
  const hrs = minutes / 60;
  return Number.isInteger(hrs) ? `${hrs}h` : `${hrs.toFixed(1)}h`;
}

function shortDate(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * Strips any fabricated [TASK-xxx] or [NOTE-xxx] citation tokens that are not
 * grounded in the real evidence citation table.
 */
export function enforceGroundedCitations(
  markdown: string,
  allowedCodes: ReadonlySet<string>,
): string {
  return markdown.replace(
    /\[([A-Z][A-Z0-9-]{1,24}-\d+|NOTE-[A-F0-9]{4,12})\]/g,
    (full, code: string) => (allowedCodes.has(code) ? full : ''),
  );
}

@Injectable()
export class WorkReportDraftSynthesizer {
  constructor(private readonly llm: WorkReportLlmClient) {}

  async synthesize(
    input: SynthesizeAutoDraftInput,
  ): Promise<WorkReportAutoDraftResult> {
    const { evidence, language } = input;
    const summary = summarizeEvidence(evidence, input.authorUserId);
    const nowIso = new Date().toISOString();

    const normalizedAuthor = input.authorUserId.toLowerCase();
    const touchedTaskIds = new Set<string>();
    for (const evt of evidence.taskSnapshot.events)
      touchedTaskIds.add(evt.taskId);
    for (const wl of evidence.taskSnapshot.worklogs)
      touchedTaskIds.add(wl.taskId);
    for (const note of evidence.taskNotes) touchedTaskIds.add(note.taskId);

    const relevantTasks = evidence.taskSnapshot.tasks.filter(
      (t) =>
        t.assigneeId === normalizedAuthor ||
        touchedTaskIds.has(t.id) ||
        input.reportScope === 'LEADER',
    );

    const minutesByTaskId = new Map<string, number>();
    for (const wl of evidence.taskSnapshot.worklogs) {
      minutesByTaskId.set(
        wl.taskId,
        (minutesByTaskId.get(wl.taskId) ?? 0) + wl.minutes,
      );
    }

    const citationList: WorkReportDraftCitation[] = [];
    const allowedCodes = new Set<string>();
    for (const t of relevantTasks.slice(0, 40)) {
      allowedCodes.add(t.key);
      citationList.push({
        code: t.key,
        kind: 'TASK',
        refId: t.id,
        label: t.title,
        status: t.status,
      });
    }
    for (const note of evidence.taskNotes.slice(0, 30)) {
      allowedCodes.add(note.citationCode);
      citationList.push({
        code: note.citationCode,
        kind: 'NOTE',
        refId: note.id,
        label: note.title,
      });
    }

    const symbolicDraft = this.buildSymbolicDraft(
      input,
      relevantTasks,
      minutesByTaskId,
      summary.totalLoggedMinutes,
    );

    const llmMessages = this.buildLlmMessages(
      input,
      relevantTasks,
      minutesByTaskId,
    );

    const llmResult = await this.llm.completeJson<{
      title: string;
      contentMarkdown: string;
    }>(llmMessages, 'auto-draft', (parsed) => {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      const rec = parsed as Record<string, unknown>;
      const title = typeof rec.title === 'string' ? rec.title.trim() : '';
      const contentMarkdown =
        typeof rec.contentMarkdown === 'string'
          ? rec.contentMarkdown.trim()
          : '';
      if (
        !title ||
        !contentMarkdown ||
        title.length > 300 ||
        contentMarkdown.length > 28_000
      ) {
        return null;
      }
      return { title, contentMarkdown };
    });

    if (llmResult) {
      const groundedMarkdown = enforceGroundedCitations(
        llmResult.data.contentMarkdown,
        allowedCodes,
      );
      const referencedCitations = citationList.filter(
        (c) =>
          groundedMarkdown.includes(`[${c.code}]`) ||
          groundedMarkdown.includes(c.code),
      );
      return {
        reportId: input.reportId,
        projectId: input.projectId,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        title: llmResult.data.title.slice(0, 300),
        contentMarkdown: groundedMarkdown,
        citations:
          referencedCitations.length > 0 ? referencedCitations : citationList,
        evidenceSummary: summary,
        mode: 'LLM_HYBRID',
        language,
        generatedAt: nowIso,
        security: llmResult.security,
      };
    }

    return {
      reportId: input.reportId,
      projectId: input.projectId,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      title: symbolicDraft.title,
      contentMarkdown: symbolicDraft.contentMarkdown,
      citations: citationList,
      evidenceSummary: summary,
      mode: 'SYMBOLIC_FALLBACK',
      language,
      generatedAt: nowIso,
    };
  }

  private buildLlmMessages(
    input: SynthesizeAutoDraftInput,
    relevantTasks: readonly WorkReportTaskEvidenceItem[],
    minutesByTaskId: ReadonlyMap<string, number>,
  ): AgentMessage[] {
    const langInstruction =
      input.language === 'en'
        ? 'Write the report in clear, concise professional English.'
        : 'Viết báo cáo bằng tiếng Việt chuyên nghiệp, súc tích, rõ ràng.';

    const evidencePayload = {
      period: {
        start: shortDate(input.periodStart),
        end: shortDate(input.periodEnd),
        frequency: input.frequency,
        scope: input.reportScope,
      },
      tasks: relevantTasks.slice(0, 30).map((t) => ({
        code: t.key,
        title: t.title,
        status: t.status,
        priority: t.priority,
        dueDate: t.dueDate ? shortDate(t.dueDate) : null,
        isBlocked: t.isBlocked,
        isOverdue: t.isOverdue,
        loggedMinutes: minutesByTaskId.get(t.id) ?? 0,
      })),
      events: input.evidence.taskSnapshot.events.slice(0, 40).map((e) => ({
        taskCode: e.taskKey,
        eventType: e.eventType,
        fromStatus: e.fromStatus ?? null,
        toStatus: e.toStatus ?? null,
        reason: e.reason ?? null,
        occurredAt: shortDate(e.occurredAt),
      })),
      worklogs: input.evidence.taskSnapshot.worklogs.slice(0, 30).map((w) => ({
        taskCode: w.taskKey,
        minutes: w.minutes,
        note: w.note,
        loggedAt: shortDate(w.loggedAt),
      })),
      taskNotes: input.evidence.taskNotes.slice(0, 20).map((n) => ({
        code: n.citationCode,
        taskCode: n.taskKey ?? null,
        title: n.title,
        excerpt: n.excerpt,
        blocker: n.blocker ?? null,
        nextStep: n.nextStep ?? null,
      })),
    };

    return [
      {
        role: 'system',
        content: [
          'You are Continuum AI Periodic Work Report Synthesizer.',
          langInstruction,
          'Strict grounding rules:',
          '1. ONLY describe tasks, status transitions, logged hours, blockers, and notes present in the provided JSON evidence.',
          '2. NEVER invent tasks, progress percentages, or completion claims that contradict the real task status.',
          '3. Cite real evidence inline using exact bracket codes like [TASK-12] or [NOTE-A1B2C3].',
          '4. Explicitly highlight any BLOCKED or OVERDUE tasks in a dedicated Blockers & Risks section.',
          '5. Do not use decorative emojis. Return strictly valid JSON with shape: {"title": string, "contentMarkdown": string}.',
        ].join('\n'),
      },
      {
        role: 'user',
        content: JSON.stringify(evidencePayload),
      },
    ];
  }

  private buildSymbolicDraft(
    input: SynthesizeAutoDraftInput,
    relevantTasks: readonly WorkReportTaskEvidenceItem[],
    minutesByTaskId: ReadonlyMap<string, number>,
    totalLoggedMinutes: number,
  ): { title: string; contentMarkdown: string } {
    const isEn = input.language === 'en';
    const rangeLabel = `${shortDate(input.periodStart)} → ${shortDate(input.periodEnd)}`;
    const title = isEn
      ? `Periodic Work Report (${rangeLabel})`
      : `Báo cáo công việc định kỳ (${rangeLabel})`;

    const completed = relevantTasks.filter((t) => t.status === 'DONE');
    const active = relevantTasks.filter(
      (t) => t.status === 'IN_PROGRESS' || t.status === 'IN_REVIEW',
    );
    const blockedOrOverdue = relevantTasks.filter(
      (t) => t.isBlocked || t.isOverdue,
    );
    const todo = relevantTasks.filter(
      (t) => t.status === 'TODO' && !t.isOverdue,
    );

    const sections: string[] = [];

    // 1. Accomplishments & Completed tasks
    sections.push(isEn ? '## Completed Work' : '## Công việc đã hoàn thành');
    if (completed.length > 0) {
      for (const task of completed) {
        const mins = minutesByTaskId.get(task.id) ?? 0;
        const hrs = mins > 0 ? ` (${formatHours(mins)})` : '';
        sections.push(`- [${task.key}] ${task.title} — ${task.status}${hrs}`);
      }
    } else {
      sections.push(
        isEn
          ? '- No tasks transitioned to DONE during this period.'
          : '- Chưa có đầu việc nào chuyển sang trạng thái DONE trong kỳ này.',
      );
    }

    // 2. In Progress & Activity
    sections.push('');
    sections.push(
      isEn ? '## In Progress & Key Activity' : '## Công việc đang triển khai',
    );
    if (active.length > 0) {
      for (const task of active) {
        const mins = minutesByTaskId.get(task.id) ?? 0;
        const hrs = mins > 0 ? ` (${formatHours(mins)})` : '';
        sections.push(`- [${task.key}] ${task.title} — ${task.status}${hrs}`);
      }
    } else if (input.evidence.taskSnapshot.worklogs.length > 0) {
      for (const wl of input.evidence.taskSnapshot.worklogs.slice(0, 10)) {
        const noteText = wl.note ? `: ${wl.note}` : '';
        sections.push(
          `- [${wl.taskKey}] ${formatHours(wl.minutes)}${noteText}`,
        );
      }
    } else {
      sections.push(
        isEn
          ? '- No active in-progress tasks recorded in this period.'
          : '- Chưa ghi nhận đầu việc đang thực hiện trong kỳ này.',
      );
    }

    if (totalLoggedMinutes > 0) {
      sections.push('');
      sections.push(
        isEn
          ? `Total logged work time in period: **${formatHours(totalLoggedMinutes)}** across ${input.evidence.taskSnapshot.worklogs.length} worklog entries.`
          : `Tổng thời gian ghi nhận trong kỳ: **${formatHours(totalLoggedMinutes)}** (${input.evidence.taskSnapshot.worklogs.length} lượt worklog).`,
      );
    }

    // 3. Technical Notes / Task Notes
    if (input.evidence.taskNotes.length > 0) {
      sections.push('');
      sections.push(
        isEn
          ? '## Referenced Task Notes'
          : '## Ghi chú kỹ thuật phát sinh trong kỳ',
      );
      for (const note of input.evidence.taskNotes.slice(0, 12)) {
        const taskTag = note.taskKey ? ` [${note.taskKey}]` : '';
        const summaryText = note.excerpt ? ` — ${note.excerpt}` : '';
        sections.push(
          `- [${note.citationCode}]${taskTag} ${note.title}${summaryText}`,
        );
      }
    }

    // 4. Blockers & Overdue Risks
    sections.push('');
    sections.push(
      isEn ? '## Blockers & Overdue Risks' : '## Vướng mắc & Rủi ro quá hạn',
    );
    if (blockedOrOverdue.length > 0) {
      for (const task of blockedOrOverdue) {
        const flags: string[] = [];
        if (task.isBlocked) flags.push('BLOCKED');
        if (task.isOverdue && task.dueDate) {
          flags.push(
            isEn
              ? `OVERDUE (due ${shortDate(task.dueDate)})`
              : `QUÁ HẠN (hạn ${shortDate(task.dueDate)})`,
          );
        }
        const reasonEvent = input.evidence.taskSnapshot.events.find(
          (e) => e.taskId === task.id && e.toStatus === 'BLOCKED' && e.reason,
        );
        const reasonSuffix = reasonEvent?.reason
          ? ` — ${reasonEvent.reason}`
          : '';
        sections.push(
          `- [${task.key}] ${task.title} (${flags.join(', ')})${reasonSuffix}`,
        );
      }
    } else {
      sections.push(
        isEn
          ? '- No blocked or overdue tasks identified in this period.'
          : '- Không ghi nhận đầu việc bị nghẽn hoặc quá hạn trong kỳ này.',
      );
    }

    // 5. Next Steps (deduplicated by task ID so overdue+active tasks appear once)
    sections.push('');
    sections.push(isEn ? '## Next Steps' : '## Kế hoạch kỳ tiếp theo');
    const seenNextTaskIds = new Set<string>();
    const nextCandidates: WorkReportTaskEvidenceItem[] = [];
    for (const task of [...blockedOrOverdue, ...active, ...todo]) {
      if (seenNextTaskIds.has(task.id)) continue;
      seenNextTaskIds.add(task.id);
      nextCandidates.push(task);
      if (nextCandidates.length >= 5) break;
    }
    if (nextCandidates.length > 0) {
      for (const task of nextCandidates) {
        sections.push(
          isEn
            ? `- Continue and resolve [${task.key}] ${task.title} (currently ${task.status}).`
            : `- Tiếp tục xử lý [${task.key}] ${task.title} (hiện tại: ${task.status}).`,
        );
      }
    } else {
      sections.push(
        isEn
          ? '- Align on upcoming sprint priorities.'
          : '- Phối hợp chốt ưu tiên các đầu việc cho kỳ kế tiếp.',
      );
    }

    return {
      title,
      contentMarkdown: sections.join('\n'),
    };
  }
}
