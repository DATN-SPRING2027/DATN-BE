import { Schema } from 'mongoose';

export const HANDOVER_COPILOT_PLANS_COLLECTION = 'handover_copilot_plans';
export const HANDOVER_COPILOT_READING_PROGRESS_COLLECTION =
  'handover_copilot_reading_progress';

const evidenceDepSchema = new Schema(
  {
    kind: {
      type: String,
      enum: ['PROJECT_DOCUMENT', 'WORK_REPORT', 'KNOWLEDGE_OBJECT'],
      required: true,
    },
    id: { type: String, required: true, maxlength: 200 },
    version: { type: String, required: true, maxlength: 200 },
    documentVersionId: { type: String, default: null, maxlength: 200 },
  },
  { _id: false, strict: 'throw' },
);

const readingStepSchema = new Schema(
  {
    stepId: { type: String, required: true, maxlength: 64 },
    order: { type: Number, required: true, min: 1 },
    category: {
      type: String,
      enum: [
        'PROJECT_TASK_OVERVIEW',
        'ARCHITECTURE',
        'API_CONTRACTS',
        'IMPLEMENTATION_DECISIONS',
        'OPERATIONAL_PROCEDURES',
        'RISKS_LIMITATIONS',
        'UNRESOLVED_QUESTIONS',
      ],
      required: true,
    },
    priority: {
      type: String,
      enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'],
      required: true,
    },
    sourceKind: {
      type: String,
      enum: ['PROJECT_DOCUMENT', 'WORK_REPORT', 'KNOWLEDGE_OBJECT'],
      required: true,
    },
    sourceId: { type: String, required: true, maxlength: 200 },
    sourceVersion: { type: String, required: true, maxlength: 200 },
    documentVersionId: { type: String, default: null, maxlength: 200 },
    relatedTaskIds: { type: [String], default: [] },
    relatedItemId: { type: String, default: null, maxlength: 64 },
    reasonCode: {
      type: String,
      enum: [
        'REQUIRED_REVISION_EVIDENCE',
        'HIGH_PRIORITY_TASK_CONTEXT',
        'ARCHITECTURE_FOUNDATION',
        'API_CONTRACT_REFERENCE',
        'IMPLEMENTATION_DECISION',
        'OPERATIONAL_RUNBOOK',
        'RISK_OR_GAP_CONTEXT',
        'FOLLOW_UP_CONTEXT',
        'RELATED_PROJECT_KNOWLEDGE',
      ],
      required: true,
    },
    isPinnedInRevision: { type: Boolean, required: true },
  },
  { _id: false, strict: 'throw' },
);

const reviewEntrySchema = new Schema(
  {
    reviewId: { type: String, required: true, maxlength: 64 },
    idempotencyKey: { type: String, default: null, maxlength: 200 },
    outcome: {
      type: String,
      enum: ['APPROVED', 'CHANGES_REQUESTED', 'REJECTED'],
      required: true,
    },
    reviewerUserId: { type: String, required: true, maxlength: 64 },
    note: { type: String, required: true, maxlength: 2000 },
    planVersion: { type: Number, required: true, min: 1 },
    reviewedAt: { type: Date, required: true },
  },
  { _id: false, strict: 'throw' },
);

/**
 * Data-minimized Copilot plan schema (Security C06):
 * Stores IDs, revision/assignment bindings, evidenceDeps, configIdentity, and
 * non-sensitive categorical enums ONLY — never confidential source titles or snippets.
 */
