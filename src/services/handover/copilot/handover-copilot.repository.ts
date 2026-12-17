import {
  ConflictException,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Types, type Connection, type Model } from 'mongoose';
import type { StoredRevisionDoc } from '../application/handover.types';
import {
  AuditService,
  type AuditEventInput,
} from '../infrastructure/audit/audit.service';
import { HANDOVER_PERSISTENCE } from '../infrastructure/persistence';
import {
  createHandoverCopilotPlanSchema,
  createHandoverCopilotReadingProgressSchema,
  HANDOVER_COPILOT_PLANS_COLLECTION,
  HANDOVER_COPILOT_READING_PROGRESS_COLLECTION,
} from './handover-copilot.schema';
import type {
  CopilotPlanReviewOutcome,
  CopilotReadingState,
  StoredCopilotPlanDoc,
  StoredCopilotPlanReviewEntry,
  StoredCopilotReadingProgressDoc,
} from './handover-copilot.types';

export interface RevisionMetadataReadOnly {
  _id: Types.ObjectId;
  number: number;
  sourceFingerprint: string;
  selectedSources: StoredRevisionDoc['selectedSources'];
  selectedTasks: StoredRevisionDoc['selectedTasks'];
  publishedBy: string;
  publishedAt: Date;
}

@Injectable()
export class HandoverCopilotRepository {
  constructor(
    @Optional()
    @InjectConnection(HANDOVER_PERSISTENCE.databaseName)
    private readonly connection?: Connection,
    @Optional()
    private readonly auditService?: AuditService,
  ) {}

  private requireConnection(): Connection {
    if (!this.connection || !this.connection.db) {
      throw new ServiceUnavailableException({
        code: 'HANDOVER_DATABASE_UNAVAILABLE',
        message: 'Handover persistence is unavailable.',
        details: {},
      });
    }
    return this.connection;
  }

  private get plansModel(): Model<StoredCopilotPlanDoc> {
    const conn = this.requireConnection();
    const modelName = `${HANDOVER_PERSISTENCE.databaseName}_${HANDOVER_COPILOT_PLANS_COLLECTION}`;
    const existing = conn.models[modelName] as
      Model<StoredCopilotPlanDoc> | undefined;
    if (existing) return existing;
    return conn.model<StoredCopilotPlanDoc>(
      modelName,
      createHandoverCopilotPlanSchema(),
    );
  }

  private get readingProgressModel(): Model<StoredCopilotReadingProgressDoc> {
    const conn = this.requireConnection();
    const modelName = `${HANDOVER_PERSISTENCE.databaseName}_${HANDOVER_COPILOT_READING_PROGRESS_COLLECTION}`;
    const existing = conn.models[modelName] as
      Model<StoredCopilotReadingProgressDoc> | undefined;
    if (existing) return existing;
    return conn.model<StoredCopilotReadingProgressDoc>(
      modelName,
      createHandoverCopilotReadingProgressSchema(),
    );
  }

