import type {
  WorkReportTaskEvidenceItem,
  WorkReportTaskEvidenceSnapshot,
} from '../../../task/workspace/work-report-task-evidence.service';
import type { SecurityReport } from '../work-note-agent/security/security.types';

export type WorkReportAiMode = 'LLM_HYBRID' | 'SYMBOLIC_FALLBACK';

export type WorkReportAiLanguage = 'vi' | 'en';

export type DriftClaimVerdict =
  'VERIFIED' | 'STATUS_CONFLICT' | 'HIDDEN_BLOCKER' | 'LOW_EVIDENCE';

export type WorkReportVerificationStatus =
  | 'PENDING'
  | 'COMPLETED'
  | 'BLOCKED_SENSITIVE_DATA'
  | 'EVIDENCE_UNAVAILABLE'
  | 'FAILED';

export type WorkReportOverallVerdict =
  'PENDING' | 'ALIGNED' | 'NEEDS_ATTENTION' | 'HIGH_DRIFT';

export interface WorkReportNoteEvidenceItem {
  id: string;
  citationCode: string;
  taskId: string;
  taskKey?: string;
  title: string;
  excerpt: string;
  blocker?: string;
  nextStep?: string;
  createdAt: string;
}

export interface WorkReportTaskEvidenceStatus {
  available: boolean;
  source: 'MONOLITH_CONTRACT' | 'TASK_SERVICE_HTTP' | 'UNAVAILABLE';
  errorCode?: string;
  retryable?: boolean;
}

export interface WorkReportPreviousReportItem {
  reportId: string;
  periodStart: string;
  periodEnd: string;
  status: string;
  title: string;
  excerpt: string;
}

export interface WorkReportVerifiedKnowledgeItem {
  code: string;
  sagDocumentId: string;
  documentVersionId: string;
  versionNo: number | null;
  sourceType: 'PROJECT_DOCUMENT' | 'WORK_REPORT' | 'SAG_DOCUMENT';
  title: string;
  heading: string | null;
  sectionPath: string | null;
  snippet: string;
}

export interface WorkReportCollectedEvidence {
  taskSnapshot: WorkReportTaskEvidenceSnapshot;
  taskNotes: WorkReportNoteEvidenceItem[];
  taskEvidenceStatus?: WorkReportTaskEvidenceStatus;
  previousReports?: WorkReportPreviousReportItem[];
  verifiedKnowledge?: WorkReportVerifiedKnowledgeItem[];
}

export type WorkReportCitationProvenance =
  | 'OPERATIONAL_FACT'
  | 'USER_PROVIDED'
  | 'VERIFIED_KNOWLEDGE'
  | 'UNREVIEWED_CONTENT';

export interface WorkReportDraftCitation {
  code: string;
  kind: 'TASK' | 'NOTE' | 'KNOWLEDGE';
  refId: string;
  label: string;
  status?: string;
  provenance?: WorkReportCitationProvenance;
  documentVersionId?: string | null;
  versionNo?: number | null;
}

export interface WorkReportEvidenceSummary {
  tasksTouchedCount: number;
  tasksCompletedCount: number;
  tasksInProgressCount: number;
  tasksBlockedCount: number;
  tasksOverdueCount: number;
  tasksPlannedCount?: number;
  tasksUnrecordedAssignedCount?: number;
  eventsCount: number;
  worklogsCount: number;
  totalLoggedMinutes: number;
  taskNotesCount: number;
  verifiedKnowledgeCount?: number;
  previousReportsCount?: number;
}

export interface WorkReportStructuredSectionItem {
  text: string;
  provenance: WorkReportCitationProvenance;
  citationCode?: string;
  refId?: string;
  documentVersionId?: string | null;
}

export interface WorkReportStructuredSection {
  sectionId:
    | 'completed'
    | 'in_progress'
    | 'planned'
    | 'blocked'
    | 'unknown'
    | 'referenced_notes'
    | 'verified_references';
  category:
    | 'COMPLETED'
    | 'IN_PROGRESS'
    | 'PLANNED'
    | 'BLOCKED'
    | 'UNKNOWN'
    | 'USER_NOTES'
    | 'VERIFIED_KNOWLEDGE';
  heading: string;
  content: string;
  provenance: WorkReportCitationProvenance;
  hasEvidence: boolean;
  items: WorkReportStructuredSectionItem[];
}

