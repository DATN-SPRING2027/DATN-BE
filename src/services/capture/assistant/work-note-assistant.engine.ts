import {
  findProtectedRanges,
  protectText,
  restoreText,
} from '../application/work-note-agent/work-note-agent.protection';
import type {
  CaptureAssistantLanguage,
  WorkNoteClarificationQuestion,
  WorkNoteDraftPayload,
  WorkNoteDraftSnapshotView,
  WorkNoteEditorSchema,
  WorkNoteMissingInfoItem,
  WorkNoteSectionId,
  WorkNoteSectionProposal,
  WorkNoteSuggestedReference,
  WorkNoteV1FieldKey,
  WorkNoteV1Fields,
} from './capture-assistant.types';
import { WORK_NOTE_SECTION_IDS } from './capture-assistant.types';

const VI_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

const SECTION_META: Readonly<
  Record<
    WorkNoteSectionId,
    {
      enHeading: string;
      viHeading: string;
      v1Field: WorkNoteV1FieldKey;
      headingAliases: readonly RegExp[];
    }
  >
> = {
  context: {
    enHeading: 'Context',
    viHeading: 'Bối cảnh',
    v1Field: 'reason',
    headingAliases: [
      /^context$/i,
      /^background$/i,
      /^bối cảnh$/i,
      /^ngữ cảnh$/i,
    ],
  },
  problem: {
    enHeading: 'Problem',
    viHeading: 'Vấn đề',
    v1Field: 'reason',
    headingAliases: [
      /^problem$/i,
      /^issue$/i,
      /^vấn đề$/i,
      /^lỗi$/i,
      /^sự cố$/i,
    ],
  },
  root_cause: {
    enHeading: 'Root Cause',
    viHeading: 'Nguyên nhân gốc',
    v1Field: 'reason',
    headingAliases: [
      /^root\s*cause$/i,
      /^cause$/i,
      /^nguyên nhân(\s*gốc)?$/i,
      /^reason$/i,
    ],
  },
  decision: {
    enHeading: 'Decision',
    viHeading: 'Quyết định kỹ thuật',
    v1Field: 'reason',
    headingAliases: [
      /^decision$/i,
      /^technical\s*decision$/i,
      /^quyết định(\s*kỹ thuật)?$/i,
    ],
  },
  solution: {
    enHeading: 'Solution',
    viHeading: 'Giải pháp',
    v1Field: 'approach',
    headingAliases: [
      /^solution$/i,
      /^action$/i,
      /^approach$/i,
      /^giải pháp$/i,
      /^hướng xử lý$/i,
      /^cách giải quyết$/i,
    ],
  },
  implementation: {
    enHeading: 'Implementation Details',
    viHeading: 'Chi tiết triển khai',
    v1Field: 'approach',
    headingAliases: [
      /^implementation(\s*details)?$/i,
      /^chi tiết triển khai$/i,
      /^triển khai$/i,
    ],
  },
  validation: {
    enHeading: 'Validation',
    viHeading: 'Kiểm thử & Xác thực',
    v1Field: 'accomplishments',
    headingAliases: [
      /^validation$/i,
      /^verification$/i,
      /^testing$/i,
      /^test(\s*results?)?$/i,
      /^kiểm thử(\s*&\s*xác thực)?$/i,
      /^xác thực$/i,
      /^accomplishments$/i,
    ],
  },
  limitations: {
    enHeading: 'Known Limitations',
    viHeading: 'Hạn chế đã biết',
    v1Field: 'accomplishments',
    headingAliases: [
      /^(known\s*)?limitations?$/i,
      /^caveats?$/i,
      /^hạn chế(\s*đã biết)?$/i,
      /^giới hạn$/i,
    ],
  },
  follow_up: {
    enHeading: 'Follow-up',
    viHeading: 'Bước tiếp theo',
    v1Field: 'accomplishments',
    headingAliases: [
      /^follow[-\s]?up$/i,
      /^next\s*steps?$/i,
      /^bước tiếp theo$/i,
      /^việc cần làm tiếp$/i,
    ],
  },
  references: {
    enHeading: 'References',
    viHeading: 'Tài liệu tham chiếu',
    v1Field: 'approach',
    headingAliases: [
      /^references?$/i,
      /^links?$/i,
      /^tài liệu tham chiếu$/i,
      /^tham chiếu$/i,
    ],
  },
};

export function detectWorkNoteLanguage(
  draft: WorkNoteDraftPayload,
  explicit?: CaptureAssistantLanguage,
): CaptureAssistantLanguage {
  if (explicit === 'en' || explicit === 'vi') return explicit;
  const combined = [
    draft.title,
    draft.contentMarkdown,
    draft.accomplishments,
    draft.approach,
    draft.reason,
  ]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join('\n');
  return VI_DIACRITIC_RE.test(combined) ? 'vi' : 'en';
}

export function sectionHeading(
  sectionId: WorkNoteSectionId,
  language: CaptureAssistantLanguage,
): string {
  return language === 'vi'
    ? SECTION_META[sectionId].viHeading
    : SECTION_META[sectionId].enHeading;
}

export function normalizeDraftSnapshot(
  draft: WorkNoteDraftPayload,
  editorSchema: WorkNoteEditorSchema,
  language: CaptureAssistantLanguage,
): WorkNoteDraftSnapshotView {
  const title = (draft.title ?? '').trim();
  if (editorSchema === 'v1_fields') {
    const v1Fields: WorkNoteV1Fields = {
      accomplishments: (draft.accomplishments ?? '').trim(),
      approach: (draft.approach ?? '').trim(),
      reason: (draft.reason ?? '').trim(),
    };
    const parts: string[] = [];
    if (v1Fields.reason) {
      parts.push(
        `## ${language === 'vi' ? 'Bối cảnh & Lý do' : 'Reason & Context'}\n${v1Fields.reason}`,
      );
    }
    if (v1Fields.approach) {
      parts.push(
        `## ${language === 'vi' ? 'Giải pháp & Triển khai' : 'Approach'}\n${v1Fields.approach}`,
      );
    }
    if (v1Fields.accomplishments) {
      parts.push(
        `## ${language === 'vi' ? 'Kết quả & Kiểm thử' : 'Accomplishments'}\n${v1Fields.accomplishments}`,
      );
    }
    return {
      title,
      contentMarkdown: parts.join('\n\n'),
      v1Fields,
    };
  }
  const contentMarkdown = (draft.contentMarkdown ?? '').replace(/\r\n?/g, '\n');
  const parsed = parseMarkdownSections(contentMarkdown);
  return {
    title,
    contentMarkdown,
    v1Fields: mapSectionsToV1Fields(parsed, contentMarkdown),
  };
}

