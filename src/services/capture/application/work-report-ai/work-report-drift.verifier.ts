import { Injectable } from '@nestjs/common';
import type { WorkReportTaskEvidenceItem } from '../../../task/workspace/work-report-task-evidence.service';
import type { AgentMessage } from '../work-note-agent/work-note-agent.types';
import type { SecurityReport } from '../work-note-agent/security/security.types';
import {
  WorkReportEmbeddingClient,
  cosineSimilarity,
  normalizeForSemanticMatch,
} from './work-report-embedding.client';
import { summarizeEvidence } from './work-report-evidence.collector';
import { WorkReportLlmClient } from './work-report-llm.client';
import type {
  DriftClaimItem,
  DriftVerificationCounts,
  HiddenBlockerItem,
  WorkReportAiLanguage,
  WorkReportAiMode,
  WorkReportCollectedEvidence,
  WorkReportEvidenceSummary,
  WorkReportOverallVerdict,
} from './work-report-ai.types';

export interface VerifyReportDriftInput {
  authorUserId: string;
  title: string;
  contentMarkdown: string;
  language?: WorkReportAiLanguage;
  legacyFields?: {
    accomplishments?: string;
    approach?: string;
    reason?: string;
    blockers?: string;
    nextSteps?: string;
  };
  evidence: WorkReportCollectedEvidence;
}

export interface DriftVerificationOutput {
  overallVerdict: WorkReportOverallVerdict;
  mode: WorkReportAiMode;
  embeddingBackend: 'REMOTE_API' | 'LOCAL_HASHED_NGRAM';
  counts: DriftVerificationCounts;
  claims: DriftClaimItem[];
  hiddenBlockers: HiddenBlockerItem[];
  verifiedTaskIds: string[];
  evidenceSummary: WorkReportEvidenceSummary;
  security?: SecurityReport;
}

interface ExtractedClaim {
  id: string;
  text: string;
  section: string;
  explicitTaskKeys: string[];
  explicitNoteCodes: string[];
}

interface CandidateMatch {
  task: WorkReportTaskEvidenceItem;
  similarity: number;
  matchedByExplicitKey: boolean;
}

const MAX_CLAIMS = 25;
const TASK_KEY_REGEX = /\b([A-Z][A-Z0-9]{1,15}-\d{1,6})\b/g;
const NOTE_CODE_REGEX = /\b(NOTE-[A-F0-9]{4,12})\b/g;

// Claim intent regexes (ASCII-folded Vietnamese + English)
const COMPLETION_CLAIM_PATTERNS = [
  /\b(da xong|hoan thanh|hoan tat|da hoan thanh|da hoan tat|done|completed|finished|shipped|resolved|fixed|merged|deployed|closed|da fix xong|da deploy|da merge|xu ly xong)\b/i,
];
const NEGATION_BEFORE_COMPLETION_PATTERNS = [
  /\b(chua xong|chua hoan thanh|chua hoan tat|khong xong|not done|not completed|unfinished|pending|dang cho|blocked|bi nghen|bi chan|dang gap loi|chua merge|chua deploy|chua the)\b/i,
];
const FUTURE_PLAN_PATTERNS = [
  /\b(se |du kien|ke hoach|tuan toi|ky toi|ngay mai|tiep theo|next step|will |plan to|planning to|upcoming|to do next)\b/i,
];
const BLOCKER_CLAIM_PATTERNS = [
  /\b(blocked|bi chan|bi nghen|vuong mac|gap loi|waiting for|dang cho|delay|qua han|overdue|tro ngai|stuck)\b/i,
];
const IN_PROGRESS_CLAIM_PATTERNS = [
  /\b(dang lam|dang trien khai|dang phat trien|dang xu ly|in progress|working on|implementing|investigating|dang test|in review|dang review)\b/i,
];

function isNextStepsSection(section: string): boolean {
  const norm = normalizeForSemanticMatch(section);
  return (
    norm.includes('next step') ||
    norm.includes('ke hoach') ||
    norm.includes('tiep theo') ||
    norm.includes('upcoming') ||
    norm.includes('plan')
  );
}

/**
 * Extracts atomic factual claims from Markdown or legacy structured fields.
 */
