import type {
  AiContinuumSourceRef,
  AiContextIdentity,
  AiOperationalRef,
  AiProvenance,
  SharedAiResponse,
} from '../shared-ai';
import type {
  WorkspaceTaskPriority,
  WorkspaceTaskStatus,
  WorkspaceTaskType,
} from '../../../services/task/workspace/task-workspace.types';

export const TASK_ASSISTANT_SUGGESTED_QUESTIONS = [
  'objective',
  'next_steps',
  'related_docs',
  'technical_decisions',
  'blockers',
  'dependencies',
  'approved_version',
  'missing_info',
  'new_assignee_start',
  'historical_decision',
] as const;

export type TaskAssistantSuggestedQuestionId =
  (typeof TASK_ASSISTANT_SUGGESTED_QUESTIONS)[number];

export type TaskAssistantIntent =
  'OPERATIONAL_ONLY' | 'KNOWLEDGE_ONLY' | 'HYBRID';

export type TaskAssistantBlockerItem = Readonly<{
  source: 'STATUS_BLOCKED' | 'TRANSITION_REASON' | 'BLOCKED_SUBTASK';
  summary: string;
  observedAt: string;
}>;

export type TaskAssistantActivityItem = Readonly<{
  id: string;
  type: 'TASK_CREATED' | 'TASK_STATUS_TRANSITIONED' | 'TASK_UPDATED';
  actorName: string;
  occurredAt: string;
  summary: string;
}>;

export type TaskAssistantHandoverRelation = Readonly<{
  id: string;
  title: string;
  status: string;
  assignmentVersion: number;
  publishedRevisionId: string | null;
  targetCompletionDate: string;
  overdue: boolean;
}>;

export type TaskAssistantSubtaskSummary = Readonly<{
  id: string;
  key: string;
  title: string;
  status: WorkspaceTaskStatus;
  priority: WorkspaceTaskPriority;
  assigneeId: string | null;
}>;

export type TaskAssistantParentSummary = Readonly<{
  id: string;
  key: string;
  title: string;
  status: WorkspaceTaskStatus;
}>;

export type TaskAssistantOperationalSnapshot = Readonly<{
  id: string;
  key: string;
  title: string;
  description: string | null;
  type: WorkspaceTaskType;
  status: WorkspaceTaskStatus;
  priority: WorkspaceTaskPriority;
  assigneeId: string | null;
  assigneeName: string | null;
  createdById: string;
  createdByName: string | null;
  dueDate: string | null;
  startDate: string | null;
  completedAt: string | null;
  labels: readonly string[];
  stepsSummary: Readonly<{ total: number; done: number }>;
  subtaskCounts: Readonly<{ total: number; done: number }>;
  parentTask: TaskAssistantParentSummary | null;
  subtasks: readonly TaskAssistantSubtaskSummary[];
  blockers: readonly TaskAssistantBlockerItem[];
  recentActivity: readonly TaskAssistantActivityItem[];
  version: number;
  updatedAt: string;
}>;

export type TaskAssistantContextDto = Readonly<{
  requestId: string | null;
  context: AiContextIdentity;
  task: TaskAssistantOperationalSnapshot;
  handoverRelations: readonly TaskAssistantHandoverRelation[];
  linkedSources: readonly AiContinuumSourceRef[];
  unreviewedNotesCount: number;
  operationalRefs: readonly AiOperationalRef[];
  suggestedQuestions: readonly TaskAssistantSuggestedQuestionId[];
}>;

export type AskTaskAssistantRequestBody = Readonly<{
  question?: unknown;
  expectedContextRevision?: unknown;
  strictRevisionCheck?: unknown;
}>;

export type TaskAssistantSectionTitleKey =
  | 'operationalFacts'
  | 'verifiedKnowledge'
  | 'userProvided'
  | 'unreviewedExcluded'
  | 'missingInfo'
  | 'actionRefused';

export type TaskAssistantAnswerSection = Readonly<{
  provenance: AiProvenance;
  titleKey: TaskAssistantSectionTitleKey;
  content: string;
  /** Always empty unless `provenance === 'VERIFIED_KNOWLEDGE'`. */
  citationNumbers: readonly number[];
}>;

export type TaskAssistantCompactContextDto = Readonly<{
  taskId: string;
  taskKey: string;
  taskTitle: string;
  status: WorkspaceTaskStatus;
  priority: WorkspaceTaskPriority;
  assigneeId: string | null;
  assigneeName: string | null;
  dueDate: string | null;
  version: number;
  updatedAt: string;
  handoverCount: number;
  linkedSourcesCount: number;
  unreviewedNotesCount: number;
}>;

export type TaskAssistantResponseDto = SharedAiResponse &
  Readonly<{
    sections: readonly TaskAssistantAnswerSection[];
    taskContext: TaskAssistantCompactContextDto;
    linkedSources: readonly AiContinuumSourceRef[];
    contextRefreshed: boolean;
  }>;
