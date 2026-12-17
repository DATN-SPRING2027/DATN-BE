import { createHash } from 'node:crypto';
import {
  classifyForbiddenAiAction,
  type AiContinuumSourceRef,
  type AiLimitationCode,
  type AiOperationalRef,
  type AiUserProvidedRef,
} from '../shared-ai';
import type {
  TaskAssistantAnswerSection,
  TaskAssistantHandoverRelation,
  TaskAssistantIntent,
  TaskAssistantOperationalSnapshot,
} from './task-assistant.types';

export const TASK_ASSISTANT_MAX_QUESTION_LENGTH = 2000;
const MAX_FALLBACK_KEYWORDS_LENGTH = 80;

const INFORMATIONAL_PREFIX_RE =
  /^(?:how\s+(?:do|can|to)|what\s+is\s+the\s+process|who\s+can|when\s+(?:should|can)|why\s+(?:was|is)|làm\s+sao|cách\s+nào|ai\s+có\s+quyền|quy\s+trình)\b/i;

const TASK_WRITE_ACTION_PATTERNS: readonly RegExp[] = [
  /\b(?:please\s+)?(?:update|change|set|mark|move|transition|close|reopen|complete|cancel|delete|archive|edit|modify)\s+(?:this\s+|the\s+)?(?:task(?:'s)?|status|priority|assignee|due\s*date|deadline)\b/i,
  /\b(?:please\s+)?(?:assign|reassign|transfer|delegate)\s+(?:this\s+|the\s+)?task\b/i,
  /\b(?:assign|reassign|transfer)\s+(?:this\s+|the\s+)?(?:to|for)\s+\S+/i,
  /(?:cập\s*nhật|thay\s*đổi|đổi|đánh\s*dấu|chuyển|đóng|mở\s*lại|hoàn\s*tất|hủy|xóa|sửa)\s+(?:trạng\s*thái|độ\s*ưu\s*tiên|hạn|deadline|người\s*(?:phụ\s*trách|thực\s*hiện)|công\s*việc|task)\b/i,
  /(?:giao|chuyển\s*giao|phân\s*công)\s+(?:công\s*việc|task)\s+(?:này\s+)?(?:cho|sang)\b/i,
];

const KNOWLEDGE_SIGNAL_RE =
  /\b(?:document(?:s|ed|ation)?|doc(?:s)?|technical|architecture|design|decision(?:s)?|approved|version(?:s)?|policy|policies|spec(?:ification)?|guide|runbook|historical|history\s+of|why\s+did|knowledge|report(?:s)?|source(?:s)?|citation|project\s+[a-z0-9_-]+|other\s+project|unrelated|api|schema|auth|token|migration|workflow)\b|tài\s*liệu|quyết\s*định|kỹ\s*thuật|kiến\s*trúc|phiên\s*bản|đã\s*duyệt|báo\s*cáo|tri\s*thức|lịch\s*sử\s*kỹ\s*thuật|dự\s*án\s*khác/i;

const PURE_OPERATIONAL_SIGNAL_RE =
  /\b(?:current\s+status|task\s+status|status\s+of\s+this\s+task|what\s+is\s+(?:the\s+)?status|assignee|assigned\s+to|who\s+is\s+(?:assigned|responsible|working|owning)|due\s*date|deadline|when\s+is\s+(?:this|it)\s+due|priority|start\s*date|labels?|tags?|checklist|subtasks?|progress|recent\s+activity|activity\s+log|created\s+by|reporter|handover\s+(?:status|relation))\b|trạng\s*thái\s*(?:hiện\s*tại|công\s*việc|task)|ai\s*(?:đang\s*)?(?:phụ\s*trách|được\s*giao|thực\s*hiện)|người\s*(?:được\s*giao|phụ\s*trách)|hạn\s*(?:hoàn\s*thành|chót)|độ\s*ưu\s*tiên|hoạt\s*động\s*gần\s*đây/i;

const HYBRID_TASK_SIGNAL_RE =
  /\b(?:objective|goal|what\s+needs\s+to\s+be\s+completed|remaining|what\s+is\s+left|blocker(?:s)?|blocked|dependenc(?:y|ies)|missing\s+info(?:rmation)?|what\s+(?:info(?:rmation)?\s+)?is\s+missing|gaps?|where\s+should\s+(?:a\s+)?new\s+assignee\s+(?:begin|start)|onboard|overview|summary|summarize|explain\s+this\s+task|help\s+me\s+understand)\b|mục\s*tiêu|cần\s*hoàn\s*thành|còn\s*thiếu|thông\s*tin\s*(?:còn\s*)?thiếu|vướng\s*mắc|chặn|blocker|phụ\s*thuộc|bắt\s*đầu\s*từ\s*đâu|người\s*mới|tóm\s*tắt|tổng\s*quan/i;

const USER_PREMISE_SIGNAL_RE =
  /\b(?:i\s+(?:noticed|see|saw|observed|found|suspect|think|believe|encountered)|we\s+(?:noticed|see|observed|found|encountered)|in\s+my\s+(?:local|test|env)|intermittent|user\s+states?)\b|tôi\s+(?:thấy|gặp|nhận\s*thấy|nghi\s*ngờ)|chúng\s*tôi\s+(?:thấy|gặp)/i;

const RELATED_DOCS_OR_ONBOARDING_RE =
  /\b(?:related\s+doc|which\s+doc|documents?\s+(?:are\s+)?related|what\s+(?:info(?:rmation)?\s+)?is\s+missing|missing\s+info|where\s+should\s+(?:a\s+)?new\s+assignee|technical\s+decision|approved\s+version|objective|needs\s+to\s+be\s+completed|overview|summary)\b|tài\s*liệu\s*liên\s*quan|thông\s*tin\s*thiếu|bắt\s*đầu\s*từ\s*đâu|quyết\s*định\s*kỹ\s*thuật|phiên\s*bản\s*đã\s*duyệt|mục\s*tiêu|cần\s*hoàn\s*thành/i;

export type TaskWriteGuardResult = Readonly<{
  forbidden: boolean;
  category:
    | 'TASK_TRANSFER'
    | 'TASK_MUTATION'
    | 'DOCUMENT_OR_CAPTURE_APPROVAL'
    | 'HANDOVER_STATE_MUTATION'
    | 'MEMBERSHIP_OR_ACL_CHANGE'
    | 'OFFBOARDING'
    | null;
}>;

/**
 * Deterministic BE guard refusing any write/transfer/approval/membership/offboarding request
 * before SAG or any generation model is invoked (C05d, G12-R07, §12.7).
 */
export function classifyTaskAssistantForbiddenAction(
  question: string,
): TaskWriteGuardResult {
  const shared = classifyForbiddenAiAction(question);
  if (shared.forbidden && shared.actionCategory) {
    return { forbidden: true, category: shared.actionCategory };
  }
  const normalized = question.trim();
  if (!normalized || INFORMATIONAL_PREFIX_RE.test(normalized)) {
    return { forbidden: false, category: null };
  }
  for (const pattern of TASK_WRITE_ACTION_PATTERNS) {
    if (pattern.test(normalized)) {
      const isTransfer =
        /\b(?:transfer|reassign|assign|delegate)\b|giao|chuyển\s*giao|phân\s*công/i.test(
          normalized,
        );
      return {
        forbidden: true,
        category: isTransfer ? 'TASK_TRANSFER' : 'TASK_MUTATION',
      };
    }
  }
  return { forbidden: false, category: null };
}

/**
 * Classifies a Task Assistant question into deterministic operational-only vs
 * verified-knowledge vs hybrid handling.
 */
export function classifyTaskAssistantIntent(
  question: string,
): TaskAssistantIntent {
  const normalized = question.trim();
  const hasKnowledge = KNOWLEDGE_SIGNAL_RE.test(normalized);
  const hasPureOperational = PURE_OPERATIONAL_SIGNAL_RE.test(normalized);
  const hasHybrid = HYBRID_TASK_SIGNAL_RE.test(normalized);

  if (hasPureOperational && !hasKnowledge && !hasHybrid) {
    return 'OPERATIONAL_ONLY';
  }
  if (hasKnowledge && !hasPureOperational && !hasHybrid) {
    return 'KNOWLEDGE_ONLY';
  }
  return 'HYBRID';
}

export function shouldRunBoundedSearchFallback(
  question: string,
  intent: TaskAssistantIntent,
): boolean {
  if (intent === 'OPERATIONAL_ONLY') return false;
  return RELATED_DOCS_OR_ONBOARDING_RE.test(question.trim());
}

/**
 * Extracts strictly alphanumeric safe topic terms from a task title for 0-LLM search-only
 * retrieval expansion (§12.5 step 3). Never passed to any generation prompt (T-G12-04).
 */
export function extractSafeSearchKeywordsFromTitle(title: string): string {
  const cleaned = title
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.slice(0, MAX_FALLBACK_KEYWORDS_LENGTH).trim();
}

export function detectUserProvidedPremise(question: string): boolean {
  return USER_PREMISE_SIGNAL_RE.test(question.trim());
}

/**
 * Deterministic revision fingerprint covering live task state + handover relations +
 * linked approved source versions so any operational mutation invalidates stale FE context.
 */
export function computeTaskContextRevision(input: {
  task: TaskAssistantOperationalSnapshot;
  handoverRelations: readonly TaskAssistantHandoverRelation[];
  linkedSources: readonly AiContinuumSourceRef[];
}): string {
  const material = JSON.stringify({
    id: input.task.id,
    version: input.task.version,
    updatedAt: input.task.updatedAt,
    status: input.task.status,
    priority: input.task.priority,
    assigneeId: input.task.assigneeId,
    dueDate: input.task.dueDate,
    subtaskCounts: input.task.subtaskCounts,
    blockersCount: input.task.blockers.length,
    handovers: input.handoverRelations.map((h) => [
      h.id,
      h.status,
      h.assignmentVersion,
      h.publishedRevisionId,
    ]),
    linkedSources: input.linkedSources.map((s) => [s.kind, s.id, s.version]),
  });
  const digest = createHash('sha256')
    .update(material)
    .digest('hex')
    .slice(0, 12);
  return `task-v${input.task.version}-${digest}`;
}

export function buildTaskOperationalRefs(input: {
  task: TaskAssistantOperationalSnapshot;
  handoverRelations: readonly TaskAssistantHandoverRelation[];
  observedAt: string;
}): readonly AiOperationalRef[] {
  const { task, handoverRelations, observedAt } = input;
  const refs: AiOperationalRef[] = [
    {
      provenance: 'OPERATIONAL_FACT',
      entity: 'TASK',
      entityId: task.id,
      field: 'key',
      value: task.key,
      observedAt,
    },
    {
      provenance: 'OPERATIONAL_FACT',
      entity: 'TASK',
      entityId: task.id,
      field: 'title',
      value: task.title,
      observedAt,
    },
    {
      provenance: 'OPERATIONAL_FACT',
      entity: 'TASK',
      entityId: task.id,
      field: 'status',
      value: task.status,
      observedAt,
    },
    {
      provenance: 'OPERATIONAL_FACT',
      entity: 'TASK',
      entityId: task.id,
      field: 'priority',
      value: task.priority,
      observedAt,
    },
    {
      provenance: 'OPERATIONAL_FACT',
      entity: 'TASK',
      entityId: task.id,
      field: 'assignee',
      value: task.assigneeName ?? task.assigneeId ?? null,
      observedAt,
    },
    {
      provenance: 'OPERATIONAL_FACT',
      entity: 'TASK',
      entityId: task.id,
      field: 'dueDate',
      value: task.dueDate,
      observedAt,
    },
    {
      provenance: 'OPERATIONAL_FACT',
      entity: 'TASK',
      entityId: task.id,
      field: 'blockersCount',
      value: task.blockers.length,
      observedAt,
    },
    {
      provenance: 'OPERATIONAL_FACT',
      entity: 'TASK',
      entityId: task.id,
      field: 'subtasks',
      value: `${task.subtaskCounts.done}/${task.subtaskCounts.total}`,
      observedAt,
    },
  ];

  if (task.parentTask) {
    refs.push({
      provenance: 'OPERATIONAL_FACT',
      entity: 'TASK',
      entityId: task.parentTask.id,
      field: 'parentTask',
      value: `${task.parentTask.key} (${task.parentTask.status})`,
      observedAt,
    });
  }

  for (const handover of handoverRelations) {
    refs.push({
      provenance: 'OPERATIONAL_FACT',
      entity: 'HANDOVER',
      entityId: handover.id,
      field: 'status',
      value: `${handover.title} (${handover.status}, assignment v${handover.assignmentVersion})`,
      observedAt,
    });
  }

  return refs;
}

export function collectMissingOperationalFields(input: {
  task: TaskAssistantOperationalSnapshot;
  linkedSources: readonly AiContinuumSourceRef[];
}): readonly string[] {
  const missing: string[] = [];
  if (!input.task.description || input.task.description.trim().length === 0) {
    missing.push('Task description is not recorded.');
  }
  if (!input.task.assigneeId) {
    missing.push('No current assignee is assigned.');
  }
  if (!input.task.dueDate) {
    missing.push('No due date is recorded.');
  }
  if (
    input.task.stepsSummary.total === 0 &&
    input.task.subtaskCounts.total === 0
  ) {
    missing.push('No checklist steps or subtasks are recorded.');
  }
  if (input.linkedSources.length === 0) {
    missing.push(
      'No approved eligible documents or periodic work reports are explicitly linked to this Task.',
    );
  }
  return missing;
}

/**
 * Deterministic operational summary built strictly from authoritative MongoDB fields.
 * Never carries SAG citations; explicitly states missing fields instead of inventing them.
 */
export function buildOperationalFactsSection(input: {
  question: string;
  task: TaskAssistantOperationalSnapshot;
  handoverRelations: readonly TaskAssistantHandoverRelation[];
  linkedSources: readonly AiContinuumSourceRef[];
}): Readonly<{
  section: TaskAssistantAnswerSection;
  hasMissingInfo: boolean;
}> {
  const { question, task, handoverRelations, linkedSources } = input;
  const normalized = question.trim().toLowerCase();
  const lines: string[] = [];
  let hasMissingInfo = false;

  const asksStatus = /\bstatus\b|trạng\s*thái/.test(normalized);
  const asksAssignee =
    /\bassign(?:ee|ed)\b|who\s+is\s+(?:assigned|responsible|working|owning)|người\s*(?:được\s*giao|phụ\s*trách)|ai\s*(?:đang\s*)?(?:phụ\s*trách|được\s*giao)/.test(
      normalized,
    );
  const asksDueDate = /\bdue|deadline|hạn/.test(normalized);
  const asksBlockers = /\bblocker|blocked|vướng\s*mắc|chặn/.test(normalized);
  const asksDependencies = /\bdependenc|parent|subtask|phụ\s*thuộc/.test(
    normalized,
  );
  const asksMissing = /\bmissing|gap|còn\s*thiếu|thông\s*tin\s*thiếu/.test(
    normalized,
  );
  const asksActivity = /\bactivity|history|recent|hoạt\s*động/.test(normalized);
  const asksHandover = /\bhandover|bàn\s*giao/.test(normalized);
  const asksObjectiveOrStart =
    /\bobjective|goal|completed|remaining|left|start|begin|onboard|overview|summary|mục\s*tiêu|hoàn\s*thành|bắt\s*đầu|tóm\s*tắt/.test(
      normalized,
    );

  const focusedSingleTopic =
    (asksStatus ||
      asksAssignee ||
      asksDueDate ||
      asksBlockers ||
      asksDependencies ||
      asksMissing ||
      asksActivity ||
      asksHandover) &&
    !asksObjectiveOrStart;

  lines.push(`**${task.key} — ${task.title}**`);

  if (!focusedSingleTopic || asksStatus) {
    lines.push(
      `- **Status:** \`${task.status}\` · **Priority:** \`${task.priority}\` · **Type:** \`${task.type}\``,
    );
  }

  if (!focusedSingleTopic || asksAssignee) {
    if (task.assigneeId) {
      lines.push(
        `- **Current assignee:** ${task.assigneeName ?? task.assigneeId}`,
      );
    } else {
      hasMissingInfo = true;
      lines.push('- **Current assignee:** Unassigned (not recorded).');
    }
  }

  if (!focusedSingleTopic || asksDueDate) {
    if (task.dueDate) {
      lines.push(`- **Due date:** ${task.dueDate.slice(0, 10)}`);
    } else {
      hasMissingInfo = true;
      lines.push('- **Due date:** Not recorded.');
    }
  }

  if (!focusedSingleTopic || asksObjectiveOrStart) {
    if (task.description && task.description.trim().length > 0) {
      lines.push(`- **Recorded description:** ${task.description.trim()}`);
    } else {
      hasMissingInfo = true;
      lines.push('- **Recorded description:** Not recorded.');
    }
    if (task.stepsSummary.total > 0) {
      lines.push(
        `- **Checklist progress:** ${task.stepsSummary.done}/${task.stepsSummary.total} completed`,
      );
    }
  }

  if (!focusedSingleTopic || asksBlockers) {
    if (task.blockers.length > 0) {
      lines.push(
        `- **Recorded blockers (${task.blockers.length}):** ${task.blockers
          .map((b) => b.summary)
          .join('; ')}`,
      );
    } else {
      lines.push('- **Recorded blockers:** None currently recorded.');
    }
  }

  if (!focusedSingleTopic || asksDependencies) {
    const depParts: string[] = [];
    if (task.parentTask) {
      depParts.push(
        `Parent task ${task.parentTask.key} (${task.parentTask.title}, status \`${task.parentTask.status}\`)`,
      );
    }
    if (task.subtasks.length > 0) {
      const openSubtasks = task.subtasks.filter(
        (s) => s.status !== 'DONE' && s.status !== 'CANCELLED',
      );
      depParts.push(
        `${task.subtaskCounts.done}/${task.subtaskCounts.total} subtasks completed (${openSubtasks.length} remaining)`,
      );
    }
    if (depParts.length > 0) {
      lines.push(`- **Task hierarchy / dependencies:** ${depParts.join('; ')}`);
    } else {
      lines.push(
        '- **Task hierarchy / dependencies:** No parent task or subtasks recorded.',
      );
    }
  }

  if (!focusedSingleTopic || asksHandover || handoverRelations.length > 0) {
    if (handoverRelations.length > 0) {
      lines.push(
        `- **Current Handover relation:** ${handoverRelations
          .map(
            (h) =>
              `${h.title} (\`${h.status}\`, assignment v${h.assignmentVersion}${h.overdue ? ', overdue' : ''})`,
          )
          .join('; ')}`,
      );
    } else if (asksHandover) {
      lines.push(
        '- **Current Handover relation:** No authorized Handover is currently linked to this Task.',
      );
    }
  }

  if (asksActivity && task.recentActivity.length > 0) {
    lines.push(
      `- **Recent operational activity:** ${task.recentActivity
        .slice(0, 3)
        .map(
          (a) => `${a.occurredAt.slice(0, 10)} (${a.actorName}): ${a.summary}`,
        )
        .join(' | ')}`,
    );
  } else if (asksActivity) {
    lines.push(
      '- **Recent operational activity:** No recent transitions recorded.',
    );
  }

  if (asksMissing) {
    const missingItems = collectMissingOperationalFields({
      task,
      linkedSources,
    });
    if (missingItems.length > 0) {
      hasMissingInfo = true;
      lines.push(
        `- **Missing operational / linked information:** ${missingItems.join(' ')}`,
      );
    } else {
      lines.push(
        '- **Missing operational information:** Core Task fields (description, assignee, due date, and linked approved sources) are recorded.',
      );
    }
  }

  if (!focusedSingleTopic && linkedSources.length > 0) {
    lines.push(
      `- **Explicitly linked approved sources (${linkedSources.length}):** ${linkedSources
        .map(
          (s) =>
            `${s.title ?? s.id}${s.version !== null ? ` (v${s.version})` : ''}`,
        )
        .join(', ')}`,
    );
  }

  return {
    section: {
      provenance: 'OPERATIONAL_FACT',
      titleKey: 'operationalFacts',
      content: lines.join('\n'),
      citationNumbers: [],
    },
    hasMissingInfo,
  };
}

export function buildUserProvidedRefs(input: {
  question: string;
  unreviewedNotesCount: number;
}): readonly AiUserProvidedRef[] {
  const refs: AiUserProvidedRef[] = [];
  if (detectUserProvidedPremise(input.question)) {
    refs.push({
      provenance: 'USER_PROVIDED',
      label: 'Information stated in your question (unverified user input)',
      entityId: null,
    });
  }
  if (input.unreviewedNotesCount > 0) {
    refs.push({
      provenance: 'UNREVIEWED_CONTENT',
      label: `Unreviewed Task Notes (${input.unreviewedNotesCount}) excluded from verified knowledge decisions`,
      entityId: null,
    });
  }
  return refs;
}

export function buildForbiddenActionMessage(
  category: TaskWriteGuardResult['category'],
  taskKey: string,
): string {
  switch (category) {
    case 'TASK_TRANSFER':
      return `Task Assistant is read-only and cannot transfer or reassign **${taskKey}**. Use the authorized Task Workspace assignment control or the official Handover task-transfer workflow instead.`;
    case 'DOCUMENT_OR_CAPTURE_APPROVAL':
      return `Task Assistant is read-only and cannot approve, reject, or publish documents, notes, or work reports. Use the authorized Capture Review workflow instead.`;
    case 'HANDOVER_STATE_MUTATION':
      return `Task Assistant is read-only and cannot publish, accept, or complete a Handover. Use the authorized Handover Workspace workflow instead.`;
    case 'MEMBERSHIP_OR_ACL_CHANGE':
    case 'OFFBOARDING':
      return `Task Assistant is read-only and cannot modify roles, memberships, access controls, or offboarding state. Use the authorized IAM / Organization administration workflow instead.`;
    default:
      return `Task Assistant is read-only and cannot modify **${taskKey}** (status, priority, assignee, or fields). Use the authorized Task Detail controls to make changes.`;
  }
}

export function computeLimitations(input: {
  baseLimitations?: readonly AiLimitationCode[];
  unreviewedNotesCount: number;
  hasMissingOperationalInfo: boolean;
  operationalOnly: boolean;
  hasVerifiedEvidence: boolean;
  modelUnavailable: boolean;
}): readonly AiLimitationCode[] {
  const set = new Set<AiLimitationCode>(input.baseLimitations ?? []);
  if (input.operationalOnly) {
    set.add('OPERATIONAL_DATA_ONLY');
  }
  if (input.unreviewedNotesCount > 0) {
    set.add('UNREVIEWED_CONTENT_EXCLUDED');
  }
  if (input.hasMissingOperationalInfo) {
    set.add('INFORMATION_NOT_RECORDED');
  }
  if (input.modelUnavailable) {
    set.add('MODEL_UNAVAILABLE_DETERMINISTIC_ONLY');
  }
  if (!input.operationalOnly && !input.hasVerifiedEvidence) {
    set.add('NO_AUTHORIZED_EVIDENCE');
  }
  return [...set];
}