export function extractReportClaims(
  input: Pick<
    VerifyReportDriftInput,
    'title' | 'contentMarkdown' | 'legacyFields'
  >,
): ExtractedClaim[] {
  const sections: Array<{ section: string; body: string }> = [];
  const markdown = (input.contentMarkdown ?? '').trim();

  if (markdown) {
    let currentSection = 'general';
    let buffer: string[] = [];
    for (const rawLine of markdown.split(/\r?\n/)) {
      const heading = /^#{1,6}\s+(.+)$/.exec(rawLine.trim());
      if (heading?.[1]) {
        if (buffer.length > 0) {
          sections.push({ section: currentSection, body: buffer.join('\n') });
          buffer = [];
        }
        currentSection = heading[1].trim();
      } else {
        buffer.push(rawLine);
      }
    }
    if (buffer.length > 0) {
      sections.push({ section: currentSection, body: buffer.join('\n') });
    }
  } else if (input.legacyFields) {
    const map: Array<[string, string | undefined]> = [
      ['accomplishments', input.legacyFields.accomplishments],
      ['approach', input.legacyFields.approach],
      ['reason', input.legacyFields.reason],
      ['blockers', input.legacyFields.blockers],
      ['nextSteps', input.legacyFields.nextSteps],
    ];
    for (const [sec, val] of map) {
      if (val && val.trim()) {
        sections.push({ section: sec, body: val.trim() });
      }
    }
  }

  const claims: ExtractedClaim[] = [];
  const seenNormalized = new Set<string>();

  for (const { section, body } of sections) {
    // Skip pure "Next Steps" future-intent lines unless they make explicit completion assertions.
    const lines = body
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim())
      .filter((l) => l.length > 0);

    for (const line of lines) {
      // Split long prose paragraphs into sentence-level claims while keeping bullet lines intact.
      const pieces =
        line.length > 180
          ? line.split(/(?<=[.!?])\s+(?=[A-ZÀ-Ỹ[])/).filter((p) => p.trim())
          : [line];

      for (const piece of pieces) {
        const cleaned = piece.replace(/\*\*/g, '').trim();
        if (cleaned.length < 10) continue;
        const norm = normalizeForSemanticMatch(cleaned);
        if (!norm || norm.length < 8 || seenNormalized.has(norm)) continue;
        // Skip trivial meta lines (e.g., "Total logged work time: 5h" or "No blockers")
        if (
          /^(khong co|khong ghi nhan|chua co|none|no blocked|no tasks|tong thoi gian|total logged)/i.test(
            norm,
          )
        ) {
          continue;
        }
        if (
          isNextStepsSection(section) &&
          !COMPLETION_CLAIM_PATTERNS.some((p) => p.test(norm))
        ) {
          continue;
        }
        seenNormalized.add(norm);

        const explicitTaskKeys = [
          ...new Set(
            Array.from(cleaned.matchAll(TASK_KEY_REGEX), (m) =>
              m[1].toUpperCase(),
            ),
          ),
        ];
        const explicitNoteCodes = [
          ...new Set(
            Array.from(cleaned.matchAll(NOTE_CODE_REGEX), (m) =>
              m[1].toUpperCase(),
            ),
          ),
        ];

        claims.push({
          id: `claim-${claims.length + 1}`,
          text: cleaned.slice(0, 600),
          section,
          explicitTaskKeys,
          explicitNoteCodes,
        });
        if (claims.length >= MAX_CLAIMS) return claims;
      }
    }
  }

  return claims;
}

function buildTaskEvidenceCard(
  task: WorkReportTaskEvidenceItem,
  evidence: WorkReportCollectedEvidence,
): string {
  const parts = [task.key, task.title];
  if (task.descriptionExcerpt) parts.push(task.descriptionExcerpt);
  const taskWorklogs = evidence.taskSnapshot.worklogs
    .filter((w) => w.taskId === task.id && w.note)
    .slice(0, 3)
    .map((w) => w.note!);
  const taskNotes = evidence.taskNotes
    .filter((n) => n.taskId === task.id)
    .slice(0, 3)
    .map((n) => `${n.title} ${n.excerpt}`);
  const reasons = evidence.taskSnapshot.events
    .filter((e) => e.taskId === task.id && e.reason)
    .slice(0, 2)
    .map((e) => e.reason!);
  return [...parts, ...taskWorklogs, ...taskNotes, ...reasons].join(' ');
}

