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
  /\b(?:objective|goal|requirements?|what\s+(?:does\s+this\s+task\s+)?require|what\s+is\s+this\s+task\s+about|what\s+to\s+do|scope|details?|describe|what\s+needs\s+to\s+be\s+completed|remaining|what\s+is\s+left|blocker(?:s)?|blocked|dependenc(?:y|ies)|missing\s+info(?:rmation)?|what\s+(?:info(?:rmation)?\s+)?is\s+missing|gaps?|where\s+should\s+(?:a\s+)?new\s+assignee\s+(?:begin|start)|onboard|overview|summary|summarize|explain\s+this\s+task|help\s+me\s+understand)\b|mục\s*tiêu|yêu\s*cầu|cần\s*làm|làm\s*gì|nhiệm\s*vụ|nội\s*dung|chi\s*tiết|mô\s*tả|giải\s*thích|triển\s*khai|cần\s*hoàn\s*thành|còn\s*thiếu|thông\s*tin\s*(?:còn\s*)?thiếu|vướng\s*mắc|chặn|blocker|phụ\s*thuộc|bắt\s*đầu\s*từ\s*đâu|người\s*mới|tóm\s*tắt|tổng\s*quan/i;

const USER_PREMISE_SIGNAL_RE =
  /\b(?:i\s+(?:noticed|see|saw|observed|found|suspect|think|believe|encountered)|we\s+(?:noticed|see|observed|found|encountered)|in\s+my\s+(?:local|test|env)|intermittent|user\s+states?)\b|tôi\s+(?:thấy|gặp|nhận\s*thấy|nghi\s*ngờ)|chúng\s*tôi\s+(?:thấy|gặp)/i;

const RELATED_DOCS_OR_ONBOARDING_RE =
  /\b(?:related\s+doc|which\s+doc|documents?\s+(?:are\s+)?related|what\s+(?:info(?:rmation)?\s+)?is\s+missing|missing\s+info|where\s+should\s+(?:a\s+)?new\s+assignee|technical\s+decision|approved\s+version|objective|goal|requirements?|what\s+(?:does\s+this\s+task\s+)?require|what\s+is\s+this\s+task\s+about|what\s+to\s+do|scope|details?|describe|needs\s+to\s+be\s+completed|overview|summary)\b|tài\s*liệu\s*liên\s*quan|thông\s*tin\s*thiếu|bắt\s*đầu\s*từ\s*đâu|quyết\s*định\s*kỹ\s*thuật|phiên\s*bản\s*đã\s*duyệt|mục\s*tiêu|yêu\s*cầu|cần\s*làm|làm\s*gì|nhiệm\s*vụ|nội\s*dung|chi\s*tiết|mô\s*tả|giải\s*thích|triển\s*khai|cần\s*hoàn\s*thành|tóm\s*tắt|tổng\s*quan/i;

const GREETING_ONLY_RE =
  /^(?:hi|hello|hey|yo|alo|good\s+(?:morning|afternoon|evening)|xin\s+chào|chào(?:\s+(?:bạn|anh|chị|em|bot|ai|trợ\s*lý))?|thanks?(?:\s+you)?|cảm\s*ơn(?:\s+(?:bạn|nhiều))?|ok(?:ay)?)(?:[\s,!?.~]*)$/i;

const VIETNAMESE_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

const VIETNAMESE_ASCII_SIGNAL_RE =
  /\b(?:xin\s+chao|chao\s+(?:ban|ai|bot)|cam\s+on|yeu\s+cau|trang\s+thai|tai\s+lieu|ban\s+giao|la\s+gi|lam\s+gi|can\s+lam|nhu\s+the\s+nao|khong|bat\s+dau)\b/i;

export type TaskAssistantLanguage = 'vi' | 'en';

export function detectTaskAssistantLanguage(
  question: string,
): TaskAssistantLanguage {
  const normalized = question.trim();
  if (
    VIETNAMESE_DIACRITIC_RE.test(normalized) ||
    VIETNAMESE_ASCII_SIGNAL_RE.test(normalized)
  ) {
    return 'vi';
  }
  return 'en';
}

export function isTaskAssistantGreeting(question: string): boolean {
  return GREETING_ONLY_RE.test(question.trim());
}