export interface WorkReportAutoDraftResult {
  reportId: string;
  projectId: string;
  periodStart: string;
  periodEnd: string;
  title: string;
  contentMarkdown: string;
  citations: WorkReportDraftCitation[];
  evidenceSummary: WorkReportEvidenceSummary;
  sections?: WorkReportStructuredSection[];
  insufficientActivity?: boolean;
  periodBoundaryMode?: 'HALF_OPEN_START_INCLUSIVE_END_EXCLUSIVE';
  mode: WorkReportAiMode;
  language: WorkReportAiLanguage;
  generatedAt: string;
  security?: SecurityReport;
}

export interface DriftClaimItem {
  id: string;
  claimText: string;
  section: string;
  verdict: Exclude<DriftClaimVerdict, 'HIDDEN_BLOCKER'>;
  confidence: number;
  explanation: string;
  matchedTaskId?: string;
  matchedTaskKey?: string;
  matchedTaskTitle?: string;
  matchedTaskStatus?: string;
  matchedNoteCode?: string;
  similarityScore?: number;
}

export interface HiddenBlockerItem {
  taskId: string;
  taskKey: string;
  title: string;
  status: string;
  priority: string;
  dueDate: string | null;
  isBlocked: boolean;
  isOverdue: boolean;
  reason: string;
}

export interface DriftVerificationCounts {
  verified: number;
  statusConflict: number;
  hiddenBlocker: number;
  lowEvidence: number;
}

export interface WorkReportVerificationSummary {
  verificationId?: string;
  reportVersion: number;
  status: WorkReportVerificationStatus;
  overallVerdict: WorkReportOverallVerdict;
  mode?: WorkReportAiMode;
  counts: DriftVerificationCounts;
  verifiedTaskIds: string[];
  queuedAt?: string;
  completedAt?: string;
  errorCode?: string;
}

export interface WorkReportVerificationRecord extends WorkReportVerificationSummary {
  id: string;
  organizationId: string;
  projectId: string;
  reportId: string;
  memberUserId: string;
  claims: DriftClaimItem[];
  hiddenBlockers: HiddenBlockerItem[];
  evidenceSummary: WorkReportEvidenceSummary;
  embeddingBackend: 'REMOTE_API' | 'LOCAL_HASHED_NGRAM';
  security?: SecurityReport;
  createdAt: string;
  updatedAt: string;
}

export interface PeriodPulseBlockerCluster {
  id: string;
  clusterTitle: string;
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
  memberCount: number;
  affectedMembers: Array<{
    memberId: string;
    memberName: string;
    reportId: string;
    snippet: string;
  }>;
  relatedTasks: Array<{
    taskId: string;
    taskKey: string;
    title: string;
    status: string;
  }>;
  similarityScore: number;
}

export interface PeriodPulseDriftHighlight {
  reportId: string;
  memberId: string;
  memberName: string;
  overallVerdict: WorkReportOverallVerdict;
  statusConflictCount: number;
  hiddenBlockerCount: number;
  topIssue: string;
}

export interface PeriodPulseResult {
  projectId: string;
  periodStart: string;
  periodEnd: string;
  mode: WorkReportAiMode;
  embeddingBackend: 'REMOTE_API' | 'LOCAL_HASHED_NGRAM';
  coverage: {
    totalReports: number;
    submittedCount: number;
    approvedCount: number;
    pendingReviewCount: number;
    overdueOrDraftCount: number;
    verifiedReportsCount: number;
  };
  blockerClusters: PeriodPulseBlockerCluster[];
  driftHighlights: PeriodPulseDriftHighlight[];
  summaryMarkdown: string;
  leaderDraftSeed: {
    title: string;
    contentMarkdown: string;
  };
  generatedAt: string;
}

export interface MemberReportPulseSource {
  reportId: string;
  memberId: string;
  memberName: string;
  status: string;
  title: string;
  contentMarkdown: string;
  blockers?: string;
  verification?: WorkReportVerificationRecord | null;
}

export type TaskEvidenceLookup = ReadonlyMap<
  string,
  WorkReportTaskEvidenceItem
>;