function classifyClaimSymbolically(
  claim: ExtractedClaim,
  match: CandidateMatch | null,
  evidence: WorkReportCollectedEvidence,
  validTaskKeys: ReadonlySet<string>,
  validNoteCodes: ReadonlySet<string>,
  language: WorkReportAiLanguage,
): DriftClaimItem {
  const isEn = language === 'en';
  const norm = normalizeForSemanticMatch(claim.text);
  const claimsFuture =
    FUTURE_PLAN_PATTERNS.some((p) => p.test(norm)) &&
    !COMPLETION_CLAIM_PATTERNS.some((p) => p.test(norm));
  const hasNegatedCompletion = NEGATION_BEFORE_COMPLETION_PATTERNS.some((p) =>
    p.test(norm),
  );
  const claimsDone =
    !hasNegatedCompletion &&
    !claimsFuture &&
    COMPLETION_CLAIM_PATTERNS.some((p) => p.test(norm));
  const claimsBlocked = BLOCKER_CLAIM_PATTERNS.some((p) => p.test(norm));
  const claimsInProgress = IN_PROGRESS_CLAIM_PATTERNS.some((p) => p.test(norm));

  const matchedNote = claim.explicitNoteCodes.find((code) =>
    validNoteCodes.has(code),
  );

  // Explicit citation of a non-existent task key -> LOW_EVIDENCE
  const unknownTaskKey = claim.explicitTaskKeys.find(
    (k) => !validTaskKeys.has(k),
  );
  if (unknownTaskKey && !match) {
    return {
      id: claim.id,
      claimText: claim.text,
      section: claim.section,
      verdict: 'LOW_EVIDENCE',
      confidence: 0.9,
      explanation: isEn
        ? `Task key [${unknownTaskKey}] does not exist in this project.`
        : `Mã công việc [${unknownTaskKey}] không tồn tại trong phạm vi dự án này.`,
      ...(matchedNote ? { matchedNoteCode: matchedNote } : {}),
    };
  }

  if (!match) {
    if (matchedNote) {
      return {
        id: claim.id,
        claimText: claim.text,
        section: claim.section,
        verdict: 'VERIFIED',
        confidence: 0.72,
        explanation: isEn
          ? `Matches Task Note [${matchedNote}] recorded in this period.`
          : `Khớp với ghi chú công việc [${matchedNote}] phát sinh trong kỳ.`,
        matchedNoteCode: matchedNote,
      };
    }
    return {
      id: claim.id,
      claimText: claim.text,
      section: claim.section,
      verdict: 'LOW_EVIDENCE',
      confidence: 0.75,
      explanation: isEn
        ? 'No matching task, status event, worklog, or Task Note found in this period.'
        : 'Không tìm thấy Task, sự kiện trạng thái, worklog hoặc Task Note đối ứng trong kỳ.',
    };
  }

  const task = match.task;
  const taskHasEvents = evidence.taskSnapshot.events.some(
    (e) => e.taskId === task.id,
  );
  const taskHasWorklogs = evidence.taskSnapshot.worklogs.some(
    (w) => w.taskId === task.id,
  );
  const taskHasNotes = evidence.taskNotes.some((n) => n.taskId === task.id);
  const hasActivity = taskHasEvents || taskHasWorklogs || taskHasNotes;

  // Rule 1: Author claims DONE/completed, but real Task status is NOT DONE
  if (claimsDone && task.status !== 'DONE') {
    return {
      id: claim.id,
      claimText: claim.text,
      section: claim.section,
      verdict: 'STATUS_CONFLICT',
      confidence: match.matchedByExplicitKey ? 0.94 : 0.84,
      explanation: isEn
        ? `Report states this work is completed, but [${task.key}] is currently ${task.status}.`
        : `Báo cáo nêu đã hoàn thành, nhưng trạng thái thực tế của [${task.key}] hiện là ${task.status}.`,
      matchedTaskId: task.id,
      matchedTaskKey: task.key,
      matchedTaskTitle: task.title,
      matchedTaskStatus: task.status,
      ...(matchedNote ? { matchedNoteCode: matchedNote } : {}),
      similarityScore: Number(match.similarity.toFixed(3)),
    };
  }

  // Rule 2: Author claims actively working on it, but Task is still TODO with zero worklog/events/notes
  if (claimsInProgress && task.status === 'TODO' && !hasActivity) {
    return {
      id: claim.id,
      claimText: claim.text,
      section: claim.section,
      verdict: 'STATUS_CONFLICT',
      confidence: 0.8,
      explanation: isEn
        ? `Report states this work is in progress, but [${task.key}] is still TODO with no events or worklogs in this period.`
        : `Báo cáo nêu đang triển khai, nhưng [${task.key}] vẫn ở trạng thái TODO và chưa có sự kiện hoặc worklog trong kỳ.`,
      matchedTaskId: task.id,
      matchedTaskKey: task.key,
      matchedTaskTitle: task.title,
      matchedTaskStatus: task.status,
      similarityScore: Number(match.similarity.toFixed(3)),
    };
  }

  // Rule 3: Author claims task is CANCELLED/BLOCKED vs DONE
  if (claimsBlocked && task.status === 'DONE') {
    return {
      id: claim.id,
      claimText: claim.text,
      section: claim.section,
      verdict: 'STATUS_CONFLICT',
      confidence: 0.78,
      explanation: isEn
        ? `Report states this work is blocked, but [${task.key}] is already marked DONE.`
        : `Báo cáo nêu đang bị nghẽn/chặn, nhưng [${task.key}] đã ở trạng thái DONE trên hệ thống.`,
      matchedTaskId: task.id,
      matchedTaskKey: task.key,
      matchedTaskTitle: task.title,
      matchedTaskStatus: task.status,
      similarityScore: Number(match.similarity.toFixed(3)),
    };
  }

  // Rule 4: Otherwise matched task aligns with claim
  const evidenceBits: string[] = [
    isEn ? `status ${task.status}` : `trạng thái ${task.status}`,
  ];
  if (taskHasWorklogs) {
    evidenceBits.push(isEn ? 'worklog logged' : 'có worklog trong kỳ');
  }
  if (taskHasEvents) {
    evidenceBits.push(isEn ? 'progress updated' : 'có cập nhật tiến độ');
  }
  if (taskHasNotes || matchedNote) {
    evidenceBits.push(isEn ? 'matching Task Note' : 'có Task Note đối ứng');
  }

  return {
    id: claim.id,
    claimText: claim.text,
    section: claim.section,
    verdict: 'VERIFIED',
    confidence: match.matchedByExplicitKey
      ? 0.92
      : Number(Math.min(0.9, 0.58 + match.similarity * 0.4).toFixed(2)),
    explanation: isEn
      ? `Matches [${task.key}] (${evidenceBits.join(', ')}).`
      : `Khớp với [${task.key}] (${evidenceBits.join(', ')}).`,
    matchedTaskId: task.id,
    matchedTaskKey: task.key,
    matchedTaskTitle: task.title,
    matchedTaskStatus: task.status,
    ...(matchedNote ? { matchedNoteCode: matchedNote } : {}),
    similarityScore: Number(match.similarity.toFixed(3)),
  };
}