export function buildGreetingSection(input: {
  question: string;
  task: TaskAssistantOperationalSnapshot;
}): TaskAssistantAnswerSection {
  const lang = detectTaskAssistantLanguage(input.question);
  const { task } = input;
  const isThanks = /^(?:thanks?|cảm\s*ơn)/i.test(input.question.trim());

  let content: string;
  if (lang === 'vi') {
    content = isThanks
      ? `Không có gì! Nếu cần kiểm tra thêm về **${task.key}** (*${task.title}*), bạn cứ hỏi bất cứ lúc nào.`
      : `Chào bạn! Tôi là Trợ lý công việc cho **${task.key}** (*${task.title}*).\n\nBạn có thể hỏi tôi về:\n- Yêu cầu và phạm vi cần thực hiện của task này\n- Trạng thái hiện tại, người phụ trách, hạn hoàn thành và các trở ngại (blockers)\n- Các tài liệu kỹ thuật đã phê duyệt liên quan hoặc hướng dẫn cho người tiếp nhận mới`;
  } else {
    content = isThanks
      ? `You're welcome! Let me know if you need anything else about **${task.key}** (*${task.title}*).`
      : `Hi! I'm the Task Assistant for **${task.key}** (*${task.title}*).\n\nYou can ask me about:\n- Requirements and scope of this task\n- Current status, assignee, due date, and blockers\n- Related approved technical documents or where a new assignee should start`;
  }

  return {
    provenance: 'OPERATIONAL_FACT',
    titleKey: 'operationalFacts',
    content,
    citationNumbers: [],
  };
}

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
  lang?: TaskAssistantLanguage;
}): readonly string[] {
  const vi = input.lang === 'vi';
  const missing: string[] = [];
  if (!input.task.description || input.task.description.trim().length === 0) {
    missing.push(
      vi
        ? 'Chưa ghi nhận mô tả chi tiết cho công việc.'
        : 'Task description is not recorded.',
    );
  }
  if (!input.task.assigneeId) {
    missing.push(
      vi
        ? 'Chưa gán người phụ trách hiện tại.'
        : 'No current assignee is assigned.',
    );
  }
  if (!input.task.dueDate) {
    missing.push(
      vi ? 'Chưa thiết lập hạn hoàn thành.' : 'No due date is recorded.',
    );
  }
  if (
    input.task.stepsSummary.total === 0 &&
    input.task.subtaskCounts.total === 0
  ) {
    missing.push(
      vi
        ? 'Chưa có checklist hoặc công việc con nào được ghi nhận.'
        : 'No checklist steps or subtasks are recorded.',
    );
  }
  if (input.linkedSources.length === 0) {
    missing.push(
      vi
        ? 'Chưa có tài liệu hoặc báo cáo định kỳ đã duyệt nào liên kết trực tiếp với công việc này.'
        : 'No approved eligible documents or periodic work reports are explicitly linked to this Task.',
    );
  }
  return missing;
}

function formatViTaskStatus(status: string): string {
  switch (status.toUpperCase()) {
    case 'TODO':
      return 'Cần làm';
    case 'IN_PROGRESS':
      return 'Đang thực hiện';
    case 'IN_REVIEW':
      return 'Đang duyệt';
    case 'BLOCKED':
      return 'Đang bị chặn';
    case 'DONE':
      return 'Hoàn thành';
    case 'CANCELLED':
      return 'Đã hủy';
    default:
      return status;
  }
}

