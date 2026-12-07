import { Injectable } from '@nestjs/common';
import type { WorkReportTaskEvidenceItem } from '../../../task/workspace/work-report-task-evidence.service';
import type { AgentMessage } from '../work-note-agent/work-note-agent.types';
import {
  WorkReportEmbeddingClient,
  cosineSimilarity,
  normalizeForSemanticMatch,
} from './work-report-embedding.client';
import { WorkReportLlmClient } from './work-report-llm.client';
import type {
  MemberReportPulseSource,
  PeriodPulseBlockerCluster,
  PeriodPulseDriftHighlight,
  PeriodPulseResult,
  WorkReportAiLanguage,
} from './work-report-ai.types';

export interface BuildPeriodPulseInput {
  projectId: string;
  periodStart: string;
  periodEnd: string;
  language: WorkReportAiLanguage;
  memberReports: readonly MemberReportPulseSource[];
  projectTasks: readonly WorkReportTaskEvidenceItem[];
  coverageOverride?: PeriodPulseResult['coverage'];
}

interface RawBlockerSnippet {
  memberId: string;
  memberName: string;
  reportId: string;
  snippet: string;
  taskKeys: string[];
}

const BLOCKER_SIGNAL_REGEX =
  /\b(block|blocked|blocker|nghen|bi chan|vuong mac|gap loi|error|timeout|failed|delay|qua han|overdue|waiting|dang cho|khong the|cannot|issue|bug|crash|stuck|risk|rui ro|thieu)\b/i;
const TASK_KEY_REGEX = /\b([A-Z][A-Z0-9]{1,15}-\d{1,6})\b/g;

function extractMemberBlockers(
  report: MemberReportPulseSource,
): RawBlockerSnippet[] {
  const out: RawBlockerSnippet[] = [];
  const seen = new Set<string>();

  const pushSnippet = (raw: string) => {
    const cleaned = raw
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/\*\*/g, '')
      .trim();
    if (cleaned.length < 10) return;
    const norm = normalizeForSemanticMatch(cleaned);
    if (
      !norm ||
      seen.has(norm) ||
      /^(khong co|khong ghi nhan|chua co|none|no blocked|no blocker)/i.test(
        norm,
      )
    ) {
      return;
    }
    seen.add(norm);
    const taskKeys = [
      ...new Set(
        Array.from(cleaned.matchAll(TASK_KEY_REGEX), (m) => m[1].toUpperCase()),
      ),
    ];
    out.push({
      memberId: report.memberId,
      memberName: report.memberName,
      reportId: report.reportId,
      snippet: cleaned.slice(0, 320),
      taskKeys,
    });
  };

  if (report.blockers?.trim()) {
    for (const line of report.blockers.split(/\r?\n/)) {
      pushSnippet(line);
    }
  }

  let inBlockerSection = false;
  for (const rawLine of (report.contentMarkdown ?? '').split(/\r?\n/)) {
    const heading = /^#{1,6}\s+(.+)$/.exec(rawLine.trim());
    if (heading?.[1]) {
      const hNorm = normalizeForSemanticMatch(heading[1]);
      inBlockerSection =
        hNorm.includes('blocker') ||
        hNorm.includes('vuong mac') ||
        hNorm.includes('rui ro') ||
        hNorm.includes('kho khan') ||
        hNorm.includes('risk') ||
        hNorm.includes('qua han');
      continue;
    }
    const normLine = normalizeForSemanticMatch(rawLine);
    if (inBlockerSection || BLOCKER_SIGNAL_REGEX.test(normLine)) {
      pushSnippet(rawLine);
    }
  }

  // Also include unmentioned hidden blockers flagged by Drift Verifier
  for (const hb of report.verification?.hiddenBlockers ?? []) {
    pushSnippet(`[${hb.taskKey}] ${hb.title} (${hb.status}) — ${hb.reason}`);
  }

  return out.slice(0, 8);
}

@Injectable()
export class WorkReportPeriodPulseService {
  constructor(
    private readonly embeddings: WorkReportEmbeddingClient,
    private readonly llm: WorkReportLlmClient,
  ) {}

