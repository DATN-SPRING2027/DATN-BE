import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type {
  AiContextIdentity,
  AiContinuumSourceRef,
  AiEvidenceSourceType,
  AiLimitationCode,
  AiOperationalRef,
  AiProvenance,
  AiReasonCode,
  AiSuggestedAction,
  AiUserProvidedRef,
} from '../../../integrations/ai-engine/shared-ai/shared-ai.types';

export const WORK_NOTE_ASSISTANT_ACTIONS = [
  'structure',
  'clarify',
  'detect_missing',
  'suggest_references',
] as const;
export type WorkNoteAssistantAction =
  (typeof WORK_NOTE_ASSISTANT_ACTIONS)[number];

export const WORK_NOTE_EDITOR_SCHEMAS = ['v1_fields', 'v2_markdown'] as const;
export type WorkNoteEditorSchema = (typeof WORK_NOTE_EDITOR_SCHEMAS)[number];

export const WORK_NOTE_SECTION_IDS = [
  'context',
  'problem',
  'root_cause',
  'decision',
  'solution',
  'implementation',
  'validation',
  'limitations',
  'follow_up',
  'references',
] as const;
export type WorkNoteSectionId = (typeof WORK_NOTE_SECTION_IDS)[number];

export type WorkNoteV1FieldKey = 'accomplishments' | 'approach' | 'reason';

export type WorkNoteMissingInfoCode =
  | 'ROOT_CAUSE_MISSING'
  | 'VALIDATION_MISSING'
  | 'DEPLOYMENT_STATUS_UNKNOWN'
  | 'DECISION_UNEXPLAINED'
  | 'FOLLOW_UP_UNCLEAR'
  | 'LIMITATIONS_MISSING';

export type CaptureAssistantLanguage = 'en' | 'vi';

export type WorkNoteAssistantMode = 'DETERMINISTIC_STRUCTURED' | 'LLM_HYBRID';

export interface WorkNoteDraftPayload {
  title: string;
  contentMarkdown?: string;
  accomplishments?: string;
  approach?: string;
  reason?: string;
}

export interface WorkNoteV1Fields {
  accomplishments: string;
  approach: string;
  reason: string;
}

export interface WorkNoteProposeInput {
  operationId: string;
  taskId: string;
  noteId?: string;
  draftId?: string;
  baseDraftRevision: number;
  baseContentHash: string;
  action: WorkNoteAssistantAction;
  editorSchema: WorkNoteEditorSchema;
  draft: WorkNoteDraftPayload;
  instruction?: string;
  language?: CaptureAssistantLanguage;
  includeReferenceSuggestions?: boolean;
}

export interface WorkNoteSectionProposal {
  sectionId: WorkNoteSectionId;
  heading: string;
  originalContent: string;
  proposedContent: string;
  hasUserFact: boolean;
  changed: boolean;
  provenance: 'USER_PROVIDED' | 'VERIFIED_KNOWLEDGE';
  mappedV1Field: WorkNoteV1FieldKey;
}

export type WorkNoteMissingInfoField =
  | 'rootCause'
  | 'validation'
  | 'deploymentStatus'
  | 'decision'
  | 'followUp'
  | 'limitations';

export interface WorkNoteMissingInfoItem {
  code: WorkNoteMissingInfoCode;
  field: WorkNoteMissingInfoField;
  sectionId: WorkNoteSectionId;
  label: string;
  detail: string;
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
}

export interface WorkNoteClarificationQuestion {
  id: string;
  targetMissingCode: WorkNoteMissingInfoCode;
  question: string;
  reason: string;
  suggestedOptions: readonly string[];
}

export interface WorkNoteSuggestedReference {
  id: string;
  provenance: 'VERIFIED_KNOWLEDGE';
  autoAttached: false;
  sourceType: AiEvidenceSourceType;
  continuumSource: AiContinuumSourceRef | null;
  sagDocumentId: string;
  documentVersionId: string;
  versionNo: number | null;
  title: string;
  heading: string | null;
  sectionPath: string | null;
  snippet: string;
}

export interface WorkNoteDraftSnapshotView {
  title: string;
  contentMarkdown: string;
  v1Fields: WorkNoteV1Fields;
}

export interface WorkNoteProposeResponse {
  requestId: string | null;
  proposalId: string;
  action: WorkNoteAssistantAction;
  mode: WorkNoteAssistantMode;
  language: CaptureAssistantLanguage;
  context: AiContextIdentity;
  baseDraftRevision: number;
  baseContentHash: string;
  expiresAt: string;
  original: WorkNoteDraftSnapshotView;
  proposed: WorkNoteDraftSnapshotView;
  sections: readonly WorkNoteSectionProposal[];
  missingInformation: readonly WorkNoteMissingInfoItem[];
  clarificationQuestions: readonly WorkNoteClarificationQuestion[];
  suggestedReferences: readonly WorkNoteSuggestedReference[];
  userProvidedRefs: readonly AiUserProvidedRef[];
  limitations: readonly AiLimitationCode[];
  suggestedActions: readonly AiSuggestedAction[];
  reasonCode: AiReasonCode | null;
  degraded: boolean;
  requiresExplicitSave: true;
}