export function createHandoverCopilotPlanSchema(): Schema {
  const schema = new Schema(
    {
      schemaVersion: { type: Number, enum: [1], required: true, default: 1 },
      organizationId: { type: Schema.Types.ObjectId, required: true },
      projectId: { type: Schema.Types.ObjectId, required: true },
      handoverId: { type: Schema.Types.ObjectId, required: true },
      revisionId: { type: Schema.Types.ObjectId, required: true },
      revisionNumber: { type: Number, required: true, min: 1 },
      assignmentVersion: { type: Number, required: true, min: 1 },
      successorUserId: { type: String, default: null, maxlength: 64 },
      planVersion: { type: Number, required: true, min: 1, default: 1 },
      status: {
        type: String,
        enum: ['ACTIVE', 'STALE', 'SUPERSEDED'],
        required: true,
        default: 'ACTIVE',
      },
      idempotencyKey: { type: String, default: null, maxlength: 200 },
      generatedByUserId: { type: String, required: true, maxlength: 64 },
      generatedByRole: {
        type: String,
        enum: ['SUCCESSOR', 'COORDINATOR', 'DEPARTING'],
        required: true,
      },
      generatedAt: { type: Date, required: true },
      configIdentity: {
        type: new Schema(
          {
            policyVersion: { type: String, required: true, maxlength: 64 },
            generationMode: {
              type: String,
              enum: ['DETERMINISTIC', 'HYBRID_AI'],
              required: true,
            },
            modelConfig: { type: String, default: null, maxlength: 128 },
            sagAssistUsed: { type: Boolean, required: true },
            g09Integrated: { type: Boolean, required: true },
          },
          { _id: false, strict: 'throw' },
        ),
        required: true,
      },
      evidenceDeps: { type: [evidenceDepSchema], default: [] },
      evidenceFingerprint: {
        type: String,
        required: true,
        match: /^[a-f0-9]{64}$/,
      },
      readingSteps: { type: [readingStepSchema], default: [] },
      review: {
        type: new Schema(
          {
            status: {
              type: String,
              enum: [
                'NOT_REVIEWED',
                'APPROVED',
                'CHANGES_REQUESTED',
                'REJECTED',
              ],
              required: true,
              default: 'NOT_REVIEWED',
            },
            reviewedByUserId: { type: String, default: null, maxlength: 64 },
            reviewedAt: { type: Date, default: null },
            reviewNote: { type: String, default: null, maxlength: 2000 },
            reviewedPlanVersion: { type: Number, default: null },
          },
          { _id: false, strict: 'throw' },
        ),
        required: true,
      },
      reviewHistory: { type: [reviewEntrySchema], default: [] },
    },
    {
      collection: HANDOVER_COPILOT_PLANS_COLLECTION,
      timestamps: true,
      strict: 'throw',
      versionKey: false,
      autoCreate: false,
      autoIndex: false,
    },
  );

  schema.index(
    {
      organizationId: 1,
      projectId: 1,
      handoverId: 1,
      status: 1,
      createdAt: -1,
    },
    { name: 'copilot_plan_scope_lookup_idx' },
  );
  schema.index(
    {
      organizationId: 1,
      projectId: 1,
      handoverId: 1,
      revisionId: 1,
      assignmentVersion: 1,
      successorUserId: 1,
      status: 1,
    },
    { name: 'copilot_plan_binding_idx' },
  );
  schema.index(
    {
      organizationId: 1,
      projectId: 1,
      handoverId: 1,
      generatedByUserId: 1,
      idempotencyKey: 1,
    },
    {
      name: 'copilot_plan_idempotency_idx',
      unique: true,
      partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    },
  );
  schema.index(
    {
      organizationId: 1,
      projectId: 1,
      handoverId: 1,
      schemaVersion: 1,
    },
    {
      name: 'copilot_plan_single_active_idx',
      unique: true,
      partialFilterExpression: { status: 'ACTIVE' },
    },
  );

  return schema;
}

/**
 * Private per-user reading progress markers — strictly separate from
 * handover_acceptances (opening/reading a document never implies acceptance).
 */
export function createHandoverCopilotReadingProgressSchema(): Schema {
  const schema = new Schema(
    {
      schemaVersion: { type: Number, enum: [1], required: true, default: 1 },
      organizationId: { type: Schema.Types.ObjectId, required: true },
      projectId: { type: Schema.Types.ObjectId, required: true },
      handoverId: { type: Schema.Types.ObjectId, required: true },
      revisionId: { type: Schema.Types.ObjectId, required: true },
      assignmentVersion: { type: Number, required: true, min: 1 },
      userId: { type: String, required: true, maxlength: 64 },
      stepId: { type: String, required: true, maxlength: 64 },
      state: {
        type: String,
        enum: ['UNREAD', 'OPENED', 'READ'],
        required: true,
      },
    },
    {
      collection: HANDOVER_COPILOT_READING_PROGRESS_COLLECTION,
      timestamps: true,
      strict: 'throw',
      versionKey: false,
      autoCreate: false,
      autoIndex: false,
    },
  );

  schema.index(
    {
      organizationId: 1,
      projectId: 1,
      handoverId: 1,
      revisionId: 1,
      assignmentVersion: 1,
      userId: 1,
      stepId: 1,
    },
    { name: 'copilot_reading_progress_unique_idx', unique: true },
  );
  schema.index(
    {
      organizationId: 1,
      projectId: 1,
      handoverId: 1,
      revisionId: 1,
      assignmentVersion: 1,
      userId: 1,
    },
    { name: 'copilot_reading_progress_user_epoch_idx' },
  );

  return schema;
}
