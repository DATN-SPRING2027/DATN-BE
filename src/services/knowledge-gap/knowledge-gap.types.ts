export const KNOWLEDGE_GAP_SUPPORTED_RULE_IDS = [
  'GAP-01',
  'GAP-02',
  'GAP-03',
  'GAP-04',
  'GAP-05',
  'GAP-06',
  'GAP-07',
  'GAP-09',
] as const;

export type KnowledgeGapRuleId =
  (typeof KNOWLEDGE_GAP_SUPPORTED_RULE_IDS)[number];

export const KNOWLEDGE_GAP_ALL_RULE_IDS = [
  'GAP-01',
  'GAP-02',
  'GAP-03',
  'GAP-04',
  'GAP-05',
  'GAP-06',
  'GAP-07',
  'GAP-08',
  'GAP-09',
  'GAP-10',
] as const;

export type KnowledgeGapCatalogRuleId =
  (typeof KNOWLEDGE_GAP_ALL_RULE_IDS)[number];

export const KNOWLEDGE_GAP_RULE_VERSION = '1.0.0' as const;

export type KnowledgeGapRuleSupportStatus =
  'SUPPORTED' | 'NOT_APPLICABLE' | 'NOT_IMPLEMENTED';

export interface KnowledgeGapRuleCatalogEntry {
  readonly ruleId: KnowledgeGapCatalogRuleId;
  readonly ruleVersion: string | null;
  readonly category: string;
  readonly supportStatus: KnowledgeGapRuleSupportStatus;
  readonly rationale: string;
}

export const KNOWLEDGE_GAP_RULE_CATALOG: readonly KnowledgeGapRuleCatalogEntry[] =
  [
    {
      ruleId: 'GAP-01',
      ruleVersion: KNOWLEDGE_GAP_RULE_VERSION,
      category: 'MISSING_REQUIRED_WORK_NOTE',
      supportStatus: 'SUPPORTED',
      rationale:
        'Open Handover selected/preflight tasks with zero confirmed Task Notes.',
    },
    {
      ruleId: 'GAP-02',
      ruleVersion: KNOWLEDGE_GAP_RULE_VERSION,
      category: 'MISSING_IMPLEMENTATION_KNOWLEDGE',
      supportStatus: 'SUPPORTED',
      rationale:
        'Required Handover revision items explicitly reviewed as GAP_REMAINS.',
    },
    {
      ruleId: 'GAP-03',
      ruleVersion: KNOWLEDGE_GAP_RULE_VERSION,
      category: 'MISSING_VALIDATION_EVIDENCE',
      supportStatus: 'SUPPORTED',
      rationale:
        'Handover revision items with evidenceRequired=true and unapproved/pending validation evidence.',
    },
    {
      ruleId: 'GAP-04',
      ruleVersion: KNOWLEDGE_GAP_RULE_VERSION,
      category: 'OUTDATED_OR_REVOKED_EVIDENCE',
      supportStatus: 'SUPPORTED',
      rationale:
        'Revoked or superseded (version drift) required sources; never triggered by document age.',
    },
    {
      ruleId: 'GAP-05',
      ruleVersion: KNOWLEDGE_GAP_RULE_VERSION,
      category: 'KNOWLEDGE_AVAILABILITY_ISSUE',
      supportStatus: 'SUPPORTED',
      rationale:
        'Wave 2 Knowledge Availability states (FAILED, PENDING_REVIEW, QUEUED, INDEXING, PAUSED, UNVERIFIED).',
    },
    {
      ruleId: 'GAP-06',
      ruleVersion: KNOWLEDGE_GAP_RULE_VERSION,
      category: 'HANDOVER_EVIDENCE_INCOMPLETENESS',
      supportStatus: 'SUPPORTED',
      rationale:
        'Authoritative Handover completion readiness and preflight hard blockers.',
    },
    {
      ruleId: 'GAP-07',
      ruleVersion: KNOWLEDGE_GAP_RULE_VERSION,
      category: 'UNRESOLVED_KNOWLEDGE_CONFLICT',
      supportStatus: 'SUPPORTED',
      rationale:
        'Unresolved conflicts from SAG Conflict Resolution (PENDING_REVIEW, NEEDS_REVALIDATION, REVOKED_WINNER).',
    },
    {
      ruleId: 'GAP-08',
      ruleVersion: null,
      category: 'MISSING_EXPLICIT_RELATIONSHIP',
      supportStatus: 'NOT_APPLICABLE',
      rationale:
        'No accepted domain policy mandates explicit knowledge_relations links on tasks or documents.',
    },
    {
      ruleId: 'GAP-09',
      ruleVersion: KNOWLEDGE_GAP_RULE_VERSION,
      category: 'OUTSTANDING_CLARIFICATION',
      supportStatus: 'SUPPORTED',
      rationale:
        'Open Handover KNOWLEDGE_GAP follow-ups (overdue vs active) and NEEDS_CLARIFICATION revision items.',
    },
    {
      ruleId: 'GAP-10',
      ruleVersion: null,
      category: 'CRITICAL_KNOWLEDGE_CONCENTRATION',
      supportStatus: 'NOT_IMPLEMENTED',
      rationale:
        'No populated ownership/coverage workflow exists; employee risk/productivity scoring and attrition inference are prohibited.',
    },
  ];