  async buildPeriodPulse(
    input: BuildPeriodPulseInput,
  ): Promise<PeriodPulseResult> {
    const nowIso = new Date().toISOString();
    const taskByKey = new Map(
      input.projectTasks.map((t) => [t.key.toUpperCase(), t]),
    );

    const fallbackTotalReports = input.memberReports.length;
    const fallbackApprovedCount = input.memberReports.filter(
      (r) => r.status === 'APPROVED',
    ).length;
    const fallbackPendingReviewCount = input.memberReports.filter(
      (r) => r.status === 'PENDING_REVIEW',
    ).length;
    const fallbackSubmittedCount =
      fallbackApprovedCount + fallbackPendingReviewCount;
    const fallbackOverdueOrDraftCount =
      fallbackTotalReports - fallbackSubmittedCount;
    const fallbackVerifiedReportsCount = input.memberReports.filter(
      (r) => r.verification?.status === 'COMPLETED',
    ).length;

    const coverage: PeriodPulseResult['coverage'] = input.coverageOverride ?? {
      totalReports: fallbackTotalReports,
      submittedCount: fallbackSubmittedCount,
      approvedCount: fallbackApprovedCount,
      pendingReviewCount: fallbackPendingReviewCount,
      overdueOrDraftCount: fallbackOverdueOrDraftCount,
      verifiedReportsCount: fallbackVerifiedReportsCount,
    };
    const totalReports = coverage.totalReports;

    // 1. Extract blocker snippets across all members
    const snippets: RawBlockerSnippet[] = input.memberReports.flatMap((r) =>
      extractMemberBlockers(r),
    );

    // 2. Semantic embedding + Agglomerative Cosine Clustering
    const embedded =
      snippets.length > 0
        ? await this.embeddings.embedBatch(snippets.map((s) => s.snippet))
        : { vectors: [], backend: 'LOCAL_HASHED_NGRAM' as const };

    const clusterThreshold = embedded.backend === 'REMOTE_API' ? 0.62 : 0.34;
    const clusters = this.clusterBlockers(
      snippets,
      embedded.vectors,
      clusterThreshold,
      taskByKey,
    );

    // 3. Collect Drift Highlights across team
    const driftHighlights: PeriodPulseDriftHighlight[] = [];
    for (const report of input.memberReports) {
      const ver = report.verification;
      if (!ver || ver.status !== 'COMPLETED') continue;
      if (ver.counts.statusConflict === 0 && ver.counts.hiddenBlocker === 0) {
        continue;
      }
      const firstConflict = ver.claims.find(
        (c) => c.verdict === 'STATUS_CONFLICT',
      );
      const firstHidden = ver.hiddenBlockers[0];
      const topIssue =
        firstConflict?.explanation ??
        firstHidden?.reason ??
        'Phát hiện lệch pha cần kiểm tra.';
      driftHighlights.push({
        reportId: report.reportId,
        memberId: report.memberId,
        memberName: report.memberName,
        overallVerdict: ver.overallVerdict,
        statusConflictCount: ver.counts.statusConflict,
        hiddenBlockerCount: ver.counts.hiddenBlocker,
        topIssue,
      });
    }

    // 4. Symbolic summary + Leader Draft Seed (always available)
    const symbolic = this.buildSymbolicSummaryAndSeed(
      input,
      coverage,
      clusters,
      driftHighlights,
    );

    // 5. Optional LLM executive synthesis (guarded by WorkNoteLlmSecurityGateway)
    let summaryMarkdown = symbolic.summaryMarkdown;
    let leaderDraftSeed = symbolic.leaderDraftSeed;
    let mode: PeriodPulseResult['mode'] = 'SYMBOLIC_FALLBACK';

    if (totalReports > 0) {
      const llmSynthesis = await this.synthesizeWithLlm(
        input,
        clusters,
        driftHighlights,
      );
      if (llmSynthesis) {
        summaryMarkdown = llmSynthesis.summaryMarkdown;
        leaderDraftSeed = llmSynthesis.leaderDraftSeed;
        mode = 'LLM_HYBRID';
      }
    }

    return {
      projectId: input.projectId,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      mode,
      embeddingBackend: embedded.backend,
      coverage,
      blockerClusters: clusters,
      driftHighlights,
      summaryMarkdown,
      leaderDraftSeed,
      generatedAt: nowIso,
    };
  }