export interface WorkNoteApplyInput {
  operationId: string;
  expectedBaseDraftRevision: number;
  currentDraftRevision: number;
  currentContentHash: string;
  selectedSectionIds: readonly WorkNoteSectionId[];
  selectedReferenceIds?: readonly string[];
  applyTitle?: boolean;
  currentDraft: WorkNoteDraftPayload;
}

export interface WorkNoteApplyResponse {
  applied: true;
  proposalId: string;
  nextDraftRevision: number;
  nextContentHash: string;
  appliedSectionIds: readonly WorkNoteSectionId[];
  appliedReferenceIds: readonly string[];
  mergedDraft: WorkNoteDraftSnapshotView;
  requiresExplicitSave: true;
}

export interface ProposalDiscardResponse {
  discarded: true;
  proposalId: string;
}

// ---------------------------------------------------------------------------
// G13b — Periodic Work Report Assistant Types
// ---------------------------------------------------------------------------

export const WORK_REPORT_ASSISTANT_ACTIONS = [
  'generate',
  'improve',
  'regenerate',
] as const;
export type WorkReportAssistantAction =
  (typeof WORK_REPORT_ASSISTANT_ACTIONS)[number];

export const WORK_REPORT_SECTION_IDS = [
  'completed',
  'in_progress',
  'planned',
  'blocked',
  'unknown',
  'referenced_notes',
  'verified_references',
] as const;
export type WorkReportSectionId = (typeof WORK_REPORT_SECTION_IDS)[number];

export type WorkReportSectionCategory =
  | 'COMPLETED'
  | 'IN_PROGRESS'
  | 'PLANNED'
  | 'BLOCKED'
  | 'UNKNOWN'
  | 'USER_NOTES'
  | 'VERIFIED_KNOWLEDGE';

export interface WorkReportDraftContentPayload {
  title?: string;
  contentMarkdown?: string;
}

export interface WorkReportProposeInput {
  operationId: string;
  action: WorkReportAssistantAction;
  baseReportVersion: number;
  baseContentHash: string;
  language?: CaptureAssistantLanguage;
  periodStart?: string;
  periodEnd?: string;
  timezone?: string;
  currentDraft?: WorkReportDraftContentPayload;
}

export interface WorkReportSectionStatementItem {
  text: string;
  provenance: AiProvenance;
  citationCode?: string;
  refId?: string;
  documentVersionId?: string | null;
}

export interface WorkReportSectionProposal {
  sectionId: WorkReportSectionId;
  category: WorkReportSectionCategory;
  heading: string;
  content: string;
  provenance: AiProvenance;
  hasEvidence: boolean;
  items: readonly WorkReportSectionStatementItem[];
}

export interface WorkReportVerifiedKnowledgeRef {
  code: string;
  provenance: 'VERIFIED_KNOWLEDGE';
  sourceType: AiEvidenceSourceType;
  continuumSource: AiContinuumSourceRef | null;
  sagDocumentId: string;
  documentVersionId: string;
  versionNo: number | null;
  title: string;
  heading: string | null;
  sectionPath: string | null;
  snippet: string;
}

export interface WorkReportPreviousReportRef {
  reportId: string;
  periodStart: string;
  periodEnd: string;
  status: string;
  title: string;
  provenance: 'USER_PROVIDED' | 'VERIFIED_KNOWLEDGE';
}

export interface WorkReportAssistantEvidenceSummary {
  tasksTouchedCount: number;
  tasksCompletedCount: number;
  tasksInProgressCount: number;
  tasksBlockedCount: number;
  tasksOverdueCount: number;
  tasksPlannedCount: number;
  tasksUnrecordedAssignedCount: number;
  eventsCount: number;
  worklogsCount: number;
  totalLoggedMinutes: number;
  taskNotesCount: number;
  verifiedKnowledgeCount: number;
  previousReportsCount: number;
}

export interface WorkReportPeriodWindow {
  periodStart: string;
  periodEnd: string;
  boundaryMode: 'HALF_OPEN_START_INCLUSIVE_END_EXCLUSIVE';
  timezone: string;
  frequency: string;
}