export const KNOWLEDGE_GAP_STATUS_CLASSES = [
  'CONFIRMED_VIOLATION',
  'POTENTIAL_IMPROVEMENT',
  'INSUFFICIENT_INFORMATION',
  'EVALUATION_UNAVAILABLE',
] as const;
export type KnowledgeGapStatusClass =
  (typeof KNOWLEDGE_GAP_STATUS_CLASSES)[number];

export const KNOWLEDGE_GAP_SEVERITIES = [
  'CRITICAL',
  'HIGH',
  'MEDIUM',
  'LOW',
] as const;
export type KnowledgeGapSeverity = (typeof KNOWLEDGE_GAP_SEVERITIES)[number];

export const KNOWLEDGE_GAP_FINDING_STATES = [
  'ACTIVE',
  'CLEARED',
  'REOPENED',
] as const;
export type KnowledgeGapFindingLifecycleState =
  (typeof KNOWLEDGE_GAP_FINDING_STATES)[number];

export type KnowledgeGapEntityType =
  | 'TASK'
  | 'PROJECT_DOCUMENT'
  | 'WORK_REPORT'
  | 'WORK_NOTE'
  | 'HANDOVER'
  | 'HANDOVER_ITEM'
  | 'HANDOVER_FOLLOW_UP'
  | 'CONFLICT'
  | 'PROJECT';

export type KnowledgeGapRuleFamily = 'HANDOVER' | 'CAPTURE' | 'CONFLICTS';

export interface KnowledgeGapTriggeringFact {
  readonly code: string;
  readonly field: string;
  readonly value: string | number | boolean | null;
  readonly expected?: string | number | boolean | null;
  readonly observedAt: string;
}

/**
 * Stored in MongoDB with ZERO confidential snippets or raw titles (Security C06).
 * Display labels are hydrated only after live per-viewer re-authorization.
 */
export interface KnowledgeGapEvidenceRef {
  readonly kind:
    | 'TASK'
    | 'PROJECT_DOCUMENT'
    | 'WORK_REPORT'
    | 'WORK_NOTE'
    | 'HANDOVER'
    | 'HANDOVER_ITEM'
    | 'HANDOVER_FOLLOW_UP'
    | 'CONFLICT'
    | 'KNOWLEDGE_OBJECT';
  readonly id: string;
  readonly version?: number | null;
  readonly currentVersion?: number | null;
  readonly status?: string | null;
  readonly available?: boolean;
  readonly displayLabel?: string | null;
}

export type KnowledgeGapActionKind =
  | 'OPEN_TASK'
  | 'OPEN_CAPTURE_EDITOR'
  | 'OPEN_INDEXING_DETAIL'
  | 'OPEN_DOCUMENT_REVIEW'
  | 'OPEN_HANDOVER'
  | 'OPEN_HANDOVER_FOLLOWUPS'
  | 'OPEN_CONFLICT_RESOLUTION'
  | 'RETRY_INDEXING'
  | 'CREATE_GAP_RECORD'
  | 'CREATE_REMEDIATION_TASK';

