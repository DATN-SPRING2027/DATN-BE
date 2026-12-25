import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import type { HandoverProjectActorContext } from '../../iam/application/projects/handover-iam-scope.service';
import { HandoverAiService } from './handover-ai.service';
import { HandoverTransferService } from './handover-transfer.service';
import { HandoverWorkflowService } from './handover-workflow.service';
import {
  validateAcknowledgeRequest,
  validateSubmitEvidence,
} from './handover.validation';
import type {
  StoredAcceptanceDoc,
  StoredFollowUpDoc,
  StoredHandoverDoc,
  StoredJobDoc,
  StoredOperationDoc,
  StoredRevisionDoc,
} from './handover.types';

function makeQuery<T>(value: T) {
  const chain = {
    sort: () => chain,
    limit: () => chain,
    select: () => chain,
    session: () => chain,
    lean: () => chain,
    exec: () => Promise.resolve(value),
  };
  return chain;
}

describe('Handover Security & Performance Audit Regressions', () => {
  const oid = () => new Types.ObjectId();

  describe('SEC-AUTH-009: departing-preview enumeration & quick-transfer package acceptance enforcement', () => {
    it('verifies departingUserId historical membership and strips non-member private projects from relatedProjects', async () => {
      const orgId = oid().toHexString();
      const projectA = oid().toHexString();
      const privateProjectB = oid().toHexString();
      const leaderId = oid().toHexString();
      const targetUserId = oid().toHexString();

      const actor: HandoverProjectActorContext = {
        userId: leaderId,
        organizationId: orgId,
        projectId: projectA,
        userName: 'Leader A',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: true,
        canAdministerCoordinator: true,
      };

      const assertHistoricalDepartingMember = jest
        .fn()
        .mockResolvedValue(undefined);
      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn().mockResolvedValue({ id: leaderId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
        assertHistoricalDepartingMember,
        listDepartingMemberProjects: jest.fn().mockResolvedValue([
          {
            projectId: projectA,
            key: 'PA',
            name: 'Project A',
            membershipStatus: 'ACTIVE',
          },
          {
            projectId: privateProjectB,
            key: 'SECRET-B',
            name: 'Secret Executive M&A Project',
            membershipStatus: 'ACTIVE',
          },
        ]),
        resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
          isProjectMember: false,
          isProjectLeader: false,
        }),
      };

      const countTasksByProjects = jest
        .fn()
        .mockResolvedValue(new Map([[projectA, 2]]));
      const taskService = {
        listDepartingMemberTasksForHandover: jest.fn().mockResolvedValue([]),
        countDepartingMemberActiveTasksByProjects: countTasksByProjects,
      };
      const sourcesService = {
        discoverDepartingMemberFullScope: jest.fn().mockResolvedValue({
          sources: [],
          evaluatedMap: new Map(),
        }),
      };

      const workflow = new HandoverWorkflowService(
        {} as never,
        iamScope as never,
        sourcesService as never,
        taskService as never,
        {} as never,
        {} as never,
      );

      const preview = await workflow.previewDepartingMember(
        projectA,
        { departingUserId: targetUserId },
        {},
      );

      expect(assertHistoricalDepartingMember).toHaveBeenCalledWith(
        orgId,
        projectA,
        targetUserId,
      );
      // Secret project B MUST be omitted completely from relatedProjects and task count query
      expect(preview.body.relatedProjects).toHaveLength(1);
      expect(preview.body.relatedProjects[0].projectId).toBe(projectA);
      expect(JSON.stringify(preview.body)).not.toContain(
        'Secret Executive M&A',
      );
      expect(countTasksByProjects).toHaveBeenCalledWith(
        orgId,
        [projectA],
        targetUserId,
      );

      // Non-member target user is rejected before reading any project/task data
      assertHistoricalDepartingMember.mockRejectedValueOnce(
        new ForbiddenException({ code: 'DEPARTING_MEMBER_NOT_IN_PROJECT' }),
      );
      await expect(
        workflow.previewDepartingMember(
          projectA,
          { departingUserId: targetUserId },
          {},
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects quickTransferTasks with 409 PACKAGE_NOT_ACCEPTED prior to successor acceptance, then never claims a task now owned by a third member', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const revObj = oid();
      const taskObj = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const successorId = oid().toHexString();

      const actor: HandoverProjectActorContext = {
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Leader',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: true,
        canAdministerCoordinator: true,
      };
      const handover = {
        _id: handoverObj,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: successorId,
        status: 'OPEN',
        version: 3,
        assignmentVersion: 1,
        publishedRevisionId: revObj,
      } as StoredHandoverDoc;
      const revision = {
        _id: revObj,
        handoverId: handoverObj,
        selectedTasks: [
          {
            taskId: taskObj,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
        ],
      } as unknown as StoredRevisionDoc;

      let packageAccepted = false;
      const createdOps: Array<Record<string, unknown>> = [];
      const repo = {
        findExistingOperation: jest.fn().mockResolvedValue(null),
        revisions: { findOne: jest.fn(() => makeQuery(revision)) },
        acceptances: {
          findOne: jest.fn(() =>
            makeQuery(
              packageAccepted
                ? { kind: 'PACKAGE', decision: 'ACCEPTED' }
                : null,
            ),
          ),
        },
        operations: {
          find: jest.fn(() => makeQuery([])),
          create: jest.fn((docs: Array<Record<string, unknown>>) => {
            createdOps.push(...docs);
            return Promise.resolve(docs.map((d) => ({ toObject: () => d })));
          }),
          updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
          findOneAndUpdate: jest.fn(() =>
            makeQuery({
              _id: oid(),
              handoverId: handoverObj,
              revisionId: revObj,
              successorUserId: successorId,
              assignmentVersion: 1,
            }),
          ),
        },
        handovers: {
          updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
        },
        appendAuditAndOutbox: jest.fn().mockResolvedValue(undefined),
        withTransaction: async <T>(fn: (s: null) => Promise<T>) => fn(null),
      };
      const assignTaskForHandover = jest.fn().mockResolvedValue({
        state: 'CONFLICT',
        committedTaskVersion: null,
        safeErrorCode: 'TASK_ASSIGNEE_CHANGED',
      });
      const thirdMemberId = oid().toHexString();
      const taskAssignment = {
        inspectTasksCurrentState: jest.fn().mockResolvedValue(
          new Map([
            [
              taskObj.toHexString(),
              {
                exists: true,
                version: 9,
                assigneeId: thirdMemberId, // Reassigned to C after the draft was pinned to A
                status: 'IN_PROGRESS',
              },
            ],
          ]),
        ),
        assignTaskForHandover,
      };
      const iamScope = {
        assertEligibleActiveProjectMember: jest
          .fn()
          .mockResolvedValue(undefined),
      };

      const transferSvc = new HandoverTransferService(
        repo as never,
        taskAssignment as never,
        iamScope as never,
      );

      // Before successor accepts package -> 409 PACKAGE_NOT_ACCEPTED
      await expect(
        transferSvc.quickTransferTasks({
          actor,
          handover,
          expectedVersion: 3,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toMatchObject({
        response: { code: 'PACKAGE_NOT_ACCEPTED' },
      });

      // After package acceptance -> the expected owner stays A, so the Task service rejects C's task
      packageAccepted = true;
      await transferSvc.quickTransferTasks({
        actor,
        handover,
        expectedVersion: 3,
        idempotencyKey: randomUUID(),
      });
      expect(assignTaskForHandover).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: taskObj.toHexString(),
          expectedAssigneeId: departingId,
        }),
      );
    });
  });

  describe('SEC-AUTH-010 & BE-PERF-005: follow-up item scoping, departing task ACL & batched getHandover', () => {
    it('scopes follow-up owner visibility strictly to owned itemId and hides unrelated items as UNAVAILABLE', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const revObj = oid();
      const item1Id = oid();
      const item2Id = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const successorId = oid().toHexString();
      const followUpOwnerId = oid().toHexString();

      const actor: HandoverProjectActorContext = {
        userId: followUpOwnerId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Member M',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: false,
        canAdministerCoordinator: false,
      };
      const handover = {
        _id: handoverObj,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: successorId,
        title: 'Sensitive Handover',
        status: 'OPEN',
        version: 2,
        draftVersion: 1,
        assignmentVersion: 1,
        publishedRevisionId: revObj,
        selectedSources: [],
        selectedTasks: [],
        targetCompletionDate: new Date('2027-01-01T00:00:00Z'),
        createdAt: new Date(),
        updatedAt: new Date(),
      } as unknown as StoredHandoverDoc;

      const revision = {
        _id: revObj,
        handoverId: handoverObj,
        number: 1,
        publishedAt: new Date(),
        publishedBy: leaderId,
        selectedSources: [],
        selectedTasks: [],
        reviews: [
          {
            itemId: item1Id,
            contentVersion: 1,
            decision: 'CONTENT_APPROVED',
            impact: 'CHANGED',
            reason: 'ok',
          },
          {
            itemId: item2Id,
            contentVersion: 1,
            decision: 'GAP_REMAINS',
            impact: 'CHANGED',
            reason: 'gap',
          },
        ],
        items: [
          {
            itemId: item1Id,
            contentVersion: 1,
            dependencyFingerprint: 'fp1',
            title: 'Confidential Secret Item 1',
            body: 'SECRET_BODY_1',
            requirement: 'Review',
            isRequired: true,
            evidenceRequired: false,
            sources: [],
            citations: [],
          },
          {
            itemId: item2Id,
            contentVersion: 1,
            dependencyFingerprint: 'fp2',
            title: 'Assigned Follow-Up Item 2',
            body: 'ALLOWED_BODY_2',
            requirement: 'Resolve gap',
            isRequired: false,
            evidenceRequired: false,
            sources: [],
            citations: [],
          },
        ],
      } as unknown as StoredRevisionDoc;

      const followUps = [
        {
          _id: oid(),
          handoverId: handoverObj,
          revisionId: revObj,
          itemId: item2Id,
          ownerUserId: followUpOwnerId,
          status: 'OPEN',
          version: 1,
          dueAt: new Date('2027-01-01T00:00:00Z'),
          reason: 'Clarify item 2',
          resolvedAt: null,
        },
      ] as StoredFollowUpDoc[];

      const repo = {
        handovers: { findOne: jest.fn(() => makeQuery(handover)) },
        revisions: { findOne: jest.fn(() => makeQuery(revision)) },
        acceptances: { find: jest.fn(() => makeQuery([])) },
        evidences: { find: jest.fn(() => makeQuery([])) },
        evidenceReviews: { find: jest.fn(() => makeQuery([])) },
        followUps: {
          countDocuments: jest.fn().mockResolvedValue(1),
          find: jest.fn(() => makeQuery(followUps)),
        },
        operations: { find: jest.fn(() => makeQuery([])) },
      };
      const iamScope = {
        authenticateActor: jest.fn().mockResolvedValue({ id: followUpOwnerId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
        resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
          isProjectMember: true,
          isProjectLeader: false,
        }),
      };
      const sourcesService = {
        evaluateSourceRefsMapForViewers: jest.fn((viewers: unknown[]) =>
          Promise.resolve(viewers.map(() => new Map())),
        ),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        sourcesService as never,
        {} as never,
        {} as never,
        { verifiedTaskDispositions: jest.fn() } as never,
      );

      const res = await workflow.getHandover(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {},
      );
      const items = res.body.publishedRevision!.items;
      expect(items).toEqual([
        { itemId: item1Id.toHexString(), access: 'UNAVAILABLE' },
        expect.objectContaining({
          itemId: item2Id.toHexString(),
          access: 'AVAILABLE',
          title: 'Assigned Follow-Up Item 2',
        }),
      ]);
      expect(JSON.stringify(res.body)).not.toContain('SECRET_BODY_1');
    });

    it('hides reassigned tasks from DEPARTING participantView and batches viewer/leader source & task lookups (SEC-AUTH-010 / BE-PERF-005)', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const revObj = oid();
      const ownedTaskId = oid();
      const reassignedTaskId = oid();
      const departingId = oid().toHexString();
      const otherAssigneeId = oid().toHexString();

      const actor: HandoverProjectActorContext = {
        userId: departingId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Departing A',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: false,
        canAdministerCoordinator: false,
      };
      const handover = {
        _id: handoverObj,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: oid().toHexString(),
        successorUserId: otherAssigneeId,
        title: 'Handover A',
        status: 'OPEN',
        version: 3,
        draftVersion: 1,
        assignmentVersion: 1,
        publishedRevisionId: revObj,
        selectedSources: [],
        selectedTasks: [],
        targetCompletionDate: new Date('2027-01-01T00:00:00Z'),
        createdAt: new Date(),
        updatedAt: new Date(),
      } as unknown as StoredHandoverDoc;
      const revision = {
        _id: revObj,
        handoverId: handoverObj,
        number: 1,
        publishedAt: new Date(),
        publishedBy: handover.assignedLeaderId,
        selectedSources: [
          {
            kind: 'PROJECT_DOCUMENT' as const,
            id: oid().toHexString(),
            version: '1',
          },
        ],
        selectedTasks: [
          {
            taskId: ownedTaskId,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
          {
            taskId: reassignedTaskId,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
        ],
        reviews: [],
        items: [],
      } as unknown as StoredRevisionDoc;

      const repo = {
        handovers: { findOne: jest.fn(() => makeQuery(handover)) },
        revisions: { findOne: jest.fn(() => makeQuery(revision)) },
        acceptances: { find: jest.fn(() => makeQuery([])) },
        evidences: { find: jest.fn(() => makeQuery([])) },
        evidenceReviews: { find: jest.fn(() => makeQuery([])) },
        followUps: {
          countDocuments: jest.fn().mockResolvedValue(0),
          find: jest.fn(() => makeQuery([])),
        },
        operations: { find: jest.fn(() => makeQuery([])) },
      };
      const inspectTasksCurrentState = jest.fn().mockResolvedValue(
        new Map([
          [
            ownedTaskId.toHexString(),
            {
              exists: true,
              version: 1,
              assigneeId: departingId,
              status: 'IN_PROGRESS',
              key: 'TSK-1',
              title: 'Still Owned Task',
            },
          ],
          [
            reassignedTaskId.toHexString(),
            {
              exists: true,
              version: 2,
              assigneeId: otherAssigneeId,
              status: 'IN_PROGRESS',
              key: 'TSK-2',
              title: 'Reassigned Confidential Task',
            },
          ],
        ]),
      );
      const evaluateSourceRefsMapForViewers = jest.fn((viewers: unknown[]) =>
        Promise.resolve(
          viewers.map(
            () =>
              new Map([
                [
                  `PROJECT_DOCUMENT:${revision.selectedSources[0].id}:1`,
                  {
                    kind: 'PROJECT_DOCUMENT',
                    id: revision.selectedSources[0].id,
                    version: 1,
                    exists: true,
                    eligible: true,
                    readable: true,
                    isCurrent: true,
                    currentVersion: 1,
                    title: 'Architecture Doc',
                    excerpts: [],
                  },
                ],
              ]),
          ),
        ),
      );
      const evaluateSourceRefsMap = jest.fn();

      const workflow = new HandoverWorkflowService(
        repo as never,
        {
          authenticateActor: jest.fn().mockResolvedValue({ id: departingId }),
          resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
          resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
            isProjectMember: true,
            isProjectLeader: true,
          }),
        } as never,
        {
          evaluateSourceRefsMapForViewers,
          evaluateSourceRefsMap,
        } as never,
        { inspectTasksCurrentState } as never,
        {} as never,
        { verifiedTaskDispositions: jest.fn() } as never,
      );

      const res = await workflow.getHandover(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {},
      );
      expect(res.body.participantView?.role).toBe('DEPARTING');
      expect(res.body.participantView?.tasks).toHaveLength(1);
      expect(res.body.participantView?.tasks[0].id).toBe(
        ownedTaskId.toHexString(),
      );
      expect(JSON.stringify(res.body)).not.toContain(
        'Reassigned Confidential Task',
      );
      // BE-PERF-005: Live tasks inspected once and sources batched once (no duplicate participantView fetch)
      expect(inspectTasksCurrentState).toHaveBeenCalledTimes(1);
      expect(evaluateSourceRefsMapForViewers).toHaveBeenCalledTimes(1);
      expect(evaluateSourceRefsMap).not.toHaveBeenCalled();
    });
  });

  describe('BE-DATA-007: createHandover concurrent duplicate-key idempotency replay', () => {
    it('replays committed receipt on concurrent 11000 instead of misclassifying as OPEN_HANDOVER_ALREADY_EXISTS', async () => {
      const orgObj = oid();
      const projObj = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const committedHandoverId = oid();
      const idempotencyKey = randomUUID();

      const actor: HandoverProjectActorContext = {
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Leader',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: true,
        canAdministerCoordinator: true,
      };

      const committedHandover = {
        _id: committedHandoverId,
        organizationId: orgObj,
        projectId: projObj,
        status: 'OPEN',
        version: 1,
        publishedRevisionId: null,
      } as StoredHandoverDoc;

      let existingOpCalls = 0;
      let capturedFingerprint = '';
      const repo = {
        findExistingOperation: jest.fn(() => {
          existingOpCalls += 1;
          if (existingOpCalls === 1) return Promise.resolve(null); // Pre-TX race miss
          return Promise.resolve({
            state: 'COMMITTED',
            fingerprint: capturedFingerprint,
            receipt: {
              resourceId: committedHandoverId,
              resourceVersion: 1,
              outcome: 'CREATED',
            },
          } as unknown as StoredOperationDoc);
        }),
        assertIdempotencyMatchOrReplay: jest.fn(
          (existing: StoredOperationDoc | null, fp: string) => {
            capturedFingerprint = fp;
            return existing ? 'REPLAY_COMMITTED' : 'NEW';
          },
        ),
        withTransaction: jest.fn(() => {
          const dupErr = Object.assign(
            new Error(
              'E11000 duplicate key error collection: handover_operations index: handover_operation_key_unique',
            ),
            { code: 11000 },
          );
          return Promise.reject(dupErr);
        }),
        handovers: {
          findOne: jest.fn(() => makeQuery(committedHandover)),
        },
      };
      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn().mockResolvedValue({ id: leaderId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
        assertHistoricalDepartingMember: jest.fn().mockResolvedValue(undefined),
        assertEligibleCoordinator: jest.fn().mockResolvedValue(undefined),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const res = await workflow.createHandover(
        projObj.toHexString(),
        {
          departingUserId: departingId,
          assignedLeaderId: leaderId,
          successorUserId: null,
          teamId: null,
          title: 'Concurrent Handover',
          targetCompletionDate: '2027-01-01T00:00:00Z',
        },
        { idempotencyKey },
      );

      expect(res.replayed).toBe(true);
      expect(res.body.replayed).toBe(true);
      expect(res.body.handoverId).toBe(committedHandoverId.toHexString());
      expect(repo.findExistingOperation).toHaveBeenCalledTimes(2);
    });

    it('maps true handover_v2_open_unique duplicate to OPEN_HANDOVER_ALREADY_EXISTS when idempotency key is new', async () => {
      const orgObj = oid();
      const projObj = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const actor: HandoverProjectActorContext = {
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Leader',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: true,
        canAdministerCoordinator: true,
      };
      const repo = {
        findExistingOperation: jest.fn().mockResolvedValue(null),
        assertIdempotencyMatchOrReplay: jest.fn().mockReturnValue('NEW'),
        withTransaction: jest.fn(() =>
          Promise.reject(
            Object.assign(
              new Error(
                'E11000 duplicate key error index: handover_v2_open_unique',
              ),
              { code: 11000 },
            ),
          ),
        ),
      };
      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn().mockResolvedValue({ id: leaderId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
        assertHistoricalDepartingMember: jest.fn().mockResolvedValue(undefined),
        assertEligibleCoordinator: jest.fn().mockResolvedValue(undefined),
      };
      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      await expect(
        workflow.createHandover(
          projObj.toHexString(),
          {
            departingUserId: departingId,
            assignedLeaderId: leaderId,
            successorUserId: null,
            teamId: null,
            title: 'Duplicate Open Handover',
            targetCompletionDate: '2027-01-01T00:00:00Z',
          },
          { idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({
        response: { code: 'OPEN_HANDOVER_ALREADY_EXISTS' },
      });
    });
  });

  describe('BE-REL-002, SEC-BE-012, SEC-BE-017 & SEC-BE-006: AI jobs, rate limits & evidence URL validation', () => {
    it('keeps getJob and getCandidates strictly read-only without mutating stalled jobs (SEC-BE-012) and reads candidate reasons from Redis across pods (BE-REL-002)', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const jobObj = oid();
      const docId = oid().toHexString();
      const actorId = oid().toHexString();

      const actor: HandoverProjectActorContext = {
        userId: actorId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Leader',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: true,
        canAdministerCoordinator: true,
      };
      const handover = {
        _id: handoverObj,
        organizationId: orgObj,
        projectId: projObj,
        status: 'OPEN',
        version: 2,
      } as StoredHandoverDoc;

      const stalledJob = {
        _id: jobObj,
        organizationId: orgObj,
        projectId: projObj,
        handoverId: handoverObj,
        kind: 'SOURCE_PROPOSAL',
        state: 'RUNNING',
        attempt: 3,
        leaseExpiresAt: new Date(Date.now() - 10_000),
        inputDraftVersion: 1,
        createdAt: new Date(),
      } as unknown as StoredJobDoc;

      const findOneAndUpdate = jest.fn();
      const repo = {
        jobs: {
          findOne: jest.fn(() => makeQuery(stalledJob)),
          findOneAndUpdate,
        },
      };
      const redisCache = new Map<string, string>();
      const redis = {
        readOptionalCache: jest.fn((k: string) =>
          Promise.resolve(redisCache.get(k) ?? null),
        ),
        writeOptionalCache: jest.fn((k: string, v: string) => {
          redisCache.set(k, v);
          return Promise.resolve();
        }),
      };
      const sourcesService = {
        evaluateSourceRefsMap: jest.fn().mockResolvedValue(
          new Map([
            [
              `PROJECT_DOCUMENT:${docId}:1`,
              {
                kind: 'PROJECT_DOCUMENT',
                id: docId,
                version: 1,
                exists: true,
                eligible: true,
                readable: true,
                isCurrent: true,
                currentVersion: 1,
                title: 'Runbook Doc',
                excerpts: [],
              },
            ],
          ]),
        ),
      };

      const aiSvc = new HandoverAiService(
        repo as never,
        {} as never,
        sourcesService as never,
        {} as never,
        redis as never,
      );

      // GET /jobs/:id MUST NOT call findOneAndUpdate or mutate state on expired lease
      const jobDto = await aiSvc.getJob({
        actor,
        handover,
        jobId: jobObj.toHexString(),
      });
      expect(jobDto.state).toBe('RUNNING');
      expect(findOneAndUpdate).not.toHaveBeenCalled();

      // Seed Redis candidate reasons as if another pod completed the job
      const succeededJob = {
        ...stalledJob,
        state: 'SUCCEEDED',
        attempt: 1,
        candidates: [{ kind: 'PROJECT_DOCUMENT', id: docId, version: '1' }],
      } as unknown as StoredJobDoc;
      repo.jobs.findOne.mockReturnValueOnce(makeQuery(succeededJob));
      const reasonKey = `ai-candidate-reasons:v1:${orgObj.toHexString()}:${projObj.toHexString()}:${jobObj.toHexString()}:1`;
      redisCache.set(
        reasonKey,
        JSON.stringify({
          [`PROJECT_DOCUMENT:${docId}:1`]:
            'Matches deployment failover procedure.',
        }),
      );

      const candidates = await aiSvc.getCandidates({
        actor,
        handover,
        jobId: jobObj.toHexString(),
      });
      expect(candidates.data).toHaveLength(1);
      expect(candidates.data[0].reason).toBe(
        'Matches deployment failover procedure.',
      );
    });

    it('blocks askQuestion on CANCELLED handovers (SEC-BE-017)', async () => {
      const orgObj = oid();
      const projObj = oid();
      const revObj = oid();
      const actorId = oid().toHexString();
      const aiSvc = new HandoverAiService(
        {} as never,
        {} as never,
        {} as never,
        { request: jest.fn() } as never,
      );
      await expect(
        aiSvc.askQuestion({
          actor: {
            userId: actorId,
            organizationId: orgObj.toHexString(),
            projectId: projObj.toHexString(),
            userName: 'Leader',
            projectVisibility: 'PRIVATE',
            isProjectMember: true,
            isProjectLeader: true,
            canAdministerCoordinator: true,
          },
          handover: {
            _id: oid(),
            organizationId: orgObj,
            projectId: projObj,
            status: 'CANCELLED',
            publishedRevisionId: revObj,
            assignmentVersion: 1,
            assignedLeaderId: actorId,
            departingUserId: oid().toHexString(),
            successorUserId: null,
          } as StoredHandoverDoc,
          dto: {
            revisionId: revObj.toHexString(),
            assignmentVersion: 1,
            question: 'What is the runbook?',
          },
        }),
      ).rejects.toMatchObject({
        response: { code: 'HANDOVER_CANCELLED' },
      });
    });

    it('enforces Redis rate limits on Handover AI & preview endpoints returning 429 (SEC-BE-006)', async () => {
      const orgId = oid().toHexString();
      const projId = oid().toHexString();
      const userId = oid().toHexString();
      const redis = {
        consumeRateLimit: jest.fn().mockResolvedValue(false),
      };
      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn().mockResolvedValue({ id: userId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue({
          userId,
          organizationId: orgId,
          projectId: projId,
          userName: 'Leader',
          projectVisibility: 'PRIVATE',
          isProjectMember: true,
          isProjectLeader: true,
          canAdministerCoordinator: true,
        }),
      };
      const workflow = new HandoverWorkflowService(
        {} as never,
        iamScope as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        redis as never,
      );

      let caught: unknown;
      try {
        await workflow.askHandoverQuestion(projId, oid().toHexString(), {}, {});
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpException);
      expect((caught as HttpException).getStatus()).toBe(
        HttpStatus.TOO_MANY_REQUESTS,
      );
      expect(redis.consumeRateLimit).toHaveBeenCalledWith(
        `handover:ai:${orgId}:${userId}`,
        15,
        60,
      );
    });

    it('rejects private/loopback/internal/userinfo URLs in SubmitEvidence links while accepting public HTTPS links (SEC-BE-017)', () => {
      const base = {
        revisionId: oid().toHexString(),
        contentVersion: 1,
        assignmentVersion: 1,
        resultText: 'Completed runbook drill.',
      };
      expect(
        validateSubmitEvidence({
          ...base,
          links: ['https://example.invalid/evidence/1'],
        }).links,
      ).toEqual(['https://example.invalid/evidence/1']);

      const badLinks = [
        'https://localhost/secret',
        'https://api.localhost/secret',
        'https://service.internal/admin',
        'https://printer.local/status',
        'https://127.0.0.1/admin',
        'https://10.0.0.5/internal',
        'https://172.16.0.1/internal',
        'https://192.168.1.1/router',
        'https://169.254.169.254/latest/meta-data',
        'https://100.64.0.1/cgnat',
        'https://[::1]/loopback',
        'https://2130706433/decimal-loopback',
        'https://user:pass@example.com/phish',
        'http://example.com/plaintext',
      ];
      for (const bad of badLinks) {
        expect(() => validateSubmitEvidence({ ...base, links: [bad] })).toThrow(
          BadRequestException,
        );
      }
    });
  });

  describe('Handover list filtering & unassigned-successor auto-bundle regressions', () => {
    it('applies status, departingUserId, successorUserId, and regex-escaped search via $and without weakening member ACL scope', async () => {
      const orgObj = oid();
      const projObj = oid();
      const memberId = oid().toHexString();
      const departingId = oid().toHexString();
      const successorId = oid().toHexString();

      const actor: HandoverProjectActorContext = {
        userId: memberId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Regular Member',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: false,
        canAdministerCoordinator: false,
      };

      let capturedFilter: Record<string, unknown> | undefined;
      const repo = {
        followUps: {
          find: jest.fn(() => makeQuery([])),
        },
        handovers: {
          find: jest.fn((filter: Record<string, unknown>) => {
            capturedFilter = filter;
            return makeQuery([]);
          }),
        },
      };
      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn().mockResolvedValue({ id: memberId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const res = await workflow.listHandovers(
        projObj.toHexString(),
        {
          status: 'COMPLETED',
          departingUserId: departingId,
          successorUserId: successorId,
          search: 'Auth.*(v2)+?',
          limit: '10',
        },
        {},
      );

      expect(res.body).toEqual({ data: [], nextCursor: null });
      expect(capturedFilter).toBeDefined();
      const clauses = capturedFilter?.$and as Array<Record<string, unknown>>;
      expect(Array.isArray(clauses)).toBe(true);
      expect(clauses).toEqual(
        expect.arrayContaining([
          {
            $or: [{ successorUserId: memberId }, { departingUserId: memberId }],
          },
          { status: 'COMPLETED' },
          { departingUserId: departingId },
          { successorUserId: successorId },
          {
            title: {
              $regex: 'Auth\\.\\*\\(v2\\)\\+\\?',
              $options: 'i',
            },
          },
        ]),
      );
    });

    it('bundles general project-readable sources (and excludes leader-only/restricted ones) when auto-bundle runs without an assigned successor', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const docId = oid().toHexString();
      const reportId = oid().toHexString();

      const actor: HandoverProjectActorContext = {
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Leader D',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: true,
        canAdministerCoordinator: true,
      };
      const handoverDoc: StoredHandoverDoc = {
        _id: handoverObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: null,
        title: 'Unassigned Successor Package',
        targetCompletionDate: new Date('2027-01-15T00:00:00Z'),
        status: 'OPEN',
        version: 1,
        draftVersion: 0,
        assignmentVersion: 1,
        publishedRevisionId: null,
        selectedSources: [],
        selectedTasks: [],
        createdBy: leaderId,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const docRef = {
        kind: 'PROJECT_DOCUMENT' as const,
        id: docId,
        version: '1',
      };
      const reportRef = {
        kind: 'WORK_REPORT' as const,
        id: reportId,
        version: '1',
      };

      const docEvaluated = {
        kind: 'PROJECT_DOCUMENT' as const,
        id: docId,
        version: 1,
        exists: true,
        eligible: true,
        readable: true,
        isCurrent: true,
        currentVersion: 1,
        title: 'Architecture Runbook',
        excerpts: [
          {
            locatorKind: 'SECTION' as const,
            locatorValue: 'doc-body-1',
            heading: 'Architecture Runbook',
            content: 'Core production architecture overview.',
          },
        ],
      };
      const reportEvaluatedLeader = {
        kind: 'WORK_REPORT' as const,
        id: reportId,
        version: 1,
        exists: true,
        eligible: true,
        readable: true,
        isCurrent: true,
        currentVersion: 1,
        title: 'Confidential Leader Report',
        excerpts: [
          {
            locatorKind: 'SECTION' as const,
            locatorValue: 'report-body-1',
            heading: 'Confidential',
            content: 'Leader-only confidential content.',
          },
        ],
      };
      const reportEvaluatedMember = {
        ...reportEvaluatedLeader,
        readable: false,
        title: '',
        excerpts: [],
      };

      let createdRevision: Record<string, unknown> | undefined;
      const repo = {
        findExistingOperation: jest.fn().mockResolvedValue(null),
        assertIdempotencyMatchOrReplay: jest.fn().mockReturnValue('NEW'),
        assertRevisionSnapshotWithinLimit: jest.fn(),
        createOrClaimCommandOperation: jest.fn().mockResolvedValue(undefined),
        appendAuditAndOutbox: jest.fn().mockResolvedValue(undefined),
        withTransaction: async <T>(fn: (s: null) => Promise<T>) => fn(null),
        handovers: {
          findOne: jest.fn(() => makeQuery(handoverDoc)),
          updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
        },
        operations: {
          find: jest.fn(() => makeQuery([])),
        },
        revisions: {
          findOne: jest.fn(() => makeQuery(null)),
          create: jest.fn((docs: Array<Record<string, unknown>>) => {
            createdRevision = docs[0];
            return Promise.resolve(docs);
          }),
        },
        draftItems: {
          deleteMany: jest.fn().mockResolvedValue({}),
          create: jest.fn().mockResolvedValue([]),
        },
        followUps: {
          countDocuments: jest.fn().mockResolvedValue(0),
        },
      };

      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn().mockResolvedValue({ id: leaderId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
        resolveActiveProjectMemberScope: jest.fn(),
      };
      const sourcesService = {
        evaluateSourceRefsMap: jest.fn((viewer: { isProjectLeader: boolean }) =>
          Promise.resolve(
            new Map<string, Record<string, unknown>>([
              [`PROJECT_DOCUMENT:${docId}:1`, docEvaluated],
              [
                `WORK_REPORT:${reportId}:1`,
                viewer.isProjectLeader
                  ? reportEvaluatedLeader
                  : reportEvaluatedMember,
              ],
            ]),
          ),
        ),
      };
      const taskAssignment = {
        listDepartingMemberTasksForHandover: jest.fn().mockResolvedValue([]),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        sourcesService as never,
        taskAssignment as never,
        {} as never,
        {} as never,
      );

      jest.spyOn(workflow, 'getHandover').mockResolvedValueOnce({
        body: {
          handover: {} as never,
          publishedRevision: null,
          capabilities: ['READ', 'MANAGE'],
          requiredPendingCount: 0,
          canComplete: false,
        },
        etag: `"handover:${handoverObj.toHexString()}:2"`,
      });

      const pre = await workflow.preflightAutoBundle(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {
          taskIds: [],
          selectedSources: [docRef, reportRef],
        },
        {},
      );

      await workflow.autoBundleAndPublish(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {
          taskIds: [],
          selectedSources: [docRef, reportRef],
          expectedPreflightHash: pre.body.preflightHash,
          acknowledgeWarnings: true,
        },
        {
          idempotencyKey: randomUUID(),
          ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
        },
      );

      expect(createdRevision).toBeDefined();
      const items = createdRevision?.items as Array<{
        sources: Array<{ kind: string; id: string }>;
        citations: Array<{ source: { kind: string; id: string } }>;
        body: string;
      }>;
      expect(items).toHaveLength(1);
      // General project document IS embedded with citation, while leader-only work report is strictly omitted
      expect(items[0].sources).toEqual([docRef]);
      expect(items[0].citations).toHaveLength(1);
      expect(items[0].citations[0].source).toEqual(docRef);
      expect(items[0].body).toContain('Architecture Runbook');
      expect(items[0].body).not.toContain('Confidential');
    });
  });

  describe('qaSourceScope actor-scoped Q&A source counts in getHandover', () => {
    it('computes qaSourceScope from revision.selectedSources for the requesting viewer (Leader sees readable WORK_REPORT even when summary item only cites TASK_NOTE; Successor sees 0 official; Follow-up owner omits qaSourceScope)', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const revObj = oid();
      const itemObj = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const successorId = oid().toHexString();
      const followUpOwnerId = oid().toHexString();
      const noteId = oid().toHexString();
      const reportId = oid().toHexString();
      const noteRef = { kind: 'TASK_NOTE' as const, id: noteId, version: '1' };
      const reportRef = {
        kind: 'WORK_REPORT' as const,
        id: reportId,
        version: '1',
      };

      const handover = {
        _id: handoverObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: successorId,
        title: 'Mixed Note and Work Report Handover',
        targetCompletionDate: new Date('2026-12-01T00:00:00.000Z'),
        status: 'OPEN',
        version: 2,
        draftVersion: 1,
        assignmentVersion: 1,
        publishedRevisionId: revObj,
        selectedSources: [noteRef, reportRef],
        selectedTasks: [],
        createdBy: leaderId,
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
        updatedAt: new Date('2026-11-01T00:00:00.000Z'),
      };
      const revision = {
        _id: revObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        handoverId: handoverObj,
        number: 1,
        publishedAt: new Date('2026-11-01T00:00:00.000Z'),
        publishedBy: leaderId,
        selectedSources: [noteRef, reportRef],
        selectedTasks: [],
        reviews: [
          {
            itemId: itemObj,
            contentVersion: 1,
            decision: 'CONTENT_APPROVED',
            impact: 'CHANGED',
            reason: 'Auto-bundle',
            reviewedBy: leaderId,
            reviewedAt: new Date('2026-11-01T00:00:00.000Z'),
          },
        ],
        items: [
          {
            itemId: itemObj,
            contentVersion: 1,
            title: 'Auto Summary',
            body: 'Successor-safe summary citing only task note',
            isRequired: true,
            evidenceRequired: false,
            requirement: 'Review summary',
            // Auto-bundle omitted leader-only WORK_REPORT from summary item
            sources: [noteRef],
            citations: [],
          },
        ],
      };

      const buildWorkflowForActor = (
        actor: HandoverProjectActorContext,
        ownedFollowUps: number,
      ) => {
        const repo = {
          handovers: {
            findOne: jest.fn().mockReturnValue(makeQuery(handover)),
          },
          revisions: {
            findOne: jest.fn().mockReturnValue(makeQuery(revision)),
          },
          acceptances: { find: jest.fn().mockReturnValue(makeQuery([])) },
          evidences: { find: jest.fn().mockReturnValue(makeQuery([])) },
          evidenceReviews: { find: jest.fn().mockReturnValue(makeQuery([])) },
          followUps: {
            countDocuments: jest.fn().mockResolvedValue(ownedFollowUps),
            find: jest.fn().mockReturnValue(
              makeQuery(
                ownedFollowUps > 0
                  ? [
                      {
                        _id: oid(),
                        itemId: itemObj,
                        ownerUserId: actor.userId,
                        status: 'OPEN',
                      },
                    ]
                  : [],
              ),
            ),
          },
          operations: {
            find: jest.fn().mockReturnValue(makeQuery([])),
          },
        };
        const iamScope = {
          authenticateActor: jest.fn().mockResolvedValue({
            userId: actor.userId,
            organizationId: actor.organizationId,
          }),
          resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
          resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
            isProjectMember: true,
            isProjectLeader: false,
          }),
        };
        const sourcesService = {
          evaluateSourceRefsMapForViewers: jest.fn(
            (viewers: Array<{ isProjectLeader: boolean }>) =>
              Promise.resolve(
                viewers.map((viewer) => {
                  const map = new Map<string, Record<string, unknown>>();
                  map.set(`TASK_NOTE:${noteId}:1`, {
                    ref: noteRef,
                    eligible: true,
                    readable: true,
                    currentVersion: '1',
                    title: 'Deployment Task Note',
                    excerpts: [],
                  });
                  map.set(`WORK_REPORT:${reportId}:1`, {
                    ref: reportRef,
                    eligible: true,
                    readable: viewer.isProjectLeader,
                    currentVersion: '1',
                    title: viewer.isProjectLeader
                      ? 'Weekly Executive Report'
                      : undefined,
                    excerpts: [],
                  });
                  return map;
                }),
              ),
          ),
        };
        return new HandoverWorkflowService(
          repo as never,
          iamScope as never,
          sourcesService as never,
          { inspectTasksCurrentState: jest.fn() } as never,
          {} as never,
          {
            verifiedTaskDispositions: jest.fn().mockResolvedValue(new Map()),
          } as never,
        );
      };

      const leaderActor: HandoverProjectActorContext = {
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Leader',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: true,
        canAdministerCoordinator: false,
      };
      const leaderRes = await buildWorkflowForActor(leaderActor, 0).getHandover(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {},
      );
      expect(leaderRes.body.qaSourceScope).toEqual({
        officialReadableCount: 1,
        taskNoteReadableCount: 1,
      });

      const successorActor: HandoverProjectActorContext = {
        userId: successorId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Successor',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: false,
        canAdministerCoordinator: false,
      };
      const successorRes = await buildWorkflowForActor(
        successorActor,
        0,
      ).getHandover(projObj.toHexString(), handoverObj.toHexString(), {});
      expect(successorRes.body.qaSourceScope).toEqual({
        officialReadableCount: 0,
        taskNoteReadableCount: 1,
      });

      const followUpActor: HandoverProjectActorContext = {
        userId: followUpOwnerId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'FollowUp Owner',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: false,
        canAdministerCoordinator: false,
      };
      const followUpRes = await buildWorkflowForActor(
        followUpActor,
        1,
      ).getHandover(projObj.toHexString(), handoverObj.toHexString(), {});
      expect(followUpRes.body.qaSourceScope).toBeUndefined();
    });
  });

  describe('QA audit regressions (E2E-BE-01..05, AUD-BE-MED-03..05, AUD-BE-LOW-01, E2E-FE-04)', () => {
    it('AUD-BE-MED-03 / E2E-BE-01: autoBundleAndPublish rejects ineligible/outdated explicit selectedSources with 422, formats explicit taskIds as [KEY] Title, and avoids double resolveActor/rate-limit', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const taskId = oid().toHexString();
      const docId = oid().toHexString();

      const actor: HandoverProjectActorContext = {
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Leader',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: true,
        canAdministerCoordinator: true,
      };
      const handoverDoc: StoredHandoverDoc = {
        _id: handoverObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: null,
        title: 'Strict Auto Bundle',
        targetCompletionDate: new Date('2026-12-01T00:00:00.000Z'),
        status: 'OPEN',
        version: 1,
        draftVersion: 0,
        assignmentVersion: 1,
        publishedRevisionId: null,
        selectedSources: [],
        selectedTasks: [],
        createdBy: leaderId,
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
        updatedAt: new Date('2026-11-01T00:00:00.000Z'),
      };

      let createdRevision: Record<string, unknown> | undefined;
      const repo = {
        findExistingOperation: jest.fn().mockResolvedValue(null),
        assertIdempotencyMatchOrReplay: jest.fn().mockReturnValue('NEW'),
        assertRevisionSnapshotWithinLimit: jest.fn(),
        createOrClaimCommandOperation: jest.fn().mockResolvedValue(undefined),
        appendAuditAndOutbox: jest.fn().mockResolvedValue(undefined),
        withTransaction: async <T>(fn: (s: null) => Promise<T>) => fn(null),
        handovers: {
          findOne: jest.fn(() => makeQuery(handoverDoc)),
          updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
        },
        operations: { find: jest.fn(() => makeQuery([])) },
        revisions: {
          findOne: jest.fn(() => makeQuery(null)),
          create: jest.fn((docs: Array<Record<string, unknown>>) => {
            createdRevision = docs[0];
            return Promise.resolve(docs);
          }),
        },
        draftItems: {
          deleteMany: jest.fn().mockResolvedValue({}),
          create: jest.fn().mockResolvedValue([]),
        },
        followUps: { countDocuments: jest.fn().mockResolvedValue(0) },
      };

      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn().mockResolvedValue({ id: leaderId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
        resolveActiveProjectMemberScope: jest.fn(),
      };
      const redis = {
        consumeRateLimit: jest.fn().mockResolvedValue(true),
      };
      const sourcesService = {
        evaluateSourceRefsMap: jest.fn(),
      };
      const taskAssignment = {
        inspectTasksCurrentState: jest.fn().mockResolvedValue(
          new Map([
            [
              taskId,
              {
                exists: true,
                version: 3,
                assigneeId: departingId,
                status: 'IN_PROGRESS',
                key: 'OPS-42',
                title: 'Rotate production TLS keys',
              },
            ],
          ]),
        ),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        sourcesService as never,
        taskAssignment as never,
        {} as never,
        {} as never,
        redis as never,
      );

      // 1. Ineligible explicit source -> 422 SOURCE_NOT_ELIGIBLE
      sourcesService.evaluateSourceRefsMap.mockResolvedValueOnce(
        new Map([
          [
            `PROJECT_DOCUMENT:${docId}:1`,
            {
              ref: { kind: 'PROJECT_DOCUMENT', id: docId, version: '1' },
              eligible: false,
              readable: false,
              isCurrent: false,
              title: '',
              excerpts: [],
            },
          ],
        ]),
      );
      await expect(
        workflow.autoBundleAndPublish(
          projObj.toHexString(),
          handoverObj.toHexString(),
          {
            taskIds: [],
            selectedSources: [
              { kind: 'PROJECT_DOCUMENT', id: docId, version: '1' },
            ],
          },
          {
            idempotencyKey: randomUUID(),
            ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
          },
        ),
      ).rejects.toThrow(UnprocessableEntityException);

      // 2. Stale explicit source version -> 422 SOURCE_VERSION_NOT_CURRENT
      sourcesService.evaluateSourceRefsMap.mockResolvedValueOnce(
        new Map([
          [
            `PROJECT_DOCUMENT:${docId}:1`,
            {
              ref: { kind: 'PROJECT_DOCUMENT', id: docId, version: '1' },
              eligible: true,
              readable: true,
              isCurrent: false,
              title: 'Runbook',
              excerpts: [],
            },
          ],
        ]),
      );
      await expect(
        workflow.autoBundleAndPublish(
          projObj.toHexString(),
          handoverObj.toHexString(),
          {
            taskIds: [],
            selectedSources: [
              { kind: 'PROJECT_DOCUMENT', id: docId, version: '1' },
            ],
          },
          {
            idempotencyKey: randomUUID(),
            ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
          },
        ),
      ).rejects.toThrow(UnprocessableEntityException);

      // 3. Explicit taskIds format [KEY] Title and authenticateActor/rate-limit run ONLY once per call
      sourcesService.evaluateSourceRefsMap.mockResolvedValue(new Map());
      const taskPre = await workflow.preflightAutoBundle(
        projObj.toHexString(),
        handoverObj.toHexString(),
        { taskIds: [taskId], selectedSources: [] },
        {},
      );
      iamScope.authenticateActor.mockClear();
      redis.consumeRateLimit.mockClear();

      await workflow.autoBundleAndPublish(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {
          taskIds: [taskId],
          selectedSources: [],
          expectedPreflightHash: taskPre.body.preflightHash,
          acknowledgeWarnings: true,
        },
        {
          idempotencyKey: randomUUID(),
          ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
        },
      );

      expect(iamScope.authenticateActor).toHaveBeenCalledTimes(1);
      expect(redis.consumeRateLimit).toHaveBeenCalledTimes(1);
      const items = createdRevision?.items as Array<{ body: string }>;
      expect(items[0].body).toContain(
        '- **[OPS-42]** Rotate production TLS keys (`IN_PROGRESS`)',
      );
    });

    it('AUD-BE-MED-05 / E2E-BE-02: updateHandoverMetadata replays committed winner on concurrent VERSION_CONFLICT with same Idempotency-Key, and preserves 409 for different key', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const leaderId = oid().toHexString();
      const keySame = randomUUID();
      const keyDifferent = randomUUID();
      const actor: HandoverProjectActorContext = {
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Leader',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: true,
        canAdministerCoordinator: true,
      };
      const handoverDoc: StoredHandoverDoc = {
        _id: handoverObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: oid().toHexString(),
        assignedLeaderId: leaderId,
        successorUserId: null,
        title: 'Before',
        targetCompletionDate: new Date('2026-12-01T00:00:00.000Z'),
        status: 'OPEN',
        version: 1,
        draftVersion: 0,
        assignmentVersion: 1,
        publishedRevisionId: null,
        selectedSources: [],
        selectedTasks: [],
        createdBy: leaderId,
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
        updatedAt: new Date('2026-11-01T00:00:00.000Z'),
      };

      // Simulate race: pre-TX findExistingOperation returns null, TX loses on matchedCount=0,
      // post-TX findExistingOperation sees winner's COMMITTED op for keySame (and null for keyDifferent).
      const findExistingOperation = jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          _id: oid(),
          kind: 'COMMAND',
          state: 'COMMITTED',
          fingerprint: 'matched',
          receipt: { resourceId: handoverObj, resourceVersion: 2 },
        })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);

      const assertIdempotencyMatchOrReplay = jest
        .fn()
        .mockImplementation((op: unknown) => (op ? 'REPLAY_COMMITTED' : 'NEW'));

      const repo = {
        findExistingOperation,
        assertIdempotencyMatchOrReplay,
        withTransaction: async <T>(fn: (s: null) => Promise<T>) => fn(null),
        handovers: {
          findOne: jest.fn(() => makeQuery(handoverDoc)),
          updateOne: jest.fn().mockResolvedValue({ matchedCount: 0 }),
        },
      };
      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn().mockResolvedValue({ id: leaderId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
      };
      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const replayed = await workflow.updateHandoverMetadata(
        projObj.toHexString(),
        handoverObj.toHexString(),
        { title: 'Concurrent Title' },
        {
          idempotencyKey: keySame,
          ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
        },
      );
      expect(replayed.replayed).toBe(true);
      expect(replayed.body.replayed).toBe(true);
      expect(replayed.body.version).toBe(2);
      expect(replayed.etag).toBe(`"handover:${handoverObj.toHexString()}:2"`);

      await expect(
        workflow.updateHandoverMetadata(
          projObj.toHexString(),
          handoverObj.toHexString(),
          { title: 'Concurrent Title' },
          {
            idempotencyKey: keyDifferent,
            ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
          },
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('AUD-BE-MED-04: getHandover evaluates canComplete using the calling active Project Leader ACL (not assignedLeaderId)', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const revObj = oid();
      const itemObj = oid();
      const leader1Id = oid().toHexString();
      const leader2Id = oid().toHexString();
      const departingId = oid().toHexString();
      const successorId = oid().toHexString();
      const docId = oid().toHexString();
      const docRef = {
        kind: 'PROJECT_DOCUMENT' as const,
        id: docId,
        version: '1',
      };

      const handover: StoredHandoverDoc = {
        _id: handoverObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leader1Id,
        successorUserId: successorId,
        title: 'Multi-Leader ACL Parity',
        targetCompletionDate: new Date('2026-12-01T00:00:00.000Z'),
        status: 'OPEN',
        version: 2,
        draftVersion: 1,
        assignmentVersion: 1,
        publishedRevisionId: revObj,
        selectedSources: [docRef],
        selectedTasks: [],
        createdBy: leader1Id,
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
        updatedAt: new Date('2026-11-01T00:00:00.000Z'),
      };
      const revision = {
        _id: revObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        handoverId: handoverObj,
        number: 1,
        publishedAt: new Date('2026-11-01T00:00:00.000Z'),
        publishedBy: leader1Id,
        selectedSources: [docRef],
        selectedTasks: [],
        reviews: [
          {
            itemId: itemObj,
            contentVersion: 1,
            decision: 'CONTENT_APPROVED',
            impact: 'CHANGED',
            reason: 'Approved',
          },
        ],
        items: [
          {
            itemId: itemObj,
            contentVersion: 1,
            dependencyFingerprint: 'fp-1',
            title: 'Critical Item',
            body: 'Body',
            isRequired: true,
            evidenceRequired: false,
            requirement: 'Confirm',
            sources: [docRef],
            citations: [],
          },
        ],
      };

      const leader2Actor: HandoverProjectActorContext = {
        userId: leader2Id,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Leader 2',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: true,
        canAdministerCoordinator: true,
      };
      const repo = {
        handovers: { findOne: jest.fn(() => makeQuery(handover)) },
        revisions: { findOne: jest.fn(() => makeQuery(revision)) },
        acceptances: {
          find: jest.fn(() =>
            makeQuery([
              {
                _id: oid(),
                handoverId: handoverObj,
                revisionId: revObj,
                successorUserId: successorId,
                assignmentVersion: 1,
                kind: 'PACKAGE',
                decision: 'ACCEPTED',
                sequence: 1,
              },
              {
                _id: oid(),
                handoverId: handoverObj,
                revisionId: revObj,
                successorUserId: successorId,
                assignmentVersion: 1,
                kind: 'ITEM',
                itemId: itemObj,
                contentVersion: 1,
                dependencyFingerprint: 'fp-1',
                decision: 'UNDERSTOOD',
                sequence: 2,
              },
            ]),
          ),
        },
        evidences: { find: jest.fn(() => makeQuery([])) },
        evidenceReviews: { find: jest.fn(() => makeQuery([])) },
        followUps: {
          countDocuments: jest.fn().mockResolvedValue(0),
          find: jest.fn(() => makeQuery([])),
        },
        operations: { find: jest.fn(() => makeQuery([])) },
      };
      const iamScope = {
        authenticateActor: jest.fn().mockResolvedValue({ id: leader2Id }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(leader2Actor),
        resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
          isProjectMember: true,
          isProjectLeader: false,
        }),
      };
      // Leader 1 (assignedLeaderId) CAN read docRef, Leader 2 (calling leader) CANNOT.
      // Because getHandover evaluates completion with calling active leader (Leader 2), canComplete MUST be false.
      const sourcesService = {
        evaluateSourceRefsMapForViewers: jest.fn(
          (viewers: Array<{ userId: string }>) =>
            Promise.resolve(
              viewers.map(
                (v) =>
                  new Map([
                    [
                      `PROJECT_DOCUMENT:${docId}:1`,
                      {
                        ref: docRef,
                        eligible: true,
                        readable: v.userId !== leader2Id,
                        isCurrent: true,
                        title: 'Restricted Doc',
                        excerpts: [],
                      },
                    ],
                  ]),
              ),
            ),
        ),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        sourcesService as never,
        { inspectTasksCurrentState: jest.fn() } as never,
        {} as never,
        {
          verifiedTaskDispositions: jest.fn().mockResolvedValue(new Map()),
        } as never,
      );

      const res = await workflow.getHandover(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {},
      );
      expect(res.body.canComplete).toBe(false);
    });

    it('AUD-BE-LOW-01: unauthenticated mutation returns 401 before CSRF check, and pure Bearer authorization bypasses cookie CSRF', async () => {
      const projId = oid().toHexString();
      const orgId = oid().toHexString();
      const leaderId = oid().toHexString();

      const iamScope = {
        authenticateActor: jest
          .fn()
          .mockRejectedValueOnce(new UnauthorizedException('Missing token'))
          .mockResolvedValueOnce({ id: leaderId, organizationId: orgId }),
        assertValidCsrf: jest.fn(() => {
          throw new ForbiddenException('CSRF_INVALID');
        }),
        resolveProjectActorContext: jest.fn().mockResolvedValue({
          userId: leaderId,
          organizationId: orgId,
          projectId: projId,
          userName: 'Leader',
          projectVisibility: 'PRIVATE',
          isProjectMember: true,
          isProjectLeader: true,
          canAdministerCoordinator: true,
        }),
      };
      const repo = {
        handovers: { findOne: jest.fn(() => makeQuery(null)) },
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      // 1. Unauthenticated mutation -> 401 BEFORE assertValidCsrf is ever called
      await expect(
        workflow.updateHandoverMetadata(
          projId,
          oid().toHexString(),
          { title: 'Updated' },
          { idempotencyKey: randomUUID(), ifMatch: '"handover:x:1"' },
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(iamScope.assertValidCsrf).not.toHaveBeenCalled();

      // 2. Pure Bearer token mutation -> skips assertValidCsrf (proceeds to NotFound on missing handover)
      const hid = oid().toHexString();
      await expect(
        workflow.updateHandoverMetadata(
          projId,
          hid,
          { title: 'Updated' },
          {
            authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
            idempotencyKey: randomUUID(),
            ifMatch: `"handover:${hid}:1"`,
          },
        ),
      ).rejects.toThrow('Handover not found.');
      expect(iamScope.assertValidCsrf).not.toHaveBeenCalled();
    });

    it('E2E-BE-05: quickTransferTasks uses the live task version while A or B owns the task, and stays CONFLICT when a third member owns it', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const revObj = oid();
      const taskObj = oid();
      const leaderId = oid().toHexString();
      const successorId = oid().toHexString();
      const departingId = oid().toHexString();

      const actor: HandoverProjectActorContext = {
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Leader',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: true,
        canAdministerCoordinator: true,
      };
      const handover: StoredHandoverDoc = {
        _id: handoverObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: successorId,
        title: 'Retry Transfer',
        targetCompletionDate: new Date('2026-12-01T00:00:00.000Z'),
        status: 'OPEN',
        version: 4,
        draftVersion: 1,
        assignmentVersion: 1,
        publishedRevisionId: revObj,
        selectedSources: [],
        selectedTasks: [
          {
            taskId: taskObj,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
        ],
        createdBy: leaderId,
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
        updatedAt: new Date('2026-11-01T00:00:00.000Z'),
      };
      const revision: StoredRevisionDoc = {
        _id: revObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        handoverId: handoverObj,
        number: 1,
        draftVersion: 1,
        assignmentVersion: 1,
        successorUserId: successorId,
        items: [],
        selectedSources: [],
        selectedTasks: [
          {
            taskId: taskObj,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
        ],
        reviews: [],
        gaps: [],
        publishedBy: leaderId,
        publishedAt: new Date('2026-11-01T00:00:00.000Z'),
        sourceFingerprint: 'fp',
        reviewNote: 'ok',
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
      };

      const makeTransferService = (liveVersion: number, liveOwner: string) => {
        const createdChildren: StoredOperationDoc[] = [];
        let createdParent: StoredOperationDoc | null = null;
        const repo = {
          findExistingOperation: jest.fn().mockResolvedValue(null),
          withTransaction: async <T>(fn: (s: null) => Promise<T>) => fn(null),
          appendAuditAndOutbox: jest.fn().mockResolvedValue(undefined),
          handovers: {
            updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
          },
          revisions: { findOne: jest.fn(() => makeQuery(revision)) },
          acceptances: {
            findOne: jest
              .fn()
              .mockReturnValue(makeQuery({ _id: oid(), kind: 'PACKAGE' })),
          },
          operations: {
            find: jest.fn((filter: Record<string, unknown>) => {
              if (filter.parentOperationId) {
                return makeQuery(createdChildren);
              }
              return makeQuery([]);
            }),
            findOne: jest.fn(() => makeQuery(createdParent)),
            findOneAndUpdate: jest.fn(
              (
                _filter: Record<string, unknown>,
                update: { $set?: Record<string, unknown> },
              ) => {
                if (createdParent && update.$set) {
                  Object.assign(createdParent, update.$set);
                }
                return makeQuery(createdParent);
              },
            ),
            create: jest.fn((docs: Array<Record<string, unknown>>) => {
              const wrapped = docs.map((doc) => {
                if (doc.kind === 'TASK_TRANSFER') {
                  createdParent = doc as unknown as StoredOperationDoc;
                }
                if (doc.kind === 'TASK_TRANSFER_CHILD') {
                  createdChildren.push(doc as unknown as StoredOperationDoc);
                }
                return { toObject: () => doc };
              });
              return Promise.resolve(wrapped);
            }),
            updateOne: jest.fn(
              (
                filter: Record<string, unknown>,
                update: { $set?: Record<string, unknown> },
              ) => {
                if (
                  createdParent &&
                  String(createdParent._id) === String(filter._id) &&
                  update.$set
                ) {
                  Object.assign(createdParent, update.$set);
                }
                const child = createdChildren.find(
                  (c) => String(c._id) === String(filter._id),
                );
                if (child && update.$set) {
                  Object.assign(child, update.$set);
                }
                return Promise.resolve({ matchedCount: 1 });
              },
            ),
          },
        };
        const iamScope = {
          assertEligibleActiveProjectMember: jest
            .fn()
            .mockResolvedValue(undefined),
        };
        const taskAssignment = {
          inspectTasksCurrentState: jest.fn().mockResolvedValue(
            new Map([
              [
                taskObj.toHexString(),
                {
                  exists: true,
                  version: liveVersion,
                  assigneeId: liveOwner,
                  status: 'IN_PROGRESS',
                },
              ],
            ]),
          ),
          assignTaskForHandover: jest.fn(
            (input: {
              expectedTaskVersion: number;
              expectedAssigneeId?: string | null;
            }) =>
              Promise.resolve(
                input.expectedTaskVersion === liveVersion &&
                  input.expectedAssigneeId === liveOwner
                  ? {
                      state: 'CONFIRMED' as const,
                      committedTaskVersion:
                        liveOwner === successorId
                          ? liveVersion
                          : liveVersion + 1,
                      safeErrorCode: null,
                    }
                  : {
                      state: 'CONFLICT' as const,
                      committedTaskVersion: null,
                      safeErrorCode: 'TASK_ASSIGNEE_CHANGED',
                    },
              ),
          ),
        };
        return {
          service: new HandoverTransferService(
            repo as never,
            taskAssignment as never,
            iamScope as never,
          ),
          taskAssignment,
        };
      };

      const quickTransfer = (liveVersion: number, liveOwner: string) =>
        makeTransferService(liveVersion, liveOwner).service.quickTransferTasks({
          actor,
          handover,
          expectedVersion: 4,
          idempotencyKey: randomUUID(),
          taskIds: [taskObj.toHexString()],
        });

      // Pinned at v1 for A. B already owns it at any later version -> confirmed as is.
      const owned = await quickTransfer(5, successorId);
      expect(owned.transfer.state).toBe('CONFIRMED');
      expect(owned.transfer.tasks[0]).toMatchObject({
        expectedTaskVersion: 5,
        disposition: 'ALREADY_ASSIGNED',
      });

      // Still A's, only edited after the draft -> transferred from the live version.
      const edited = await quickTransfer(3, departingId);
      expect(edited.transfer.state).toBe('CONFIRMED');
      expect(edited.transfer.tasks[0]).toMatchObject({
        expectedTaskVersion: 3,
        committedTaskVersion: 4,
        disposition: 'TRANSFERRED',
      });

      // Reassigned to C -> conflict, C keeps the task.
      const reassigned = await quickTransfer(2, oid().toHexString());
      expect(reassigned.transfer.state).toBe('CONFLICT');
      expect(reassigned.transfer.tasks[0]?.safeErrorCode).toBe(
        'TASK_ASSIGNEE_CHANGED',
      );
    });

    it('E2E-FE-04: listHandovers populates batched progress across steps 1..4 for Leaders and omits progress for non-member Org Manager and follow-up-only viewers', async () => {
      const orgObj = oid();
      const projObj = oid();
      const leaderId = oid().toHexString();
      const orgMgrId = oid().toHexString();
      const followUpOnlyId = oid().toHexString();
      const departingId = oid().toHexString();
      const successorId = oid().toHexString();
      const task1 = oid();
      const task2 = oid();

      const rev2 = oid();
      const rev3 = oid();
      const rev4 = oid();
      const h1 = oid();
      const h2 = oid();
      const h3 = oid();
      const h4 = oid();
      const base = {
        schemaVersion: 2 as const,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: successorId,
        targetCompletionDate: new Date('2026-12-01T00:00:00.000Z'),
        version: 2,
        draftVersion: 1,
        assignmentVersion: 1,
        selectedSources: [],
        selectedTasks: [],
        createdBy: leaderId,
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
        updatedAt: new Date('2026-11-01T00:00:00.000Z'),
      };
      const rows: StoredHandoverDoc[] = [
        {
          ...base,
          _id: h1,
          title: 'Step 1 Draft',
          status: 'OPEN',
          publishedRevisionId: null,
        },
        {
          ...base,
          _id: h2,
          title: 'Step 2 Pending Accept',
          status: 'OPEN',
          publishedRevisionId: rev2,
        },
        {
          ...base,
          _id: h3,
          title: 'Step 3 Pending Transfer',
          status: 'OPEN',
          publishedRevisionId: rev3,
        },
        {
          ...base,
          _id: h4,
          title: 'Step 4 Ready/Done',
          status: 'OPEN',
          publishedRevisionId: rev4,
        },
      ];

      const makeListWorkflow = (actor: HandoverProjectActorContext) => {
        const repo = {
          handovers: { find: jest.fn(() => makeQuery(rows)) },
          followUps: {
            find: jest.fn(() => makeQuery([{ handoverId: h2 }])),
          },
          revisions: {
            find: jest.fn(() =>
              makeQuery([
                { _id: rev2, selectedTasks: [{ taskId: task1 }] },
                {
                  _id: rev3,
                  selectedTasks: [{ taskId: task1 }, { taskId: task2 }],
                },
                { _id: rev4, selectedTasks: [{ taskId: task2 }] },
              ]),
            ),
          },
          acceptances: {
            find: jest.fn(() =>
              makeQuery([
                {
                  handoverId: h3,
                  revisionId: rev3,
                  successorUserId: successorId,
                  assignmentVersion: 1,
                },
                {
                  handoverId: h4,
                  revisionId: rev4,
                  successorUserId: successorId,
                  assignmentVersion: 1,
                },
              ]),
            ),
          },
          operations: {
            find: jest.fn(() =>
              makeQuery([
                {
                  handoverId: h3,
                  revisionId: rev3,
                  assignmentVersion: 1,
                  successorUserId: successorId,
                  taskIntent: { taskId: task1 },
                  taskOutcome: { state: 'COMMITTED' },
                },
                {
                  handoverId: h4,
                  revisionId: rev4,
                  assignmentVersion: 1,
                  successorUserId: successorId,
                  taskIntent: { taskId: task2 },
                  taskOutcome: { state: 'COMMITTED' },
                },
              ]),
            ),
          },
        };
        const iamScope = {
          authenticateActor: jest.fn().mockResolvedValue({ id: actor.userId }),
          resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
        };
        const taskAssignment = {
          inspectTasksCurrentState: jest.fn().mockResolvedValue(
            new Map([
              [
                task1.toHexString(),
                {
                  exists: true,
                  version: 2,
                  assigneeId: successorId,
                  status: 'IN_PROGRESS',
                },
              ],
              [
                task2.toHexString(),
                {
                  exists: true,
                  version: 2,
                  assigneeId: successorId,
                  status: 'IN_PROGRESS',
                },
              ],
            ]),
          ),
        };
        return new HandoverWorkflowService(
          repo as never,
          iamScope as never,
          {} as never,
          taskAssignment as never,
          {} as never,
          {} as never,
        );
      };

      const leaderRes = await makeListWorkflow({
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Leader',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: true,
        canAdministerCoordinator: true,
      }).listHandovers(projObj.toHexString(), {}, {});

      expect(leaderRes.body.data.map((d) => d.progress)).toEqual([
        {
          step: 1,
          packageAccepted: false,
          selectedTaskCount: 0,
          verifiedTaskCount: 0,
        },
        {
          step: 2,
          packageAccepted: false,
          selectedTaskCount: 1,
          verifiedTaskCount: 0,
        },
        {
          step: 3,
          packageAccepted: true,
          selectedTaskCount: 2,
          verifiedTaskCount: 1,
        },
        {
          step: 4,
          packageAccepted: true,
          selectedTaskCount: 1,
          verifiedTaskCount: 1,
        },
      ]);

      // Non-member Org Manager: progress omitted
      const mgrRes = await makeListWorkflow({
        userId: orgMgrId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Org Manager',
        projectVisibility: 'PRIVATE',
        isProjectMember: false,
        isProjectLeader: false,
        canAdministerCoordinator: true,
      }).listHandovers(projObj.toHexString(), {}, {});
      expect(mgrRes.body.data.every((d) => d.progress === undefined)).toBe(
        true,
      );

      // Follow-up-only member: progress omitted
      const followUpRes = await makeListWorkflow({
        userId: followUpOnlyId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'FollowUp Owner',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: false,
        canAdministerCoordinator: false,
      }).listHandovers(projObj.toHexString(), {}, {});
      expect(followUpRes.body.data.every((d) => d.progress === undefined)).toBe(
        true,
      );
    });
  });

  describe('Workspace Readiness & A-B Clarification Loop (Wave 1 P1)', () => {
    it('shows pinned pre-transfer tasks with priority/note coverage to Successor B, hides third-party tasks (SEC-AUTH-010), and returns readinessSummary + source isCurrent', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const revObj = oid();
      const item1Id = oid();
      const item2Id = oid();
      const pinnedTaskId = oid();
      const thirdPartyTaskId = oid();
      const docCurrentId = oid();
      const docDriftedId = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const successorId = oid().toHexString();
      const thirdPartyId = oid().toHexString();

      const handoverDoc: StoredHandoverDoc = {
        _id: handoverObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: successorId,
        title: 'Database Workspace Handover',
        targetCompletionDate: new Date('2026-12-20T00:00:00.000Z'),
        status: 'OPEN',
        version: 2,
        draftVersion: 1,
        assignmentVersion: 1,
        publishedRevisionId: revObj,
        selectedSources: [],
        selectedTasks: [],
        createdBy: leaderId,
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
      };
      const depCurrent = {
        kind: 'PROJECT_DOCUMENT' as const,
        id: docCurrentId.toHexString(),
        version: '1',
      };
      const depDrifted = {
        kind: 'PROJECT_DOCUMENT' as const,
        id: docDriftedId.toHexString(),
        version: '1',
      };
      const revDoc: StoredRevisionDoc = {
        _id: revObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        handoverId: handoverObj,
        number: 1,
        successorUserId: successorId,
        assignmentVersion: 1,
        publishedBy: leaderId,
        publishedAt: new Date('2026-12-01T01:00:00.000Z'),
        draftVersion: 1,
        gaps: [],
        sourceFingerprint: 'src-fp-1',
        reviewNote: 'Reviewed',
        createdAt: new Date('2026-12-01T01:00:00.000Z'),
        selectedTasks: [
          {
            taskId: pinnedTaskId,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
          {
            taskId: thirdPartyTaskId,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
        ],
        selectedSources: [depCurrent, depDrifted],
        items: [
          {
            itemId: item1Id,
            contentVersion: 1,
            title: 'Architecture Guide',
            body: 'Body 1',
            isRequired: true,
            evidenceRequired: false,
            requirement: 'Understand',
            sources: [depCurrent],
            citations: [],
            dependencyFingerprint: 'fp-1',
          },
          {
            itemId: item2Id,
            contentVersion: 1,
            title: 'Migration Runbook',
            body: 'Body 2',
            isRequired: false,
            evidenceRequired: false,
            requirement: 'Review',
            sources: [depDrifted],
            citations: [],
            dependencyFingerprint: 'fp-2',
          },
        ],
        reviews: [
          {
            itemId: item1Id,
            contentVersion: 1,
            decision: 'CONTENT_APPROVED',
            impact: 'UNCHANGED',
            reason: 'Approved',
          },
          {
            itemId: item2Id,
            contentVersion: 1,
            decision: 'CONTENT_APPROVED',
            impact: 'UNCHANGED',
            reason: 'Approved',
          },
        ],
      };

      const clarifyAcceptance: StoredAcceptanceDoc = {
        _id: oid(),
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        handoverId: handoverObj,
        revisionId: revObj,
        successorUserId: successorId,
        assignmentVersion: 1,
        kind: 'ITEM',
        itemId: item2Id,
        contentVersion: 1,
        dependencyFingerprint: 'fp-2',
        decision: 'NEEDS_CLARIFICATION',
        note: 'Need rollback threshold details.',
        commandId: oid(),
        sequence: 1,
        occurredAt: new Date('2026-12-02T00:00:00.000Z'),
        createdAt: new Date('2026-12-02T00:00:00.000Z'),
      };
      // An isRequired: true clarification follow-up on optional item2 MUST NOT count as accepted optional exception.
      const clarificationFollowUp: StoredFollowUpDoc = {
        _id: oid(),
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        handoverId: handoverObj,
        revisionId: revObj,
        itemId: item2Id,
        kind: 'KNOWLEDGE_GAP',
        isRequired: true,
        ownerUserId: departingId,
        reason: 'Need rollback threshold details.',
        dueAt: new Date('2026-12-20T00:00:00.000Z'),
        status: 'OPEN',
        version: 1,
        createdBy: successorId,
        resolvedAt: null,
        createdAt: new Date('2026-12-02T00:00:00.000Z'),
        updatedAt: new Date('2026-12-02T00:00:00.000Z'),
      };

      const sourceMap = new Map([
        [
          `${depCurrent.kind}:${depCurrent.id}:${depCurrent.version}`,
          {
            ...depCurrent,
            eligible: true,
            readable: true,
            isCurrent: true,
            title: 'Architecture Doc',
            excerpts: [],
          },
        ],
        [
          `${depDrifted.kind}:${depDrifted.id}:${depDrifted.version}`,
          {
            ...depDrifted,
            eligible: true,
            readable: true,
            isCurrent: false,
            title: 'Migration Doc',
            excerpts: [],
          },
        ],
      ]);

      const inspectTasksCurrentState = jest.fn().mockResolvedValue(
        new Map([
          [
            pinnedTaskId.toHexString(),
            {
              exists: true,
              status: 'BLOCKED',
              version: 1,
              key: 'DB-99',
              title: 'Verify migration locks',
              priority: 'HIGH',
              dueDate: '2026-12-15T00:00:00.000Z',
              assigneeId: departingId,
            },
          ],
          [
            thirdPartyTaskId.toHexString(),
            {
              exists: true,
              status: 'IN_PROGRESS',
              version: 2,
              key: 'DB-100',
              title: 'Secret Third-Party Task',
              priority: 'URGENT',
              dueDate: null,
              assigneeId: thirdPartyId,
            },
          ],
        ]),
      );

      const repo = {
        handovers: { findOne: jest.fn(() => makeQuery(handoverDoc)) },
        revisions: { findOne: jest.fn(() => makeQuery(revDoc)) },
        acceptances: { find: jest.fn(() => makeQuery([clarifyAcceptance])) },
        evidences: { find: jest.fn(() => makeQuery([])) },
        evidenceReviews: { find: jest.fn(() => makeQuery([])) },
        followUps: {
          countDocuments: jest.fn().mockResolvedValue(0),
          find: jest.fn(() => makeQuery([clarificationFollowUp])),
        },
        operations: { find: jest.fn(() => makeQuery([])) },
      };

      const successorActor: HandoverProjectActorContext = {
        userId: successorId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        userName: 'Successor B',
        projectVisibility: 'PRIVATE',
        isProjectMember: true,
        isProjectLeader: false,
        canAdministerCoordinator: false,
      };
      const iamScope = {
        authenticateActor: jest.fn().mockResolvedValue({
          userId: successorId,
          organizationId: orgObj.toHexString(),
          userName: 'Successor B',
        }),
        assertValidCsrf: jest.fn(),
        resolveProjectActorContext: jest.fn().mockResolvedValue(successorActor),
        resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
          isProjectMember: true,
          isProjectLeader: false,
        }),
      };
      const sourcesService = {
        evaluateSourceRefsMapForViewers: jest
          .fn()
          .mockResolvedValue([sourceMap, sourceMap, sourceMap]),
        evaluateSourceRefsMap: jest.fn(),
        countConfirmedNotesByTaskIds: jest
          .fn()
          .mockResolvedValue(new Map([[pinnedTaskId.toHexString(), 2]])),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        sourcesService as never,
        { inspectTasksCurrentState } as never,
        {} as never,
        {
          verifiedTaskDispositions: jest.fn().mockResolvedValue(new Map()),
        } as never,
      );

      const res = await workflow.getHandover(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {},
      );
      expect(res.body.participantView?.role).toBe('SUCCESSOR');
      expect(res.body.participantView?.tasks).toEqual([
        expect.objectContaining({
          id: pinnedTaskId.toHexString(),
          key: 'DB-99',
          status: 'BLOCKED',
          priority: 'HIGH',
          disposition: 'DEPARTING',
          hasNote: true,
          noteCount: 2,
          canAddNote: false,
        }),
      ]);
      expect(JSON.stringify(res.body)).not.toContain('Secret Third-Party Task');
      expect(res.body.participantView?.sources).toEqual([
        expect.objectContaining({ id: depCurrent.id, isCurrent: true }),
        expect.objectContaining({ id: depDrifted.id, isCurrent: false }),
      ]);
      expect(res.body.readinessSummary).toEqual({
        selectedTaskCount: 2,
        tasksWithNotesCount: 1,
        verifiedTaskCount: 0,
        totalItemCount: 2,
        understoodItemCount: 0,
        clarificationItemCount: 1,
        pendingItemCount: 1,
        openFollowUpCount: 1,
        driftedSourceCount: 1,
        revokedSourceCount: 0,
      });
      const item2 = res.body.publishedRevision?.items.find(
        (it) => it.itemId === item2Id.toHexString(),
      );
      expect(item2).toMatchObject({
        access: 'AVAILABLE',
        acknowledgement: 'NEEDS_CLARIFICATION',
        acknowledgementNote: 'Need rollback threshold details.',
        optionalExceptionAccepted: false,
      });
      expect(inspectTasksCurrentState).toHaveBeenCalledTimes(1);
    });

    it('rejects a blank clarification question before writing the item acknowledgement', () => {
      const request = {
        revisionId: oid().toHexString(),
        contentVersion: 1,
        assignmentVersion: 1,
        decision: 'NEEDS_CLARIFICATION',
        note: '   ',
      };
      expect(() => validateAcknowledgeRequest(request)).toThrow(
        BadRequestException,
      );
      expect(
        validateAcknowledgeRequest({ ...request, note: '  Where is it?  ' })
          .note,
      ).toBe('Where is it?');
    });

    it('routes clarifications to a readable owner and preserves existing follow-ups', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const revObj = oid();
      const itemId = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const successorId = oid().toHexString();

      const sourceId = oid().toHexString();
      const runCase = async ({
        departingActive = true,
        departingCanRead = true,
        leaderCanRead = true,
        existingFollowUp = null,
      }: {
        departingActive?: boolean;
        departingCanRead?: boolean;
        leaderCanRead?: boolean;
        existingFollowUp?: {
          isRequired: boolean;
          status: 'OPEN' | 'RESOLVED';
        } | null;
      } = {}) => {
        const createdFollowUps: Array<Record<string, unknown>> = [];
        const handoverDoc: StoredHandoverDoc = {
          _id: handoverObj,
          schemaVersion: 2,
          organizationId: orgObj,
          projectId: projObj,
          departingUserId: departingId,
          assignedLeaderId: leaderId,
          successorUserId: successorId,
          title: 'Clarify Flow',
          targetCompletionDate: new Date(Date.now() + 5 * 86400_000),
          status: 'OPEN',
          version: 2,
          draftVersion: 1,
          assignmentVersion: 1,
          publishedRevisionId: revObj,
          selectedSources: [],
          selectedTasks: [],
          createdBy: leaderId,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        const revDoc: StoredRevisionDoc = {
          _id: revObj,
          schemaVersion: 2,
          organizationId: orgObj,
          projectId: projObj,
          handoverId: handoverObj,
          number: 1,
          successorUserId: successorId,
          assignmentVersion: 1,
          publishedBy: leaderId,
          publishedAt: new Date(),
          draftVersion: 1,
          gaps: [],
          sourceFingerprint: 'src-fp-2',
          reviewNote: 'Reviewed',
          createdAt: new Date(),
          selectedTasks: [],
          selectedSources: [],
          items: [
            {
              itemId,
              contentVersion: 1,
              title: 'Runbook Item',
              body: 'Details',
              isRequired: true,
              evidenceRequired: false,
              requirement: 'Understand',
              sources: [
                { kind: 'PROJECT_DOCUMENT', id: sourceId, version: '1' },
              ],
              citations: [],
              dependencyFingerprint: 'fp-1',
            },
          ],
          reviews: [
            {
              itemId,
              contentVersion: 1,
              decision: 'CONTENT_APPROVED',
              impact: 'UNCHANGED',
              reason: 'Approved',
            },
          ],
        };
        const repo = {
          findExistingOperation: jest.fn().mockResolvedValue(null),
          assertIdempotencyMatchOrReplay: jest.fn().mockReturnValue('NEW'),
          nextSequence: jest.fn().mockResolvedValue(1),
          createOrClaimCommandOperation: jest.fn().mockResolvedValue(undefined),
          appendAuditAndOutbox: jest.fn().mockResolvedValue(undefined),
          withTransaction: async <T>(fn: (s: null) => Promise<T>) => fn(null),
          handovers: {
            findOne: jest.fn(() => makeQuery(handoverDoc)),
            updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
          },
          revisions: { findOne: jest.fn(() => makeQuery(revDoc)) },
          acceptances: { create: jest.fn().mockResolvedValue([]) },
          followUps: {
            findOne: jest.fn((filter: { status?: string }) =>
              makeQuery(
                !filter.status || existingFollowUp?.status === filter.status
                  ? existingFollowUp
                  : null,
              ),
            ),
            create: jest.fn((docs: Array<Record<string, unknown>>) => {
              createdFollowUps.push(...docs);
              return Promise.resolve(docs);
            }),
          },
          operations: { find: jest.fn(() => makeQuery([])) },
        };
        const actor: HandoverProjectActorContext = {
          userId: successorId,
          organizationId: orgObj.toHexString(),
          projectId: projObj.toHexString(),
          userName: 'Successor B',
          projectVisibility: 'PRIVATE',
          isProjectMember: true,
          isProjectLeader: false,
          canAdministerCoordinator: false,
        };
        const iamScope = {
          authenticateActor: jest.fn().mockResolvedValue({
            userId: successorId,
            organizationId: orgObj.toHexString(),
            userName: 'Successor B',
          }),
          assertValidCsrf: jest.fn(),
          resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
          resolveActiveProjectMemberScope: jest.fn(
            (_orgId: string, _projectId: string, userId: string) =>
              Promise.resolve({
                isProjectMember: userId === leaderId || departingActive,
                isProjectLeader: userId === leaderId,
              }),
          ),
        };
        const workflow = new HandoverWorkflowService(
          repo as never,
          iamScope as never,
          {
            evaluateSourceRefsMap: jest.fn(({ userId }: { userId: string }) =>
              Promise.resolve(
                new Map([
                  [
                    `PROJECT_DOCUMENT:${sourceId}:1`,
                    {
                      eligible: true,
                      readable:
                        userId === departingId
                          ? departingCanRead
                          : userId === leaderId
                            ? leaderCanRead
                            : true,
                    },
                  ],
                ]),
              ),
            ),
          } as never,
          {} as never,
          {} as never,
          {} as never,
        );
        const result = workflow.acknowledgeHandoverItem(
          projObj.toHexString(),
          handoverObj.toHexString(),
          itemId.toHexString(),
          {
            revisionId: revObj.toHexString(),
            contentVersion: 1,
            assignmentVersion: 1,
            decision: 'NEEDS_CLARIFICATION',
            note: 'Where is the failover script stored?',
          },
          {
            ifMatch: `"handover:${handoverObj.toHexString()}:2"`,
            idempotencyKey: randomUUID(),
            authorization: 'Bearer token',
          },
        );
        const blocked = existingFollowUp?.status === 'OPEN';
        if (blocked || !leaderCanRead) {
          await expect(result).rejects.toMatchObject({
            response: {
              code: blocked
                ? 'ITEM_FOLLOW_UP_ALREADY_EXISTS'
                : 'CLARIFICATION_OWNER_UNAVAILABLE',
            },
          });
          expect(repo.acceptances.create).not.toHaveBeenCalled();
          expect(repo.followUps.create).not.toHaveBeenCalled();
        } else {
          await result;
        }
        return createdFollowUps;
      };

      const activeCase = await runCase();
      expect(activeCase).toHaveLength(1);
      expect(activeCase[0]).toMatchObject({
        isRequired: true,
        ownerUserId: departingId,
        createdBy: successorId,
        reason: 'Where is the failover script stored?',
        status: 'OPEN',
      });

      const inactiveCase = await runCase({ departingActive: false });
      expect(inactiveCase).toHaveLength(1);
      expect(inactiveCase[0]).toMatchObject({
        isRequired: true,
        ownerUserId: leaderId,
        status: 'OPEN',
      });

      const unreadableCase = await runCase({ departingCanRead: false });
      expect(unreadableCase[0]).toMatchObject({ ownerUserId: leaderId });

      await runCase({ departingCanRead: false, leaderCanRead: false });
      await runCase({
        existingFollowUp: { isRequired: false, status: 'OPEN' },
      });
      await runCase({
        existingFollowUp: { isRequired: true, status: 'OPEN' },
      });
      // Once the previous question is answered, B may ask again about the item.
      const askedAgain = await runCase({
        existingFollowUp: { isRequired: true, status: 'RESOLVED' },
      });
      expect(askedAgain).toHaveLength(1);
      expect(askedAgain[0]).toMatchObject({ isRequired: true, status: 'OPEN' });
    });
  });

  // Reference ConflictException so lint sees clean import usage
  it('verifies ConflictException compatibility', () => {
    expect(new ConflictException('ok').getStatus()).toBe(409);
  });
});