function resolveSectionIdFromHeading(
  heading: string,
): WorkNoteSectionId | null {
  const clean = heading.replace(/^#{1,6}\s+/, '').trim();
  for (const id of WORK_NOTE_SECTION_IDS) {
    if (SECTION_META[id].headingAliases.some((re) => re.test(clean))) {
      return id;
    }
  }
  return null;
}

export function parseMarkdownSections(
  markdown: string,
): Partial<Record<WorkNoteSectionId, string>> {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const out: Partial<Record<WorkNoteSectionId, string[]>> = {};
  let current: WorkNoteSectionId | null = null;
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    }
    if (!inFence && /^#{1,3}\s+/.test(line)) {
      const matched = resolveSectionIdFromHeading(line);
      if (matched) {
        current = matched;
        out[current] ??= [];
        continue;
      }
      current = null;
      continue;
    }
    if (current) {
      out[current]!.push(line);
    }
  }
  const result: Partial<Record<WorkNoteSectionId, string>> = {};
  for (const [k, arr] of Object.entries(out)) {
    const joined = (arr ?? []).join('\n').trim();
    if (joined) result[k as WorkNoteSectionId] = joined;
  }
  return result;
}

function mapSectionsToV1Fields(
  sections: Partial<Record<WorkNoteSectionId, string>>,
  fallbackBody: string,
): WorkNoteV1Fields {
  const buckets: Record<WorkNoteV1FieldKey, string[]> = {
    accomplishments: [],
    approach: [],
    reason: [],
  };
  for (const id of WORK_NOTE_SECTION_IDS) {
    const val = sections[id]?.trim();
    if (!val) continue;
    buckets[SECTION_META[id].v1Field].push(val);
  }
  const joined: WorkNoteV1Fields = {
    accomplishments: buckets.accomplishments.join('\n\n'),
    approach: buckets.approach.join('\n\n'),
    reason: buckets.reason.join('\n\n'),
  };
  if (
    !joined.accomplishments &&
    !joined.approach &&
    !joined.reason &&
    fallbackBody.trim()
  ) {
    joined.accomplishments = fallbackBody.trim();
  }
  return joined;
}

/**
 * Extracts technical identifiers, versions, endpoints, error codes, and backticked
 * spans so strict preservation checks can guarantee none are altered or dropped.
 */