export interface KnowledgeGapAuthorizedAction {
  readonly kind: KnowledgeGapActionKind;
  readonly labelKey: string;
  readonly targetId: string;
  readonly targetKind?: KnowledgeGapEntityType | 'KNOWLEDGE_OBJECT';
  readonly version?: number | null;
  readonly handoverId?: string | null;
  readonly requiresUserAction: true;
  readonly isMutation: boolean;
}

/**
 * Persisted finding document shape (continuum_lifecycle.knowledge_gap_findings).
 * Strictly data-minimized per Security C06: no confidential document snippets or titles.
 */
export interface StoredKnowledgeGapFinding {
  readonly id: string;
  readonly findingKey: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly handoverId: string | null;
  readonly ruleId: KnowledgeGapRuleId;
  readonly ruleVersion: string;
  readonly ruleFamily: KnowledgeGapRuleFamily;
  readonly category: string;
  readonly entityType: KnowledgeGapEntityType;
  readonly entityId: string;
  readonly discriminator: string;
  readonly statusClass: KnowledgeGapStatusClass;
  readonly severity: KnowledgeGapSeverity;
  readonly severityReasonCode: string;
  readonly lifecycleState: KnowledgeGapFindingLifecycleState;
  readonly triggeringFacts: readonly KnowledgeGapTriggeringFact[];
  readonly evidenceRefs: readonly KnowledgeGapEvidenceRef[];
  readonly explanationCode: string;
  readonly explanationParams: Readonly<
    Record<string, string | number | boolean | null>
  >;
  readonly explanation: string;
  readonly recommendedRemediationCode: string;
  readonly recommendedRemediation: string;
  readonly firstDetectedAt: string;
  readonly lastDetectedAt: string;
  readonly clearedAt: string | null;
  readonly reopenedAt: string | null;
  readonly occurrenceCount: number;
  readonly lastEvaluationRunId: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type Datn413GapStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';

export type Datn413GapReason =
  | 'INSUFFICIENT_EVIDENCE'
  | 'REQUIRED_KNOWLEDGE_MISSING'
  | 'REQUIRED_KNOWLEDGE_OVERDUE';

export type Datn413GapSourceKind =
  | 'GAP_FINDING'
  | 'ASSISTANT_INSUFFICIENT_EVIDENCE'
  | 'REQUIRED_KNOWLEDGE_FOLLOW_UP';

export interface Datn413GapReference {
  readonly kind:
    | 'TASK'
    | 'PROJECT_DOCUMENT'
    | 'WORK_REPORT'
    | 'WORK_NOTE'
    | 'HANDOVER'
    | 'KNOWLEDGE_OBJECT';
  readonly id: string;
  readonly version?: number | null;
}

export interface Datn413ProjectedReference extends Datn413GapReference {
  readonly availability: 'AVAILABLE' | 'UNAVAILABLE';
  readonly displayLabel?: string | null;
}

/**
 * Formal human-owned DATN-413 R0.8 Knowledge Gap record (continuum_lifecycle.knowledge_gaps).
 * Lifecycle is strictly OPEN -> IN_PROGRESS -> RESOLVED (no IGNORED, no auto-resolve, no reopen).
 */
export interface StoredDatn413GapRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly teamId: string | null;
  readonly title: string;
  readonly description: string;
  readonly severity: KnowledgeGapSeverity;
  readonly status: Datn413GapStatus;
  readonly reason: Datn413GapReason;
  readonly sourceKind: Datn413GapSourceKind;
  readonly sourceFindingId: string | null;
  readonly reportedByUserId: string;
  readonly assignedToUserId: string | null;
  readonly references: readonly Datn413GapReference[];
  readonly resolutionOutcome: 'RESOLVED' | null;
  readonly resolutionNote: string | null;
  readonly resolvedByUserId: string | null;
  readonly resolvedAt: string | null;
  readonly resolutionReferences: readonly Datn413GapReference[];
  readonly retentionExpiresAt: string | null;
  readonly idempotencyKey: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface Datn413GapRecordDto {
  readonly id: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly title: string;
  readonly description: string;
  readonly severity: KnowledgeGapSeverity;
  readonly status: Datn413GapStatus;
  readonly reason: Datn413GapReason;
  readonly sourceKind: Datn413GapSourceKind;
  readonly sourceFindingId: string | null;
  readonly reportedByUserId: string;
  readonly assignedToUserId: string | null;
  readonly references: readonly Datn413ProjectedReference[];
  readonly resolutionOutcome: 'RESOLVED' | null;
  readonly resolutionNote: string | null;
  readonly resolvedByUserId: string | null;
  readonly resolvedAt: string | null;
  readonly resolutionReferences: readonly Datn413ProjectedReference[];
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly permissions: {
    readonly canEditSummary: boolean;
    readonly canUpdateProgress: boolean;
    readonly canAssign: boolean;
    readonly canResolve: boolean;
  };
}

export interface KnowledgeGapFindingDto {
  readonly id: string;
  readonly findingKey: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly handoverId: string | null;
  readonly ruleId: KnowledgeGapRuleId;
  readonly ruleVersion: string;
  readonly category: string;
  readonly entityType: KnowledgeGapEntityType;
  readonly entityId: string;
  readonly entityDisplayLabel: string;
  readonly statusClass: KnowledgeGapStatusClass;
  readonly severity: KnowledgeGapSeverity;
  readonly severityReasonCode: string;
  readonly lifecycleState: KnowledgeGapFindingLifecycleState;
  readonly triggeringFacts: readonly KnowledgeGapTriggeringFact[];
  readonly evidenceRefs: readonly KnowledgeGapEvidenceRef[];
  readonly explanationCode: string;
  readonly explanationParams: Readonly<
    Record<string, string | number | boolean | null>
  >;
  readonly explanation: string;
  readonly recommendedRemediationCode: string;
  readonly recommendedRemediation: string;
  readonly firstDetectedAt: string;
  readonly lastDetectedAt: string;
  readonly clearedAt: string | null;
  readonly reopenedAt: string | null;
  readonly occurrenceCount: number;
  readonly version: number;
  readonly authorizedActions: readonly KnowledgeGapAuthorizedAction[];
  readonly linkedGapRecord: {
    readonly id: string;
    readonly status: Datn413GapStatus;
    readonly version: number;
    readonly assignedToUserId: string | null;
    readonly resolvedAt: string | null;
  } | null;
}

export interface KnowledgeGapSummaryDto {
  readonly total: number;
  readonly active: number;
  readonly reopened: number;
  readonly cleared: number;
  readonly byStatusClass: Record<KnowledgeGapStatusClass, number>;
  readonly bySeverity: Record<KnowledgeGapSeverity, number>;
  readonly byRuleId: Partial<Record<KnowledgeGapRuleId, number>>;
}

export type KnowledgeGapEvaluationStatus =
  'VERIFIED' | 'PARTIAL_UNAVAILABLE' | 'UNAVAILABLE' | 'NEVER_RUN';

export interface KnowledgeGapListResponseDto {
  readonly projectId: string;
  readonly handoverId: string | null;
  readonly scopeLevel: 'PROJECT' | 'ENTITY_SCOPED';
  readonly evaluationStatus: KnowledgeGapEvaluationStatus;
  readonly lastEvaluatedAt: string | null;
  readonly canRunDetection: boolean;
  readonly explanationFeatureEnabled: boolean;
  /** Non-null ONLY for Project Team Leader / in-scope Coordinator D. Null for non-Leader Members (zero count oracle). */
  readonly projectSummary: KnowledgeGapSummaryDto | null;
  /** Strictly computed from the viewer's returned visible findings. */
  readonly visibleSummary: KnowledgeGapSummaryDto;
  readonly supportedRules: readonly KnowledgeGapRuleCatalogEntry[];
  readonly findings: readonly KnowledgeGapFindingDto[];
}

export interface KnowledgeGapDetectionRunResponseDto {
  readonly runId: string;
  readonly projectId: string;
  readonly handoverId: string | null;
  readonly evaluatedAt: string;
  readonly evaluationStatus: KnowledgeGapEvaluationStatus;
  readonly sourceAvailability: Record<
    KnowledgeGapRuleFamily,
    'AVAILABLE' | 'UNAVAILABLE'
  >;
  readonly stats: {
    readonly detected: number;
    readonly created: number;
    readonly updated: number;
    readonly reopened: number;
    readonly cleared: number;
    readonly unchanged: number;
  };
  readonly generationCalls: 0;
  readonly list: KnowledgeGapListResponseDto;
}

export interface KnowledgeGapExplanationResponseDto {
  readonly findingId: string;
  readonly ruleId: KnowledgeGapRuleId;
  readonly ruleVersion: string;
  readonly statusClass: KnowledgeGapStatusClass;
  readonly severity: KnowledgeGapSeverity;
  readonly deterministicExplanation: string;
  readonly continuityImpact: string;
  readonly recommendedNextStep: string;
  readonly aiExplanationAvailable: boolean;
  readonly aiExplanation: string | null;
  readonly reasonCode: string | null;
  readonly limitations: readonly string[];
  readonly modelConfig: string | null;
  readonly generatedAt: string;
}

export interface KnowledgeGapRecheckResponseDto {
  readonly finding: KnowledgeGapFindingDto;
  readonly previousState: KnowledgeGapFindingLifecycleState;
  readonly currentState: KnowledgeGapFindingLifecycleState;
  readonly conditionStillPresent: boolean;
  readonly evaluationAvailable: boolean;
  readonly checkedAt: string;
}

export type KnowledgeGapRemediationActionType =
  'CREATE_GAP_RECORD' | 'CREATE_REMEDIATION_TASK' | 'RETRY_INDEXING';

export interface KnowledgeGapRemediationResponseDto {
  readonly findingId: string;
  readonly action: KnowledgeGapRemediationActionType;
  readonly outcome: 'CREATED' | 'TRIGGERED' | 'REPLAYED';
  readonly createdGapRecord?: Datn413GapRecordDto;
  readonly createdTask?: {
    readonly id: string;
    readonly key: string;
    readonly title: string;
    readonly status: string;
  };
  readonly retryResult?: {
    readonly sourceKind: 'PROJECT_DOCUMENT' | 'WORK_REPORT';
    readonly sourceId: string;
    readonly indexState: string;
  };
}

/**
 * Single-source-of-truth snapshot exported to G10 Handover Copilot.
 */
export interface HandoverKnowledgeGapsSnapshot {
  readonly projectId: string;
  readonly handoverId: string;
  readonly evaluatedAt: string | null;
  readonly evaluationStatus: KnowledgeGapEvaluationStatus;
  readonly featureEnabled: boolean;
  readonly findings: readonly KnowledgeGapFindingDto[];
  readonly counts: {
    readonly total: number;
    readonly confirmedViolation: number;
    readonly potentialImprovement: number;
    readonly insufficientInformation: number;
    readonly evaluationUnavailable: number;
    readonly bySeverity: Record<KnowledgeGapSeverity, number>;
  };
}

export interface KnowledgeGapFilterParams {
  readonly handoverId?: string;
  readonly ruleId?: KnowledgeGapRuleId;
  readonly severity?: KnowledgeGapSeverity;
  readonly statusClass?: KnowledgeGapStatusClass;
  readonly lifecycleState?: KnowledgeGapFindingLifecycleState | 'ALL';
  readonly entityType?: KnowledgeGapEntityType;
}

export interface KnowledgeGapRunRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly handoverId: string | null;
  readonly leaseKey: string;
  readonly triggeredByUserId: string;
  readonly state: 'RUNNING' | 'COMPLETED' | 'FAILED';
  readonly evaluationStatus: KnowledgeGapEvaluationStatus;
  readonly sourceAvailability: Record<
    KnowledgeGapRuleFamily,
    'AVAILABLE' | 'UNAVAILABLE'
  >;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly leaseExpiresAt: string;
}