  private clusterBlockers(
    snippets: readonly RawBlockerSnippet[],
    vectors: readonly number[][],
    threshold: number,
    taskByKey: ReadonlyMap<string, WorkReportTaskEvidenceItem>,
  ): PeriodPulseBlockerCluster[] {
    interface InternalCluster {
      indices: number[];
      simSum: number;
      simCount: number;
    }

    const groups: InternalCluster[] = [];

    for (let i = 0; i < snippets.length; i++) {
      const item = snippets[i];
      const vec = vectors[i] ?? [];
      let bestGroup: InternalCluster | null = null;
      let bestSim = -1;

      for (const group of groups) {
        let maxGroupSim = 0;
        let sharesTaskKey = false;
        for (const memberIdx of group.indices) {
          const existing = snippets[memberIdx];
          if (
            item.taskKeys.length > 0 &&
            item.taskKeys.some((k) => existing.taskKeys.includes(k))
          ) {
            sharesTaskKey = true;
          }
          const sim = cosineSimilarity(vec, vectors[memberIdx] ?? []);
          if (sim > maxGroupSim) maxGroupSim = sim;
        }
        const effectiveSim = sharesTaskKey
          ? Math.max(maxGroupSim, threshold + 0.15)
          : maxGroupSim;
        if (effectiveSim >= threshold && effectiveSim > bestSim) {
          bestSim = effectiveSim;
          bestGroup = group;
        }
      }

      if (bestGroup) {
        bestGroup.indices.push(i);
        bestGroup.simSum += bestSim;
        bestGroup.simCount += 1;
      } else {
        groups.push({ indices: [i], simSum: 1, simCount: 1 });
      }
    }

    const clusters: PeriodPulseBlockerCluster[] = groups.map((g, idx) => {
      const membersMap = new Map<
        string,
        {
          memberId: string;
          memberName: string;
          reportId: string;
          snippet: string;
        }
      >();
      const relatedTasksMap = new Map<
        string,
        { taskId: string; taskKey: string; title: string; status: string }
      >();

      for (const itemIdx of g.indices) {
        const s = snippets[itemIdx];
        if (!membersMap.has(s.memberId)) {
          membersMap.set(s.memberId, {
            memberId: s.memberId,
            memberName: s.memberName,
            reportId: s.reportId,
            snippet: s.snippet,
          });
        }
        for (const key of s.taskKeys) {
          const task = taskByKey.get(key);
          if (task && !relatedTasksMap.has(task.id)) {
            relatedTasksMap.set(task.id, {
              taskId: task.id,
              taskKey: task.key,
              title: task.title,
              status: task.status,
            });
          }
        }
      }

      const affectedMembers = Array.from(membersMap.values());
      const relatedTasks = Array.from(relatedTasksMap.values());
      const representative = snippets[g.indices[0]].snippet;
      const severity: 'HIGH' | 'MEDIUM' | 'LOW' =
        affectedMembers.length >= 2 ||
        relatedTasks.some((t) => t.status === 'BLOCKED')
          ? 'HIGH'
          : relatedTasks.length > 0
            ? 'MEDIUM'
            : 'LOW';

      return {
        id: `cluster-${idx + 1}`,
        clusterTitle:
          representative.length > 110
            ? `${representative.slice(0, 109)}…`
            : representative,
        severity,
        memberCount: affectedMembers.length,
        affectedMembers,
        relatedTasks,
        similarityScore: Number(
          (g.simSum / Math.max(1, g.simCount)).toFixed(3),
        ),
      };
    });

    // Prioritize multi-member recurring blockers and HIGH severity clusters
    clusters.sort(
      (a, b) =>
        b.memberCount - a.memberCount ||
        (b.severity === 'HIGH' ? 2 : b.severity === 'MEDIUM' ? 1 : 0) -
          (a.severity === 'HIGH' ? 2 : a.severity === 'MEDIUM' ? 1 : 0),
    );

    return clusters.slice(0, 12);
  }