function formatViPriority(priority: string): string {
  switch (priority.toUpperCase()) {
    case 'CRITICAL':
    case 'URGENT':
      return 'Khẩn cấp';
    case 'HIGH':
      return 'Cao';
    case 'MEDIUM':
      return 'Trung bình';
    case 'LOW':
      return 'Thấp';
    default:
      return priority;
  }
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
  const lang = detectTaskAssistantLanguage(question);
  const vi = lang === 'vi';
  const lines: string[] = [];
  let hasMissingInfo = false;

  const asksStatus = /\bstatus\b|trạng\s*thái/.test(normalized);
  const asksAssignee =
    /\bassign(?:ee|ed)\b|who\s+is\s+(?:assigned|responsible|working|owning)|người\s*(?:được\s*giao|phụ\s*trách)|ai\s*(?:đang\s*)?(?:phụ\s*trách|được\s*giao)/.test(
      normalized,
    );
  const asksDueDate = /\bdue|deadline|hạn/.test(normalized);
  const asksBlockers = /\bblocker|blocked|vướng\s*mắc|chặn|trở\s*ngại/.test(
    normalized,
  );
  const asksDependencies = /\bdependenc|parent|subtask|phụ\s*thuộc/.test(
    normalized,
  );
  const asksMissing = /\bmissing|gap|còn\s*thiếu|thông\s*tin\s*thiếu/.test(
    normalized,
  );
  const asksActivity = /\bactivity|history|recent|hoạt\s*động/.test(normalized);
  const asksHandover = /\bhandover|bàn\s*giao/.test(normalized);
  const asksObjectiveOrStart =
    /\b(?:objective|goal|requirements?|require|scope|details?|describe|completed|remaining|left|start|begin|onboard|overview|summary|what\s+to\s+do|what\s+is\s+this\s+task\s+about)\b|mục\s*tiêu|yêu\s*cầu|cần\s*làm|làm\s*gì|nhiệm\s*vụ|nội\s*dung|chi\s*tiết|mô\s*tả|giải\s*thích|triển\s*khai|hoàn\s*thành|bắt\s*đầu|tóm\s*tắt|tổng\s*quan/.test(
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

  if (!focusedSingleTopic || asksObjectiveOrStart) {
    if (task.description && task.description.trim().length > 0) {
      lines.push(
        vi
          ? `- **Yêu cầu / mô tả công việc:** ${task.description.trim()}`
          : `- **Recorded description:** ${task.description.trim()}`,
      );
    } else {
      hasMissingInfo = true;
      lines.push(
        vi
          ? '- **Yêu cầu / mô tả công việc:** Chưa được ghi nhận.'
          : '- **Recorded description:** Not recorded.',
      );
    }
    if (task.stepsSummary.total > 0) {
      lines.push(
        vi
          ? `- **Tiến độ checklist:** đã xong ${task.stepsSummary.done}/${task.stepsSummary.total} mục`
          : `- **Checklist progress:** ${task.stepsSummary.done}/${task.stepsSummary.total} completed`,
      );
    }
  }

  if (!focusedSingleTopic || asksStatus) {
    lines.push(
      vi
        ? `- **Trạng thái:** ${formatViTaskStatus(task.status)} (\`${task.status}\`) · **Ưu tiên:** ${formatViPriority(task.priority)} (\`${task.priority}\`)`
        : `- **Status:** \`${task.status}\` · **Priority:** \`${task.priority}\` · **Type:** \`${task.type}\``,
    );
  }

  if (!focusedSingleTopic || asksAssignee) {
    if (task.assigneeId) {
      lines.push(
        vi
          ? `- **Người phụ trách:** ${task.assigneeName ?? task.assigneeId}`
          : `- **Current assignee:** ${task.assigneeName ?? task.assigneeId}`,
      );
    } else {
      hasMissingInfo = true;
      lines.push(
        vi
          ? '- **Người phụ trách:** Chưa phân công.'
          : '- **Current assignee:** Unassigned (not recorded).',
      );
    }
  }

  if (!focusedSingleTopic || asksDueDate) {
    if (task.dueDate) {
      lines.push(
        vi
          ? `- **Hạn hoàn thành:** ${task.dueDate.slice(0, 10)}`
          : `- **Due date:** ${task.dueDate.slice(0, 10)}`,
      );
    } else {
      hasMissingInfo = true;
      lines.push(
        vi
          ? '- **Hạn hoàn thành:** Chưa thiết lập.'
          : '- **Due date:** Not recorded.',
      );
    }
  }

  if (asksBlockers || (!focusedSingleTopic && task.blockers.length > 0)) {
    if (task.blockers.length > 0) {
      lines.push(
        vi
          ? `- **Trở ngại đang ghi nhận (${task.blockers.length}):** ${task.blockers
              .map((b) => b.summary)
              .join('; ')}`
          : `- **Recorded blockers (${task.blockers.length}):** ${task.blockers
              .map((b) => b.summary)
              .join('; ')}`,
      );
    } else {
      lines.push(
        vi
          ? '- **Trở ngại cấu trúc (structured blockers):** Hiện chưa ghi nhận mục blocker tách riêng.'
          : '- **Recorded blockers:** None currently recorded.',
      );
    }
  }

  const hasHierarchy = Boolean(task.parentTask) || task.subtasks.length > 0;
  if (asksDependencies || (!focusedSingleTopic && hasHierarchy)) {
    const depParts: string[] = [];
    if (task.parentTask) {
      depParts.push(
        vi
          ? `Công việc cha ${task.parentTask.key} (${task.parentTask.title}, trạng thái \`${task.parentTask.status}\`)`
          : `Parent task ${task.parentTask.key} (${task.parentTask.title}, status \`${task.parentTask.status}\`)`,
      );
    }
    if (task.subtasks.length > 0) {
      const openSubtasks = task.subtasks.filter(
        (s) => s.status !== 'DONE' && s.status !== 'CANCELLED',
      );
      depParts.push(
        vi
          ? `đã hoàn thành ${task.subtaskCounts.done}/${task.subtaskCounts.total} công việc con (còn ${openSubtasks.length} mục mở)`
          : `${task.subtaskCounts.done}/${task.subtaskCounts.total} subtasks completed (${openSubtasks.length} remaining)`,
      );
    }
    if (depParts.length > 0) {
      lines.push(
        vi
          ? `- **Phân cấp / phụ thuộc:** ${depParts.join('; ')}`
          : `- **Task hierarchy / dependencies:** ${depParts.join('; ')}`,
      );
    } else {
      lines.push(
        vi
          ? '- **Phân cấp / phụ thuộc:** Không có công việc cha hoặc công việc con nào.'
          : '- **Task hierarchy / dependencies:** No parent task or subtasks recorded.',
      );
    }
  }

  if (!focusedSingleTopic || asksHandover || handoverRelations.length > 0) {
    if (handoverRelations.length > 0) {
      lines.push(
        vi
          ? `- **Gói bàn giao liên quan:** ${handoverRelations
              .map(
                (h) =>
                  `${h.title} (\`${h.status}\`, bản bàn giao v${h.assignmentVersion}${h.overdue ? ', quá hạn' : ''})`,
              )
              .join('; ')}`
          : `- **Current Handover relation:** ${handoverRelations
              .map(
                (h) =>
                  `${h.title} (\`${h.status}\`, assignment v${h.assignmentVersion}${h.overdue ? ', overdue' : ''})`,
              )
              .join('; ')}`,
      );
    } else if (asksHandover) {
      lines.push(
        vi
          ? '- **Gói bàn giao liên quan:** Công việc này hiện chưa gắn với gói bàn giao nào.'
          : '- **Current Handover relation:** No authorized Handover is currently linked to this Task.',
      );
    }
  }

  if (asksActivity && task.recentActivity.length > 0) {
    lines.push(
      (vi
        ? '- **Hoạt động gần đây:** '
        : '- **Recent operational activity:** ') +
        task.recentActivity
          .slice(0, 3)
          .map(
            (a) =>
              `${a.occurredAt.slice(0, 10)} (${a.actorName}): ${a.summary}`,
          )
          .join(' | '),
    );
  } else if (asksActivity) {
    lines.push(
      vi
        ? '- **Hoạt động gần đây:** Chưa có thay đổi trạng thái nào gần đây.'
        : '- **Recent operational activity:** No recent transitions recorded.',
    );
  }

  if (asksMissing) {
    const missingItems = collectMissingOperationalFields({
      task,
      linkedSources,
      lang,
    });
    if (missingItems.length > 0) {
      hasMissingInfo = true;
      lines.push(
        vi
          ? `- **Thông tin vận hành / liên kết còn thiếu:** ${missingItems.join(' ')}`
          : `- **Missing operational / linked information:** ${missingItems.join(' ')}`,
      );
    } else {
      lines.push(
        vi
          ? '- **Thông tin vận hành còn thiếu:** Các trường cốt lõi (mô tả, người phụ trách, hạn hoàn thành và nguồn tài liệu đã duyệt liên kết) đều đã được ghi nhận.'
          : '- **Missing operational information:** Core Task fields (description, assignee, due date, and linked approved sources) are recorded.',
      );
    }
  }

  if (!focusedSingleTopic && linkedSources.length > 0) {
    lines.push(
      (vi
        ? `- **Tài liệu đã duyệt liên kết trực tiếp (${linkedSources.length}):** `
        : `- **Explicitly linked approved sources (${linkedSources.length}):** `) +
        linkedSources
          .map(
            (s) =>
              `${s.title ?? s.id}${s.version !== null ? ` (v${s.version})` : ''}`,
          )
          .join(', '),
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
  lang: TaskAssistantLanguage = 'en',
): string {
  if (lang === 'vi') {
    switch (category) {
      case 'TASK_TRANSFER':
        return `Trợ lý công việc chỉ có quyền đọc nên không thể chuyển giao hoặc đổi người phụ trách cho **${taskKey}**. Vui lòng thực hiện trực tiếp trong màn hình Chi tiết công việc hoặc luồng Bàn giao chính thức.`;
      case 'DOCUMENT_OR_CAPTURE_APPROVAL':
        return `Trợ lý công việc chỉ có quyền đọc nên không thể phê duyệt, từ chối hoặc xuất bản tài liệu, ghi chú hay báo cáo. Vui lòng dùng quy trình Phê duyệt (Capture Review) được ủy quyền.`;
      case 'HANDOVER_STATE_MUTATION':
        return `Trợ lý công việc chỉ có quyền đọc nên không thể phát hành, chấp nhận hoặc đóng gói bàn giao. Vui lòng thao tác trực tiếp trong không gian Bàn giao (Handover Workspace).`;
      case 'MEMBERSHIP_OR_ACL_CHANGE':
      case 'OFFBOARDING':
        return `Trợ lý công việc chỉ có quyền đọc nên không thể thay đổi vai trò, thành viên, phân quyền hay trạng thái offboarding. Vui lòng sử dụng luồng quản trị IAM / Tổ chức được ủy quyền.`;
      default:
        return `Trợ lý công việc chỉ có quyền đọc nên không thể chỉnh sửa **${taskKey}** (trạng thái, độ ưu tiên, người phụ trách hoặc thông tin khác). Vui lòng thao tác trực tiếp trong màn hình Chi tiết công việc.`;
    }
  }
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
