import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import type { HandoverProjectActorContext } from '../../iam/application/projects/handover-iam-scope.service';
import type {
  KnowledgeAvailabilityDto,
  KnowledgeIndexState,
} from '../../capture/application/knowledge-availability.projector';
import type { EvaluatedHandoverSource } from '../../capture/application/handover-capture-source.service';
import { HandoverWorkflowService } from './handover-workflow.service';
import type {
  StoredAcceptanceDoc,
  StoredFollowUpDoc,
  StoredHandoverDoc,
  StoredOperationDoc,
  StoredRevisionDoc,
} from './handover.types';

const oid = () => new Types.ObjectId();

interface MockQuery<T> {
  select: jest.Mock<MockQuery<T>, unknown[]>;
  sort: jest.Mock<MockQuery<T>, unknown[]>;
  limit: jest.Mock<MockQuery<T>, unknown[]>;
  lean: jest.Mock<MockQuery<T>, unknown[]>;
  session: jest.Mock<MockQuery<T>, unknown[]>;
  exec: jest.Mock<Promise<T>, []>;
}

function makeQuery<T>(value: T): MockQuery<T> {
  const q = {} as MockQuery<T>;
  q.select = jest.fn(() => q);
  q.sort = jest.fn(() => q);
  q.limit = jest.fn(() => q);
  q.lean = jest.fn(() => q);
  q.session = jest.fn(() => q);
  q.exec = jest.fn(() => Promise.resolve(value));
  return q;
}

function makeActor(
  overrides: Partial<HandoverProjectActorContext> = {},
): HandoverProjectActorContext {
  return {
    userId: oid().toHexString(),
    organizationId: oid().toHexString(),
    projectId: oid().toHexString(),
    userName: 'Test User',
    projectVisibility: 'PRIVATE',
    isProjectMember: true,
    isProjectLeader: true,
    canAdministerCoordinator: false,
    ...overrides,
  };
}