@Injectable()
export class WorkReportDriftVerifier {
  constructor(
    private readonly embeddings: WorkReportEmbeddingClient,
    private readonly llm: WorkReportLlmClient,
  ) {}

  async verify(
    input: VerifyReportDriftInput,
  ): Promise<DriftVerificationOutput> {
    const { evidence } = input;
    const language: WorkReportAiLanguage =
      input.language === 'en' ? 'en' : 'vi';
    const summary = summarizeEvidence(evidence, input.authorUserId);
    const claims = extractReportClaims(input);

    const tasks = evidence.taskSnapshot.tasks;
    const taskByKey = new Map(tasks.map((t) => [t.key.toUpperCase(), t]));
    const validTaskKeys = new Set(taskByKey.keys());
    const validNoteCodes = new Set(
      evidence.taskNotes.map((n) => n.citationCode.toUpperCase()),
    );

    // Step 1: Vector Embedding Semantic Alignment (claims vs project task evidence cards)
    const claimTexts = claims.map((c) => c.text);
    const taskCards = tasks.map((t) => buildTaskEvidenceCard(t, evidence));
    const allTexts = [...claimTexts, ...taskCards];

    const embedded =
      allTexts.length > 0
        ? await this.embeddings.embedBatch(allTexts)
        : { vectors: [], backend: 'LOCAL_HASHED_NGRAM' as const };

    const claimVectors = embedded.vectors.slice(0, claimTexts.length);
    const taskVectors = embedded.vectors.slice(claimTexts.length);
    const matchThreshold = embedded.backend === 'REMOTE_API' ? 0.36 : 0.24;

    const topMatchesByClaim = new Map<string, CandidateMatch[]>();
    const bestMatchByClaim = new Map<string, CandidateMatch | null>();

    for (let i = 0; i < claims.length; i++) {
      const claim = claims[i];
      const explicitCandidates: CandidateMatch[] = [];
      for (const key of claim.explicitTaskKeys) {
        const task = taskByKey.get(key);
        if (task) {
          explicitCandidates.push({
            task,
            similarity: 1.0,
            matchedByExplicitKey: true,
          });
        }
      }

      // If the claim explicitly cites task key(s) that do not exist in this project
      // (e.g. [GHOST-999]), do not fuzzily attach it to an unrelated project task.
      const hasOnlyUnknownExplicitKeys =
        claim.explicitTaskKeys.length > 0 && explicitCandidates.length === 0;

      const cVec = claimVectors[i] ?? [];
      const semanticCandidates: CandidateMatch[] = [];
      if (!hasOnlyUnknownExplicitKeys) {
        for (let j = 0; j < tasks.length; j++) {
          const task = tasks[j];
          if (explicitCandidates.some((e) => e.task.id === task.id)) continue;
          const sim = cosineSimilarity(cVec, taskVectors[j] ?? []);
          if (sim >= matchThreshold) {
            semanticCandidates.push({
              task,
              similarity: sim,
              matchedByExplicitKey: false,
            });
          }
        }
        semanticCandidates.sort((a, b) => b.similarity - a.similarity);
      }

      const combined = [...explicitCandidates, ...semanticCandidates].slice(
        0,
        3,
      );
      topMatchesByClaim.set(claim.id, combined);
      bestMatchByClaim.set(claim.id, combined[0] ?? null);
    }

    // Step 2: Symbolic baseline classification (fast, deterministic, always available)
    const symbolicResults = claims.map((claim) =>
      classifyClaimSymbolically(
        claim,
        bestMatchByClaim.get(claim.id) ?? null,
        evidence,
        validTaskKeys,
        validNoteCodes,
        language,
      ),
    );

    // Step 3: Optional LLM NLI refinement (strictly guarded by WorkNoteLlmSecurityGateway)
    let finalClaims = symbolicResults;
    let mode: WorkReportAiMode = 'SYMBOLIC_FALLBACK';
    let security: SecurityReport | undefined;

    if (claims.length > 0 && tasks.length > 0) {
      const llmRefined = await this.refineClaimsWithLlmNli(
        claims,
        topMatchesByClaim,
        symbolicResults,
        evidence,
        language,
      );
      if (llmRefined) {
        finalClaims = llmRefined.claims;
        mode = 'LLM_HYBRID';
        security = llmRefined.security;
      }
    }

    // Step 4: Hidden Blocker & Overdue Omission Detection (Symbolic + Semantic coverage)
    const hiddenBlockers = this.detectHiddenBlockers(
      input,
      claims,
      finalClaims,
      claimVectors,
      tasks,
      taskVectors,
      embedded.backend,
      language,
    );

    const counts: DriftVerificationCounts = {
      verified: finalClaims.filter((c) => c.verdict === 'VERIFIED').length,
      statusConflict: finalClaims.filter((c) => c.verdict === 'STATUS_CONFLICT')
        .length,
      hiddenBlocker: hiddenBlockers.length,
      lowEvidence: finalClaims.filter((c) => c.verdict === 'LOW_EVIDENCE')
        .length,
    };

    const overallVerdict: WorkReportOverallVerdict =
      counts.statusConflict > 0 || counts.hiddenBlocker > 0
        ? counts.statusConflict + counts.hiddenBlocker >= 2
          ? 'HIGH_DRIFT'
          : 'NEEDS_ATTENTION'
        : counts.lowEvidence > 0 && counts.verified === 0
          ? 'NEEDS_ATTENTION'
          : 'ALIGNED';

    // Only VERIFIED claims attached to real project tasks feed into SAG typed_links!
    const verifiedTaskIds = [
      ...new Set(
        finalClaims
          .filter((c) => c.verdict === 'VERIFIED' && c.matchedTaskId)
          .map((c) => c.matchedTaskId!),
      ),
    ];

    return {
      overallVerdict,
      mode,
      embeddingBackend: embedded.backend,
      counts,
      claims: finalClaims,
      hiddenBlockers,
      verifiedTaskIds,
      evidenceSummary: summary,
      ...(security ? { security } : {}),
    };
  }