  private buildSymbolicSummaryAndSeed(
    input: BuildPeriodPulseInput,
    coverage: PeriodPulseResult['coverage'],
    clusters: readonly PeriodPulseBlockerCluster[],
    driftHighlights: readonly PeriodPulseDriftHighlight[],
  ): {
    summaryMarkdown: string;
    leaderDraftSeed: { title: string; contentMarkdown: string };
  } {
    const isEn = input.language === 'en';
    const rangeLabel = `${input.periodStart.slice(0, 10)} → ${input.periodEnd.slice(0, 10)}`;

    const doneTasks = input.projectTasks.filter((t) => t.status === 'DONE');
    const blockedTasks = input.projectTasks.filter((t) => t.isBlocked);
    const overdueTasks = input.projectTasks.filter((t) => t.isOverdue);

    const summaryLines: string[] = [
      isEn
        ? `### Period Pulse (${rangeLabel})`
        : `### Tổng hợp toàn kỳ (${rangeLabel})`,
      isEn
        ? `- Reporting coverage: **${coverage.submittedCount}/${coverage.totalReports}** submitted (${coverage.approvedCount} approved, ${coverage.pendingReviewCount} pending review).`
        : `- Tỷ lệ nộp báo cáo: **${coverage.submittedCount}/${coverage.totalReports}** đã nộp (${coverage.approvedCount} đã duyệt, ${coverage.pendingReviewCount} chờ duyệt).`,
      isEn
        ? `- Project task snapshot: **${doneTasks.length}** DONE, **${blockedTasks.length}** BLOCKED, **${overdueTasks.length}** OVERDUE.`
        : `- Tổng quan Task dự án: **${doneTasks.length}** hoàn thành, **${blockedTasks.length}** bị nghẽn, **${overdueTasks.length}** quá hạn.`,
    ];

    if (clusters.length > 0) {
      summaryLines.push('');
      summaryLines.push(
        isEn ? '### Shared Blockers & Risks' : '### Các cụm điểm nghẽn nổi bật',
      );
      for (const c of clusters.slice(0, 5)) {
        const taskTags = c.relatedTasks.map((t) => `[${t.taskKey}]`).join(' ');
        summaryLines.push(
          `- **(${c.memberCount} ${isEn ? 'members' : 'thành viên'})** ${c.clusterTitle}${taskTags ? ` ${taskTags}` : ''}`,
        );
      }
    }

    if (driftHighlights.length > 0) {
      summaryLines.push('');
      summaryLines.push(
        isEn ? '### Verification Alerts' : '### Cảnh báo lệch pha cần lưu ý',
      );
      for (const d of driftHighlights.slice(0, 5)) {
        summaryLines.push(
          `- **${d.memberName}** (${d.statusConflictCount} conflict, ${d.hiddenBlockerCount} hidden blocker): ${d.topIssue}`,
        );
      }
    }

    const seedTitle = isEn
      ? `Leader Summary Report (${rangeLabel})`
      : `Báo cáo tổng hợp Leader (${rangeLabel})`;

    const seedLines: string[] = [
      isEn ? '## Team Delivery Overview' : '## Tổng quan tiến độ nhóm',
      isEn
        ? `- Member report completion: ${coverage.submittedCount}/${coverage.totalReports} submitted (${coverage.approvedCount} approved).`
        : `- Tình hình báo cáo thành viên: ${coverage.submittedCount}/${coverage.totalReports} đã nộp (${coverage.approvedCount} đã duyệt).`,
      ...doneTasks.slice(0, 8).map((t) => `- [${t.key}] ${t.title} — DONE`),
      '',
      isEn ? '## Recurring Blockers & Risks' : '## Điểm nghẽn chung & Rủi ro',
      ...(clusters.length > 0
        ? clusters.slice(0, 6).map((c) => {
            const members = c.affectedMembers
              .map((m) => m.memberName)
              .join(', ');
            const tags = c.relatedTasks.map((t) => `[${t.taskKey}]`).join(' ');
            return `- ${c.clusterTitle}${tags ? ` ${tags}` : ''} (${members})`;
          })
        : [
            isEn
              ? '- No cross-member recurring blockers detected in this period.'
              : '- Không phát hiện điểm nghẽn lặp lại giữa các thành viên trong kỳ này.',
          ]),
      '',
      isEn
        ? '## Next Period Priorities & Support Needed'
        : '## Ưu tiên kỳ tới & Đề xuất hỗ trợ',
      ...(blockedTasks.length > 0 || overdueTasks.length > 0
        ? [...blockedTasks, ...overdueTasks]
            .filter((t, i, arr) => arr.findIndex((x) => x.id === t.id) === i)
            .slice(0, 5)
            .map((t) =>
              isEn
                ? `- Unblock/prioritize [${t.key}] ${t.title} (${t.status}).`
                : `- Gỡ nghẽn và ưu tiên xử lý [${t.key}] ${t.title} (${t.status}).`,
            )
        : [
            isEn
              ? '- Maintain current sprint execution cadence.'
              : '- Duy trì nhịp độ triển khai theo kế hoạch sprint.',
          ]),
    ];

    return {
      summaryMarkdown: summaryLines.join('\n'),
      leaderDraftSeed: {
        title: seedTitle,
        contentMarkdown: seedLines.join('\n'),
      },
    };
  }

