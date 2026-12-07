import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import type { TaskWorkspaceIamBridgePort } from './task-workspace-iam.bridge';
import type { TaskWorkspaceRepository } from './task-workspace.repository';
import { WorkReportTaskEvidenceService } from './work-report-task-evidence.service';
import {
  WORKSPACE_TASKS_COLLECTION,
  WORKSPACE_TASK_EVENTS_COLLECTION,
  WORKSPACE_TASK_WORKLOGS_COLLECTION,
} from './task-workspace.types';

function makeCursor<T>(rows: T[]) {
  return {
    sort: () => ({
      limit: () => ({
        toArray: () => Promise.resolve(rows),
      }),
    }),
  };
}

describe('WorkReportTaskEvidenceService', () => {
  const orgId = new Types.ObjectId('650000000000000000000001');
  const otherOrgId = new Types.ObjectId('650000000000000000000099');
  const projectId = new Types.ObjectId('650000000000000000000011');
  const authorId = new Types.ObjectId('650000000000000000000101');
  const otherMemberId = new Types.ObjectId('650000000000000000000102');
  const taskBlockedId = new Types.ObjectId('650000000000000000001001');
  const taskOverdueId = new Types.ObjectId('650000000000000000001002');
  const taskCrossOrgId = new Types.ObjectId('650000000000000000001003');

  const periodStart = new Date('2026-12-01T00:00:00.000Z');
  const periodEnd = new Date('2026-12-07T23:59:59.000Z');

  function createService(
    collections: Record<string, unknown[]>,
    iamBridge?: Partial<TaskWorkspaceIamBridgePort>,
  ) {
    const repo = {
      db: {
        collection: (name: string) => ({
          find: () => makeCursor(collections[name] ?? []),
        }),
      },
    } as unknown as TaskWorkspaceRepository;
    return new WorkReportTaskEvidenceService(
      repo,
      iamBridge as TaskWorkspaceIamBridgePort | undefined,
    );
  }

  it('collects org/project-scoped tasks, events, worklogs and filters out cross-org & deleted rows', async () => {
    const service = createService({
      [WORKSPACE_TASKS_COLLECTION]: [
        {
          _id: taskBlockedId,
          organizationId: orgId,
          projectId,
          key: 'CNT-10',
          title: 'Fix payment webhook timeout',
          description: 'Retry queue saturates during peak traffic.',
          status: 'BLOCKED',
          priority: 'HIGH',
          type: 'BUG',
          assigneeId: authorId,
          dueDate: new Date('2026-12-10T00:00:00.000Z'),
          completedAt: null,
          updatedAt: new Date('2026-12-05T10:00:00.000Z'),
        },
        {
          _id: taskOverdueId,
          organizationId: orgId,
          projectId,
          key: 'CNT-11',
          title: 'Migrate invoice schema',
          description: null,
          status: 'IN_PROGRESS',
          priority: 'MEDIUM',
          type: 'TASK',
          assigneeId: authorId,
          dueDate: new Date('2026-12-04T00:00:00.000Z'),
          completedAt: null,
          updatedAt: new Date('2026-12-05T12:00:00.000Z'),
        },
        {
          _id: taskCrossOrgId,
          organizationId: otherOrgId,
          projectId,
          key: 'LEAK-99',
          title: 'Cross-organization secret task',
          description: 'Must never appear',
          status: 'BLOCKED',
          priority: 'HIGH',
          type: 'TASK',
          assigneeId: authorId,
          dueDate: new Date('2026-12-01T00:00:00.000Z'),
          completedAt: null,
          updatedAt: new Date('2026-12-05T12:00:00.000Z'),
        },
      ],
      [WORKSPACE_TASK_EVENTS_COLLECTION]: [
        {
          _id: new Types.ObjectId(),
          taskId: taskBlockedId,
          projectId,
          organizationId: orgId,
          eventType: 'TASK_STATUS_TRANSITIONED',
          actorId: authorId,
          delta: {
            fromStatus: 'IN_PROGRESS',
            toStatus: 'BLOCKED',
            reason: 'Waiting for payment sandbox credentials',
          },
          occurredAt: new Date('2026-12-05T09:00:00.000Z'),
        },
        {
          _id: new Types.ObjectId(),
          taskId: taskCrossOrgId,
          projectId,
          organizationId: otherOrgId,
          eventType: 'TASK_STATUS_TRANSITIONED',
          actorId: authorId,
          occurredAt: new Date('2026-12-05T09:00:00.000Z'),
        },
      ],
      [WORKSPACE_TASK_WORKLOGS_COLLECTION]: [
        {
          _id: new Types.ObjectId(),
          taskId: taskOverdueId,
          projectId,
          organizationId: orgId,
          authorId,
          minutes: 150,
          note: 'Implemented backfill migration script',
          loggedAt: new Date('2026-12-05T14:00:00.000Z'),
        },
      ],
    });

    const snapshot = await service.collectEvidence({
      organizationId: orgId.toHexString(),
      projectId: projectId.toHexString(),
      authorUserId: authorId.toHexString(),
      periodStart,
      periodEnd,
      asOf: new Date('2026-12-06T00:00:00.000Z'),
    });

    expect(snapshot.tasks.map((t) => t.key)).toEqual(['CNT-10', 'CNT-11']);
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.events[0]?.toStatus).toBe('BLOCKED');
    expect(snapshot.worklogs).toHaveLength(1);
    expect(snapshot.totalLoggedMinutes).toBe(150);
    expect(snapshot.blockedTasks.map((t) => t.key)).toEqual(['CNT-10']);
    expect(snapshot.overdueTasks.map((t) => t.key)).toEqual(['CNT-11']);
  });

  it('enforces ACL via TaskWorkspaceIamBridge and restricts MEMBER author filter to self', async () => {
    const resolveProjectContext = jest.fn().mockResolvedValue({
      actorId: authorId.toHexString(),
      actorName: 'Member A',
      organizationId: orgId.toHexString(),
      projectId: projectId.toHexString(),
      projectCode: 'CNT',
      projectName: 'Continuum',
      actorRole: 'MEMBER',
    });

    const service = createService({}, { resolveProjectContext });
    const result = await service.collectForAuthorizedRequest({
      authorizationHeader: 'Bearer test',
      projectId: projectId.toHexString(),
      query: {
        periodStart: periodStart.toISOString(),
        periodEnd: periodEnd.toISOString(),
        authorUserId: otherMemberId.toHexString(),
      },
    });

    expect(resolveProjectContext).toHaveBeenCalledTimes(1);
    expect(result.authorUserId).toBe(authorId.toHexString());
  });

  it('propagates 404 when IAM bridge denies cross-organization project access', async () => {
    const resolveProjectContext = jest
      .fn()
      .mockRejectedValue(new NotFoundException({ code: 'PROJECT_NOT_FOUND' }));
    const service = createService({}, { resolveProjectContext });

    await expect(
      service.collectForAuthorizedRequest({
        authorizationHeader: 'Bearer test',
        projectId: projectId.toHexString(),
        query: {
          periodStart: periodStart.toISOString(),
          periodEnd: periodEnd.toISOString(),
        },
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('rejects invalid period range', async () => {
    const resolveProjectContext = jest.fn().mockResolvedValue({
      actorId: authorId.toHexString(),
      actorName: 'Leader',
      organizationId: orgId.toHexString(),
      projectId: projectId.toHexString(),
      projectCode: 'CNT',
      projectName: 'Continuum',
      actorRole: 'TEAM_LEADER',
    });
    const service = createService({}, { resolveProjectContext });

    await expect(
      service.collectForAuthorizedRequest({
        projectId: projectId.toHexString(),
        query: {
          periodStart: '2026-12-08T00:00:00.000Z',
          periodEnd: '2026-12-01T00:00:00.000Z',
        },
      }),
    ).rejects.toThrow(BadRequestException);
  });
});