  private detectHiddenBlockers(
    input: VerifyReportDriftInput,
    claims: readonly ExtractedClaim[],
    classifiedClaims: readonly DriftClaimItem[],
    claimVectors: readonly number[][],
    allTasks: readonly WorkReportTaskEvidenceItem[],
    taskVectors: readonly number[][],
    embeddingBackend: 'REMOTE_API' | 'LOCAL_HASHED_NGRAM',
    language: WorkReportAiLanguage,
  ): HiddenBlockerItem[] {
    const isEn = language === 'en';
    const normalizedAuthor = input.authorUserId.toLowerCase();
    const fullTextUpper =
      `${input.title} ${input.contentMarkdown} ${input.legacyFields?.blockers ?? ''}`.toUpperCase();

    const riskTasks = allTasks.filter(
      (t) =>
        t.assigneeId === normalizedAuthor &&
        (t.isBlocked || t.isOverdue) &&
        t.status !== 'DONE' &&
        t.status !== 'CANCELLED',
    );

    const taskIndexById = new Map(allTasks.map((t, idx) => [t.id, idx]));
    const coveredByClaimTaskIds = new Set(
      classifiedClaims
        .filter((c) => c.matchedTaskId)
        .map((c) => c.matchedTaskId!),
    );
    const coverageThreshold = embeddingBackend === 'REMOTE_API' ? 0.38 : 0.22;

    const hidden: HiddenBlockerItem[] = [];
    for (const task of riskTasks) {
      const mentionedExplicitly = fullTextUpper.includes(
        task.key.toUpperCase(),
      );
      if (mentionedExplicitly || coveredByClaimTaskIds.has(task.id)) {
        continue;
      }

      const taskIdx = taskIndexById.get(task.id);
      const tVec = taskIdx !== undefined ? (taskVectors[taskIdx] ?? []) : [];
      let maxSim = 0;
      for (let i = 0; i < claims.length; i++) {
        const sim = cosineSimilarity(claimVectors[i] ?? [], tVec);
        if (sim > maxSim) maxSim = sim;
      }
      if (maxSim >= coverageThreshold) {
        continue;
      }

      const reasonParts: string[] = [];
      if (task.isBlocked) {
        reasonParts.push(isEn ? 'is BLOCKED' : 'đang ở trạng thái BLOCKED');
      }
      if (task.isOverdue && task.dueDate) {
        reasonParts.push(
          isEn
            ? `is overdue (due ${task.dueDate.slice(0, 10)})`
            : `đã quá hạn (${task.dueDate.slice(0, 10)})`,
        );
      }

      hidden.push({
        taskId: task.id,
        taskKey: task.key,
        title: task.title,
        status: task.status,
        priority: task.priority,
        dueDate: task.dueDate,
        isBlocked: task.isBlocked,
        isOverdue: task.isOverdue,
        reason: isEn
          ? `Assigned task [${task.key}] ${reasonParts.join(' and ')}, but was omitted from the report.`
          : `Đầu việc [${task.key}] được giao cho tác giả ${reasonParts.join(' và ')} nhưng chưa được đề cập trong báo cáo.`,
      });
    }

    return hidden;
  }