  /**
   * Strictly read-only lookup of an immutable published revision snapshot
   * to obtain sourceFingerprint and revision selectedSources/selectedTasks.
   */
  async findRevisionReadOnly(input: {
    organizationId: string;
    projectId: string;
    handoverId: string;
    revisionId: string;
  }): Promise<RevisionMetadataReadOnly | null> {
    const conn = this.requireConnection();
    const doc = await conn.db!.collection('handover_revisions').findOne(
      {
        _id: new Types.ObjectId(input.revisionId.toLowerCase()),
        handoverId: new Types.ObjectId(input.handoverId.toLowerCase()),
        organizationId: new Types.ObjectId(input.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(input.projectId.toLowerCase()),
        schemaVersion: 2,
      },
      {
        projection: {
          _id: 1,
          number: 1,
          sourceFingerprint: 1,
          selectedSources: 1,
          selectedTasks: 1,
          publishedBy: 1,
          publishedAt: 1,
        },
      },
    );
    if (!doc) return null;
    return doc as unknown as RevisionMetadataReadOnly;
  }

  async findPlanByIdScoped(input: {
    organizationId: string;
    projectId: string;
    handoverId: string;
    planId: string;
  }): Promise<StoredCopilotPlanDoc | null> {
    return this.plansModel
      .findOne({
        _id: new Types.ObjectId(input.planId.toLowerCase()),
        organizationId: new Types.ObjectId(input.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(input.projectId.toLowerCase()),
        handoverId: new Types.ObjectId(input.handoverId.toLowerCase()),
        schemaVersion: 1,
      })
      .lean<StoredCopilotPlanDoc>()
      .exec();
  }

  /**
   * Strict successor-scoped lookup (T-G10-04 / C06):
   * Only matches plans bound to the exact current revision, current
   * assignmentVersion, and exact current successorUserId.
   */
  async findActivePlanForSuccessor(input: {
    organizationId: string;
    projectId: string;
    handoverId: string;
    revisionId: string;
    assignmentVersion: number;
    successorUserId: string;
  }): Promise<StoredCopilotPlanDoc | null> {
    return this.plansModel
      .findOne({
        organizationId: new Types.ObjectId(input.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(input.projectId.toLowerCase()),
        handoverId: new Types.ObjectId(input.handoverId.toLowerCase()),
        revisionId: new Types.ObjectId(input.revisionId.toLowerCase()),
        assignmentVersion: input.assignmentVersion,
        successorUserId: input.successorUserId.toLowerCase(),
        status: 'ACTIVE',
        schemaVersion: 1,
      })
      .sort({ createdAt: -1 })
      .lean<StoredCopilotPlanDoc>()
      .exec();
  }

  /**
   * Latest active/stale plan for Coordinator D / Departing A inspection.
   * Callers MUST still run live staleness & per-viewer ACL re-authorization.
   */
  async findLatestPlanForHandover(input: {
    organizationId: string;
    projectId: string;
    handoverId: string;
    status?: 'ACTIVE' | 'STALE';
  }): Promise<StoredCopilotPlanDoc | null> {
    return this.plansModel
      .findOne({
        organizationId: new Types.ObjectId(input.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(input.projectId.toLowerCase()),
        handoverId: new Types.ObjectId(input.handoverId.toLowerCase()),
        schemaVersion: 1,
        ...(input.status
          ? { status: input.status }
          : { status: { $in: ['ACTIVE', 'STALE'] } }),
      })
      .sort({ createdAt: -1 })
      .lean<StoredCopilotPlanDoc>()
      .exec();
  }

  /**
   * Checks whether the current successor already had an earlier stale plan for
   * the SAME successorUserId (e.g. after a revision change R1 -> R2 while
   * assignmentVersion stayed the same) without ever exposing a DIFFERENT
   * successor's prior plan.
   */
  async findLatestPlanOwnedBySameSuccessor(input: {
    organizationId: string;
    projectId: string;
    handoverId: string;
    successorUserId: string;
    assignmentVersion: number;
  }): Promise<StoredCopilotPlanDoc | null> {
    return this.plansModel
      .findOne({
        organizationId: new Types.ObjectId(input.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(input.projectId.toLowerCase()),
        handoverId: new Types.ObjectId(input.handoverId.toLowerCase()),
        successorUserId: input.successorUserId.toLowerCase(),
        assignmentVersion: input.assignmentVersion,
        schemaVersion: 1,
        status: { $in: ['ACTIVE', 'STALE'] },
      })
      .sort({ createdAt: -1 })
      .lean<StoredCopilotPlanDoc>()
      .exec();
  }

  async findPlanByIdempotencyKey(input: {
    organizationId: string;
    projectId: string;
    handoverId: string;
    generatedByUserId: string;
    idempotencyKey: string;
  }): Promise<StoredCopilotPlanDoc | null> {
    return this.plansModel
      .findOne({
        organizationId: new Types.ObjectId(input.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(input.projectId.toLowerCase()),
        handoverId: new Types.ObjectId(input.handoverId.toLowerCase()),
        generatedByUserId: input.generatedByUserId.toLowerCase(),
        idempotencyKey: input.idempotencyKey,
        schemaVersion: 1,
      })
      .lean<StoredCopilotPlanDoc>()
      .exec();
  }

  private isTransientTransactionError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const candidate = err as {
      code?: number;
      errorLabels?: unknown;
      hasErrorLabel?: (label: string) => boolean;
    };
    if (
      typeof candidate.hasErrorLabel === 'function' &&
      (candidate.hasErrorLabel('TransientTransactionError') ||
        candidate.hasErrorLabel('UnknownTransactionCommitResult'))
    ) {
      return true;
    }
    if (
      Array.isArray(candidate.errorLabels) &&
      (candidate.errorLabels.includes('TransientTransactionError') ||
        candidate.errorLabels.includes('UnknownTransactionCommitResult'))
    ) {
      return true;
    }
    // 112 = WriteConflict, 251 = NoSuchTransaction
    return candidate.code === 112 || candidate.code === 251;
  }

  private isDuplicateKeyError(err: unknown): boolean {
    return (
      Boolean(err) &&
      typeof err === 'object' &&
      (err as { code?: number }).code === 11000
    );
  }

  async createPlanAndSupersedePrior(
    doc: Omit<StoredCopilotPlanDoc, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<StoredCopilotPlanDoc> {
    const conn = this.requireConnection();
    const maxAttempts = 16;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const session = await conn.startSession();
      try {
        let committedDoc: StoredCopilotPlanDoc | null = null;
        await session.withTransaction(async () => {
          // 1. Re-check idempotency inside the transaction BEFORE touching any
          //    ACTIVE plan so duplicate/retried requests that both bypassed the
          //    precheck return the winner untouched (still ACTIVE).
          if (doc.idempotencyKey) {
            const existing = await this.plansModel
              .findOne({
                organizationId: doc.organizationId,
                projectId: doc.projectId,
                handoverId: doc.handoverId,
                generatedByUserId: doc.generatedByUserId.toLowerCase(),
                idempotencyKey: doc.idempotencyKey,
                schemaVersion: 1,
              })
              .session(session)
              .lean<StoredCopilotPlanDoc>()
              .exec();
            if (existing) {
              committedDoc = existing;
              return;
            }
          }

          // 2. Atomically supersede prior ACTIVE plan(s) and insert the new
          //    plan in the same transaction. Any insert error aborts updateMany
          //    so prior ACTIVE plan is never dropped.
          await this.plansModel
            .updateMany(
              {
                organizationId: doc.organizationId,
                projectId: doc.projectId,
                handoverId: doc.handoverId,
                status: 'ACTIVE',
                schemaVersion: 1,
              },
              { $set: { status: 'SUPERSEDED' } },
              { session },
            )
            .exec();

          const [created] = await this.plansModel.create(
            [
              {
                _id: new Types.ObjectId(),
                ...doc,
              },
            ],
            { session },
          );
          committedDoc = created.toObject();
        });
        if (committedDoc) {
          return committedDoc;
        }
        throw new Error('Handover copilot plan transaction produced no result');
      } catch (err: unknown) {
        if (this.isDuplicateKeyError(err)) {
          // Transaction aborted cleanly (prior ACTIVE plan untouched). Check
          // idempotency winner first; if none, the duplicate key came from a
          // concurrent writer winning copilot_plan_single_active_idx -> retry.
          if (doc.idempotencyKey) {
            const existing = await this.findPlanByIdempotencyKey({
              organizationId: doc.organizationId.toHexString(),
              projectId: doc.projectId.toHexString(),
              handoverId: doc.handoverId.toHexString(),
              generatedByUserId: doc.generatedByUserId,
              idempotencyKey: doc.idempotencyKey,
            });
            if (existing) {
              return existing;
            }
          }
          if (attempt < maxAttempts) {
            await new Promise((resolve) =>
              setTimeout(resolve, 5 + Math.floor(Math.random() * 25)),
            );
            continue;
          }
        }
        if (this.isTransientTransactionError(err) && attempt < maxAttempts) {
          await new Promise((resolve) =>
            setTimeout(resolve, 5 + Math.floor(Math.random() * 25)),
          );
          continue;
        }
        throw err;
      } finally {
        await session.endSession();
      }
    }

    throw new ConflictException({
      code: 'STALE_CONTEXT',
      message:
        'Concurrent plan generation conflict could not be resolved after retries. Refresh and try again.',
      details: {},
    });
  }

  async markPlanStale(planId: Types.ObjectId): Promise<void> {
    await this.plansModel
      .updateOne(
        { _id: planId, status: 'ACTIVE', schemaVersion: 1 },
        { $set: { status: 'STALE' } },
      )
      .exec();
  }

  async applyCoordinatorReview(input: {
    organizationId: string;
    projectId: string;
    handoverId: string;
    planId: string;
    expectedPlanVersion: number;
    expectedRevisionId: string;
    expectedAssignmentVersion: number;
    outcome: CopilotPlanReviewOutcome;
    reviewerUserId: string;
    note: string;
    entry: StoredCopilotPlanReviewEntry;
  }): Promise<StoredCopilotPlanDoc> {
    const nextPlanVersion = input.expectedPlanVersion + 1;
    const updated = await this.plansModel
      .findOneAndUpdate(
        {
          _id: new Types.ObjectId(input.planId.toLowerCase()),
          organizationId: new Types.ObjectId(
            input.organizationId.toLowerCase(),
          ),
          projectId: new Types.ObjectId(input.projectId.toLowerCase()),
          handoverId: new Types.ObjectId(input.handoverId.toLowerCase()),
          revisionId: new Types.ObjectId(
            input.expectedRevisionId.toLowerCase(),
          ),
          assignmentVersion: input.expectedAssignmentVersion,
          planVersion: input.expectedPlanVersion,
          status: 'ACTIVE',
          schemaVersion: 1,
        },
        {
          $set: {
            planVersion: nextPlanVersion,
            review: {
              status: input.outcome,
              reviewedByUserId: input.reviewerUserId.toLowerCase(),
              reviewedAt: input.entry.reviewedAt,
              reviewNote: input.note,
              reviewedPlanVersion: nextPlanVersion,
            },
          },
          $push: {
            reviewHistory: {
              $each: [input.entry],
              $slice: -20,
            },
          },
        },
        { new: true },
      )
      .lean<StoredCopilotPlanDoc>()
      .exec();

    if (!updated) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'Copilot reading plan version, revision, or assignment epoch changed. Refresh before reviewing.',
        details: {},
      });
    }
    return updated;
  }

  async listReadingProgressForUserEpoch(input: {
    organizationId: string;
    projectId: string;
    handoverId: string;
    revisionId: string;
    assignmentVersion: number;
    userId: string;
  }): Promise<StoredCopilotReadingProgressDoc[]> {
    return this.readingProgressModel
      .find({
        organizationId: new Types.ObjectId(input.organizationId.toLowerCase()),
        projectId: new Types.ObjectId(input.projectId.toLowerCase()),
        handoverId: new Types.ObjectId(input.handoverId.toLowerCase()),
        revisionId: new Types.ObjectId(input.revisionId.toLowerCase()),
        assignmentVersion: input.assignmentVersion,
        userId: input.userId.toLowerCase(),
        schemaVersion: 1,
      })
      .lean<StoredCopilotReadingProgressDoc[]>()
      .exec();
  }

  async upsertReadingProgress(input: {
    organizationId: string;
    projectId: string;
    handoverId: string;
    revisionId: string;
    assignmentVersion: number;
    userId: string;
    stepId: string;
    state: CopilotReadingState;
  }): Promise<StoredCopilotReadingProgressDoc> {
    const updated = await this.readingProgressModel
      .findOneAndUpdate(
        {
          organizationId: new Types.ObjectId(
            input.organizationId.toLowerCase(),
          ),
          projectId: new Types.ObjectId(input.projectId.toLowerCase()),
          handoverId: new Types.ObjectId(input.handoverId.toLowerCase()),
          revisionId: new Types.ObjectId(input.revisionId.toLowerCase()),
          assignmentVersion: input.assignmentVersion,
          userId: input.userId.toLowerCase(),
          stepId: input.stepId.toLowerCase(),
          schemaVersion: 1,
        },
        {
          $set: { state: input.state },
          $setOnInsert: {
            _id: new Types.ObjectId(),
            schemaVersion: 1,
          },
        },
        { new: true, upsert: true },
      )
      .lean<StoredCopilotReadingProgressDoc>()
      .exec();

    return updated;
  }

  async appendAudit(audit: AuditEventInput): Promise<void> {
    try {
      if (this.auditService) {
        await this.auditService.append(audit);
        return;
      }
      if (this.connection?.db) {
        await this.connection
          .getClient()
          .db('continuum_audit')
          .collection('audit_logs')
          .insertOne({ ...audit, occurredAt: new Date() });
      }
    } catch {
      // Never leak audit errors into user-facing payloads.
    }
  }
}
