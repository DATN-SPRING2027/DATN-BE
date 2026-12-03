import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import {
  HandoverIamScopeService,
  type HandoverProjectActorContext,
} from '../../iam/application/projects/handover-iam-scope.service';
import {
  HandoverTaskAssignmentService,
  type HandoverTaskAssignmentInput,
} from '../../task/workspace/handover-task-assignment.service';
import {
  aggregateTaskTransferState,
  computeCommandFingerprint,
  deriveTaskIntentId,
  hasUnresolvedTaskTransferFence,
} from './handover.domain';
import { HandoverRepository } from './handover.repository';
import type {
  ReconcileTransferDto,
  StartTransferDto,
  StoredAcceptanceDoc,
  StoredHandoverDoc,
  StoredOperationDoc,
  StoredRevisionDoc,
  TaskTransferAggregateState,
  TaskTransferChildResultState,
  TaskTransferResultDto,
  TransferDto,
} from './handover.types';

@Injectable()
export class HandoverTransferService {
  constructor(
    private readonly repository: HandoverRepository,
    private readonly taskAssignmentService: HandoverTaskAssignmentService,
    private readonly iamScope: HandoverIamScopeService,
  ) {}

  private mapChildDocToDto(child: StoredOperationDoc): TaskTransferResultDto {
    const taskId = child.taskIntent?.taskId.toHexString() ?? '';
    let state: TaskTransferChildResultState = 'PENDING';
    if (child.state === 'COMMITTED') state = 'CONFIRMED';
    else if (child.state === 'UNKNOWN') state = 'UNKNOWN';
    else if (child.state === 'CONFLICT') state = 'CONFLICT';
    else if (child.state === 'FAILED' || child.state === 'REJECTED')
      state = 'FAILED';
    const syntheticReceipt =
      state === 'CONFIRMED' &&
      !child.namespace.startsWith('verified-transfer-child:') &&
      child.taskOutcome?.taskVersion === child.taskIntent?.expectedVersion;
    if (syntheticReceipt) state = 'CONFLICT';

    return {
      taskId,
      intentId: child.key,
      state,
      expectedTaskVersion: child.taskIntent?.expectedVersion ?? 1,
      committedTaskVersion:
        state === 'CONFIRMED' ? (child.taskOutcome?.taskVersion ?? null) : null,
      ...(state === 'CONFIRMED'
        ? {
            disposition:
              child.taskOutcome?.taskVersion ===
              child.taskIntent?.expectedVersion
                ? ('ALREADY_ASSIGNED' as const)
                : ('TRANSFERRED' as const),
          }
        : {}),
      safeErrorCode: syntheticReceipt
        ? 'UNVERIFIED_ASSIGNMENT_WITHOUT_RECEIPT'
        : (child.safeErrorCode ?? child.taskOutcome?.safeErrorCode ?? null),
    };
  }

  private buildTransferDto(
    parent: StoredOperationDoc,
    children: StoredOperationDoc[],
  ): TransferDto {
    const tasks = children.map((c) => this.mapChildDocToDto(c));
    const aggState = aggregateTaskTransferState(tasks);
    return {
      id: parent._id.toHexString(),
      handoverId: parent.handoverId!.toHexString(),
      revisionId: parent.revisionId!.toHexString(),
      successorUserId: parent.successorUserId!,
      assignmentVersion: parent.assignmentVersion!,
      tasks,
      state: aggState,
    };
  }

  private mapAggregateToStoredState(
    agg: TaskTransferAggregateState,
  ): StoredOperationDoc['state'] {
    if (agg === 'CONFIRMED') return 'COMMITTED';
    if (agg === 'PARTIAL') return 'PARTIAL';
    if (agg === 'UNKNOWN') return 'UNKNOWN';
    if (agg === 'CONFLICT') return 'CONFLICT';
    if (agg === 'FAILED') return 'FAILED';
    return 'PENDING';
  }

  async getTransfer(input: {
    handover: StoredHandoverDoc;
    transferId: string;
  }): Promise<TransferDto> {
    const parentObjId = new Types.ObjectId(input.transferId);
    const parent = await this.repository.operations
      .findOne({
        _id: parentObjId,
        handoverId: input.handover._id,
        organizationId: input.handover.organizationId,
        projectId: input.handover.projectId,
        kind: 'TASK_TRANSFER',
      })
      .lean<StoredOperationDoc>()
      .exec();

    if (!parent) {
      throw new NotFoundException({
        code: 'TASK_TRANSFER_NOT_FOUND',
        message: 'Task transfer operation not found.',
        details: {},
      });
    }

    const children = await this.repository.operations
      .find({
        parentOperationId: parent._id,
        organizationId: input.handover.organizationId,
        projectId: input.handover.projectId,
        kind: 'TASK_TRANSFER_CHILD',
      })
      .sort({ _id: 1 })
      .lean<StoredOperationDoc[]>()
      .exec();

    return this.buildTransferDto(parent, children);
  }