  private async synthesizeWithLlm(
    input: BuildPeriodPulseInput,
    clusters: readonly PeriodPulseBlockerCluster[],
    driftHighlights: readonly PeriodPulseDriftHighlight[],
  ): Promise<{
    summaryMarkdown: string;
    leaderDraftSeed: { title: string; contentMarkdown: string };
  } | null> {
    const langInstruction =
      input.language === 'en'
        ? 'Respond in concise executive English.'
        : 'Viết bằng tiếng Việt súc tích, khách quan cho Leader/Manager.';

    const messages: AgentMessage[] = [
      {
        role: 'system',
        content: [
          'You are Continuum AI Period Pulse Synthesizer for Team Leaders and Managers.',
          langInstruction,
          'Only use facts present in the provided period data. Preserve exact [TASK-KEY] citations. No decorative emojis.',
          'Return strictly valid JSON: {"summaryMarkdown": string, "leaderDraftTitle": string, "leaderDraftMarkdown": string}.',
        ].join('\n'),
      },
      {
        role: 'user',
        content: JSON.stringify({
          periodStart: input.periodStart.slice(0, 10),
          periodEnd: input.periodEnd.slice(0, 10),
          memberReports: input.memberReports.slice(0, 20).map((r) => ({
            memberName: r.memberName,
            status: r.status,
            title: r.title,
            excerpt: r.contentMarkdown.slice(0, 400),
          })),
          blockerClusters: clusters.slice(0, 8).map((c) => ({
            title: c.clusterTitle,
            severity: c.severity,
            memberCount: c.memberCount,
            members: c.affectedMembers.map((m) => m.memberName),
            tasks: c.relatedTasks.map((t) => t.taskKey),
          })),
          driftHighlights: driftHighlights.slice(0, 8),
        }),
      },
    ];

    const res = await this.llm.completeJson<{
      summaryMarkdown: string;
      leaderDraftSeed: { title: string; contentMarkdown: string };
    }>(messages, 'period-pulse', (parsed) => {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      const rec = parsed as Record<string, unknown>;
      const summaryMarkdown =
        typeof rec.summaryMarkdown === 'string'
          ? rec.summaryMarkdown.trim()
          : '';
      const leaderDraftTitle =
        typeof rec.leaderDraftTitle === 'string'
          ? rec.leaderDraftTitle.trim()
          : '';
      const leaderDraftMarkdown =
        typeof rec.leaderDraftMarkdown === 'string'
          ? rec.leaderDraftMarkdown.trim()
          : '';
      if (!summaryMarkdown || !leaderDraftTitle || !leaderDraftMarkdown) {
        return null;
      }
      return {
        summaryMarkdown,
        leaderDraftSeed: {
          title: leaderDraftTitle.slice(0, 300),
          contentMarkdown: leaderDraftMarkdown.slice(0, 28_000),
        },
      };
    });

    return res ? res.data : null;
  }
}