export function extractTechnicalTokens(text: string): string[] {
  const tokens = new Set<string>();
  const patterns = [
    /`[^`\n]+`/g,
    /\bv?\d+\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9.-]+)?\b/g,
    /(?:\/[a-zA-Z0-9._:-]+){2,}/g,
    /\b[A-Z]{2,}[A-Z0-9_-]{1,24}\b/g,
    /\b[A-Z][A-Z0-9]+-\d+\b/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const token = m[0].trim();
      if (token.length >= 2) tokens.add(token);
    }
  }
  return Array.from(tokens);
}

const NEGATION_OR_UNCERTAINTY_RE =
  /\b(not\s+(?:yet\s+)?(?:tested|verified|deployed|investigated|confirmed|fixed)|untested|unknown|not\s+provided|todo|pending|might|may|possibly|expected\s+to)\b|(chưa\s+(?:test|kiểm thử|deploy|triển khai|rõ|xác nhận|xác định|cung cấp)|không\s+rõ|có\s+thể|dự\s+kiến)/i;

const ROOT_CAUSE_RE =
  /\b(root\s*cause|caused\s+by|because|due\s+to|triggered\s+by|reason\s+was|race\s+condition|expired\s+because|mismatch\s+in)\b|(nguyên\s+nhân|do\s+lỗi|bởi\s+vì|vì\s+lỗi)/i;
const VALIDATION_RE =
  /\b(unit\s+tests?|integration\s+tests?|e2e(?:\s+tests?)?|soak\s+tests?|load\s+tests?|smoke\s+tests?|regression\s+tests?|tests?\s+(?:passed|pass|failed|failing|pending|skipped|added|green|ok)|(?:passed|verified)\s+(?:locally|in\s+ci|on\s+staging|in\s+qa)|checked\s+on\s+(?:local|staging|dev)|qa\s+(?:passed|verified|signed\s+off|pending)|benchmark(?:ed|s)?|tested(?:\s+(?:locally|on|with|in))?|verified(?:\s+(?:locally|via|with|by|on))?|not\s+(?:yet\s+)?tested|untested)\b|(kiểm\s+thử|đã\s+test|chưa\s+(?:chạy\s+)?(?:load\s+|unit\s+|integration\s+|e2e\s+|smoke\s+|soak\s+)?test|test\s+pass|test\s+fail|đã\s+xác\s+thực|chưa\s+xác\s+thực|kiểm\s+tra\s+(?:cục\s+bộ|staging|qa))/i;
const VALIDATION_AFFIRMATIVE_RE =
  /\b(unit\s+tests?|integration\s+tests?|e2e(?:\s+tests?)?|soak\s+tests?|load\s+tests?|smoke\s+tests?|regression\s+tests?|tests?\s+(?:passed|pass|failed|failing|added|green|ok)|(?:passed|verified)\s+(?:locally|in\s+ci|on\s+staging|in\s+qa)|checked\s+on\s+(?:local|staging|dev)|qa\s+(?:passed|verified|signed\s+off)|benchmark(?:ed|s)?|tested(?:\s+(?:locally|on|with|in))?|verified(?:\s+(?:locally|via|with|by|on))?)\b|(kiểm\s+thử|đã\s+(?:chạy\s+)?(?:load\s+|unit\s+|integration\s+|e2e\s+|smoke\s+|soak\s+)?test|test\s+pass|test\s+fail|đã\s+xác\s+thực|kiểm\s+tra\s+(?:cục\s+bộ|staging|qa))/i;
const DEPLOYMENT_AFFIRMATIVE_RE =
  /\b(deployed(?:\s+(?:to|on|in)\s+(?:local|dev|staging|prod(?:uction)?|canary))?|deployment\s+(?:completed|done|succeeded|live)|rolled\s+out(?:\s+to\s+(?:staging|prod(?:uction)?|canary))?|rollout\s+(?:completed|done|in\s+progress|live)|live\s+in\s+(?:prod(?:uction)?|staging)|pushed\s+to\s+(?:staging|prod(?:uction)?)|released\s+to\s+(?:staging|prod(?:uction)?)|canary\s+(?:rollout|deploy(?:ed|ment)?))\b|(đã\s+(?:deploy|triển\s+khai|phát\s+hành|lên\s+(?:staging|prod(?:uction)?)))/i;
const CLAUSE_NEGATION_OR_PENDING_RE =
  /\b(not\s+(?:yet\s+)?(?:tested|verified|validated|checked|run|executed|deployed|released|rolled\s+out|pushed|live)|not\s+yet|haven't|hasn't|didn't|did\s+not|have\s+not|has\s+not|untested|unverified|unreleased|no\s+(?:tests?|testing|validation|verification|deploy(?:ment)?)|without\s+(?:tests?|testing|validation|verification|deploy(?:ment)?)|pending|todo|to\s+do|not\s+started|skipped|skipping|yet\s+to\s+(?:test|run|verify|deploy|release))\b|(chưa|không\s+(?:chạy|test|kiểm\s+thử|xác\s+thực|deploy|triển\s+khai|thực\s+hiện|được\s+(?:test|kiểm\s+thử|deploy|triển\s+khai))|chờ\s+(?:test|kiểm\s+thử|deploy|triển\s+khai)|tạm\s+bỏ\s+qua)/i;

function splitClauses(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .split(
      /(?:[.!?](?:\s+|$)|[\n;,]+|\s+\b(?:but|however|although|though)\b\s+|\s+(?:nhưng|tuy\s+nhiên)\s+|\s+(?:and|và)\s+(?=(?:not|haven't|hasn't|didn't|did\s+not|have\s+not|has\s+not|untested|unverified|unreleased|no\s+|without\s+|pending|todo|to\s+do|chưa|không\s+|chờ\s+)))/i,
    )
    .map((clause) => clause.trim())
    .filter(Boolean);
}

function hasAffirmativeClause(text: string, positiveRe: RegExp): boolean {
  if (!text.trim()) return false;
  for (const clause of splitClauses(text)) {
    if (
      positiveRe.test(clause) &&
      !CLAUSE_NEGATION_OR_PENDING_RE.test(clause)
    ) {
      return true;
    }
  }
  return false;
}
const DECISION_RE =
  /\b(decided|decision|chose|chosen|selected|trade-?off|instead\s+of|opted\s+(?:for|to)|rationale)\b|(quyết\s+định|chọn\s+phương\s+án|thay\s+vì|lý\s+do\s+chọn)/i;
const LIMITATION_RE =
  /\b(limitation|caveat|known\s+issue|edge\s+case|does\s+not\s+support|not\s+supported|temporary|workaround|debt|not\s+deployed|not\s+tested)\b|(hạn\s+chế|giới\s+hạn|chưa\s+hỗ\s+trợ|tạm\s+thời|chưa\s+test|chưa\s+deploy)/i;
const FOLLOW_UP_RE =
  /\b(follow[-\s]?up|next\s+step|todo|will\s+(?:add|update|monitor|deploy|test)|remaining|need\s+to|planned)\b|(bước\s+tiếp\s+theo|cần\s+làm\s+tiếp|sẽ\s+(?:bổ\s+sung|test|deploy|theo\s+dõi)|dự\s+kiến)/i;
const IMPLEMENTATION_RE =
  /(?:`[^`]+`|\b(?:src\/|apps\/|endpoint|handler|middleware|service|controller|migration|index|config|header|token|cookie|schema|table|query)\b|\.[tj]sx?\b|\.py\b|(?:\/[a-zA-Z0-9._:-]+){2,})|(?:tệp|hàm|cấu\s+hình|cơ\s+chế|triển\s+khai)/i;
const PROBLEM_ACTION_RE =
  /\b(fix(?:ed|ing)?|resolv(?:ed|ing)?|patch(?:ed)?|hotfix|repair(?:ed)?|address(?:ed)?|mitigat(?:ed)?)\b|(?:đã\s+sửa|khắc\s+phục|xử\s+lý\s+(?:lỗi|vấn\s+đề|sự\s+cố))/i;
const PROBLEM_RE =
  /\b(issue|bug|error|fail(?:ed|ure|ing)?|timeout|crash|broken|problem|exception|401|403|404|409|500|502|503|504)\b|(?:lỗi|vấn\s+đề|sự\s+cố|hỏng|quá\s+thời\s+gian)/i;
const CONTEXT_RE =
  /\b(context|background|in\s+the\s+\w+\s+service|during|sprint|module|component|feature)\b|(?:bối\s+cảnh|trong\s+module|tại\s+dịch\s+vụ)/i;
const REFERENCE_RE =
  /(?:https?:\/\/\S+|\[[A-Z][A-Z0-9-]{1,20}-\d+\]|\bADR-\d+\b|\bRFC-\d+\b|\bDOC-\d+\b)/i;

function splitStatements(rawText: string): string[] {
  const cleaned = rawText.replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return [];
  const lines = cleaned.split('\n');
  const statements: string[] = [];
  let inFence = false;
  let fenceBuf: string[] = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (!inFence) {
        inFence = true;
        fenceBuf = [line];
      } else {
        fenceBuf.push(line);
        statements.push(fenceBuf.join('\n'));
        fenceBuf = [];
        inFence = false;
      }
      continue;
    }
    if (inFence) {
      fenceBuf.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    const bulletStripped = trimmed.replace(/^[-*+]\s+/, '').trim();
    if (!bulletStripped) continue;
    // Split multi-sentence plain lines while keeping decimals/versions like v2.4.1 intact.
    const parts = bulletStripped
      .split(/(?<=[.!?])\s+(?=[A-ZÀ-Ỹ0-9`])/)
      .map((s) => s.trim())
      .filter(Boolean);
    statements.push(...parts);
  }
  if (fenceBuf.length > 0) statements.push(fenceBuf.join('\n'));
  return statements;
}

function extractProblemPhraseFromFix(
  statement: string,
  language: CaptureAssistantLanguage,
): string | null {
  const enMatch =
    /^(?:i\s+|we\s+)?(?:fixed|resolved|patched|addressed|repaired)\s+(?:the\s+|a\s+|an\s+)?(.+?)[.!]?$/i.exec(
      statement.trim(),
    );
  if (enMatch?.[1]) {
    const subject = enMatch[1].trim();
    return language === 'vi'
      ? `Vấn đề được ghi nhận: ${subject} (tác giả cung cấp).`
      : `Known problem: ${subject} (user-provided).`;
  }
  const viMatch =
    /^(?:đã\s+sửa|đã\s+khắc\s+phục|đã\s+xử\s+lý)\s+(.+?)[.!]?$/i.exec(
      statement.trim(),
    );
  if (viMatch?.[1]) {
    const subject = viMatch[1].trim();
    return language === 'vi'
      ? `Vấn đề được ghi nhận: ${subject} (tác giả cung cấp).`
      : `Known problem: ${subject} (user-provided).`;
  }
  return null;
}

function frameUserReportedAction(
  statement: string,
  language: CaptureAssistantLanguage,
): string {
  const clean = statement.trim().replace(/[.]+$/, '');
  if (language === 'vi') {
    return `Tác giả báo cáo: ${clean}. (Thông tin tác giả cung cấp; chưa xác thực độc lập.)`;
  }
  return `User reports: ${clean}. (User-provided information; not independently verified.)`;
}

export function detectMissingInformation(
  rawText: string,
  existingSections: Partial<Record<WorkNoteSectionId, string>>,
  language: CaptureAssistantLanguage,
): {
  missingInformation: WorkNoteMissingInfoItem[];
  clarificationQuestions: WorkNoteClarificationQuestion[];
} {
  const isVi = language === 'vi';
  const combined = [rawText, ...Object.values(existingSections)]
    .filter(Boolean)
    .join('\n');

  const notProvidedOnly = (val: string | undefined): boolean =>
    !val ||
    /^(not\s+provided|chưa\s+cung\s+cấp|unknown|chưa\s+rõ|n\/a)[.!]?$/i.test(
      val.trim(),
    );

  const hasRootCause =
    (!notProvidedOnly(existingSections.root_cause) &&
      Boolean(existingSections.root_cause)) ||
    ROOT_CAUSE_RE.test(combined);
  const hasValidation =
    (!notProvidedOnly(existingSections.validation) &&
      Boolean(existingSections.validation) &&
      !splitClauses(existingSections.validation ?? '').every((c) =>
        CLAUSE_NEGATION_OR_PENDING_RE.test(c),
      )) ||
    hasAffirmativeClause(combined, VALIDATION_AFFIRMATIVE_RE);
  const hasDeployment = hasAffirmativeClause(
    combined,
    DEPLOYMENT_AFFIRMATIVE_RE,
  );
  const hasDecision =
    (!notProvidedOnly(existingSections.decision) &&
      Boolean(existingSections.decision)) ||
    DECISION_RE.test(combined);
  const hasFollowUp =
    (!notProvidedOnly(existingSections.follow_up) &&
      Boolean(existingSections.follow_up)) ||
    FOLLOW_UP_RE.test(combined);
  const hasLimitations =
    (!notProvidedOnly(existingSections.limitations) &&
      Boolean(existingSections.limitations)) ||
    LIMITATION_RE.test(combined);

  const missing: WorkNoteMissingInfoItem[] = [];
  const questions: WorkNoteClarificationQuestion[] = [];
  const defaultOpts = isVi
    ? ['Chưa rõ / chưa điều tra', 'Bỏ qua hiện tại']
    : ['Not known yet', 'Skip for now'];

  if (!hasRootCause) {
    missing.push({
      code: 'ROOT_CAUSE_MISSING',
      field: 'rootCause',
      sectionId: 'root_cause',
      label: isVi ? 'Chưa cung cấp nguyên nhân gốc' : 'Root cause not provided',
      detail: isVi
        ? 'Ghi chú chưa nêu nguyên nhân gây ra vấn đề hoặc bối cảnh phát sinh.'
        : 'The note does not explain why the issue occurred.',
      severity: 'HIGH',
    });
    questions.push({
      id: 'q-root-cause',
      targetMissingCode: 'ROOT_CAUSE_MISSING',
      question: isVi
        ? 'Nguyên nhân gốc dẫn đến vấn đề này là gì?'
        : 'What root cause triggered this issue?',
      reason: isVi
        ? 'Giúp người tiếp nhận hiểu và tránh tái diễn lỗi.'
        : 'Helps future maintainers understand and prevent recurrence.',
      suggestedOptions: defaultOpts,
    });
  }

  if (!hasValidation) {
    missing.push({
      code: 'VALIDATION_MISSING',
      field: 'validation',
      sectionId: 'validation',
      label: isVi
        ? 'Chưa cung cấp kết quả kiểm thử / xác thực'
        : 'Test or validation result not provided',
      detail: isVi
        ? 'Chưa có thông tin về kiểm thử (unit/integration/manual) hoặc trạng thái chưa kiểm thử.'
        : 'No test or verification outcome (or explicit untested status) was provided.',
      severity: 'HIGH',
    });
    questions.push({
      id: 'q-validation',
      targetMissingCode: 'VALIDATION_MISSING',
      question: isVi
        ? 'Thay đổi này đã được kiểm thử như thế nào (hoặc hiện chưa kiểm thử)?'
        : 'How was this change validated (or has testing not been run yet)?',
      reason: isVi
        ? 'Phân biệt rõ nội dung đã kiểm chứng với nội dung chưa chạy test.'
        : 'Distinguishes verified results from untested changes.',
      suggestedOptions: isVi
        ? ['Chưa kiểm thử', 'Đã chạy unit test cục bộ', 'Bỏ qua hiện tại']
        : ['Not tested yet', 'Verified locally', 'Skip for now'],
    });
  }

  if (!hasDeployment) {
    missing.push({
      code: 'DEPLOYMENT_STATUS_UNKNOWN',
      field: 'deploymentStatus',
      sectionId: 'limitations',
      label: isVi
        ? 'Chưa rõ trạng thái triển khai (deployment)'
        : 'Deployment status unknown',
      detail: isVi
        ? 'Chưa ghi nhận thay đổi đang ở local, staging hay đã triển khai.'
        : 'The note does not state whether the change is local, on staging, or deployed.',
      severity: 'MEDIUM',
    });
    questions.push({
      id: 'q-deployment',
      targetMissingCode: 'DEPLOYMENT_STATUS_UNKNOWN',
      question: isVi
        ? 'Thay đổi hiện đang ở môi trường nào (chưa deploy, staging hay production)?'
        : 'What is the current deployment status (not deployed, staging, or production)?',
      reason: isVi
        ? 'Tránh hiểu nhầm thay đổi đã lên production khi chưa triển khai.'
        : 'Prevents assuming production rollout when it has not happened.',
      suggestedOptions: isVi
        ? ['Chưa deploy', 'Đang trên staging', 'Bỏ qua hiện tại']
        : ['Not deployed yet', 'On staging only', 'Skip for now'],
    });
  }

  if (!hasDecision && combined.trim().length > 0) {
    missing.push({
      code: 'DECISION_UNEXPLAINED',
      field: 'decision',
      sectionId: 'decision',
      label: isVi
        ? 'Quyết định kỹ thuật chưa được giải thích'
        : 'Technical decision unexplained',
      detail: isVi
        ? 'Chưa nêu lý do chọn giải pháp này thay vì phương án khác.'
        : 'No rationale or trade-off for the chosen approach is documented.',
      severity: 'MEDIUM',
    });
    questions.push({
      id: 'q-decision',
      targetMissingCode: 'DECISION_UNEXPLAINED',
      question: isVi
        ? 'Vì sao bạn chọn hướng xử lý này (và có đánh đổi nào đáng chú ý không)?'
        : 'Why was this approach chosen over alternatives, and are there key trade-offs?',
      reason: isVi
        ? 'Bảo toàn bối cảnh quyết định kỹ thuật khi bàn giao.'
        : 'Preserves architectural decision context during handover.',
      suggestedOptions: defaultOpts,
    });
  }

  if (!hasFollowUp) {
    missing.push({
      code: 'FOLLOW_UP_UNCLEAR',
      field: 'followUp',
      sectionId: 'follow_up',
      label: isVi ? 'Bước tiếp theo chưa rõ' : 'Follow-up unclear',
      detail: isVi
        ? 'Chưa nêu rõ công việc cần làm tiếp hoặc xác nhận không còn bước tiếp theo.'
        : 'No follow-up actions or confirmation that no follow-up is needed.',
      severity: 'MEDIUM',
    });
    questions.push({
      id: 'q-follow-up',
      targetMissingCode: 'FOLLOW_UP_UNCLEAR',
      question: isVi
        ? 'Có bước tiếp theo, theo dõi bổ sung hay hạng mục cần bàn giao không?'
        : 'Are there any remaining follow-up tasks, monitoring steps, or handover actions?',
      reason: isVi
        ? 'Đảm bảo không sót đầu việc nối tiếp.'
        : 'Prevents dropped follow-up work.',
      suggestedOptions: isVi
        ? ['Không có bước tiếp theo', 'Cần bổ sung sau', 'Bỏ qua hiện tại']
        : ['No further follow-up', 'Will add later', 'Skip for now'],
    });
  }

  if (!hasLimitations) {
    missing.push({
      code: 'LIMITATIONS_MISSING',
      field: 'limitations',
      sectionId: 'limitations',
      label: isVi
        ? 'Chưa ghi nhận hạn chế đã biết'
        : 'Known limitations not stated',
      detail: isVi
        ? 'Chưa rõ giải pháp có giới hạn, điều kiện biên hoặc rủi ro tồn đọng nào không.'
        : 'Known caveats, edge cases, or constraints are not documented.',
      severity: 'LOW',
    });
  }

  return { missingInformation: missing, clarificationQuestions: questions };
}

/**
 * Deterministic, strictly non-fabricating structuring engine (§16.3, §16.4).
 */
export function buildStructuredWorkNoteProposal(params: {
  draft: WorkNoteDraftPayload;
  editorSchema: WorkNoteEditorSchema;
  language: CaptureAssistantLanguage;
  suggestedReferences: readonly WorkNoteSuggestedReference[];
}): {
  proposedTitle: string;
  sections: WorkNoteSectionProposal[];
  proposedMarkdown: string;
  proposedV1Fields: WorkNoteV1Fields;
  missingInformation: WorkNoteMissingInfoItem[];
  clarificationQuestions: WorkNoteClarificationQuestion[];
} {
  const { draft, editorSchema, language, suggestedReferences } = params;
  const isVi = language === 'vi';
  const notProvidedText = isVi ? 'Chưa cung cấp.' : 'Not provided.';

  const normalized = normalizeDraftSnapshot(draft, editorSchema, language);
  const existingParsed =
    editorSchema === 'v2_markdown'
      ? parseMarkdownSections(normalized.contentMarkdown)
      : {};

  // Build raw source text from either v1 or v2 fields
  const rawBody =
    editorSchema === 'v1_fields'
      ? [draft.reason, draft.approach, draft.accomplishments]
          .filter(
            (s): s is string => typeof s === 'string' && s.trim().length > 0,
          )
          .join('\n')
      : normalized.contentMarkdown;

  const statements = splitStatements(rawBody);
  const buckets: Record<WorkNoteSectionId, string[]> = {
    context: existingParsed.context ? [existingParsed.context] : [],
    problem: existingParsed.problem ? [existingParsed.problem] : [],
    root_cause: existingParsed.root_cause ? [existingParsed.root_cause] : [],
    decision: existingParsed.decision ? [existingParsed.decision] : [],
    solution: existingParsed.solution ? [existingParsed.solution] : [],
    implementation: existingParsed.implementation
      ? [existingParsed.implementation]
      : [],
    validation: existingParsed.validation ? [existingParsed.validation] : [],
    limitations: existingParsed.limitations ? [existingParsed.limitations] : [],
    follow_up: existingParsed.follow_up ? [existingParsed.follow_up] : [],
    references: existingParsed.references ? [existingParsed.references] : [],
  };

  // Seed v1 structured fields cleanly when present without duplicating
  if (editorSchema === 'v1_fields') {
    if (draft.reason?.trim()) {
      for (const s of splitStatements(draft.reason)) {
        if (ROOT_CAUSE_RE.test(s)) buckets.root_cause.push(s);
        else if (DECISION_RE.test(s)) buckets.decision.push(s);
        else if (PROBLEM_RE.test(s)) buckets.problem.push(s);
        else buckets.context.push(s);
      }
    }
    if (draft.approach?.trim()) {
      for (const s of splitStatements(draft.approach)) {
        if (REFERENCE_RE.test(s)) buckets.references.push(s);
        else if (IMPLEMENTATION_RE.test(s)) buckets.implementation.push(s);
        else buckets.solution.push(s);
      }
    }
    if (draft.accomplishments?.trim()) {
      for (const s of splitStatements(draft.accomplishments)) {
        if (VALIDATION_RE.test(s)) buckets.validation.push(s);
        else if (FOLLOW_UP_RE.test(s)) buckets.follow_up.push(s);
        else if (LIMITATION_RE.test(s)) buckets.limitations.push(s);
        else if (PROBLEM_ACTION_RE.test(s)) {
          const derivedProblem = extractProblemPhraseFromFix(s, language);
          if (derivedProblem && buckets.problem.length === 0) {
            buckets.problem.push(derivedProblem);
          }
          buckets.solution.push(frameUserReportedAction(s, language));
        } else {
          buckets.solution.push(s);
        }
      }
    }
  } else if (Object.keys(existingParsed).length === 0) {
    // Classify unstructured v2 statements strictly using present facts only
    for (const stmt of statements) {
      let placed = false;
      if (REFERENCE_RE.test(stmt) && !PROBLEM_ACTION_RE.test(stmt)) {
        buckets.references.push(stmt);
        placed = true;
      }
      if (ROOT_CAUSE_RE.test(stmt)) {
        buckets.root_cause.push(stmt);
        placed = true;
      }
      if (DECISION_RE.test(stmt)) {
        buckets.decision.push(stmt);
        placed = true;
      }
      if (VALIDATION_RE.test(stmt)) {
        buckets.validation.push(stmt);
        placed = true;
      }
      if (FOLLOW_UP_RE.test(stmt)) {
        buckets.follow_up.push(stmt);
        placed = true;
      }
      if (LIMITATION_RE.test(stmt) && !VALIDATION_RE.test(stmt)) {
        buckets.limitations.push(stmt);
        placed = true;
      }
      if (!placed && PROBLEM_ACTION_RE.test(stmt)) {
        const derivedProblem = extractProblemPhraseFromFix(stmt, language);
        if (derivedProblem && buckets.problem.length === 0) {
          buckets.problem.push(derivedProblem);
        }
        buckets.solution.push(frameUserReportedAction(stmt, language));
        placed = true;
      }
      if (!placed && IMPLEMENTATION_RE.test(stmt)) {
        buckets.implementation.push(stmt);
        placed = true;
      }
      if (!placed && PROBLEM_RE.test(stmt)) {
        buckets.problem.push(stmt);
        placed = true;
      }
      if (!placed && CONTEXT_RE.test(stmt)) {
        buckets.context.push(stmt);
        placed = true;
      }
      if (!placed) {
        buckets.solution.push(frameUserReportedAction(stmt, language));
      }
    }
  }

  // Deduplicate lines inside each bucket
  const dedup = (items: string[]): string => {
    const seen = new Set<string>();
    const kept: string[] = [];
    for (const item of items) {
      const k = item.trim();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      kept.push(k);
    }
    return kept.join('\n');
  };

  const { missingInformation, clarificationQuestions } =
    detectMissingInformation(rawBody, existingParsed, language);

  // Always emit core continuity sections (explicitly marking Root Cause & Validation as "Not provided." when empty)
  const mandatoryWhenAnyFact: ReadonlySet<WorkNoteSectionId> = new Set([
    'problem',
    'root_cause',
    'solution',
    'validation',
  ]);

  const sections: WorkNoteSectionProposal[] = [];
  for (const id of WORK_NOTE_SECTION_IDS) {
    const factText = dedup(buckets[id]);
    const hasUserFact = factText.length > 0;
    const orig = existingParsed[id] ?? '';
    if (!hasUserFact && !mandatoryWhenAnyFact.has(id)) {
      continue;
    }
    const proposedContent = hasUserFact ? factText : notProvidedText;
    sections.push({
      sectionId: id,
      heading: sectionHeading(id, language),
      originalContent: orig,
      proposedContent,
      hasUserFact,
      changed: proposedContent.trim() !== orig.trim(),
      provenance: 'USER_PROVIDED',
      mappedV1Field: SECTION_META[id].v1Field,
    });
  }

  // Ensure references section is NEVER auto-attached with suggestedReferences;
  // suggestedReferences are returned separately for explicit user selection.
  void suggestedReferences;

  const proposedMarkdown = sections
    .map((s) => `## ${s.heading}\n${s.proposedContent}`)
    .join('\n\n');

  const sectionRecord: Partial<Record<WorkNoteSectionId, string>> = {};
  for (const s of sections) {
    sectionRecord[s.sectionId] = `${s.heading}: ${s.proposedContent}`;
  }

  const proposedTitle =
    normalized.title ||
    (isVi ? 'Ghi chú công việc (nháp)' : 'Work Note (Draft)');

  return {
    proposedTitle,
    sections,
    proposedMarkdown,
    proposedV1Fields: mapSectionsToV1Fields(sectionRecord, proposedMarkdown),
    missingInformation,
    clarificationQuestions,
  };
}

/**
 * Deterministic clarity improvement preserving ALL technical identifiers,
 * version numbers, negations, and uncertainty without inventing facts (§16.3, §16.4).
 */
export function buildClarifiedWorkNoteProposal(params: {
  draft: WorkNoteDraftPayload;
  editorSchema: WorkNoteEditorSchema;
  language: CaptureAssistantLanguage;
}): {
  proposedTitle: string;
  sections: WorkNoteSectionProposal[];
  proposedMarkdown: string;
  proposedV1Fields: WorkNoteV1Fields;
  missingInformation: WorkNoteMissingInfoItem[];
  clarificationQuestions: WorkNoteClarificationQuestion[];
} {
  const { draft, editorSchema, language } = params;
  const normalized = normalizeDraftSnapshot(draft, editorSchema, language);

  const polishText = (raw: string): string => {
    const trimmed = raw.replace(/\r\n?/g, '\n').trim();
    if (!trimmed) return '';
    // Protect code blocks, paths, identifiers, versions, numbers before whitespace/punctuation normalization
    const ranges = findProtectedRanges(trimmed);
    const { text: protectedText, fragments } = protectText(trimmed, ranges);
    const cleanedLines = protectedText.split('\n').map((line) => {
      const t = line.trim();
      if (!t) return '';
      if (/^#{1,6}\s+/.test(t)) return t.replace(/\s{2,}/g, ' ');
      const collapsed = t
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\s+([,.;:!?])/g, '$1');
      if (/^[-*+]\s+/.test(collapsed)) {
        const body = collapsed.replace(/^[-*+]\s+/, '').trim();
        const capped = body.charAt(0).toUpperCase() + body.slice(1);
        return `- ${/[.!?`:]$/.test(capped) ? capped : `${capped}.`}`;
      }
      const capped = collapsed.charAt(0).toUpperCase() + collapsed.slice(1);
      return /[.!?`:]$/.test(capped) ? capped : `${capped}.`;
    });
    const collapsedBlanks = cleanedLines.join('\n').replace(/\n{3,}/g, '\n\n');
    return restoreText(collapsedBlanks, fragments).trim();
  };

  const rawBody =
    editorSchema === 'v1_fields'
      ? [draft.reason, draft.approach, draft.accomplishments]
          .filter(
            (s): s is string => typeof s === 'string' && s.trim().length > 0,
          )
          .join('\n')
      : normalized.contentMarkdown;
  const existingParsed =
    editorSchema === 'v2_markdown'
      ? parseMarkdownSections(normalized.contentMarkdown)
      : {};
  const { missingInformation, clarificationQuestions } =
    detectMissingInformation(rawBody, existingParsed, language);

  if (editorSchema === 'v1_fields') {
    const v1Proposed: WorkNoteV1Fields = {
      accomplishments: polishText(draft.accomplishments ?? ''),
      approach: polishText(draft.approach ?? ''),
      reason: polishText(draft.reason ?? ''),
    };
    const sections: WorkNoteSectionProposal[] = [];
    if (v1Proposed.reason) {
      sections.push({
        sectionId: 'context',
        heading: sectionHeading('context', language),
        originalContent: (draft.reason ?? '').trim(),
        proposedContent: v1Proposed.reason,
        hasUserFact: true,
        changed: v1Proposed.reason !== (draft.reason ?? '').trim(),
        provenance: 'USER_PROVIDED',
        mappedV1Field: 'reason',
      });
    }
    if (v1Proposed.approach) {
      sections.push({
        sectionId: 'solution',
        heading: sectionHeading('solution', language),
        originalContent: (draft.approach ?? '').trim(),
        proposedContent: v1Proposed.approach,
        hasUserFact: true,
        changed: v1Proposed.approach !== (draft.approach ?? '').trim(),
        provenance: 'USER_PROVIDED',
        mappedV1Field: 'approach',
      });
    }
    if (v1Proposed.accomplishments) {
      sections.push({
        sectionId: 'validation',
        heading: sectionHeading('validation', language),
        originalContent: (draft.accomplishments ?? '').trim(),
        proposedContent: v1Proposed.accomplishments,
        hasUserFact: true,
        changed:
          v1Proposed.accomplishments !== (draft.accomplishments ?? '').trim(),
        provenance: 'USER_PROVIDED',
        mappedV1Field: 'accomplishments',
      });
    }
    const proposedMarkdown = sections
      .map((s) => `## ${s.heading}\n${s.proposedContent}`)
      .join('\n\n');
    return {
      proposedTitle: normalized.title,
      sections,
      proposedMarkdown,
      proposedV1Fields: v1Proposed,
      missingInformation,
      clarificationQuestions,
    };
  }

  const polishedMarkdown = polishText(normalized.contentMarkdown);
  const parsedProposed = parseMarkdownSections(polishedMarkdown);
  const sections: WorkNoteSectionProposal[] = [];
  if (Object.keys(parsedProposed).length > 0) {
    for (const id of WORK_NOTE_SECTION_IDS) {
      const content = parsedProposed[id];
      if (!content) continue;
      const orig = existingParsed[id] ?? '';
      sections.push({
        sectionId: id,
        heading: sectionHeading(id, language),
        originalContent: orig,
        proposedContent: content,
        hasUserFact: true,
        changed: content.trim() !== orig.trim(),
        provenance: 'USER_PROVIDED',
        mappedV1Field: SECTION_META[id].v1Field,
      });
    }
  } else {
    sections.push({
      sectionId: 'solution',
      heading: sectionHeading('solution', language),
      originalContent: normalized.contentMarkdown.trim(),
      proposedContent: polishedMarkdown,
      hasUserFact: Boolean(polishedMarkdown),
      changed: polishedMarkdown !== normalized.contentMarkdown.trim(),
      provenance: 'USER_PROVIDED',
      mappedV1Field: 'approach',
    });
  }

  return {
    proposedTitle: normalized.title,
    sections,
    proposedMarkdown: polishedMarkdown,
    proposedV1Fields: mapSectionsToV1Fields(parsedProposed, polishedMarkdown),
    missingInformation,
    clarificationQuestions,
  };
}

/**
 * Verifies an LLM-enhanced candidate did NOT drop technical identifiers/versions/negations
 * and did NOT fabricate changed files, test passes, production deployments, or metrics (§16.4).
 */
export function verifyNonFabrication(
  originalText: string,
  candidateText: string,
): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const origTokens = extractTechnicalTokens(originalText);
  for (const token of origTokens) {
    if (!candidateText.includes(token)) {
      reasons.push(`MISSING_TOKEN:${token}`);
    }
  }

  if (
    NEGATION_OR_UNCERTAINTY_RE.test(originalText) &&
    !NEGATION_OR_UNCERTAINTY_RE.test(candidateText)
  ) {
    reasons.push('NEGATION_OR_UNCERTAINTY_DROPPED');
  }

  const fabricationChecks: readonly [string, RegExp][] = [
    [
      'FABRICATED_TEST_PASS',
      /\b(all\s+unit\s+tests?\s+pass(?:ed)?|tests?\s+passed\s+100%|100%\s+coverage)\b|(đã\s+pass\s+toàn\s+bộ\s+unit\s+test)/i,
    ],
    [
      'FABRICATED_PRODUCTION_DEPLOY',
      /\b(deployed\s+to\s+production|live\s+in\s+production|rolled\s+out\s+to\s+prod)\b|(đã\s+deploy\s+(?:lên\s+)?production)/i,
    ],
    [
      'FABRICATED_FILE_PATH',
      /\b(?:src|apps|packages|lib)\/[a-zA-Z0-9._/-]+\.(?:ts|tsx|js|py|go|java)\b/,
    ],
    [
      'FABRICATED_PERF_METRIC',
      /\b\d{1,3}%\s+(?:faster|improvement|reduction|latency\s+drop)\b/i,
    ],
  ];

  for (const [code, re] of fabricationChecks) {
    if (re.test(candidateText) && !re.test(originalText)) {
      reasons.push(code);
    }
  }

  return { ok: reasons.length === 0, reasons };
}

/**
 * Merges ONLY user-selected sections and explicitly user-selected authorized references
 * into the current draft without silently overwriting unselected unsaved edits (§16.7).
 */
export function mergeSelectedWorkNoteChanges(params: {
  currentDraft: WorkNoteDraftPayload;
  editorSchema: WorkNoteEditorSchema;
  language: CaptureAssistantLanguage;
  proposalTitle: string;
  applyTitle: boolean;
  proposalSections: readonly WorkNoteSectionProposal[];
  selectedSectionIds: readonly WorkNoteSectionId[];
  selectedReferences: readonly WorkNoteSuggestedReference[];
}): WorkNoteDraftSnapshotView {
  const {
    currentDraft,
    editorSchema,
    language,
    proposalTitle,
    applyTitle,
    proposalSections,
    selectedSectionIds,
    selectedReferences,
  } = params;

  const selectedSet = new Set(selectedSectionIds);
  const chosenSections = proposalSections.filter((s) =>
    selectedSet.has(s.sectionId),
  );

  const referenceLines = selectedReferences.map((ref) => {
    const versionTag = ref.versionNo !== null ? ` v${ref.versionNo}` : '';
    const loc = ref.sectionPath ? ` (${ref.sectionPath})` : '';
    return `- [${ref.sourceType}${versionTag}] ${ref.title}${loc}`;
  });

  const nextTitle =
    applyTitle && proposalTitle.trim()
      ? proposalTitle.trim()
      : (currentDraft.title ?? '').trim();

  if (editorSchema === 'v1_fields') {
    const nextV1: WorkNoteV1Fields = {
      accomplishments: (currentDraft.accomplishments ?? '').trim(),
      approach: (currentDraft.approach ?? '').trim(),
      reason: (currentDraft.reason ?? '').trim(),
    };
    const updatesByField: Record<WorkNoteV1FieldKey, string[]> = {
      accomplishments: [],
      approach: [],
      reason: [],
    };
    for (const sec of chosenSections) {
      updatesByField[sec.mappedV1Field].push(
        `${sec.heading}: ${sec.proposedContent}`,
      );
    }
    if (referenceLines.length > 0) {
      const refHeading = sectionHeading('references', language);
      updatesByField.approach.push(
        `${refHeading}:\n${referenceLines.join('\n')}`,
      );
    }
    for (const field of ['accomplishments', 'approach', 'reason'] as const) {
      if (updatesByField[field].length > 0) {
        nextV1[field] = updatesByField[field].join('\n\n');
      }
    }
    return normalizeDraftSnapshot(
      { title: nextTitle, ...nextV1 },
      'v1_fields',
      language,
    );
  }

  // Schema v2 Markdown: preserve existing unselected sections or raw body cleanly
  const currentBody = (currentDraft.contentMarkdown ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
  const existingMap = parseMarkdownSections(currentBody);
  const hasExistingHeadings = Object.keys(existingMap).length > 0;

  const finalBlocks: string[] = [];
  const emittedIds = new Set<WorkNoteSectionId>();

  if (hasExistingHeadings) {
    // Update existing headings in-place if selected, keep unselected headings verbatim
    for (const id of WORK_NOTE_SECTION_IDS) {
      const chosen = chosenSections.find((s) => s.sectionId === id);
      if (chosen) {
        finalBlocks.push(`## ${chosen.heading}\n${chosen.proposedContent}`);
        emittedIds.add(id);
      } else if (existingMap[id]) {
        finalBlocks.push(
          `## ${sectionHeading(id, language)}\n${existingMap[id]}`,
        );
        emittedIds.add(id);
      }
    }
  } else {
    // Unstructured body: if all proposed sections were selected, replace with structured sections;
    // if only a subset was selected, keep original text and append selected structured sections so zero unsaved text is lost!
    const allChosen =
      proposalSections.length > 0 &&
      proposalSections.every((s) => selectedSet.has(s.sectionId));
    if (!allChosen && currentBody) {
      finalBlocks.push(currentBody);
    }
    for (const sec of chosenSections) {
      finalBlocks.push(`## ${sec.heading}\n${sec.proposedContent}`);
      emittedIds.add(sec.sectionId);
    }
  }

  if (referenceLines.length > 0) {
    const refHeading = sectionHeading('references', language);
    const existingRefIdx = finalBlocks.findIndex((b) =>
      b.startsWith(`## ${refHeading}\n`),
    );
    if (existingRefIdx >= 0) {
      finalBlocks[existingRefIdx] =
        `${finalBlocks[existingRefIdx]}\n${referenceLines.join('\n')}`;
    } else {
      finalBlocks.push(`## ${refHeading}\n${referenceLines.join('\n')}`);
    }
  }

  const mergedMarkdown = finalBlocks.join('\n\n').trim();
  return normalizeDraftSnapshot(
    { title: nextTitle, contentMarkdown: mergedMarkdown },
    'v2_markdown',
    language,
  );
}