export interface WorkReportProposeResponse {
  requestId: string | null;
  proposalId: string;
  reportId: string;
  projectId: string;
  action: WorkReportAssistantAction;
  mode: 'LLM_HYBRID' | 'SYMBOLIC_FALLBACK';
  language: CaptureAssistantLanguage;
  context: AiContextIdentity;
  periodWindow: WorkReportPeriodWindow;
  baseReportVersion: number;
  baseContentHash: string;
  expiresAt: string;
  original: {
    title: string;
    contentMarkdown: string;
  };
  proposed: {
    title: string;
    contentMarkdown: string;
  };
  sections: readonly WorkReportSectionProposal[];
  citations: readonly {
    code: string;
    kind: 'TASK' | 'NOTE' | 'KNOWLEDGE';
    refId: string;
    label: string;
    status?: string;
    provenance: AiProvenance;
    documentVersionId?: string | null;
    versionNo?: number | null;
  }[];
  operationalRefs: readonly AiOperationalRef[];
  verifiedKnowledgeRefs: readonly WorkReportVerifiedKnowledgeRef[];
  userProvidedRefs: readonly AiUserProvidedRef[];
  previousReportsSummary: readonly WorkReportPreviousReportRef[];
  evidenceSummary: WorkReportAssistantEvidenceSummary;
  insufficientActivity: boolean;
  limitations: readonly AiLimitationCode[];
  suggestedActions: readonly AiSuggestedAction[];
  reasonCode: AiReasonCode | null;
  degraded: boolean;
  requiresExplicitSave: true;
}

export interface WorkReportApplyInput {
  operationId: string;
  expectedBaseReportVersion: number;
  currentReportVersion: number;
  currentContentHash: string;
  selectedSectionIds: readonly WorkReportSectionId[];
  mode: 'replace_selected' | 'append_selected';
  applyTitle?: boolean;
  currentDraft: {
    title: string;
    contentMarkdown: string;
  };
}

export interface WorkReportApplyResponse {
  applied: true;
  proposalId: string;
  reportId: string;
  nextContentHash: string;
  appliedSectionIds: readonly WorkReportSectionId[];
  mergedDraft: {
    title: string;
    contentMarkdown: string;
  };
  requiresExplicitSave: true;
}

// ---------------------------------------------------------------------------
// Validation & Hashing Helpers
// ---------------------------------------------------------------------------

export const OBJECT_ID_RE = /^[a-f\d]{24}$/i;
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SHA256_RE = /^[a-f\d]{64}$/i;

export function validationError(
  message: string,
  code: 'VALIDATION_FAILED' | 'INVALID_REPORT_PERIOD' = 'VALIDATION_FAILED',
): BadRequestException {
  return new BadRequestException({ code, message });
}

export function assertAllowlistedRecord(
  value: unknown,
  allowedKeys: readonly string[],
  label = 'Request body',
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError(`${label} must be a JSON object.`);
  }
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!allowedKeys.includes(key)) {
      throw validationError(`Unexpected field "${key}" in ${label}.`);
    }
  }
  return rec;
}

export function assertObjectId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !OBJECT_ID_RE.test(value.trim())) {
    throw validationError(`${field} must be a valid 24-hex ObjectId.`);
  }
  return value.trim().toLowerCase();
}

export function assertUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
    throw validationError(`${field} must be a valid UUID.`);
  }
  return value.trim().toLowerCase();
}

export function assertSha256(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_RE.test(value.trim())) {
    throw validationError(`${field} must be a valid 64-hex SHA-256 hash.`);
  }
  return value.trim().toLowerCase();
}

export function assertNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw validationError(`${field} must be a non-negative integer.`);
  }
  return value;
}

export function computeWorkNoteContentHash(
  draft: WorkNoteDraftPayload,
  editorSchema: WorkNoteEditorSchema,
): string {
  const canonical =
    editorSchema === 'v1_fields'
      ? {
          schema: 'v1_fields',
          title: (draft.title ?? '').replace(/\r\n?/g, '\n'),
          accomplishments: (draft.accomplishments ?? '').replace(
            /\r\n?/g,
            '\n',
          ),
          approach: (draft.approach ?? '').replace(/\r\n?/g, '\n'),
          reason: (draft.reason ?? '').replace(/\r\n?/g, '\n'),
        }
      : {
          schema: 'v2_markdown',
          title: (draft.title ?? '').replace(/\r\n?/g, '\n'),
          contentMarkdown: (draft.contentMarkdown ?? '').replace(
            /\r\n?/g,
            '\n',
          ),
        };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function computeWorkReportContentHash(draft: {
  title?: string;
  contentMarkdown?: string;
}): string {
  const canonical = {
    title: (draft.title ?? '').replace(/\r\n?/g, '\n'),
    contentMarkdown: (draft.contentMarkdown ?? '').replace(/\r\n?/g, '\n'),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function computePayloadHash(value: unknown): string {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_k, v: unknown) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
                a.localeCompare(b),
              ),
            )
          : v,
      ),
    )
    .digest('hex');
}