function makeHandoverDoc(
  overrides: Partial<StoredHandoverDoc> = {},
): StoredHandoverDoc {
  return {
    _id: oid(),
    schemaVersion: 2,
    organizationId: oid(),
    projectId: oid(),
    departingUserId: oid().toHexString(),
    assignedLeaderId: oid().toHexString(),
    successorUserId: oid().toHexString(),
    title: 'Wave 2 Handover',
    targetCompletionDate: new Date('2027-01-31T00:00:00.000Z'),
    status: 'OPEN',
    version: 1,
    draftVersion: 0,
    assignmentVersion: 1,
    publishedRevisionId: null,
    selectedSources: [],
    selectedTasks: [],
    createdBy: oid().toHexString(),
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeKnowledgeAvailability(
  indexState: KnowledgeIndexState,
  overrides: Partial<KnowledgeAvailabilityDto> = {},
): KnowledgeAvailabilityDto {
  return {
    reviewVerdict: 'APPROVED',
    indexState,
    currentVersion: 1,
    approvedVersion: 1,
    activeIndexedVersion: indexState === 'INDEXED' ? 1 : null,
    pendingVersion: indexState === 'QUEUED' ? 1 : null,
    progress: indexState === 'INDEXED' ? 100 : 0,
    lastAttemptAt: null,
    attemptCount: 0,
    nextAttemptAt: null,
    outboxStatus: null,
    sanitizedErrorCode: null,
    canRetry: false,
    canRevoke: false,
    ...overrides,
  };
}

function makeEvaluatedSource(
  overrides: Partial<EvaluatedHandoverSource> = {},
): EvaluatedHandoverSource {
  return {
    kind: 'PROJECT_DOCUMENT',
    id: oid().toHexString(),
    version: 1,
    exists: true,
    eligible: true,
    readable: true,
    isCurrent: true,
    currentVersion: 1,
    title: 'Architecture Runbook',
    excerpts: [
      {
        locatorKind: 'SECTION',
        locatorValue: 'doc-body-1',
        heading: 'Overview',
        content: 'Detailed operational runbook content for handover.',
      },
    ],
    ...overrides,
  };
}

describe('Wave 2 Handover Backend — G01 Preflight, G02 Post-Acceptance Workspace, G04 Projection & G07 Filters', () => {
  describe('G01 — Handover Readiness Preflight & Auto-Bundle Enforcement', () => {
    it('supports clean fast publish when all tasks have notes, successor is assigned, and sources are recipient-readable & indexed', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const successorId = oid().toHexString();
      const taskId = oid().toHexString();
      const docId = oid().toHexString();

      const actor = makeActor({
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: true,
      });
      const handover = makeHandoverDoc({
        _id: handoverObj,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: successorId,
        version: 1,
      });

      const docRef = {
        kind: 'PROJECT_DOCUMENT' as const,
        id: docId,
        version: '1',
      };
      const indexedDoc = makeEvaluatedSource({
        kind: 'PROJECT_DOCUMENT',
        id: docId,
        version: 1,
        title: 'Production Runbook',
        knowledgeIndexState: 'INDEXED',
        knowledgeAvailability: makeKnowledgeAvailability('INDEXED'),
      });

      let createdRevision: Record<string, unknown> | undefined;
      const repo = {
        findExistingOperation: jest.fn().mockResolvedValue(null),
        assertIdempotencyMatchOrReplay: jest.fn().mockReturnValue('NEW'),
        assertRevisionSnapshotWithinLimit: jest.fn(),
        createOrClaimCommandOperation: jest.fn().mockResolvedValue(undefined),
        appendAuditAndOutbox: jest.fn().mockResolvedValue(undefined),
        withTransaction: async <T>(fn: (s: null) => Promise<T>) => fn(null),
        handovers: {
          findOne: jest.fn(() => makeQuery(handover)),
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
        assertHistoricalDepartingMember: jest.fn().mockResolvedValue(undefined),
        listDepartingMemberProjects: jest.fn().mockResolvedValue([]),
        resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
          isProjectMember: true,
          isProjectLeader: false,
        }),
      };

      const taskAssignment = {
        listDepartingMemberTasksForHandover: jest.fn().mockResolvedValue([
          {
            id: taskId,
            key: 'OPS-10',
            title: 'Deploy failover alert',
            status: 'IN_PROGRESS',
            priority: 'HIGH',
            type: 'TASK',
            version: 2,
            assigneeId: departingId,
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ]),
        inspectTasksCurrentState: jest.fn().mockResolvedValue(
          new Map([
            [
              taskId,
              {
                exists: true,
                version: 2,
                assigneeId: departingId,
                status: 'IN_PROGRESS',
                key: 'OPS-10',
                title: 'Deploy failover alert',
                priority: 'HIGH',
              },
            ],
          ]),
        ),
        countDepartingMemberActiveTasksByProjects: jest
          .fn()
          .mockResolvedValue(new Map()),
      };

      const sourcesService = {
        countConfirmedNotesByTaskIds: jest
          .fn()
          .mockResolvedValue(new Map([[taskId, 2]])),
        discoverDepartingMemberFullScope: jest.fn().mockResolvedValue({
          sources: [
            {
              kind: 'PROJECT_DOCUMENT' as const,
              id: docId,
              version: '1',
              title: 'Production Runbook',
              summary: 'Detailed operational runbook',
              locator: { kind: 'SECTION' as const, value: 'doc-body-1' },
              isDepartingAuthor: true,
            },
          ],
          evaluatedMap: new Map([[`PROJECT_DOCUMENT:${docId}:1`, indexedDoc]]),
        }),
        evaluateSourceRefsMapForViewers: jest.fn((viewers: unknown[]) =>
          Promise.resolve(
            viewers.map(
              () => new Map([[`PROJECT_DOCUMENT:${docId}:1`, indexedDoc]]),
            ),
          ),
        ),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        sourcesService as never,
        taskAssignment as never,
        {} as never,
        {
          verifiedTaskDispositions: jest.fn().mockResolvedValue(new Map()),
        } as never,
      );

      // 1. Preview enriches task notes, source readability/knowledgeIndexState, and preflight
      const preview = await workflow.previewDepartingMember(
        projObj.toHexString(),
        { departingUserId: departingId, successorUserId: successorId },
        {},
      );
      expect(preview.body.tasks[0]).toMatchObject({
        id: taskId,
        hasConfirmedNote: true,
        confirmedNoteCount: 2,
      });
      expect(preview.body.sources[0]).toMatchObject({
        id: docId,
        recipientReadable: true,
        knowledgeIndexState: 'INDEXED',
      });
      expect(preview.body.preflight).toMatchObject({
        readyToPublish: true,
        requiresFullDraftHint: false,
        hardBlockers: [],
        warnings: [],
        excludedSources: [],
        missingNoteTasks: [],
        counts: {
          selectedTaskCount: 1,
          criticalOrHighMissingNotesCount: 0,
          tasksWithNotesCount: 1,
          tasksMissingNotesCount: 0,
          selectedSourceCount: 1,
          recipientReadableSourceCount: 1,
          excludedSourceCount: 0,
        },
      });

      // 2. Read-only POST .../auto-bundle/preflight produces the exact same deterministic preflightHash
      const livePreflight = await workflow.preflightAutoBundle(
        projObj.toHexString(),
        handoverObj.toHexString(),
        { taskIds: [taskId], selectedSources: [docRef] },
        {},
      );
      expect(livePreflight.body.preflightHash).toBe(
        preview.body.preflight?.preflightHash,
      );
      expect(livePreflight.body.readyToPublish).toBe(true);

      // 3. Clean fast publish succeeds WITHOUT needing acknowledgeWarnings
      await workflow.autoBundleAndPublish(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {
          taskIds: [taskId],
          selectedSources: [docRef],
          expectedPreflightHash: livePreflight.body.preflightHash,
        },
        {
          idempotencyKey: randomUUID(),
          ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
        },
      );
      expect(createdRevision).toBeDefined();
      expect(createdRevision?.gaps).toEqual([]);
    });

    it('detects critical/high tasks missing notes, excluded recipient sources, non-indexed official sources, enforces 409 PREFLIGHT_WARNINGS_UNACKNOWLEDGED & 409 PREFLIGHT_STALE, and persists optional declaredGaps', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const successorId = oid().toHexString();
      const gapOwnerId = oid().toHexString();
      const criticalTaskId = oid().toHexString();
      const docId = oid().toHexString();
      const reportId = oid().toHexString();

      const actor = makeActor({
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: true,
      });
      const handover = makeHandoverDoc({
        _id: handoverObj,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: successorId,
      });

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
      const queuedDoc = makeEvaluatedSource({
        kind: 'PROJECT_DOCUMENT',
        id: docId,
        version: 1,
        title: 'API Spec',
        knowledgeIndexState: 'QUEUED',
      });
      const reportLeader = makeEvaluatedSource({
        kind: 'WORK_REPORT',
        id: reportId,
        version: 1,
        title: 'Leader Confidential Report',
      });
      const reportSuccessor = makeEvaluatedSource({
        kind: 'WORK_REPORT',
        id: reportId,
        version: 1,
        eligible: true,
        readable: false,
        title: '',
        excerpts: [],
      });

      let createdRevision: Record<string, unknown> | undefined;
      const repo = {
        findExistingOperation: jest.fn().mockResolvedValue(null),
        assertIdempotencyMatchOrReplay: jest.fn().mockReturnValue('NEW'),
        assertRevisionSnapshotWithinLimit: jest.fn(),
        createOrClaimCommandOperation: jest.fn().mockResolvedValue(undefined),
        appendAuditAndOutbox: jest.fn().mockResolvedValue(undefined),
        withTransaction: async <T>(fn: (s: null) => Promise<T>) => fn(null),
        handovers: {
          findOne: jest.fn(() => makeQuery(handover)),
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
        assertEligibleActiveProjectMember: jest
          .fn()
          .mockResolvedValue(undefined),
        resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
          isProjectMember: true,
          isProjectLeader: false,
        }),
      };

      const taskAssignment = {
        inspectTasksCurrentState: jest.fn().mockResolvedValue(
          new Map([
            [
              criticalTaskId,
              {
                exists: true,
                version: 1,
                assigneeId: departingId,
                status: 'IN_PROGRESS',
                key: 'INC-1',
                title: 'Fix payment webhook retry',
                priority: 'CRITICAL',
              },
            ],
          ]),
        ),
      };

      const sourcesService = {
        countConfirmedNotesByTaskIds: jest.fn().mockResolvedValue(new Map()),
        evaluateSourceRefsMapForViewers: jest.fn(
          (viewers: Array<{ isProjectLeader: boolean }>) =>
            Promise.resolve(
              viewers.map(
                (v) =>
                  new Map([
                    [`PROJECT_DOCUMENT:${docId}:1`, queuedDoc],
                    [
                      `WORK_REPORT:${reportId}:1`,
                      v.isProjectLeader ? reportLeader : reportSuccessor,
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
        taskAssignment as never,
        {} as never,
        {
          verifiedTaskDispositions: jest.fn().mockResolvedValue(new Map()),
        } as never,
      );

      // 1. Live preflight surfaces all warnings + excluded source reason + missingNoteTasks
      const pre = await workflow.preflightAutoBundle(
        projObj.toHexString(),
        handoverObj.toHexString(),
        { taskIds: [criticalTaskId], selectedSources: [docRef, reportRef] },
        {},
      );
      expect(pre.body.readyToPublish).toBe(false);
      expect(pre.body.requiresFullDraftHint).toBe(true);
      expect(pre.body.hardBlockers).toEqual([]);
      expect(pre.body.warnings.map((w) => w.code)).toEqual(
        expect.arrayContaining([
          'CRITICAL_TASKS_MISSING_NOTES',
          'SOURCES_EXCLUDED_FOR_RECIPIENT',
          'SOURCES_NOT_INDEXED_IN_AI',
        ]),
      );
      expect(pre.body.excludedSources).toEqual([
        expect.objectContaining({
          kind: 'WORK_REPORT',
          id: reportId,
          reason: 'RECIPIENT_ACL_DENIED',
          title: 'Leader Confidential Report',
        }),
      ]);
      expect(pre.body.missingNoteTasks).toEqual([
        expect.objectContaining({
          taskId: criticalTaskId,
          key: 'INC-1',
          isCriticalOrHigh: true,
        }),
      ]);

      // 2. Direct API bypass without acknowledgeWarnings -> 409 PREFLIGHT_WARNINGS_UNACKNOWLEDGED
      let unackErr: unknown;
      try {
        await workflow.autoBundleAndPublish(
          projObj.toHexString(),
          handoverObj.toHexString(),
          { taskIds: [criticalTaskId], selectedSources: [docRef, reportRef] },
          {
            idempotencyKey: randomUUID(),
            ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
          },
        );
      } catch (err) {
        unackErr = err;
      }
      expect(unackErr).toBeInstanceOf(ConflictException);
      expect(
        (unackErr as ConflictException).getResponse() as {
          code: string;
          details: { preflight: { preflightHash: string } };
        },
      ).toMatchObject({
        code: 'PREFLIGHT_WARNINGS_UNACKNOWLEDGED',
        details: {
          preflight: { preflightHash: pre.body.preflightHash },
        },
      });

      // 3. Stale expectedPreflightHash -> 409 PREFLIGHT_STALE with live preflight
      let staleErr: unknown;
      try {
        await workflow.autoBundleAndPublish(
          projObj.toHexString(),
          handoverObj.toHexString(),
          {
            taskIds: [criticalTaskId],
            selectedSources: [docRef, reportRef],
            expectedPreflightHash: 'f'.repeat(64),
            acknowledgeWarnings: true,
          },
          {
            idempotencyKey: randomUUID(),
            ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
          },
        );
      } catch (err) {
        staleErr = err;
      }
      expect(staleErr).toBeInstanceOf(ConflictException);
      expect(
        (staleErr as ConflictException).getResponse() as {
          code: string;
          details: { preflight: { preflightHash: string } };
        },
      ).toMatchObject({
        code: 'PREFLIGHT_STALE',
        details: {
          preflight: { preflightHash: pre.body.preflightHash },
        },
      });

      // 4. Matching hash + acknowledgeWarnings + declaredGaps -> commits cleanly and persists gaps
      await workflow.autoBundleAndPublish(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {
          taskIds: [criticalTaskId],
          selectedSources: [docRef, reportRef],
          expectedPreflightHash: pre.body.preflightHash,
          acknowledgeWarnings: true,
          declaredGaps: [
            {
              reason: 'Need runbook walkthrough for INC-1',
              ownerUserId: gapOwnerId,
              dueAt: '2027-01-10T00:00:00.000Z',
            },
          ],
        },
        {
          idempotencyKey: randomUUID(),
          ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
        },
      );
      expect(iamScope.assertEligibleActiveProjectMember).toHaveBeenCalledWith(
        orgObj.toHexString(),
        projObj.toHexString(),
        gapOwnerId,
        'GAP_OWNER_NOT_ELIGIBLE',
      );
      expect(createdRevision?.gaps).toHaveLength(1);
      expect(
        (createdRevision?.gaps as Array<Record<string, unknown>>)[0],
      ).toMatchObject({
        ownerUserId: gapOwnerId,
        reason: 'Need runbook walkthrough for INC-1',
      });
    });

    it('blocks hard blockers (HANDOVER_EMPTY_SCOPE, SOURCE_REVOKED, TASK_NOT_IN_HANDOVER_SELECTION) with 422 even when acknowledgeWarnings=true, and never leaks revoked source titles', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const revokedDocId = oid().toHexString();
      const leaderOnlyReportId = oid().toHexString();

      const actor = makeActor({
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: true,
      });
      const handover = makeHandoverDoc({
        _id: handoverObj,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: null,
      });

      const repo = {
        findExistingOperation: jest.fn().mockResolvedValue(null),
        assertIdempotencyMatchOrReplay: jest.fn().mockReturnValue('NEW'),
        handovers: { findOne: jest.fn(() => makeQuery(handover)) },
        operations: { find: jest.fn(() => makeQuery([])) },
      };
      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn().mockResolvedValue({ id: leaderId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
      };

      const revokedEval = makeEvaluatedSource({
        kind: 'PROJECT_DOCUMENT',
        id: revokedDocId,
        version: 1,
        eligible: false,
        readable: false,
        title: 'TOP SECRET REVOKED TITLE',
        isRevoked: true,
        knowledgeIndexState: 'REVOKED',
      });
      const leaderOnlyReport = makeEvaluatedSource({
        kind: 'WORK_REPORT',
        id: leaderOnlyReportId,
        version: 1,
        title: 'Leader Only Report',
      });
      const memberDeniedReport = makeEvaluatedSource({
        kind: 'WORK_REPORT',
        id: leaderOnlyReportId,
        version: 1,
        eligible: true,
        readable: false,
        title: '',
        excerpts: [],
      });

      const sourcesService = {
        countConfirmedNotesByTaskIds: jest.fn().mockResolvedValue(new Map()),
        evaluateSourceRefsMapForViewers: jest.fn(
          (viewers: Array<{ isProjectLeader: boolean }>) =>
            Promise.resolve(
              viewers.map(
                (v) =>
                  new Map([
                    [`PROJECT_DOCUMENT:${revokedDocId}:1`, revokedEval],
                    [
                      `WORK_REPORT:${leaderOnlyReportId}:1`,
                      v.isProjectLeader ? leaderOnlyReport : memberDeniedReport,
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
        {} as never,
        {} as never,
        {} as never,
      );

      // 1. Empty scope (0 tasks, 0 sources) -> 422 HANDOVER_EMPTY_SCOPE even with acknowledgeWarnings: true
      await expect(
        workflow.autoBundleAndPublish(
          projObj.toHexString(),
          handoverObj.toHexString(),
          { taskIds: [], selectedSources: [], acknowledgeWarnings: true },
          {
            idempotencyKey: randomUUID(),
            ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
          },
        ),
      ).rejects.toMatchObject({
        status: 422,
        response: { code: 'HANDOVER_EMPTY_SCOPE' },
      });

      // 2. 0 tasks + only recipient-excluded source -> 0 recipient-readable sources -> 422 HANDOVER_EMPTY_SCOPE
      await expect(
        workflow.autoBundleAndPublish(
          projObj.toHexString(),
          handoverObj.toHexString(),
          {
            taskIds: [],
            selectedSources: [
              { kind: 'WORK_REPORT', id: leaderOnlyReportId, version: '1' },
            ],
            acknowledgeWarnings: true,
          },
          {
            idempotencyKey: randomUUID(),
            ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
          },
        ),
      ).rejects.toMatchObject({
        status: 422,
        response: { code: 'HANDOVER_EMPTY_SCOPE' },
      });

      // 3. Revoked source -> 422 SOURCE_REVOKED (non-bypassable) and NEVER leaks revoked title in preflight payload
      let revokedErr: unknown;
      try {
        await workflow.autoBundleAndPublish(
          projObj.toHexString(),
          handoverObj.toHexString(),
          {
            taskIds: [],
            selectedSources: [
              { kind: 'PROJECT_DOCUMENT', id: revokedDocId, version: '1' },
            ],
            acknowledgeWarnings: true,
          },
          {
            idempotencyKey: randomUUID(),
            ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
          },
        );
      } catch (err) {
        revokedErr = err;
      }
      expect(revokedErr).toBeInstanceOf(UnprocessableEntityException);
      const errResponse = (
        revokedErr as UnprocessableEntityException
      ).getResponse() as {
        code: string;
        details: { preflight: unknown };
      };
      expect(errResponse.code).toBe('SOURCE_REVOKED');
      expect(JSON.stringify(errResponse)).not.toContain(
        'TOP SECRET REVOKED TITLE',
      );
    });

    it('replays duplicate idempotent autoBundleAndPublish cleanly and rejects non-leader preflightAutoBundle with 403', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const leaderId = oid().toHexString();
      const memberId = oid().toHexString();
      const idemKey = randomUUID();

      const leaderActor = makeActor({
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: true,
      });
      const memberActor = makeActor({
        userId: memberId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: false,
      });
      const handover = makeHandoverDoc({
        _id: handoverObj,
        organizationId: orgObj,
        projectId: projObj,
        assignedLeaderId: leaderId,
        version: 2,
      });

      const repo = {
        findExistingOperation: jest.fn().mockResolvedValue({
          _id: oid(),
          state: 'COMMITTED',
          receipt: { resourceVersion: 2 },
        }),
        assertIdempotencyMatchOrReplay: jest
          .fn()
          .mockReturnValue('REPLAY_COMMITTED'),
        handovers: { findOne: jest.fn(() => makeQuery(handover)) },
        followUps: { countDocuments: jest.fn().mockResolvedValue(0) },
      };

      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn().mockResolvedValue({ id: leaderId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(leaderActor),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const replayed = await workflow.autoBundleAndPublish(
        projObj.toHexString(),
        handoverObj.toHexString(),
        { taskIds: [], selectedSources: [] },
        {
          idempotencyKey: idemKey,
          ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
        },
      );
      expect(replayed.replayed).toBe(true);
      expect(replayed.etag).toBe(`"handover:${handoverObj.toHexString()}:2"`);

      // Non-leader cannot call preflightAutoBundle
      iamScope.resolveProjectActorContext.mockResolvedValueOnce(memberActor);
      await expect(
        workflow.preflightAutoBundle(
          projObj.toHexString(),
          handoverObj.toHexString(),
          {},
          {},
        ),
      ).rejects.toThrow(ForbiddenException);

      // Closed handover cannot run preflightAutoBundle -> 409 HANDOVER_NOT_OPEN
      repo.handovers.findOne.mockReturnValueOnce(
        makeQuery({ ...handover, status: 'COMPLETED' }),
      );
      await expect(
        workflow.preflightAutoBundle(
          projObj.toHexString(),
          handoverObj.toHexString(),
          {},
          {},
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('preserves historical pre-Wave-2 auto-bundle package compatibility in quickAcceptHandover and reports NO_EXCERPT / READY_TO_COMPLETE accurately', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const revObj = oid();
      const itemId = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const successorId = oid().toHexString();
      const emptyExcerptDocId = oid().toHexString();
      const validDocId = oid().toHexString();

      const handover = makeHandoverDoc({
        _id: handoverObj,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: successorId,
        status: 'OPEN',
        version: 2,
        assignmentVersion: 1,
        publishedRevisionId: revObj,
      });

      // Historical pre-Wave-2 revision: 1 summary item, gaps: [], evidenceRequired: false
      const legacyRevision = {
        _id: revObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        handoverId: handoverObj,
        number: 1,
        draftVersion: 1,
        assignmentVersion: 1,
        successorUserId: successorId,
        publishedBy: leaderId,
        publishedAt: new Date('2026-11-15T00:00:00.000Z'),
        selectedSources: [],
        selectedTasks: [],
        items: [
          {
            itemId,
            contentVersion: 1,
            dependencyFingerprint: 'd'.repeat(64),
            title: 'Legacy Summary',
            body: 'Legacy auto-bundled summary',
            requirement: 'Confirm',
            isRequired: true,
            evidenceRequired: false,
            sources: [],
            citations: [],
          },
        ],
        reviews: [
          {
            itemId,
            contentVersion: 1,
            decision: 'CONTENT_APPROVED',
            impact: 'CHANGED',
            reason: 'Legacy auto bundle',
          },
        ],
        gaps: [],
      } as unknown as StoredRevisionDoc;

      const createdAcceptances: Array<Record<string, unknown>> = [];
      const successorActor = makeActor({
        userId: successorId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: false,
      });
      const leaderActor = makeActor({
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: true,
      });

      const repo = {
        findExistingOperation: jest.fn().mockResolvedValue(null),
        assertIdempotencyMatchOrReplay: jest.fn().mockReturnValue('NEW'),
        nextSequence: jest.fn().mockResolvedValue(1),
        createOrClaimCommandOperation: jest.fn().mockResolvedValue(undefined),
        appendAuditAndOutbox: jest.fn().mockResolvedValue(undefined),
        withTransaction: async <T>(fn: (s: null) => Promise<T>) => fn(null),
        handovers: {
          findOne: jest.fn(() => makeQuery(handover)),
          updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
        },
        revisions: { findOne: jest.fn(() => makeQuery(legacyRevision)) },
        acceptances: {
          find: jest.fn(() =>
            makeQuery(
              createdAcceptances.map((a) => ({
                ...a,
                occurredAt: new Date('2026-12-03T00:00:00.000Z'),
              })),
            ),
          ),
          create: jest.fn((docs: Array<Record<string, unknown>>) => {
            createdAcceptances.push(...docs);
            return Promise.resolve(docs);
          }),
        },
        evidences: { find: jest.fn(() => makeQuery([])) },
        evidenceReviews: { find: jest.fn(() => makeQuery([])) },
        followUps: {
          countDocuments: jest.fn().mockResolvedValue(0),
          find: jest.fn(() => makeQuery([])),
        },
        operations: {
          findOne: jest.fn(() =>
            makeQuery({
              _id: oid(),
              receipt: { revisionId: revObj, outcome: 'AUTO_BUNDLE_SAFE_V2' },
            }),
          ),
          find: jest.fn(() => makeQuery([])),
        },
      };

      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn().mockResolvedValue({ id: successorId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(successorActor),
        resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
          isProjectMember: true,
          isProjectLeader: false,
        }),
      };

      const sourcesService = {
        evaluateSourceRefsMap: jest.fn().mockResolvedValue(new Map()),
        evaluateSourceRefsMapForViewers: jest.fn((viewers: unknown[]) =>
          Promise.resolve(
            viewers.map(
              () =>
                new Map([
                  [
                    `PROJECT_DOCUMENT:${emptyExcerptDocId}:1`,
                    makeEvaluatedSource({
                      id: emptyExcerptDocId,
                      title: 'Empty Excerpt Doc',
                      excerpts: [],
                    }),
                  ],
                  [
                    `PROJECT_DOCUMENT:${validDocId}:1`,
                    makeEvaluatedSource({
                      id: validDocId,
                      title: 'Valid Doc',
                    }),
                  ],
                ]),
            ),
          ),
        ),
        countConfirmedNotesByTaskIds: jest.fn().mockResolvedValue(new Map()),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        sourcesService as never,
        {} as never,
        {} as never,
        {
          verifiedTaskDispositions: jest.fn().mockResolvedValue(new Map()),
        } as never,
      );

      // 1. Historical package quickAcceptHandover still works and brings handover to READY_TO_COMPLETE
      const accepted = await workflow.quickAcceptHandover(
        projObj.toHexString(),
        handoverObj.toHexString(),
        { note: 'Accepted legacy package' },
        {
          idempotencyKey: randomUUID(),
          ifMatch: `"handover:${handoverObj.toHexString()}:2"`,
        },
      );
      expect(createdAcceptances).toHaveLength(2); // PACKAGE + ITEM
      expect(accepted.body.postAcceptanceWorkspace?.lifecycleStage).toBe(
        'READY_TO_COMPLETE',
      );
      expect(accepted.body.taskTransfer).toEqual({
        selectedCount: 0,
        verifiedCount: 0,
        blockingCount: 0,
        isComplete: true,
      });

      // Leader sees COMPLETE_HANDOVER nextAction
      iamScope.resolveProjectActorContext.mockResolvedValueOnce(leaderActor);
      const leaderReady = await workflow.getHandover(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {},
      );
      expect(leaderReady.body.postAcceptanceWorkspace?.lifecycleStage).toBe(
        'READY_TO_COMPLETE',
      );
      expect(leaderReady.body.postAcceptanceWorkspace?.nextActions).toContain(
        'COMPLETE_HANDOVER',
      );

      // 2. NO_EXCERPT source exclusion reason surfaced cleanly in preflight
      iamScope.resolveProjectActorContext.mockResolvedValueOnce(leaderActor);
      const pre = await workflow.preflightAutoBundle(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {
          taskIds: [],
          selectedSources: [
            { kind: 'PROJECT_DOCUMENT', id: emptyExcerptDocId, version: '1' },
            { kind: 'PROJECT_DOCUMENT', id: validDocId, version: '1' },
          ],
        },
        {},
      );
      expect(pre.body.excludedSources).toEqual([
        expect.objectContaining({
          id: emptyExcerptDocId,
          reason: 'NO_EXCERPT',
        }),
      ]);
      expect(pre.body.counts.recipientReadableSourceCount).toBe(1);
      expect(pre.body.counts.excludedSourceCount).toBe(1);
    });
  });

  describe('G02 — Successor Post-Acceptance Action Workspace & G04 Source Projection', () => {
    it('projects ACCEPTED_PENDING_TRANSFER before transfer, mixed task outcomes, A10 third-party conflict without title leakage, opaque revoked count, and G04 source knowledgeIndexState', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const revObj = oid();
      const item1Id = oid();
      const item2Id = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const successorId = oid().toHexString();
      const thirdPartyId = oid().toHexString();

      const tCommittedId = oid();
      const tAlreadyId = oid();
      const tPendingId = oid();
      const tDriftedToCId = oid();
      const tUnknownId = oid();
      const tTerminalId = oid();

      const docCurrentId = oid().toHexString();
      const docDriftedId = oid().toHexString();
      const docRevokedId = oid().toHexString();
      const docCurrentRef = {
        kind: 'PROJECT_DOCUMENT' as const,
        id: docCurrentId,
        version: '1',
      };
      const docDriftedRef = {
        kind: 'PROJECT_DOCUMENT' as const,
        id: docDriftedId,
        version: '1',
      };
      const docRevokedRef = {
        kind: 'PROJECT_DOCUMENT' as const,
        id: docRevokedId,
        version: '1',
      };

      const handover = makeHandoverDoc({
        _id: handoverObj,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: successorId,
        status: 'OPEN',
        version: 4,
        assignmentVersion: 2,
        publishedRevisionId: revObj,
      });

      const revision = {
        _id: revObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        handoverId: handoverObj,
        number: 2,
        draftVersion: 2,
        assignmentVersion: 2,
        successorUserId: successorId,
        publishedBy: leaderId,
        publishedAt: new Date('2026-12-02T00:00:00.000Z'),
        selectedSources: [docCurrentRef, docDriftedRef, docRevokedRef],
        selectedTasks: [
          {
            taskId: tCommittedId,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
          {
            taskId: tAlreadyId,
            expectedVersion: 1,
            expectedAssigneeId: successorId,
          },
          {
            taskId: tPendingId,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
          {
            taskId: tDriftedToCId,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
          {
            taskId: tUnknownId,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
          {
            taskId: tTerminalId,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
        ],
        items: [
          {
            itemId: item1Id,
            contentVersion: 1,
            dependencyFingerprint: 'a'.repeat(64),
            title: 'Core Ops Handover',
            body: 'Runbook details',
            requirement: 'Review',
            isRequired: true,
            evidenceRequired: false,
            sources: [docCurrentRef],
            citations: [],
          },
          {
            itemId: item2Id,
            contentVersion: 1,
            dependencyFingerprint: 'b'.repeat(64),
            title: 'Revoked Dependency Item',
            body: 'Hidden once revoked',
            requirement: 'Review',
            isRequired: false,
            evidenceRequired: false,
            sources: [docRevokedRef],
            citations: [],
          },
        ],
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
            decision: 'CONTENT_APPROVED',
            impact: 'CHANGED',
            reason: 'ok',
          },
        ],
        gaps: [],
      } as unknown as StoredRevisionDoc;

      const acceptedAt = new Date('2026-12-03T10:15:00.000Z');
      const acceptances: StoredAcceptanceDoc[] = [
        {
          _id: oid(),
          schemaVersion: 2,
          organizationId: orgObj,
          projectId: projObj,
          handoverId: handoverObj,
          revisionId: revObj,
          successorUserId: successorId,
          assignmentVersion: 2,
          kind: 'PACKAGE',
          decision: 'ACCEPTED',
          note: 'Accepted',
          commandId: oid(),
          sequence: 1,
          occurredAt: acceptedAt,
          createdAt: acceptedAt,
        },
        {
          _id: oid(),
          schemaVersion: 2,
          organizationId: orgObj,
          projectId: projObj,
          handoverId: handoverObj,
          revisionId: revObj,
          successorUserId: successorId,
          assignmentVersion: 2,
          kind: 'ITEM',
          itemId: item1Id,
          contentVersion: 1,
          dependencyFingerprint: 'a'.repeat(64),
          decision: 'UNDERSTOOD',
          note: 'Understood',
          commandId: oid(),
          sequence: 2,
          occurredAt: acceptedAt,
          createdAt: acceptedAt,
        },
      ];

      const transferChildren: StoredOperationDoc[] = [
        {
          _id: oid(),
          kind: 'TASK_TRANSFER_CHILD',
          state: 'COMMITTED',
          revisionId: revObj,
          assignmentVersion: 2,
          successorUserId: successorId,
          taskIntent: {
            taskId: tCommittedId,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
            targetUserId: successorId,
          },
          taskOutcome: { state: 'COMMITTED', taskVersion: 2 },
        } as unknown as StoredOperationDoc,
        {
          _id: oid(),
          kind: 'TASK_TRANSFER_CHILD',
          state: 'COMMITTED',
          revisionId: revObj,
          assignmentVersion: 2,
          successorUserId: successorId,
          taskIntent: {
            taskId: tDriftedToCId,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
            targetUserId: successorId,
          },
          taskOutcome: { state: 'COMMITTED', taskVersion: 2 },
        } as unknown as StoredOperationDoc,
        {
          _id: oid(),
          kind: 'TASK_TRANSFER_CHILD',
          state: 'UNKNOWN',
          revisionId: revObj,
          assignmentVersion: 2,
          successorUserId: successorId,
          taskIntent: {
            taskId: tUnknownId,
            expectedVersion: 1,
            expectedAssigneeId: departingId,
            targetUserId: successorId,
          },
        } as unknown as StoredOperationDoc,
      ];

      const followUps: StoredFollowUpDoc[] = [
        {
          _id: oid(),
          schemaVersion: 2,
          organizationId: orgObj,
          projectId: projObj,
          handoverId: handoverObj,
          revisionId: revObj,
          itemId: item1Id,
          kind: 'KNOWLEDGE_GAP',
          isRequired: false,
          ownerUserId: successorId,
          reason: 'Verify alert webhook credentials',
          dueAt: new Date('2027-01-15T00:00:00.000Z'),
          status: 'OPEN',
          version: 1,
          createdBy: leaderId,
          resolvedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        // Follow-up bound to UNAVAILABLE item2 (revoked source) -> must NOT leak reason
        {
          _id: oid(),
          schemaVersion: 2,
          organizationId: orgObj,
          projectId: projObj,
          handoverId: handoverObj,
          revisionId: revObj,
          itemId: item2Id,
          kind: 'KNOWLEDGE_GAP',
          isRequired: false,
          ownerUserId: leaderId,
          reason: 'SECRET_REVOKED_ITEM_FOLLOWUP_REASON',
          dueAt: new Date('2027-01-16T00:00:00.000Z'),
          status: 'OPEN',
          version: 1,
          createdBy: leaderId,
          resolvedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ];

      const liveTasks = new Map([
        [
          tCommittedId.toHexString(),
          {
            exists: true,
            version: 2,
            assigneeId: successorId,
            status: 'IN_PROGRESS',
            key: 'OPS-1',
            title: 'Transferred task',
          },
        ],
        [
          tAlreadyId.toHexString(),
          {
            exists: true,
            version: 1,
            assigneeId: successorId,
            status: 'IN_PROGRESS',
            key: 'OPS-2',
            title: 'Already owned task',
          },
        ],
        [
          tPendingId.toHexString(),
          {
            exists: true,
            version: 1,
            assigneeId: departingId,
            status: 'TODO',
            key: 'OPS-3',
            title: 'Pending task',
          },
        ],
        [
          tDriftedToCId.toHexString(),
          {
            exists: true,
            version: 3,
            assigneeId: thirdPartyId,
            status: 'IN_PROGRESS',
            key: 'SEC-999',
            title: 'Confidential Third-Party C Task',
          },
        ],
        [
          tUnknownId.toHexString(),
          {
            exists: true,
            version: 1,
            assigneeId: departingId,
            status: 'IN_PROGRESS',
            key: 'OPS-5',
            title: 'Unknown transfer state task',
          },
        ],
        [
          tTerminalId.toHexString(),
          {
            exists: true,
            version: 2,
            assigneeId: departingId,
            status: 'DONE',
            key: 'OPS-6',
            title: 'Completed departing task',
          },
        ],
      ]);

      const sourceMap = new Map<string, EvaluatedHandoverSource>([
        [
          `PROJECT_DOCUMENT:${docCurrentId}:1`,
          makeEvaluatedSource({
            kind: 'PROJECT_DOCUMENT',
            id: docCurrentId,
            version: 1,
            title: 'Current Runbook',
            knowledgeIndexState: 'INDEXED',
            knowledgeAvailability: makeKnowledgeAvailability('INDEXED'),
          }),
        ],
        [
          `PROJECT_DOCUMENT:${docDriftedId}:1`,
          makeEvaluatedSource({
            kind: 'PROJECT_DOCUMENT',
            id: docDriftedId,
            version: 1,
            isCurrent: false,
            currentVersion: 2,
            title: 'Drifted Guide',
            knowledgeIndexState: 'QUEUED',
            knowledgeAvailability: makeKnowledgeAvailability('QUEUED'),
          }),
        ],
        [
          `PROJECT_DOCUMENT:${docRevokedId}:1`,
          makeEvaluatedSource({
            kind: 'PROJECT_DOCUMENT',
            id: docRevokedId,
            version: 1,
            eligible: true,
            readable: true, // Even if a stale mock left readable=true, isRevoked MUST fail closed!
            title: 'REVOKED_SECRET_DOC_TITLE',
            isRevoked: true,
            knowledgeIndexState: 'REVOKED',
          }),
        ],
      ]);

      const successorActor = makeActor({
        userId: successorId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: false,
      });
      const leaderActor = makeActor({
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: true,
      });

      const buildWorkflow = (actor: HandoverProjectActorContext) => {
        const repo = {
          handovers: { findOne: jest.fn(() => makeQuery(handover)) },
          revisions: { findOne: jest.fn(() => makeQuery(revision)) },
          acceptances: { find: jest.fn(() => makeQuery(acceptances)) },
          evidences: { find: jest.fn(() => makeQuery([])) },
          evidenceReviews: { find: jest.fn(() => makeQuery([])) },
          followUps: {
            countDocuments: jest.fn().mockResolvedValue(1),
            find: jest.fn(() => makeQuery(followUps)),
          },
          operations: {
            find: jest.fn((filter: Record<string, unknown>) =>
              filter.kind === 'TASK_TRANSFER_CHILD'
                ? makeQuery(transferChildren)
                : makeQuery([]),
            ),
          },
        };
        return new HandoverWorkflowService(
          repo as never,
          {
            authenticateActor: jest
              .fn()
              .mockResolvedValue({ id: actor.userId }),
            resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
            resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
              isProjectMember: true,
              isProjectLeader: false,
            }),
          } as never,
          {
            evaluateSourceRefsMapForViewers: jest.fn((viewers: unknown[]) =>
              Promise.resolve(viewers.map(() => sourceMap)),
            ),
            countConfirmedNotesByTaskIds: jest.fn().mockResolvedValue(
              new Map([
                [tCommittedId.toHexString(), 1],
                [tDriftedToCId.toHexString(), 3],
              ]),
            ),
          } as never,
          {
            inspectTasksCurrentState: jest.fn().mockResolvedValue(liveTasks),
          } as never,
          {} as never,
          {
            verifiedTaskDispositions: jest.fn().mockResolvedValue(
              new Map([
                [tCommittedId.toHexString(), 'TRANSFERRED'],
                [tAlreadyId.toHexString(), 'ALREADY_ASSIGNED'],
              ]),
            ),
          } as never,
        );
      };

      // --- Successor B view ---
      const succRes = await buildWorkflow(successorActor).getHandover(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {},
      );
      const serializedSucc = JSON.stringify(succRes.body);
      // Zero leakage of third-party task title/key, revoked doc title, or revoked item follow-up reason
      expect(serializedSucc).not.toContain('Confidential Third-Party C Task');
      expect(serializedSucc).not.toContain('SEC-999');
      expect(serializedSucc).not.toContain('REVOKED_SECRET_DOC_TITLE');
      expect(serializedSucc).not.toContain(
        'SECRET_REVOKED_ITEM_FOLLOWUP_REASON',
      );

      // Safe taskTransfer exposed to Successor B with blockingCount & isComplete
      expect(succRes.body.taskTransfer).toEqual({
        // Task A finished before transfer (tTerminalId) is settled without a receipt.
        selectedCount: 6,
        verifiedCount: 3,
        blockingCount: 3,
        isComplete: false,
      });

      const ws = succRes.body.postAcceptanceWorkspace!;
      expect(ws).toBeDefined();
      expect(ws.acceptance).toEqual({
        accepted: true,
        acceptedAt: acceptedAt.toISOString(),
        revisionId: revObj.toHexString(),
        revisionNumber: 2,
        assignmentVersion: 2,
      });
      expect(ws.lifecycleStage).toBe('TRANSFER_ATTENTION_REQUIRED');
      expect(ws.taskSummary).toEqual({
        selectedCount: 6,
        transferredCount: 1,
        pendingCount: 1,
        alreadyAssignedCount: 1,
        conflictCount: 1,
        unknownCount: 1,
        liveTerminalCount: 1,
      });

      const driftedItem = ws.taskItems.find(
        (t) => t.taskId === tDriftedToCId.toHexString(),
      );
      expect(driftedItem).toEqual({
        taskId: tDriftedToCId.toHexString(),
        key: tDriftedToCId.toHexString().slice(-6).toUpperCase(),
        title: '',
        liveStatus: null,
        liveAssigneeScope: 'THIRD_PARTY',
        ownedBySuccessor: false,
        transferState: 'DRIFTED',
        safeConflictCode: 'TASK_REASSIGNED_AFTER_DISPATCH',
        noteCount: 0,
      });

      expect(ws.sourceHealth).toEqual({
        totalPinnedCount: 3,
        readableCurrentCount: 1,
        driftedCount: 1,
        revokedCount: 1,
        indexedCount: 1,
        pendingIndexCount: 1,
      });
      expect(ws.followUpSummary).toEqual({
        openCount: 1,
        myOpenCount: 1,
        resolvedCount: 0,
        items: [
          expect.objectContaining({
            title: 'Verify alert webhook credentials',
            status: 'OPEN',
            ownerRole: 'SUCCESSOR',
            assignedToMe: true,
          }),
        ],
      });
      expect(ws.nextActions).toEqual(
        expect.arrayContaining([
          'RECONCILE_CONFLICT',
          'REVIEW_TRANSFERRED_TASKS',
          'RESOLVE_FOLLOW_UPS',
        ]),
      );

      // G04 projection passthrough on participantView.sources & publishedRevision.items[*].sources
      expect(succRes.body.participantView?.sources).toEqual([
        expect.objectContaining({
          id: docCurrentId,
          knowledgeIndexState: 'INDEXED',
          knowledgeAvailability: makeKnowledgeAvailability('INDEXED'),
        }),
        expect.objectContaining({
          id: docDriftedId,
          isCurrent: false,
          knowledgeIndexState: 'QUEUED',
        }),
      ]);
      const availableItem1 = succRes.body.publishedRevision?.items.find(
        (i) => i.itemId === item1Id.toHexString(),
      );
      expect(availableItem1).toMatchObject({
        access: 'AVAILABLE',
        sources: [
          expect.objectContaining({
            id: docCurrentId,
            knowledgeIndexState: 'INDEXED',
          }),
        ],
      });
      const unavailableItem2 = succRes.body.publishedRevision?.items.find(
        (i) => i.itemId === item2Id.toHexString(),
      );
      expect(unavailableItem2).toEqual({
        itemId: item2Id.toHexString(),
        access: 'UNAVAILABLE',
      });

      // --- Leader D view sees full task key/title on third-party conflict while still flagging DRIFTED ---
      const leaderRes = await buildWorkflow(leaderActor).getHandover(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {},
      );
      const leaderDrifted =
        leaderRes.body.postAcceptanceWorkspace?.taskItems.find(
          (t) => t.taskId === tDriftedToCId.toHexString(),
        );
      expect(leaderDrifted).toMatchObject({
        key: 'SEC-999',
        title: 'Confidential Third-Party C Task',
        liveAssigneeScope: 'THIRD_PARTY',
        ownedBySuccessor: false,
        transferState: 'DRIFTED',
        safeConflictCode: 'TASK_REASSIGNED_AFTER_DISPATCH',
        noteCount: 3,
      });
    });

    it('enforces stale/reassigned successor cutoff, ACCEPTED_PENDING_TRANSFER before transfer, and follow-ups after COMPLETED', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const revObj = oid();
      const itemId = oid();
      const taskId = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const oldSuccessorId = oid().toHexString();
      const newSuccessorId = oid().toHexString();

      const handover = makeHandoverDoc({
        _id: handoverObj,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: newSuccessorId,
        assignmentVersion: 2,
        status: 'OPEN',
        publishedRevisionId: revObj,
      });

      const revision = {
        _id: revObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        handoverId: handoverObj,
        number: 1,
        draftVersion: 1,
        assignmentVersion: 2,
        successorUserId: newSuccessorId,
        publishedBy: leaderId,
        publishedAt: new Date('2026-12-01T00:00:00.000Z'),
        selectedSources: [],
        selectedTasks: [
          { taskId, expectedVersion: 1, expectedAssigneeId: departingId },
        ],
        items: [
          {
            itemId,
            contentVersion: 1,
            dependencyFingerprint: 'c'.repeat(64),
            title: 'Checklist Item',
            body: 'Body',
            requirement: 'Confirm',
            isRequired: true,
            evidenceRequired: false,
            sources: [],
            citations: [],
          },
        ],
        reviews: [
          {
            itemId,
            contentVersion: 1,
            decision: 'CONTENT_APPROVED',
            impact: 'CHANGED',
            reason: 'ok',
          },
        ],
        gaps: [],
      } as unknown as StoredRevisionDoc;

      // Stale acceptance from oldSuccessorId at assignmentVersion 1
      const staleAcceptance: StoredAcceptanceDoc = {
        _id: oid(),
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        handoverId: handoverObj,
        revisionId: revObj,
        successorUserId: oldSuccessorId,
        assignmentVersion: 1,
        kind: 'PACKAGE',
        decision: 'ACCEPTED',
        note: '',
        commandId: oid(),
        sequence: 1,
        occurredAt: new Date('2026-12-01T01:00:00.000Z'),
        createdAt: new Date('2026-12-01T01:00:00.000Z'),
      };

      const makeRepo = (
        handoverDoc: StoredHandoverDoc,
        acceptances: StoredAcceptanceDoc[],
        followUps: StoredFollowUpDoc[] = [],
        ownedFollowUpCount = 0,
      ) => ({
        handovers: { findOne: jest.fn(() => makeQuery(handoverDoc)) },
        revisions: { findOne: jest.fn(() => makeQuery(revision)) },
        acceptances: { find: jest.fn(() => makeQuery(acceptances)) },
        evidences: { find: jest.fn(() => makeQuery([])) },
        evidenceReviews: { find: jest.fn(() => makeQuery([])) },
        followUps: {
          countDocuments: jest.fn().mockResolvedValue(ownedFollowUpCount),
          find: jest.fn(() => makeQuery(followUps)),
        },
        operations: { find: jest.fn(() => makeQuery([])) },
      });

      const makeSvc = (
        actor: HandoverProjectActorContext,
        repo: Record<string, unknown>,
        liveAssignee: string,
      ) =>
        new HandoverWorkflowService(
          repo as never,
          {
            authenticateActor: jest
              .fn()
              .mockResolvedValue({ id: actor.userId }),
            resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
            resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
              isProjectMember: true,
              isProjectLeader: false,
            }),
          } as never,
          {
            evaluateSourceRefsMapForViewers: jest.fn((v: unknown[]) =>
              Promise.resolve(v.map(() => new Map())),
            ),
            countConfirmedNotesByTaskIds: jest
              .fn()
              .mockResolvedValue(new Map()),
          } as never,
          {
            inspectTasksCurrentState: jest.fn().mockResolvedValue(
              new Map([
                [
                  taskId.toHexString(),
                  {
                    exists: true,
                    version: 1,
                    assigneeId: liveAssignee,
                    status: 'IN_PROGRESS',
                    key: 'OPS-7',
                    title: 'Pending transfer task',
                  },
                ],
              ]),
            ),
          } as never,
          {} as never,
          {
            verifiedTaskDispositions: jest.fn().mockResolvedValue(new Map()),
          } as never,
        );

      // 1. Stale old successor without follow-ups -> 404 NotFoundException
      const oldSuccActor = makeActor({
        userId: oldSuccessorId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: false,
      });
      await expect(
        makeSvc(
          oldSuccActor,
          makeRepo(handover, [staleAcceptance], [], 0),
          departingId,
        ).getHandover(projObj.toHexString(), handoverObj.toHexString(), {}),
      ).rejects.toThrow(NotFoundException);

      // 2. New successor sees accepted=false (stale acceptance ignored!) -> AWAITING_ACCEPTANCE
      const newSuccActor = makeActor({
        userId: newSuccessorId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: false,
      });
      const awaitingRes = await makeSvc(
        newSuccActor,
        makeRepo(handover, [staleAcceptance]),
        departingId,
      ).getHandover(projObj.toHexString(), handoverObj.toHexString(), {});
      expect(
        awaitingRes.body.postAcceptanceWorkspace?.acceptance.accepted,
      ).toBe(false);
      expect(awaitingRes.body.postAcceptanceWorkspace?.lifecycleStage).toBe(
        'AWAITING_ACCEPTANCE',
      );
      expect(awaitingRes.body.postAcceptanceWorkspace?.nextActions).toContain(
        'ACCEPT_PACKAGE',
      );

      // 3. After new successor accepts (before transfer) -> ACCEPTED_PENDING_TRANSFER
      const freshAcceptance: StoredAcceptanceDoc = {
        ...staleAcceptance,
        _id: oid(),
        successorUserId: newSuccessorId,
        assignmentVersion: 2,
      };
      const pendingTransferRes = await makeSvc(
        newSuccActor,
        makeRepo(handover, [staleAcceptance, freshAcceptance]),
        departingId,
      ).getHandover(projObj.toHexString(), handoverObj.toHexString(), {});
      expect(
        pendingTransferRes.body.postAcceptanceWorkspace?.acceptance.accepted,
      ).toBe(true);
      expect(
        pendingTransferRes.body.postAcceptanceWorkspace?.lifecycleStage,
      ).toBe('ACCEPTED_PENDING_TRANSFER');
      expect(
        pendingTransferRes.body.postAcceptanceWorkspace?.nextActions,
      ).toContain('REQUEST_LEADER_TRANSFER');

      // 4. After COMPLETED with remaining open follow-up -> COMPLETED + RESOLVE_FOLLOW_UPS
      const completedHandover = { ...handover, status: 'COMPLETED' as const };
      const openFollowUp: StoredFollowUpDoc = {
        _id: oid(),
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        handoverId: handoverObj,
        revisionId: revObj,
        itemId,
        kind: 'KNOWLEDGE_GAP',
        isRequired: false,
        ownerUserId: newSuccessorId,
        reason: 'Post-completion optional follow-up',
        dueAt: new Date('2027-02-01T00:00:00.000Z'),
        status: 'OPEN',
        version: 1,
        createdBy: leaderId,
        resolvedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const completedRes = await makeSvc(
        newSuccActor,
        makeRepo(completedHandover, [freshAcceptance], [openFollowUp], 1),
        newSuccessorId,
      ).getHandover(projObj.toHexString(), handoverObj.toHexString(), {});
      expect(completedRes.body.postAcceptanceWorkspace?.lifecycleStage).toBe(
        'COMPLETED',
      );
      expect(
        completedRes.body.postAcceptanceWorkspace?.followUpSummary.openCount,
      ).toBe(1);
      expect(completedRes.body.postAcceptanceWorkspace?.nextActions).toEqual([
        'RESOLVE_FOLLOW_UPS',
      ]);
    });
  });

  describe('G07 — Handover List Filters (taskId, sourceKind, sourceId) within Authorized Scope', () => {
    it('combines taskId and live-verified readable sourceKind/sourceId filters strictly inside non-leader participant ACL and project scope', async () => {
      const orgObj = oid();
      const projObj = oid();
      const memberId = oid().toHexString();
      const taskId = oid().toHexString();
      const docId = oid().toHexString();
      const revMatchedHandoverId = oid();
      const docRef = {
        kind: 'PROJECT_DOCUMENT' as const,
        id: docId,
        version: '1',
      };
      const handoverDoc = makeHandoverDoc({
        _id: revMatchedHandoverId,
        organizationId: orgObj,
        projectId: projObj,
        successorUserId: memberId,
        selectedSources: [docRef],
      });

      const actor = makeActor({
        userId: memberId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectMember: true,
        isProjectLeader: false,
      });

      const handoverFind = jest
        .fn()
        .mockReturnValueOnce(
          makeQuery([{ _id: revMatchedHandoverId, selectedSources: [docRef] }]),
        )
        .mockReturnValueOnce(makeQuery([handoverDoc]));
      const revisionFind = jest
        .fn()
        .mockReturnValueOnce(makeQuery([{ handoverId: revMatchedHandoverId }]))
        .mockReturnValueOnce(
          makeQuery([
            { handoverId: revMatchedHandoverId, selectedSources: [docRef] },
          ]),
        );

      const repo = {
        handovers: { find: handoverFind },
        revisions: { find: revisionFind },
        followUps: { find: jest.fn(() => makeQuery([])) },
        acceptances: { find: jest.fn(() => makeQuery([])) },
        operations: { find: jest.fn(() => makeQuery([])) },
      };

      const evaluateSourceRefsMapForViewers = jest.fn(() =>
        Promise.resolve([
          new Map([
            [
              `PROJECT_DOCUMENT:${docId}:1`,
              makeEvaluatedSource({
                kind: 'PROJECT_DOCUMENT',
                id: docId,
                version: 1,
                eligible: true,
                readable: true,
              }),
            ],
          ]),
        ]),
      );

      const workflow = new HandoverWorkflowService(
        repo as never,
        {
          authenticateActor: jest.fn().mockResolvedValue({ id: memberId }),
          resolveProjectActorContext: jest.fn().mockResolvedValue(actor),
        } as never,
        { evaluateSourceRefsMapForViewers } as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const res = await workflow.listHandovers(
        projObj.toHexString(),
        {
          taskId,
          sourceKind: 'PROJECT_DOCUMENT',
          sourceId: docId,
        },
        {},
      );

      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].id).toBe(revMatchedHandoverId.toHexString());
      expect(evaluateSourceRefsMapForViewers).toHaveBeenCalledTimes(1);

      // Revisions lookup was strictly scoped to (organizationId, projectId)
      expect(revisionFind).toHaveBeenCalledTimes(2);
      expect(revisionFind).toHaveBeenNthCalledWith(1, {
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        'selectedTasks.taskId': new Types.ObjectId(taskId),
      });
      expect(revisionFind).toHaveBeenNthCalledWith(2, {
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        selectedSources: {
          $elemMatch: { kind: 'PROJECT_DOCUMENT', id: docId },
        },
      });

      // Final paginated handovers query combines non-leader ACL AND taskId AND verified readable source handover IDs
      const finalFilter = (
        handoverFind.mock.calls as unknown as Array<[Record<string, unknown>]>
      )[1][0];
      expect(finalFilter).toMatchObject({
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
      });
      const andClauses = finalFilter.$and as Array<Record<string, unknown>>;
      expect(andClauses).toHaveLength(3);
      expect(andClauses[0]).toEqual({
        $or: [{ successorUserId: memberId }, { departingUserId: memberId }],
      });
      expect(andClauses[1]).toEqual({
        $or: [
          { 'selectedTasks.taskId': new Types.ObjectId(taskId) },
          { _id: { $in: [revMatchedHandoverId] } },
        ],
      });
      expect(andClauses[2]).toEqual({
        _id: { $in: [revMatchedHandoverId] },
      });
    });

    it('blocks non-member Org Admin from probing taskId/sourceKind/sourceId (403) and blocks unauthorized/revoked source existence oracles', async () => {
      const orgObj = oid();
      const projObj = oid();
      const adminId = oid().toHexString();
      const successorId = oid().toHexString();
      const leaderId = oid().toHexString();
      const taskId = oid().toHexString();
      const reportId = oid().toHexString();
      const revokedDocId = oid().toHexString();
      const handoverId = oid();

      // 1. Non-member Org Admin (canAdministerCoordinator=true, isProjectMember=false) -> 403 on taskId, sourceKind, sourceId
      const nonMemberAdmin = makeActor({
        userId: adminId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectMember: false,
        isProjectLeader: false,
        canAdministerCoordinator: true,
      });
      const adminWorkflow = new HandoverWorkflowService(
        {} as never,
        {
          authenticateActor: jest.fn().mockResolvedValue({ id: adminId }),
          resolveProjectActorContext: jest
            .fn()
            .mockResolvedValue(nonMemberAdmin),
        } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      for (const probeQuery of [
        { taskId },
        { sourceKind: 'PROJECT_DOCUMENT' },
        { sourceId: reportId },
      ]) {
        await expect(
          adminWorkflow.listHandovers(projObj.toHexString(), probeQuery, {}),
        ).rejects.toThrow(ForbiddenException);
      }

      // 2. Non-leader Successor B querying a leader-only WORK_REPORT pinned in their handover -> returns empty (no existence oracle)
      const reportRef = {
        kind: 'WORK_REPORT' as const,
        id: reportId,
        version: '1',
      };
      const successorActor = makeActor({
        userId: successorId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectMember: true,
        isProjectLeader: false,
      });
      const succHandoverFind = jest.fn(() =>
        makeQuery([{ _id: handoverId, selectedSources: [reportRef] }]),
      );
      const succWorkflow = new HandoverWorkflowService(
        {
          handovers: { find: succHandoverFind },
          revisions: { find: jest.fn(() => makeQuery([])) },
          followUps: { find: jest.fn(() => makeQuery([])) },
        } as never,
        {
          authenticateActor: jest.fn().mockResolvedValue({ id: successorId }),
          resolveProjectActorContext: jest
            .fn()
            .mockResolvedValue(successorActor),
        } as never,
        {
          evaluateSourceRefsMapForViewers: jest.fn(() =>
            Promise.resolve([
              new Map([
                [
                  `WORK_REPORT:${reportId}:1`,
                  makeEvaluatedSource({
                    kind: 'WORK_REPORT',
                    id: reportId,
                    version: 1,
                    eligible: true,
                    readable: false,
                    title: '',
                    excerpts: [],
                  }),
                ],
              ]),
            ]),
          ),
        } as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const succReportRes = await succWorkflow.listHandovers(
        projObj.toHexString(),
        { sourceKind: 'WORK_REPORT', sourceId: reportId },
        {},
      );
      expect(succReportRes.body).toEqual({ data: [], nextCursor: null });

      // 3. Even Leader D filtering by a REVOKED document -> excluded via enforceRevokedFailClosed (returns empty)
      const revokedRef = {
        kind: 'PROJECT_DOCUMENT' as const,
        id: revokedDocId,
        version: '1',
      };
      const leaderActor = makeActor({
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectMember: true,
        isProjectLeader: true,
      });
      const leaderWorkflow = new HandoverWorkflowService(
        {
          handovers: {
            find: jest.fn(() =>
              makeQuery([{ _id: handoverId, selectedSources: [revokedRef] }]),
            ),
          },
          revisions: { find: jest.fn(() => makeQuery([])) },
          followUps: { find: jest.fn(() => makeQuery([])) },
        } as never,
        {
          authenticateActor: jest.fn().mockResolvedValue({ id: leaderId }),
          resolveProjectActorContext: jest.fn().mockResolvedValue(leaderActor),
        } as never,
        {
          evaluateSourceRefsMapForViewers: jest.fn(() =>
            Promise.resolve([
              new Map([
                [
                  `PROJECT_DOCUMENT:${revokedDocId}:1`,
                  makeEvaluatedSource({
                    kind: 'PROJECT_DOCUMENT',
                    id: revokedDocId,
                    version: 1,
                    eligible: true,
                    readable: true,
                    isRevoked: true,
                    knowledgeIndexState: 'REVOKED',
                  }),
                ],
              ]),
            ]),
          ),
        } as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const revokedRes = await leaderWorkflow.listHandovers(
        projObj.toHexString(),
        { sourceKind: 'PROJECT_DOCUMENT', sourceId: revokedDocId },
        {},
      );
      expect(revokedRes.body).toEqual({ data: [], nextCursor: null });
    });

    it('blocks tasks-only preflight and auto-bundle publish with 422 SUCCESSOR_NOT_ACTIVE_PROJECT_MEMBER when assigned successor left the project', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const departedSuccessorId = oid().toHexString();
      const taskId = oid().toHexString();

      const actor = makeActor({
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: true,
        canAdministerCoordinator: true,
      });
      const handover: StoredHandoverDoc = {
        _id: handoverObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: departedSuccessorId,
        title: 'Tasks-Only Departed Successor Handover',
        targetCompletionDate: new Date('2026-12-30T00:00:00.000Z'),
        status: 'OPEN',
        version: 1,
        draftVersion: 0,
        assignmentVersion: 1,
        publishedRevisionId: null,
        selectedSources: [],
        selectedTasks: [
          {
            taskId: new Types.ObjectId(taskId),
            expectedVersion: 1,
            expectedAssigneeId: departingId,
          },
        ],
        createdBy: leaderId,
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
      };

      const repo = {
        findExistingOperation: jest.fn().mockResolvedValue(null),
        assertIdempotencyMatchOrReplay: jest.fn().mockReturnValue('NEW'),
        assertRevisionSnapshotWithinLimit: jest.fn(),
        createOrClaimCommandOperation: jest.fn().mockResolvedValue(undefined),
        appendAuditAndOutbox: jest.fn().mockResolvedValue(undefined),
        withTransaction: async <T>(fn: (s: null) => Promise<T>) => fn(null),
        handovers: {
          findOne: jest.fn(() => makeQuery(handover)),
          updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
        },
        operations: { find: jest.fn(() => makeQuery([])) },
        revisions: {
          findOne: jest.fn(() => makeQuery(null)),
          create: jest.fn().mockResolvedValue([]),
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
        assertEligibleActiveProjectMember: jest
          .fn()
          .mockResolvedValue(undefined),
        resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
          isProjectMember: false,
          isProjectLeader: false,
        }),
      };

      const taskAssignment = {
        inspectTasksCurrentState: jest.fn().mockResolvedValue(
          new Map([
            [
              taskId,
              {
                exists: true,
                version: 1,
                assigneeId: departingId,
                status: 'IN_PROGRESS',
                key: 'OPS-99',
                title: 'Rotate webhook secret',
                priority: 'MEDIUM',
              },
            ],
          ]),
        ),
      };

      const sourcesService = {
        countConfirmedNotesByTaskIds: jest
          .fn()
          .mockResolvedValue(new Map([[taskId, 1]])),
        evaluateSourceRefsMapForViewers: jest.fn(),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        sourcesService as never,
        taskAssignment as never,
        {} as never,
        {
          verifiedTaskDispositions: jest.fn().mockResolvedValue(new Map()),
        } as never,
      );

      // 1. Live preflight on tasks-only bundle (selectedSources: []) MUST block with SUCCESSOR_NOT_ACTIVE_PROJECT_MEMBER
      const pre = await workflow.preflightAutoBundle(
        projObj.toHexString(),
        handoverObj.toHexString(),
        { taskIds: [taskId], selectedSources: [] },
        {},
      );
      expect(iamScope.resolveActiveProjectMemberScope).toHaveBeenCalledWith(
        orgObj.toHexString(),
        projObj.toHexString(),
        departedSuccessorId,
      );
      expect(pre.body.readyToPublish).toBe(false);
      expect(pre.body.hardBlockers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'SUCCESSOR_NOT_ACTIVE_PROJECT_MEMBER',
            severity: 'HARD_BLOCKER',
          }),
        ]),
      );

      // 2. Auto-bundle publish cannot bypass the hard blocker even with acknowledgeWarnings + matching preflightHash
      let publishErr: unknown;
      try {
        await workflow.autoBundleAndPublish(
          projObj.toHexString(),
          handoverObj.toHexString(),
          {
            taskIds: [taskId],
            selectedSources: [],
            expectedPreflightHash: pre.body.preflightHash,
            acknowledgeWarnings: true,
          },
          {
            idempotencyKey: randomUUID(),
            ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
          },
        );
      } catch (err) {
        publishErr = err;
      }
      expect(publishErr).toBeInstanceOf(UnprocessableEntityException);
      expect(
        (publishErr as UnprocessableEntityException).getResponse() as {
          code: string;
        },
      ).toMatchObject({
        code: 'SUCCESSOR_NOT_ACTIVE_PROJECT_MEMBER',
      });
      expect(repo.revisions.create).not.toHaveBeenCalled();
    });

    it('Round 2 P2 #4: preflightDepartingMemberPreview computes authoritative custom-scope preflightHash matching autoBundleAndPublish, and autoBundleAndPublish rejects acknowledgeWarnings without matching expectedPreflightHash (409 PREFLIGHT_STALE)', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const task1Id = oid().toHexString();
      const task2Id = oid().toHexString();

      const leaderActor = makeActor({
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: true,
        canAdministerCoordinator: true,
      });
      const memberActor = makeActor({
        userId: departingId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: false,
        canAdministerCoordinator: false,
      });

      const handoverDoc: StoredHandoverDoc = {
        _id: handoverObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: null,
        title: 'Custom Scope Preflight Handover',
        targetCompletionDate: new Date('2027-03-01T00:00:00Z'),
        status: 'OPEN',
        version: 1,
        draftVersion: 0,
        assignmentVersion: 1,
        publishedRevisionId: null,
        selectedSources: [],
        selectedTasks: [],
        createdBy: leaderId,
        createdAt: new Date('2026-12-01T00:00:00Z'),
        updatedAt: new Date('2026-12-01T00:00:00Z'),
      };

      const createdRevisions: Array<Record<string, unknown>> = [];
      const repo = {
        findExistingOperation: jest.fn().mockResolvedValue(null),
        assertIdempotencyMatchOrReplay: jest.fn().mockReturnValue('NEW'),
        assertRevisionSnapshotWithinLimit: jest.fn(),
        createOrClaimCommandOperation: jest.fn().mockResolvedValue(undefined),
        appendAuditAndOutbox: jest.fn().mockResolvedValue(undefined),
        withTransaction: async <T>(fn: (s: null) => Promise<T>) => fn(null),
        handovers: {
          findOne: jest.fn(() => makeQuery(handoverDoc)),
          updateOne: jest
            .fn()
            .mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }),
        },
        operations: { find: jest.fn(() => makeQuery([])) },
        revisions: {
          findOne: jest.fn(() => makeQuery(null)),
          create: jest.fn((docs: Array<Record<string, unknown>>) => {
            createdRevisions.push(...docs);
            return Promise.resolve(docs);
          }),
        },
        draftItems: {
          deleteMany: jest.fn().mockResolvedValue({ deletedCount: 0 }),
          create: jest.fn().mockResolvedValue([]),
        },
        followUps: { countDocuments: jest.fn().mockResolvedValue(0) },
      };

      let activeActor: HandoverProjectActorContext = memberActor;
      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn(() =>
          Promise.resolve({ id: activeActor.userId }),
        ),
        resolveProjectActorContext: jest.fn(() => Promise.resolve(activeActor)),
        assertHistoricalDepartingMember: jest.fn().mockResolvedValue(undefined),
        assertEligibleActiveProjectMember: jest
          .fn()
          .mockResolvedValue(undefined),
        resolveActiveProjectMemberScope: jest.fn().mockResolvedValue({
          isProjectMember: true,
          isProjectLeader: false,
        }),
      };

      const taskAssignment = {
        inspectTasksCurrentState: jest.fn().mockResolvedValue(
          new Map([
            [
              task1Id,
              {
                exists: true,
                version: 1,
                assigneeId: departingId,
                status: 'IN_PROGRESS',
                key: 'OPS-101',
                title: 'Critical migration task',
                priority: 'CRITICAL',
              },
            ],
            [
              task2Id,
              {
                exists: true,
                version: 1,
                assigneeId: departingId,
                status: 'TODO',
                key: 'OPS-102',
                title: 'Secondary cleanup',
                priority: 'LOW',
              },
            ],
          ]),
        ),
      };

      const sourcesService = {
        countConfirmedNotesByTaskIds: jest
          .fn()
          .mockResolvedValue(new Map([[task1Id, 0]])),
        evaluateSourceRefsMapForViewers: jest.fn().mockResolvedValue([]),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        sourcesService as never,
        taskAssignment as never,
        {} as never,
        {
          verifiedTaskDispositions: jest.fn().mockResolvedValue(new Map()),
        } as never,
      );

      // 1. Non-leader cannot call pre-draft custom-scope preflight -> 403
      await expect(
        workflow.preflightDepartingMemberPreview(
          projObj.toHexString(),
          {
            departingUserId: departingId,
            successorUserId: null,
            taskIds: [task1Id],
            selectedSources: [],
          },
          {},
        ),
      ).rejects.toThrow(ForbiddenException);

      // 2. Active Project Leader computes authoritative pre-draft custom-scope preflight
      activeActor = leaderActor;
      const preDraft = await workflow.preflightDepartingMemberPreview(
        projObj.toHexString(),
        {
          departingUserId: departingId,
          successorUserId: null,
          taskIds: [task1Id],
          selectedSources: [],
        },
        {},
      );
      expect(iamScope.assertHistoricalDepartingMember).toHaveBeenCalledWith(
        orgObj.toHexString(),
        projObj.toHexString(),
        departingId,
      );
      expect(preDraft.body.preflightHash).toMatch(/^[a-f0-9]{64}$/);
      expect(preDraft.body.readyToPublish).toBe(false);
      expect(preDraft.body.warnings.map((w) => w.code)).toEqual(
        expect.arrayContaining([
          'CRITICAL_TASKS_MISSING_NOTES',
          'SUCCESSOR_UNASSIGNED',
        ]),
      );

      // 3. Blind acknowledgeWarnings: true WITHOUT expectedPreflightHash MUST fail with 409 PREFLIGHT_STALE
      let missingHashErr: unknown;
      try {
        await workflow.autoBundleAndPublish(
          projObj.toHexString(),
          handoverObj.toHexString(),
          {
            taskIds: [task1Id],
            selectedSources: [],
            acknowledgeWarnings: true,
          },
          {
            idempotencyKey: randomUUID(),
            ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
          },
        );
      } catch (err) {
        missingHashErr = err;
      }
      expect(missingHashErr).toBeInstanceOf(ConflictException);
      const missingHashPayload = (
        missingHashErr as ConflictException
      ).getResponse() as {
        code: string;
        details: { preflight: { preflightHash: string } };
      };
      expect(missingHashPayload.code).toBe('PREFLIGHT_STALE');
      expect(missingHashPayload.details.preflight.preflightHash).toBe(
        preDraft.body.preflightHash,
      );
      expect(createdRevisions).toHaveLength(0);

      // 4. Publishing with exact server preflightHash from pre-draft custom-scope preflight + acknowledgeWarnings: true SUCCEEDS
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

      await workflow.autoBundleAndPublish(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {
          taskIds: [task1Id],
          selectedSources: [],
          expectedPreflightHash: preDraft.body.preflightHash,
          acknowledgeWarnings: true,
        },
        {
          idempotencyKey: randomUUID(),
          ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
        },
      );
      expect(createdRevisions).toHaveLength(1);
    });

    it('Round 2 Review Finding #1: pre-draft departing-preview & departing-preview/preflight allow active Organization Candidate successor (matching post-auto-add autoBundleAndPublish preflightHash byte-for-byte), while blocking non-org/inactive users and non-member publish', async () => {
      const orgObj = oid();
      const projObj = oid();
      const handoverObj = oid();
      const leaderId = oid().toHexString();
      const departingId = oid().toHexString();
      const orgCandidateId = oid().toHexString();
      const nonOrgUserId = oid().toHexString();
      const task1Id = oid().toHexString();
      const docId = oid().toHexString();

      const leaderActor = makeActor({
        userId: leaderId,
        organizationId: orgObj.toHexString(),
        projectId: projObj.toHexString(),
        isProjectLeader: true,
        canAdministerCoordinator: true,
      });

      const docRef = {
        kind: 'PROJECT_DOCUMENT' as const,
        id: docId,
        version: '1',
      };
      const evalDoc = makeEvaluatedSource({
        kind: 'PROJECT_DOCUMENT',
        id: docId,
        version: 1,
        eligible: true,
        readable: true,
        isCurrent: true,
        title: 'Onboarding Runbook',
        excerpts: [
          {
            heading: 'Intro',
            locatorKind: 'SECTION',
            locatorValue: 'intro',
            content: 'How to run deployments safely.',
          },
        ],
      });

      const handoverDoc: StoredHandoverDoc = {
        _id: handoverObj,
        schemaVersion: 2,
        organizationId: orgObj,
        projectId: projObj,
        departingUserId: departingId,
        assignedLeaderId: leaderId,
        successorUserId: orgCandidateId,
        title: 'Org Candidate Auto-Add Handover',
        targetCompletionDate: new Date('2027-03-01T00:00:00Z'),
        status: 'OPEN',
        version: 1,
        draftVersion: 0,
        assignmentVersion: 1,
        publishedRevisionId: null,
        selectedSources: [],
        selectedTasks: [],
        createdBy: leaderId,
        createdAt: new Date('2026-12-01T00:00:00Z'),
        updatedAt: new Date('2026-12-01T00:00:00Z'),
      };

      let candidateAutoAdded = false;
      const createdRevisions: Array<Record<string, unknown>> = [];
      const repo = {
        findExistingOperation: jest.fn().mockResolvedValue(null),
        assertIdempotencyMatchOrReplay: jest.fn().mockReturnValue('NEW'),
        assertRevisionSnapshotWithinLimit: jest.fn(),
        createOrClaimCommandOperation: jest.fn().mockResolvedValue(undefined),
        appendAuditAndOutbox: jest.fn().mockResolvedValue(undefined),
        withTransaction: async <T>(fn: (s: null) => Promise<T>) => fn(null),
        handovers: {
          findOne: jest.fn(() => makeQuery(handoverDoc)),
          updateOne: jest
            .fn()
            .mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }),
        },
        operations: { find: jest.fn(() => makeQuery([])) },
        revisions: {
          findOne: jest.fn(() => makeQuery(null)),
          create: jest.fn((docs: Array<Record<string, unknown>>) => {
            createdRevisions.push(...docs);
            return Promise.resolve(docs);
          }),
        },
        draftItems: {
          deleteMany: jest.fn().mockResolvedValue({ deletedCount: 0 }),
          create: jest.fn().mockResolvedValue([]),
        },
        followUps: { countDocuments: jest.fn().mockResolvedValue(0) },
      };

      const iamScope = {
        assertValidCsrf: jest.fn(),
        authenticateActor: jest.fn().mockResolvedValue({ id: leaderId }),
        resolveProjectActorContext: jest.fn().mockResolvedValue(leaderActor),
        assertHistoricalDepartingMember: jest.fn().mockResolvedValue(undefined),
        listDepartingMemberProjects: jest.fn().mockResolvedValue([]),
        resolveActiveProjectMemberScope: jest.fn(
          (_orgId: string, _projId: string, uid: string) => {
            if (uid === orgCandidateId) {
              return Promise.resolve({
                isProjectMember: candidateAutoAdded,
                isProjectLeader: false,
                isActiveOrgMember: true,
              });
            }
            return Promise.resolve({
              isProjectMember: false,
              isProjectLeader: false,
              isActiveOrgMember: false,
            });
          },
        ),
      };

      const taskAssignment = {
        inspectTasksCurrentState: jest.fn().mockResolvedValue(
          new Map([
            [
              task1Id,
              {
                exists: true,
                version: 1,
                assigneeId: departingId,
                status: 'IN_PROGRESS',
                key: 'OPS-201',
                title: 'Handover DB migration',
                priority: 'HIGH',
              },
            ],
          ]),
        ),
        listDepartingMemberTasksForHandover: jest.fn().mockResolvedValue([
          {
            id: task1Id,
            key: 'OPS-201',
            title: 'Handover DB migration',
            status: 'IN_PROGRESS',
            priority: 'HIGH',
            type: 'TASK',
            version: 1,
            assigneeId: departingId,
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ]),
        countDepartingMemberActiveTasksByProjects: jest
          .fn()
          .mockResolvedValue(new Map()),
      };

      const evalMap = new Map([[`PROJECT_DOCUMENT:${docId}:1`, evalDoc]]);
      const sourcesService = {
        countConfirmedNotesByTaskIds: jest
          .fn()
          .mockResolvedValue(new Map([[task1Id, 0]])),
        discoverDepartingMemberFullScope: jest.fn().mockResolvedValue({
          sources: [
            {
              kind: 'PROJECT_DOCUMENT',
              id: docId,
              version: '1',
              title: 'Onboarding Runbook',
              summary: 'How to run deployments safely.',
              locator: { kind: 'SECTION', value: 'intro' },
              isDepartingAuthor: true,
            },
          ],
          evaluatedMap: evalMap,
        }),
        evaluateSourceRefsMapForViewers: jest.fn(
          (viewers: Array<{ isProjectMember: boolean }>) =>
            Promise.resolve(
              viewers.map((v) => (v.isProjectMember ? evalMap : new Map())),
            ),
        ),
      };

      const workflow = new HandoverWorkflowService(
        repo as never,
        iamScope as never,
        sourcesService as never,
        taskAssignment as never,
        {} as never,
        {
          verifiedTaskDispositions: jest.fn().mockResolvedValue(new Map()),
        } as never,
      );

      // 1a. Pre-draft GET departing-preview (no handoverId) with active ORG_CANDIDATE -> NO hard blocker, source readable!
      const defaultPreview = await workflow.previewDepartingMember(
        projObj.toHexString(),
        { departingUserId: departingId, successorUserId: orgCandidateId },
        {},
      );
      expect(defaultPreview.body.preflight?.hardBlockers).toEqual([]);
      expect(defaultPreview.body.sources[0]?.recipientReadable).toBe(true);

      // 1b. Pre-draft POST departing-preview/preflight with active ORG_CANDIDATE -> NO hard blocker, matches defaultPreview hash!
      const customPre = await workflow.preflightDepartingMemberPreview(
        projObj.toHexString(),
        {
          departingUserId: departingId,
          successorUserId: orgCandidateId,
          taskIds: [task1Id],
          selectedSources: [docRef],
        },
        {},
      );
      expect(customPre.body.hardBlockers).toEqual([]);
      expect(customPre.body.excludedSources).toEqual([]);
      expect(customPre.body.counts.recipientReadableSourceCount).toBe(1);
      expect(customPre.body.preflightHash).toBe(
        defaultPreview.body.preflight?.preflightHash,
      );

      // 2. Inactive / non-org user STILL gets SUCCESSOR_NOT_ACTIVE_PROJECT_MEMBER hard blocker in pre-draft preflight
      const blockedPre = await workflow.preflightDepartingMemberPreview(
        projObj.toHexString(),
        {
          departingUserId: departingId,
          successorUserId: nonOrgUserId,
          taskIds: [task1Id],
          selectedSources: [docRef],
        },
        {},
      );
      expect(blockedPre.body.hardBlockers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'SUCCESSOR_NOT_ACTIVE_PROJECT_MEMBER',
          }),
        ]),
      );

      // 3. Before auto-add completes, post-draft autoBundleAndPublish STILL blocks non-member successor with 422!
      await expect(
        workflow.autoBundleAndPublish(
          projObj.toHexString(),
          handoverObj.toHexString(),
          {
            taskIds: [task1Id],
            selectedSources: [docRef],
            expectedPreflightHash: customPre.body.preflightHash,
            acknowledgeWarnings: true,
          },
          {
            idempotencyKey: randomUUID(),
            ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
          },
        ),
      ).rejects.toThrow(UnprocessableEntityException);

      // 4. Right after 1-click Auto-Add makes candidate an active non-leader project member,
      //    autoBundleAndPublish succeeds using the EXACT pre-draft preflightHash (zero PREFLIGHT_STALE)!
      candidateAutoAdded = true;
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

      await workflow.autoBundleAndPublish(
        projObj.toHexString(),
        handoverObj.toHexString(),
        {
          taskIds: [task1Id],
          selectedSources: [docRef],
          expectedPreflightHash: customPre.body.preflightHash,
          acknowledgeWarnings: true,
        },
        {
          idempotencyKey: randomUUID(),
          ifMatch: `"handover:${handoverObj.toHexString()}:1"`,
        },
      );
      expect(createdRevisions).toHaveLength(1);
    });
  });
});