  private async refineClaimsWithLlmNli(
    claims: readonly ExtractedClaim[],
    topMatchesByClaim: ReadonlyMap<string, CandidateMatch[]>,
    symbolicBaseline: readonly DriftClaimItem[],
    evidence: WorkReportCollectedEvidence,
    language: WorkReportAiLanguage,
  ): Promise<{ claims: DriftClaimItem[]; security: SecurityReport } | null> {
    const payload = claims.map((c) => {
      const candidates = topMatchesByClaim.get(c.id) ?? [];
      return {
        id: c.id,
        section: c.section,
        claim: c.text,
        candidates: candidates.map((m) => ({
          taskId: m.task.id,
          taskKey: m.task.key,
          title: m.task.title,
          status: m.task.status,
          dueDate: m.task.dueDate,
          similarity: Number(m.similarity.toFixed(3)),
          recentEvents: evidence.taskSnapshot.events
            .filter((e) => e.taskId === m.task.id)
            .slice(0, 3)
            .map((e) => ({
              type: e.eventType,
              from: e.fromStatus ?? null,
              to: e.toStatus ?? null,
            })),
          loggedMinutes: evidence.taskSnapshot.worklogs
            .filter((w) => w.taskId === m.task.id)
            .reduce((acc, w) => acc + w.minutes, 0),
        })),
      };
    });

    const messages: AgentMessage[] = [
      {
        role: 'system',
        content: [
          'You are Continuum AI Claim-Evidence NLI Verifier.',
          'Evaluate each periodic report claim strictly against its candidate Task evidence.',
          'Classify each claim into exactly one verdict:',
          '- VERIFIED: Claim matches candidate task status/events/worklogs.',
          '- STATUS_CONFLICT: Claim asserts completion or progress contradicting actual task status (e.g. says done/completed while task is IN_PROGRESS, TODO, or BLOCKED).',
          '- LOW_EVIDENCE: No candidate task supports the claim or candidate is unrelated.',
          `Return strictly valid JSON: {"results":[{"id":"claim-1","verdict":"VERIFIED|STATUS_CONFLICT|LOW_EVIDENCE","matchedTaskKey":"KEY-1"|null,"confidence":0.0-1.0,"explanation":"${language === 'en' ? 'short English explanation' : 'short Vietnamese explanation'}"}]}`,
        ].join('\n'),
      },
      {
        role: 'user',
        content: JSON.stringify({ claims: payload }),
      },
    ];

    const taskByKey = new Map(
      evidence.taskSnapshot.tasks.map((t) => [t.key.toUpperCase(), t]),
    );

    const llmRes = await this.llm.completeJson<
      Array<{
        id: string;
        verdict: 'VERIFIED' | 'STATUS_CONFLICT' | 'LOW_EVIDENCE';
        matchedTaskKey: string | null;
        confidence: number;
        explanation: string;
      }>
    >(messages, 'drift-nli', (parsed) => {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      const rows = (parsed as Record<string, unknown>).results;
      if (!Array.isArray(rows) || rows.length === 0) return null;
      const out: Array<{
        id: string;
        verdict: 'VERIFIED' | 'STATUS_CONFLICT' | 'LOW_EVIDENCE';
        matchedTaskKey: string | null;
        confidence: number;
        explanation: string;
      }> = [];
      for (const r of rows) {
        if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
        const rec = r as Record<string, unknown>;
        const id = typeof rec.id === 'string' ? rec.id : '';
        const verdict = rec.verdict;
        const explanation =
          typeof rec.explanation === 'string' ? rec.explanation.trim() : '';
        if (
          !id ||
          !explanation ||
          (verdict !== 'VERIFIED' &&
            verdict !== 'STATUS_CONFLICT' &&
            verdict !== 'LOW_EVIDENCE')
        ) {
          continue;
        }
        const rawConf =
          typeof rec.confidence === 'number' && Number.isFinite(rec.confidence)
            ? Math.max(0, Math.min(1, rec.confidence))
            : 0.75;
        const matchedTaskKey =
          typeof rec.matchedTaskKey === 'string' && rec.matchedTaskKey.trim()
            ? rec.matchedTaskKey.trim().toUpperCase()
            : null;
        out.push({
          id,
          verdict,
          matchedTaskKey,
          confidence: Number(rawConf.toFixed(2)),
          explanation: explanation.slice(0, 400),
        });
      }
      return out.length > 0 ? out : null;
    });

    if (!llmRes) return null;

    const llmById = new Map(llmRes.data.map((r) => [r.id, r]));
    const merged: DriftClaimItem[] = symbolicBaseline.map((base) => {
      const llmRow = llmById.get(base.id);
      if (!llmRow) return base;
      const matchedTask = llmRow.matchedTaskKey
        ? taskByKey.get(llmRow.matchedTaskKey)
        : undefined;
      // Neuro-symbolic guardrail: never let LLM downgrade an explicit DONE vs non-DONE symbolic conflict.
      if (
        base.verdict === 'STATUS_CONFLICT' &&
        base.confidence >= 0.9 &&
        llmRow.verdict === 'VERIFIED'
      ) {
        return base;
      }
      return {
        ...base,
        verdict: llmRow.verdict,
        confidence: llmRow.confidence,
        explanation: llmRow.explanation,
        ...(matchedTask
          ? {
              matchedTaskId: matchedTask.id,
              matchedTaskKey: matchedTask.key,
              matchedTaskTitle: matchedTask.title,
              matchedTaskStatus: matchedTask.status,
            }
          : {}),
      };
    });

    return { claims: merged, security: llmRes.security };
  }
}
