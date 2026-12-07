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

export interface WorkReportCollectedEvidence {
  taskSnapshot: WorkReportTaskEvidenceSnapshot;
  taskNotes: WorkReportNoteEvidenceItem[];
  taskEvidenceStatus?: WorkReportTaskEvidenceStatus;
}

export interface WorkReportDraftCitation {
  code: string;
  kind: 'TASK' | 'NOTE';
  refId: string;
  label: string;
  status?: string;
}

export interface WorkReportEvidenceSummary {
  tasksTouchedCount: number;
  tasksCompletedCount: number;
  tasksInProgressCount: number;
  tasksBlockedCount: number;
  tasksOverdueCount: number;
  eventsCount: number;
  worklogsCount: number;
  totalLoggedMinutes: number;
  taskNotesCount: number;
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