  async listTransfersForHandover(
    handover: StoredHandoverDoc,
  ): Promise<TransferDto[]> {
    const parents = await this.repository.operations
      .find({
        handoverId: handover._id,
        organizationId: handover.organizationId,
        projectId: handover.projectId,
        kind: 'TASK_TRANSFER',
      })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean<StoredOperationDoc[]>()
      .exec();

    if (parents.length === 0) return [];
    const parentIds = parents.map((p) => p._id);
    const allChildren = await this.repository.operations
      .find({
        parentOperationId: { $in: parentIds },
        organizationId: handover.organizationId,
        projectId: handover.projectId,
        kind: 'TASK_TRANSFER_CHILD',
      })
      .sort({ _id: 1 })
      .lean<StoredOperationDoc[]>()
      .exec();

    return parents.map((p) =>
      this.buildTransferDto(
        p,
        allChildren.filter(
          (c) => c.parentOperationId?.toHexString() === p._id.toHexString(),
        ),
      ),
    );
  }

  async startTransfer(input: {
    actor: HandoverProjectActorContext;
    handover: StoredHandoverDoc;
    expectedVersion: number;
    idempotencyKey: string;
    dto: StartTransferDto | { quick: true; taskIds?: string[] };
  }): Promise<{ transfer: TransferDto; version: number; replayed: boolean }> {
    const quick = 'quick' in input.dto ? input.dto : null;
    const legacy = 'quick' in input.dto ? null : input.dto;
    const namespace = `handover:${input.handover._id.toHexString()}`;
    const fingerprint = computeCommandFingerprint({
      operation: quick
        ? 'quickTransferHandoverTasks'
        : 'startHandoverTaskTransfer',
      organizationId: input.actor.organizationId,
      projectId: input.actor.projectId,
      resourceScope: namespace,
      expectedVersion: input.expectedVersion,
      payload: quick ? { taskIds: quick.taskIds ?? null } : input.dto,
    });

    const existingOp = await this.repository.findExistingOperation({
      organizationId: input.actor.organizationId,
      projectId: input.actor.projectId,
      actorUserId: input.actor.userId,
      namespace,
      key: input.idempotencyKey,
    });

    if (existingOp) {
      if (existingOp.fingerprint !== fingerprint) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_CONFLICT',
          message:
            'Idempotency-Key was already used with a different payload or version.',
          details: {},
        });
      }
      if (existingOp.kind === 'TASK_TRANSFER') {
        const children = await this.repository.operations
          .find({
            parentOperationId: existingOp._id,
            organizationId: input.handover.organizationId,
            projectId: input.handover.projectId,
            kind: 'TASK_TRANSFER_CHILD',
          })
          .sort({ _id: 1 })
          .lean<StoredOperationDoc[]>()
          .exec();
        return {
          transfer: this.buildTransferDto(existingOp, children),
          version:
            existingOp.receipt?.resourceVersion ?? input.handover.version,
          replayed: true,
        };
      }
    }

    if (input.handover.status !== 'OPEN') {
      throw new ConflictException({
        code: 'HANDOVER_NOT_OPEN',
        message: 'Task transfer requires an OPEN handover.',
        details: {},
      });
    }
    if (input.handover.version !== input.expectedVersion) {
      throw new ConflictException({
        code: 'VERSION_CONFLICT',
        message: 'Handover aggregate version conflict.',
        details: {},
      });
    }
    if (!input.handover.successorUserId) {
      throw new ConflictException({
        code: 'SUCCESSOR_NOT_ASSIGNED',
        message: 'Cannot transfer tasks before successor B is assigned.',
        details: {},
      });
    }
    if (
      !input.handover.publishedRevisionId ||
      (legacy &&
        input.handover.publishedRevisionId.toHexString() !== legacy.revisionId)
    ) {
      throw new ConflictException({
        code: 'STALE_REVISION_REFERENCE',
        message: 'revisionId does not match the current published revision.',
        details: {},
      });
    }
    if (
      legacy &&
      input.handover.assignmentVersion !== legacy.assignmentVersion
    ) {
      throw new ConflictException({
        code: 'ASSIGNMENT_EPOCH_MISMATCH',
        message: 'assignmentVersion does not match the current handover epoch.',
        details: {},
      });
    }

    const successorUserId = input.handover.successorUserId;
    await this.iamScope.assertEligibleActiveProjectMember(
      input.actor.organizationId,
      input.actor.projectId,
      successorUserId,
      'SUCCESSOR_NOT_ELIGIBLE',
    );
    const revision = await this.repository.revisions
      .findOne({
        _id: input.handover.publishedRevisionId,
        handoverId: input.handover._id,
        organizationId: input.handover.organizationId,
        projectId: input.handover.projectId,
      })
      .lean<StoredRevisionDoc>()
      .exec();
    if (!revision) {
      throw new NotFoundException({
        code: 'REVISION_NOT_FOUND',
        message: 'Published revision not found.',
        details: {},
      });
    }

    // SEC-AUTH-009: Enforce PACKAGE ACCEPTED uniformly for both standard and quick task transfers.
    const pkgAcc = await this.repository.acceptances
      .findOne({
        handoverId: input.handover._id,
        organizationId: input.handover.organizationId,
        projectId: input.handover.projectId,
        revisionId: revision._id,
        successorUserId: successorUserId.toLowerCase(),
        assignmentVersion: input.handover.assignmentVersion,
        kind: 'PACKAGE',
        decision: 'ACCEPTED',
      })
      .lean<StoredAcceptanceDoc>()
      .exec();

    if (!pkgAcc) {
      throw new ConflictException({
        code: 'PACKAGE_NOT_ACCEPTED',
        message:
          'Successor B must accept the current published package before task transfer.',
        details: {},
      });
    }

    if (quick) {
      const active = await this.repository.operations
        .find({
          handoverId: input.handover._id,
          organizationId: input.handover.organizationId,
          projectId: input.handover.projectId,
          kind: { $in: ['TASK_TRANSFER', 'TASK_TRANSFER_CHILD'] },
          state: { $in: ['PENDING', 'DISPATCHED', 'UNKNOWN'] },
        })
        .lean<StoredOperationDoc[]>()
        .exec();
      if (hasUnresolvedTaskTransferFence(active)) {
        throw new ConflictException({
          code: 'UNRESOLVED_TASK_TRANSFER_FENCE',
          message: 'Reconcile the pending transfer before starting another.',
          details: {},
        });
      }
    }

    const selectedByTaskId = new Map(
      revision.selectedTasks.map((t) => [t.taskId.toHexString(), t]),
    );
    const taskIds = quick
      ? (quick.taskIds ?? [...selectedByTaskId.keys()])
      : legacy!.tasks.map((task) => task.taskId);
    for (const taskId of taskIds) {
      if (!selectedByTaskId.has(taskId.toLowerCase())) {
        throw new UnprocessableEntityException({
          code: 'TASK_NOT_IN_HANDOVER_SELECTION',
          message:
            'All transferred tasks must belong to the published handover task selection.',
          details: { taskId },
        });
      }
    }

    if (taskIds.length === 0 && !quick) {
      throw new UnprocessableEntityException({
        code: 'NO_ELIGIBLE_TASKS_TO_TRANSFER',
        message: 'Select at least one published task to transfer.',
        details: {},
      });
    }

    const departingId = input.handover.departingUserId.toLowerCase();
    const successorId = successorUserId.toLowerCase();
    const [liveTasks, priorCommittedChildren] = await Promise.all([
      taskIds.length > 0
        ? this.taskAssignmentService.inspectTasksCurrentState(
            input.actor.organizationId,
            input.actor.projectId,
            taskIds,
          )
        : Promise.resolve(null),
      quick && taskIds.length > 0
        ? this.repository.operations
            .find({
              handoverId: input.handover._id,
              organizationId: input.handover.organizationId,
              projectId: input.handover.projectId,
              kind: 'TASK_TRANSFER_CHILD',
              state: 'COMMITTED',
              revisionId: revision._id,
              assignmentVersion: input.handover.assignmentVersion,
            })
            .lean<StoredOperationDoc[]>()
            .exec()
        : Promise.resolve([] as StoredOperationDoc[]),
    ]);
    // E2E-BE-05 / SEC-AUTH-009: Only allow quick-transfer retry to confirm an
    // already-assigned task at its current live version when a durable COMMITTED
    // transfer child receipt for THIS exact revision + epoch + successor proves
    // that live.version was produced by this handover (unverified external drift
    // still fails closed with CONFLICT against pinned.expectedVersion).
    const priorCommittedVersionByTask = new Map<string, number>();
    for (const child of priorCommittedChildren) {
      if (
        child.state !== 'COMMITTED' ||
        child.taskOutcome?.state !== 'COMMITTED' ||
        child.successorUserId?.toLowerCase() !== successorId
      ) {
        continue;
      }
      const childTaskId = child.taskIntent?.taskId?.toHexString().toLowerCase();
      const committedVer = child.taskOutcome.taskVersion;
      if (
        childTaskId &&
        typeof committedVer === 'number' &&
        Number.isSafeInteger(committedVer) &&
        committedVer >= 1
      ) {
        const prev = priorCommittedVersionByTask.get(childTaskId) ?? 0;
        if (committedVer > prev) {
          priorCommittedVersionByTask.set(childTaskId, committedVer);
        }
      }
    }
    const requestedTasks = taskIds.map((taskId, index) => {
      const pinned = selectedByTaskId.get(taskId.toLowerCase())!;
      const priorOwner = pinned.expectedAssigneeId?.toLowerCase() ?? null;
      const live = liveTasks?.get(taskId.toLowerCase());
      if (quick && priorOwner !== departingId && priorOwner !== successorId) {
        throw new UnprocessableEntityException({
          code: 'TASK_NOT_IN_HANDOVER_SELECTION',
          message:
            'The task was not pinned to the departing member or successor.',
          details: { taskId },
        });
      }
      const alreadyAssigned = live?.assigneeId?.toLowerCase() === successorId;
      const priorCommittedVer = priorCommittedVersionByTask.get(
        taskId.toLowerCase(),
      );
      const verifiedRetryVersion =
        quick &&
        alreadyAssigned &&
        live?.exists &&
        live.version !== null &&
        priorCommittedVer !== undefined &&
        live.version === priorCommittedVer
          ? live.version
          : undefined;
      return {
        taskId,
        expectedTaskVersion:
          legacy?.tasks[index].expectedTaskVersion ??
          verifiedRetryVersion ??
          pinned.expectedVersion,
        expectedAssigneeId: alreadyAssigned ? successorId : priorOwner,
      };
    });

    // Phase 1: Durable intent creation inside Handover DB transaction
    let phase1: {
      parentId: Types.ObjectId;
      childDocs: StoredOperationDoc[];
      nextVersion: number;
    };
    try {
      phase1 = await this.repository.withTransaction(async (session) => {
        const nextVer = input.expectedVersion + 1;
        const upd = await this.repository.handovers.updateOne(
          {
            _id: input.handover._id,
            organizationId: input.handover.organizationId,
            projectId: input.handover.projectId,
            status: 'OPEN',
            version: input.expectedVersion,
          },
          { $set: { version: nextVer } },
          { session },
        );
        if (upd.matchedCount !== 1) {
          throw new ConflictException({
            code: 'VERSION_CONFLICT',
            message: 'Concurrent handover version update detected.',
            details: {},
          });
        }

        const pId = new Types.ObjectId();
        const now = new Date();
        await this.repository.operations.create(
          [
            {
              _id: pId,
              schemaVersion: 2,
              organizationId: input.handover.organizationId,
              projectId: input.handover.projectId,
              handoverId: input.handover._id,
              actorUserId: input.actor.userId,
              namespace,
              key: input.idempotencyKey,
              fingerprint,
              kind: 'TASK_TRANSFER',
              state: 'DISPATCHED',
              expectedVersion: input.expectedVersion,
              assignmentVersion: input.handover.assignmentVersion,
              revisionId: revision._id,
              successorUserId,
              receipt: {
                resourceId: input.handover._id,
                resourceVersion: nextVer,
                transferId: pId,
                outcome: 'DISPATCHED',
              },
              leaseOwner: 'handover-transfer',
              leaseExpiresAt: new Date(now.getTime() + 60_000),
              fence: 1,
            },
          ],
          { session },
        );

        const createdChildren =
          requestedTasks.length > 0
            ? await this.repository.operations.create(
                requestedTasks.map((reqTask) => {
                  const intentKey = deriveTaskIntentId(
                    pId.toHexString(),
                    reqTask.taskId,
                  );
                  return {
                    _id: new Types.ObjectId(),
                    schemaVersion: 2 as const,
                    organizationId: input.handover.organizationId,
                    projectId: input.handover.projectId,
                    handoverId: input.handover._id,
                    actorUserId: input.actor.userId,
                    namespace: `verified-transfer-child:${pId.toHexString()}`,
                    key: intentKey,
                    fingerprint: computeCommandFingerprint({
                      operation: 'startHandoverTaskTransferChild',
                      organizationId: input.actor.organizationId,
                      projectId: input.actor.projectId,
                      resourceScope: `transfer-child:${pId.toHexString()}`,
                      expectedVersion: reqTask.expectedTaskVersion,
                      payload: reqTask,
                    }),
                    kind: 'TASK_TRANSFER_CHILD' as const,
                    state: 'DISPATCHED' as const,
                    expectedVersion: input.expectedVersion,
                    assignmentVersion: input.handover.assignmentVersion,
                    revisionId: revision._id,
                    successorUserId,
                    parentOperationId: pId,
                    taskIntent: {
                      taskId: new Types.ObjectId(reqTask.taskId),
                      expectedVersion: reqTask.expectedTaskVersion,
                      expectedAssigneeId: reqTask.expectedAssigneeId,
                      targetUserId: successorUserId,
                    },
                  };
                }),
                { session, ordered: true },
              )
            : [];

        await this.repository.appendAuditAndOutbox(
          {
            organizationId: input.actor.organizationId,
            projectId: input.actor.projectId,
            actorUserId: input.actor.userId,
            action: 'handover.task_transfer.started',
            targetResource: 'handover_transfer',
            targetResourceId: pId.toHexString(),
            metadata: {
              handoverId: input.handover._id.toHexString(),
              taskCount: requestedTasks.length,
              ...(quick ? { mode: 'quick_transfer_verified' } : {}),
            },
          },
          {
            eventName: 'handover.task_transfer.started',
            aggregateType: 'handover',
            aggregateId: input.handover._id.toHexString(),
            payload: {
              transferId: pId.toHexString(),
              revisionId: revision._id.toHexString(),
            },
          },
          session,
        );

        return {
          parentId: pId,
          childDocs: createdChildren.map((c) => c.toObject()),
          nextVersion: nextVer,
        };
      });
    } catch (err: unknown) {
      const racedOp = await this.repository.findExistingOperation({
        organizationId: input.actor.organizationId,
        projectId: input.actor.projectId,
        actorUserId: input.actor.userId,
        namespace,
        key: input.idempotencyKey,
      });
      if (racedOp) {
        if (racedOp.fingerprint !== fingerprint) {
          throw new ConflictException({
            code: 'IDEMPOTENCY_KEY_CONFLICT',
            message:
              'Idempotency-Key was already used with a different payload or version.',
            details: {},
          });
        }
        if (racedOp.kind === 'TASK_TRANSFER') {
          const children = await this.repository.operations
            .find({
              parentOperationId: racedOp._id,
              organizationId: input.handover.organizationId,
              projectId: input.handover.projectId,
              kind: 'TASK_TRANSFER_CHILD',
            })
            .sort({ _id: 1 })
            .lean<StoredOperationDoc[]>()
            .exec();
          return {
            transfer: this.buildTransferDto(racedOp, children),
            version: racedOp.receipt?.resourceVersion ?? input.handover.version,
            replayed: true,
          };
        }
      }
      throw err;
    }
    const { parentId, childDocs, nextVersion } = phase1;

    // Phase 2: Dispatch each durable child intent through the owning Task application service
    for (const child of childDocs) {
      try {
        const res = await this.taskAssignmentService.assignTaskForHandover(
          this.assignmentInput(child),
        );

        if (res.state === 'CONFIRMED') {
          await this.repository.operations.updateOne(
            { _id: child._id },
            {
              $set: {
                state: 'COMMITTED',
                taskOutcome: {
                  state: 'COMMITTED',
                  ...(res.committedTaskVersion !== null
                    ? { taskVersion: res.committedTaskVersion }
                    : {}),
                  assigneeId: successorUserId,
                  owningOperationId: `handover:${child.key}`,
                },
              },
            },
          );
        } else if (res.state === 'CONFLICT') {
          const code = res.safeErrorCode ?? 'TASK_VERSION_CONFLICT';
          await this.repository.operations.updateOne(
            { _id: child._id },
            {
              $set: {
                state: 'CONFLICT',
                safeErrorCode: code,
                taskOutcome: {
                  state: 'CONFLICT',
                  safeErrorCode: code,
                },
              },
            },
          );
        } else {
          const code = res.safeErrorCode ?? 'TASK_TRANSFER_FAILED';
          await this.repository.operations.updateOne(
            { _id: child._id },
            {
              $set: {
                state: 'FAILED',
                safeErrorCode: code,
                taskOutcome: {
                  state: 'REJECTED',
                  safeErrorCode: code,
                },
              },
            },
          );
        }
      } catch {
        // Network/timeout/transient loss after dispatch -> record UNKNOWN, NEVER roll back or guess! (A10 / A11)
        await this.repository.operations.updateOne(
          { _id: child._id },
          {
            $set: {
              state: 'UNKNOWN',
              safeErrorCode: 'TASK_OUTCOME_UNKNOWN',
              taskOutcome: {
                state: 'UNKNOWN',
                safeErrorCode: 'TASK_OUTCOME_UNKNOWN',
              },
            },
          },
        );
      }
    }

    const updatedChildren = await this.repository.operations
      .find({
        parentOperationId: parentId,
        organizationId: input.handover.organizationId,
        projectId: input.handover.projectId,
        kind: 'TASK_TRANSFER_CHILD',
      })
      .sort({ _id: 1 })
      .lean<StoredOperationDoc[]>()
      .exec();

    const taskDtos = updatedChildren.map((c) => this.mapChildDocToDto(c));
    const aggState = aggregateTaskTransferState(taskDtos);
    const storedState = this.mapAggregateToStoredState(aggState);

    const updatedParent = await this.repository.operations
      .findOneAndUpdate(
        {
          _id: parentId,
          organizationId: input.handover.organizationId,
          projectId: input.handover.projectId,
        },
        {
          $set: {
            state: storedState,
            receipt: {
              resourceId: input.handover._id,
              resourceVersion: nextVersion,
              transferId: parentId,
              outcome: aggState,
            },
          },
        },
        { new: true },
      )
      .lean<StoredOperationDoc>()
      .exec();

    return {
      transfer: this.buildTransferDto(updatedParent!, updatedChildren),
      version: nextVersion,
      replayed: false,
    };
  }

  async reconcileTransfer(input: {
    actor: HandoverProjectActorContext;
    handover: StoredHandoverDoc;
    transferId: string;
    expectedVersion: number;
    idempotencyKey: string;
    dto: ReconcileTransferDto;
  }): Promise<{ transfer: TransferDto; version: number; replayed: boolean }> {
    if (input.dto.transferId !== input.transferId) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Body transferId must equal path transferId.',
        details: { field: 'transferId' },
      });
    }

    const namespace = `handover:${input.handover._id.toHexString()}`;
    const fingerprint = computeCommandFingerprint({
      operation: 'reconcileHandoverTaskTransfer',
      organizationId: input.actor.organizationId,
      projectId: input.actor.projectId,
      resourceScope: `${namespace}:transfer:${input.transferId}`,
      expectedVersion: input.expectedVersion,
      payload: input.dto,
    });

    const existingOp = await this.repository.findExistingOperation({
      organizationId: input.actor.organizationId,
      projectId: input.actor.projectId,
      actorUserId: input.actor.userId,
      namespace,
      key: input.idempotencyKey,
    });
    if (
      this.repository.assertIdempotencyMatchOrReplay(
        existingOp,
        fingerprint,
      ) === 'REPLAY_COMMITTED'
    ) {
      const transfer = await this.getTransfer({
        handover: input.handover,
        transferId: input.transferId,
      });
      return {
        transfer,
        version: existingOp?.receipt?.resourceVersion ?? input.handover.version,
        replayed: true,
      };
    }

    if (input.handover.status !== 'OPEN') {
      throw new ConflictException({
        code: 'HANDOVER_NOT_OPEN',
        message: 'Cannot reconcile task transfer on a closed handover.',
        details: {},
      });
    }
    if (input.handover.version !== input.expectedVersion) {
      throw new ConflictException({
        code: 'VERSION_CONFLICT',
        message: 'Handover aggregate version conflict.',
        details: {},
      });
    }

    const parentObjId = new Types.ObjectId(input.transferId);
    const parent = await this.repository.operations
      .findOne({
        _id: parentObjId,
        handoverId: input.handover._id,
        organizationId: input.handover.organizationId,
        projectId: input.handover.projectId,
        kind: 'TASK_TRANSFER',
      })
      .lean<StoredOperationDoc>()
      .exec();

    if (!parent) {
      throw new NotFoundException({
        code: 'TASK_TRANSFER_NOT_FOUND',
        message: 'Task transfer operation not found.',
        details: {},
      });
    }

    const children = await this.repository.operations
      .find({
        parentOperationId: parent._id,
        organizationId: input.handover.organizationId,
        projectId: input.handover.projectId,
        kind: 'TASK_TRANSFER_CHILD',
      })
      .sort({ _id: 1 })
      .lean<StoredOperationDoc[]>()
      .exec();

    const legacyQuickTransfer =
      await this.repository.isLegacyQuickTransfer(parent);
    const successorScope = parent.successorUserId
      ? await this.iamScope.resolveActiveProjectMemberScope(
          input.actor.organizationId,
          input.actor.projectId,
          parent.successorUserId,
        )
      : null;
    // Reconcile PENDING / DISPATCHED / UNKNOWN / COMMITTED child intents against owning Task receipt + current Task state (A10).
    // Checking COMMITTED children detects post-transfer reassignment to C without ever overwriting C.
    for (const child of children) {
      if (
        child.state !== 'PENDING' &&
        child.state !== 'DISPATCHED' &&
        child.state !== 'UNKNOWN' &&
        child.state !== 'COMMITTED'
      ) {
        continue;
      }
      const outcome = await this.taskAssignmentService.reconcileTaskForHandover(
        this.assignmentInput(child),
        child.state === 'COMMITTED' ||
          legacyQuickTransfer ||
          !successorScope?.isProjectMember,
      );

      if (outcome.state === 'CONFIRMED') {
        await this.repository.operations.updateOne(
          { _id: child._id },
          {
            $set: {
              state: 'COMMITTED',
              taskOutcome: {
                state: 'COMMITTED',
                ...(outcome.committedTaskVersion !== null
                  ? { taskVersion: outcome.committedTaskVersion }
                  : {}),
                assigneeId: child.taskIntent!.targetUserId,
                owningOperationId: `handover:${child.key}`,
              },
            },
            $unset: { safeErrorCode: 1 },
          },
        );
      } else if (outcome.state === 'CONFLICT') {
        const code = outcome.safeErrorCode ?? 'TASK_VERSION_CONFLICT';
        await this.repository.operations.updateOne(
          { _id: child._id },
          {
            $set: {
              state: 'CONFLICT',
              safeErrorCode: code,
              taskOutcome: {
                state: 'CONFLICT',
                safeErrorCode: code,
              },
            },
          },
        );
      } else {
        const code = outcome.safeErrorCode ?? 'TASK_TRANSFER_FAILED';
        await this.repository.operations.updateOne(
          { _id: child._id },
          {
            $set: {
              state: 'FAILED',
              safeErrorCode: code,
              taskOutcome: {
                state: 'REJECTED',
                safeErrorCode: code,
              },
            },
          },
        );
      }
    }

    const refreshedChildren = await this.repository.operations
      .find({
        parentOperationId: parent._id,
        organizationId: input.handover.organizationId,
        projectId: input.handover.projectId,
        kind: 'TASK_TRANSFER_CHILD',
      })
      .sort({ _id: 1 })
      .lean<StoredOperationDoc[]>()
      .exec();

    const taskDtos = refreshedChildren.map((c) => this.mapChildDocToDto(c));
    const aggState = aggregateTaskTransferState(taskDtos);
    const storedState = this.mapAggregateToStoredState(aggState);

    let committed: { parent: StoredOperationDoc; version: number };
    try {
      committed = await this.repository.withTransaction(async (session) => {
        const nextVer = input.expectedVersion + 1;
        const upd = await this.repository.handovers.updateOne(
          {
            _id: input.handover._id,
            organizationId: input.handover.organizationId,
            projectId: input.handover.projectId,
            status: 'OPEN',
            version: input.expectedVersion,
          },
          { $set: { version: nextVer } },
          { session },
        );
        if (upd.matchedCount !== 1) {
          throw new ConflictException({
            code: 'VERSION_CONFLICT',
            message: 'Concurrent handover version update detected.',
            details: {},
          });
        }

        const updParent = await this.repository.operations
          .findOneAndUpdate(
            {
              _id: parent._id,
              organizationId: input.handover.organizationId,
              projectId: input.handover.projectId,
            },
            {
              $set: {
                state: storedState,
                receipt: {
                  resourceId: input.handover._id,
                  resourceVersion: nextVer,
                  transferId: parent._id,
                  outcome: aggState,
                },
              },
            },
            { new: true, session },
          )
          .lean<StoredOperationDoc>()
          .exec();

        await this.repository.createOrClaimCommandOperation(
          {
            organizationId: input.actor.organizationId,
            projectId: input.actor.projectId,
            handoverId: input.handover._id,
            actorUserId: input.actor.userId,
            namespace,
            key: input.idempotencyKey,
            fingerprint,
            expectedVersion: input.expectedVersion,
            receipt: {
              resourceId: input.handover._id,
              resourceVersion: nextVer,
              transferId: parent._id,
              outcome: aggState,
            },
          },
          session,
        );

        await this.repository.appendAuditAndOutbox(
          {
            organizationId: input.actor.organizationId,
            projectId: input.actor.projectId,
            actorUserId: input.actor.userId,
            action: 'handover.task_transfer.reconciled',
            targetResource: 'handover_transfer',
            targetResourceId: parent._id.toHexString(),
            metadata: {
              handoverId: input.handover._id.toHexString(),
              outcome: aggState,
            },
          },
          null,
          session,
        );

        return {
          parent: updParent!,
          version: nextVer,
        };
      });
    } catch (err: unknown) {
      const racedOp = await this.repository.findExistingOperation({
        organizationId: input.actor.organizationId,
        projectId: input.actor.projectId,
        actorUserId: input.actor.userId,
        namespace,
        key: input.idempotencyKey,
      });
      if (
        racedOp &&
        this.repository.assertIdempotencyMatchOrReplay(racedOp, fingerprint) ===
          'REPLAY_COMMITTED'
      ) {
        const transfer = await this.getTransfer({
          handover: input.handover,
          transferId: input.transferId,
        });
        return {
          transfer,
          version: racedOp.receipt?.resourceVersion ?? input.handover.version,
          replayed: true,
        };
      }
      throw err;
    }

    return {
      transfer: this.buildTransferDto(committed.parent, refreshedChildren),
      version: committed.version,
      replayed: false,
    };
  }

  async reverifyCurrentRevisionTransfers(input: {
    organizationId: string;
    projectId: string;
    handover: StoredHandoverDoc;
    revisionId: Types.ObjectId;
    successorUserId: string;
  }): Promise<boolean> {
    const parents = await this.repository.operations
      .find({
        handoverId: input.handover._id,
        organizationId: input.handover.organizationId,
        projectId: input.handover.projectId,
        kind: 'TASK_TRANSFER',
        revisionId: input.revisionId,
        assignmentVersion: input.handover.assignmentVersion,
        successorUserId: input.successorUserId.toLowerCase(),
      })
      .lean<StoredOperationDoc[]>()
      .exec();

    let mutated = false;
    for (const parent of parents) {
      const children = await this.repository.operations
        .find({
          parentOperationId: parent._id,
          organizationId: input.handover.organizationId,
          projectId: input.handover.projectId,
          kind: 'TASK_TRANSFER_CHILD',
        })
        .sort({ _id: 1 })
        .lean<StoredOperationDoc[]>()
        .exec();

      let parentDirty = false;
      for (const child of children) {
        if (child.state !== 'COMMITTED' || !child.taskIntent) {
          continue;
        }
        const outcome =
          await this.taskAssignmentService.reconcileTaskForHandover(
            this.assignmentInput(child),
            true,
          );
        if (outcome.state === 'CONFLICT') {
          const code =
            outcome.safeErrorCode ?? 'TASK_REASSIGNED_AFTER_DISPATCH';
          await this.repository.operations.updateOne(
            { _id: child._id },
            {
              $set: {
                state: 'CONFLICT',
                safeErrorCode: code,
                taskOutcome: {
                  state: 'CONFLICT',
                  safeErrorCode: code,
                },
              },
            },
          );
          parentDirty = true;
        } else if (outcome.state === 'FAILED') {
          const code = outcome.safeErrorCode ?? 'TASK_NOT_FOUND';
          await this.repository.operations.updateOne(
            { _id: child._id },
            {
              $set: {
                state: 'FAILED',
                safeErrorCode: code,
                taskOutcome: {
                  state: 'REJECTED',
                  safeErrorCode: code,
                },
              },
            },
          );
          parentDirty = true;
        }
      }

      if (parentDirty) {
        mutated = true;
        const refreshed = await this.repository.operations
          .find({ parentOperationId: parent._id, kind: 'TASK_TRANSFER_CHILD' })
          .sort({ _id: 1 })
          .lean<StoredOperationDoc[]>()
          .exec();
        const aggState = aggregateTaskTransferState(
          refreshed.map((c) => this.mapChildDocToDto(c)),
        );
        const storedState = this.mapAggregateToStoredState(aggState);
        await this.repository.operations.updateOne(
          { _id: parent._id },
          {
            $set: {
              state: storedState,
              ...(parent.receipt
                ? {
                    receipt: {
                      ...parent.receipt,
                      outcome: aggState,
                    },
                  }
                : {}),
            },
          },
        );
      }
    }
    return mutated;
  }

  async quickTransferTasks(input: {
    actor: HandoverProjectActorContext;
    handover: StoredHandoverDoc;
    expectedVersion: number;
    idempotencyKey: string;
    taskIds?: string[];
  }): Promise<{ transfer: TransferDto; version: number; replayed: boolean }> {
    return this.startTransfer({
      ...input,
      dto: { quick: true, taskIds: input.taskIds },
    });
  }

  private assignmentInput(
    child: StoredOperationDoc,
  ): HandoverTaskAssignmentInput {
    const intent = child.taskIntent!;
    return {
      organizationId: child.organizationId.toHexString(),
      projectId: child.projectId.toHexString(),
      actorId: child.actorUserId,
      intentId: child.key,
      handoverId: child.handoverId!.toHexString(),
      revisionId: child.revisionId!.toHexString(),
      assignmentVersion: child.assignmentVersion!,
      taskId: intent.taskId.toHexString(),
      expectedTaskVersion: intent.expectedVersion,
      targetAssigneeId: intent.targetUserId,
      ...(child.namespace.startsWith('verified-transfer-child:')
        ? { expectedAssigneeId: intent.expectedAssigneeId }
        : {}),
    };
  }

  async verifiedTaskDispositions(
    handover: StoredHandoverDoc,
    revision: StoredRevisionDoc,
    children?: StoredOperationDoc[],
    liveTaskStateMap?: Map<
      string,
      {
        exists: boolean;
        version: number | null;
        assigneeId: string | null;
        status: string | null;
        key?: string | null;
        title?: string | null;
        dueDate?: string | null;
      }
    >,
  ): Promise<Map<string, 'TRANSFERRED' | 'ALREADY_ASSIGNED'>> {
    const dispositions = new Map<string, 'TRANSFERRED' | 'ALREADY_ASSIGNED'>();
    if (!handover.successorUserId || revision.selectedTasks.length === 0) {
      return dispositions;
    }
    const successorLower = handover.successorUserId.toLowerCase();
    const rows =
      children ??
      (await this.repository.operations
        .find({
          handoverId: handover._id,
          organizationId: handover.organizationId,
          projectId: handover.projectId,
          kind: 'TASK_TRANSFER_CHILD',
          state: 'COMMITTED',
          revisionId: revision._id,
          assignmentVersion: handover.assignmentVersion,
        })
        .lean<StoredOperationDoc[]>()
        .exec());
    const selected = new Set(
      revision.selectedTasks.map((task) => task.taskId.toHexString()),
    );
    const candidatesByTask = new Map<string, StoredOperationDoc[]>();
    for (const child of rows) {
      if (
        child.state !== 'COMMITTED' ||
        !child.revisionId?.equals(revision._id) ||
        child.assignmentVersion !== handover.assignmentVersion ||
        child.taskIntent?.targetUserId?.toLowerCase() !== successorLower
      ) {
        continue;
      }
      const taskHex = child.taskIntent.taskId.toHexString();
      if (!selected.has(taskHex)) continue;
      if (liveTaskStateMap) {
        const live = liveTaskStateMap.get(taskHex);
        if (
          !live?.exists ||
          live.assigneeId?.toLowerCase() !== successorLower
        ) {
          continue;
        }
      }
      const list = candidatesByTask.get(taskHex);
      if (list) list.push(child);
      else candidatesByTask.set(taskHex, [child]);
    }
    await Promise.all(
      [...candidatesByTask.entries()].map(async ([taskHex, taskChildren]) => {
        // Check newest committed child intent first to avoid redundant per-retry reconciliation queries.
        const ordered = [...taskChildren].sort((a, b) =>
          b._id.toHexString().localeCompare(a._id.toHexString()),
        );
        for (const child of ordered) {
          const intent = this.assignmentInput(child);
          const proof =
            await this.taskAssignmentService.reconcileTaskForHandover(
              intent,
              true,
            );
          if (proof.state !== 'CONFIRMED') continue;
          if (proof.committedTaskVersion !== intent.expectedTaskVersion) {
            dispositions.set(taskHex, 'TRANSFERRED');
            return;
          }
          if (!dispositions.has(taskHex)) {
            dispositions.set(taskHex, 'ALREADY_ASSIGNED');
          }
        }
      }),
    );
    return dispositions;
  }
}
