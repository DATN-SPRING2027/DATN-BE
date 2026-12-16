import { ConfigService } from '@nestjs/config';
import { NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { WorkNotesAuthorizationService } from './work-notes-authorization.service';

describe('WorkNotesAuthorizationService', () => {
  const userId = new Types.ObjectId().toHexString();
  const organizationId = new Types.ObjectId().toHexString();
  const projectId = new Types.ObjectId().toHexString();
  const taskId = new Types.ObjectId().toHexString();
  let service: WorkNotesAuthorizationService;
  let fetchSpy: jest.SpyInstance;

  const response = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  beforeEach(() => {
    service = new WorkNotesAuthorizationService({
      getOrThrow: () => 'http://iam.internal',
      get: (key: string) =>
        key === 'BACKEND_TIMEOUT_MS' ? 2_000 : 'http://task.internal',
    } as unknown as ConfigService);
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => fetchSpy.mockRestore());

  const scopedTaskResponse = (patch: Record<string, unknown> = {}) => {
    fetchSpy
      .mockResolvedValueOnce(
        response({ id: userId, organizationId, name: 'Author' }),
      )
      .mockResolvedValueOnce(
        response({ id: projectId, organizationId, status: 'ACTIVE' }),
      )
      .mockResolvedValueOnce(response({ canUpdateProject: true }))
      .mockResolvedValueOnce(
        response({
          id: taskId,
          projectId,
          title: 'Existing task',
          description: null,
          status: 'DONE',
          version: 4,
          steps: [],
          ...patch,
        }),
      );
  };

  it.each([
    ['description object', { description: { text: 'lost by projection' } }],
    ['description number', { description: 42 }],
    ['non-string status', { status: 42 }],
    ['blank status', { status: '  ' }],
    ['nonpositive version', { version: 0 }],
    ['fractional version', { version: 1.5 }],
    ['string version', { version: '4' }],
    ['null version', { version: null }],
  ])(
    'marks malformed Task %s as an acquisition error instead of missing authored requirements',
    async (_label, patch) => {
      scopedTaskResponse(patch);
      const actor = await service.resolveTask({}, projectId, taskId);
      expect(actor.taskContextInvalid).toBe(true);
      if (Object.hasOwn(patch, 'version'))
        expect(actor.taskContextVersion).toBeUndefined();
    },
  );

  it('keeps a genuinely sparse authored task valid and preserves the current Task version', async () => {
    scopedTaskResponse();
    expect(await service.resolveTask({}, projectId, taskId)).toMatchObject({
      taskContextInvalid: false,
      taskContextVersion: '4',
      taskContext: {
        title: 'Existing task',
        description: null,
        status: 'DONE',
        steps: [],
      },
    });
  });

  it('resolves Project access and review permission from IAM using the caller session', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        response({ id: userId, organizationId, name: 'Mina Member' }),
      )
      .mockResolvedValueOnce(response({ id: projectId, organizationId }))
      .mockResolvedValueOnce(response({ canUpdateProject: true }));

    const actor = await service.resolveProject(
      {
        authorization: 'Bearer session-proof',
        cookie: '__Host-session=session-proof',
        organizationId,
        requestId: 'request-1',
      },
      projectId,
    );

    expect(actor).toMatchObject({
      userId,
      organizationId,
      projectId,
      canReview: true,
      canConfigure: true,
    });
    const firstCall = fetchSpy.mock.calls[0] as unknown as [
      unknown,
      RequestInit | undefined,
    ];
    const firstRequest = firstCall?.[1] ?? {};
    expect(new Headers(firstRequest.headers).get('authorization')).toBe(
      'Bearer session-proof',
    );
    expect(new Headers(firstRequest.headers).get('cookie')).toBe(
      '__Host-session=session-proof',
    );
    expect(new Headers(firstRequest.headers).get('x-organization-id')).toBe(
      organizationId,
    );
  });

  it('denies Project access when the selected organization scope does not match', async () => {
    fetchSpy.mockResolvedValueOnce(
      response({ id: userId, organizationId, name: 'Mina Member' }),
    );
    await expect(
      service.resolveProject(
        { organizationId: new Types.ObjectId().toHexString() },
        projectId,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('allows a current Organization Manager to review an active Project without Project membership', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        response({
          id: userId,
          organizationId,
          name: 'Manager',
          roles: ['ADMIN'],
        }),
      )
      .mockResolvedValueOnce(
        response({
          id: projectId,
          organizationId,
          status: 'ACTIVE',
          createdAt: '2026-10-01T00:00:00.000Z',
        }),
      )
      .mockResolvedValueOnce(response({}, 403));

    await expect(
      service.resolveProject({ organizationId }, projectId),
    ).resolves.toMatchObject({
      userId,
      organizationId,
      projectId,
      isManager: true,
      isLeader: false,
      canReview: true,
    });
    expect(
      fetchSpy.mock.calls.some(([url]) => String(url).includes('/memberships')),
    ).toBe(false);
  });

  it('does not extend Manager review authority to another Organization', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        response({
          id: userId,
          organizationId,
          name: 'Manager',
          roles: ['ADMIN'],
        }),
      )
      .mockResolvedValueOnce(
        response({
          id: projectId,
          organizationId: new Types.ObjectId().toHexString(),
          status: 'ACTIVE',
        }),
      );
    await expect(service.resolveProject({}, projectId)).rejects.toMatchObject({
      status: 404,
      response: { code: 'PROJECT_NOT_FOUND' },
    });
  });

  it('denies an unprivileged member a task from another Project', async () => {
    const joinedAt = '2026-10-20T00:00:00.000Z';
    fetchSpy
      .mockResolvedValueOnce(
        response({ id: userId, organizationId, name: 'Mina Member' }),
      )
      .mockResolvedValueOnce(
        response({ id: projectId, organizationId, status: 'ACTIVE' }),
      )
      .mockResolvedValueOnce(response({}, 403))
      .mockResolvedValueOnce(
        response({
          data: [{ userId, joinedAt }],
          pagination: { totalPages: 1 },
        }),
      )
      .mockResolvedValueOnce(
        response({
          id: taskId,
          projectId: new Types.ObjectId().toHexString(),
        }),
      );

    await expect(
      service.resolveTask({}, projectId, taskId),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('resolves existing Tasks through the configured Task service route and preserves member joinedAt', async () => {
    const joinedAt = '2026-10-20T00:00:00.000Z';
    fetchSpy
      .mockResolvedValueOnce(
        response({ id: userId, organizationId, name: 'Mina Member' }),
      )
      .mockResolvedValueOnce(
        response({ id: projectId, organizationId, status: 'ACTIVE' }),
      )
      .mockResolvedValueOnce(response({}, 403))
      .mockResolvedValueOnce(
        response({
          data: [{ userId, joinedAt }],
          pagination: { totalPages: 1 },
        }),
      )
      .mockResolvedValueOnce(
        response({
          id: taskId,
          projectId,
          key: 'FE-12',
          title: 'Authentication & session handling',
        }),
      );

    const actor = await service.resolveTask({}, projectId, taskId);

    expect(actor).toMatchObject({
      userId,
      organizationId,
      projectId,
      canReview: false,
      joinedAt,
      taskKey: 'FE-12',
      taskTitle: 'Authentication & session handling',
    });
    const taskCall = fetchSpy.mock.calls[4] as unknown as
      [unknown, RequestInit | undefined] | undefined;
    expect(String(taskCall?.[0])).toBe(
      `http://task.internal/internal/tasks/projects/${projectId}/tasks/${taskId}`,
    );
  });

  it('uses the versioned Task route when the modular monolith is the Task fallback', async () => {
    const joinedAt = '2026-10-20T00:00:00.000Z';
    service = new WorkNotesAuthorizationService({
      getOrThrow: (key: string) =>
        key === 'IAM_SERVICE_URL' ? 'http://monolith.internal' : undefined,
      get: (key: string) => (key === 'BACKEND_TIMEOUT_MS' ? 2_000 : undefined),
    } as unknown as ConfigService);
    fetchSpy
      .mockResolvedValueOnce(
        response({ id: userId, organizationId, name: 'Mina Member' }),
      )
      .mockResolvedValueOnce(
        response({ id: projectId, organizationId, status: 'ACTIVE' }),
      )
      .mockResolvedValueOnce(response({}, 403))
      .mockResolvedValueOnce(
        response({
          data: [{ userId, joinedAt }],
          pagination: { totalPages: 1 },
        }),
      )
      .mockResolvedValueOnce(response({ id: taskId, projectId }));

    await service.resolveTask({}, projectId, taskId);

    const taskCall = fetchSpy.mock.calls[4] as unknown as
      [unknown, RequestInit | undefined] | undefined;
    expect(String(taskCall?.[0])).toBe(
      `http://monolith.internal/api/v1/internal/tasks/projects/${projectId}/tasks/${taskId}`,
    );
  });

  it('denies non-members without review authority and ARCHIVED projects', async () => {
    // 1. Non-member of PUBLIC project: /projects/:id returns 200, /memberships returns 403
    fetchSpy
      .mockResolvedValueOnce(
        response({ id: userId, organizationId, name: 'Outsider' }),
      )
      .mockResolvedValueOnce(
        response({
          id: projectId,
          organizationId,
          visibility: 'PUBLIC',
          status: 'ACTIVE',
        }),
      )
      .mockResolvedValueOnce(response({}, 403))
      .mockResolvedValueOnce(response({}, 403));

    await expect(service.resolveProject({}, projectId)).rejects.toMatchObject({
      status: 404,
      response: { code: 'PROJECT_NOT_FOUND' },
    });

    // 2. An identity without current ADMIN or Project Leader authority is not
    // admitted merely because the directory endpoint can return other members.
    fetchSpy
      .mockResolvedValueOnce(
        response({
          id: userId,
          organizationId,
          name: 'Member',
          roles: ['MEMBER'],
        }),
      )
      .mockResolvedValueOnce(
        response({
          id: projectId,
          organizationId,
          visibility: 'PRIVATE',
          status: 'ACTIVE',
        }),
      )
      .mockResolvedValueOnce(response({}, 403))
      .mockResolvedValueOnce(
        response({
          data: [
            {
              userId: new Types.ObjectId().toHexString(),
              joinedAt: '2026-10-20T00:00:00.000Z',
            },
          ],
          pagination: { totalPages: 1 },
        }),
      );

    await expect(service.resolveProject({}, projectId)).rejects.toMatchObject({
      status: 404,
      response: { code: 'PROJECT_NOT_FOUND' },
    });

    // 3. ARCHIVED project: rejected immediately with 404
    fetchSpy
      .mockResolvedValueOnce(
        response({ id: userId, organizationId, name: 'Mina Member' }),
      )
      .mockResolvedValueOnce(
        response({
          id: projectId,
          organizationId,
          status: 'ARCHIVED',
        }),
      );

    await expect(service.resolveProject({}, projectId)).rejects.toMatchObject({
      status: 404,
      response: { code: 'PROJECT_NOT_FOUND' },
    });
  });

  it('fails closed if project authorization cannot reach IAM', async () => {
    fetchSpy.mockRejectedValue(new Error('connection refused'));
    await expect(service.resolveProject({}, projectId)).rejects.toMatchObject({
      status: 503,
    });
  });

  it('explicitly blocks PLATFORM_OPERATOR (Admin) from accessing project Work Reports', async () => {
    fetchSpy.mockResolvedValueOnce(
      response({
        id: userId,
        organizationId,
        name: 'Platform Admin',
        roles: ['PLATFORM_OPERATOR'],
      }),
    );

    await expect(service.resolveProject({}, projectId)).rejects.toMatchObject({
      status: 403,
      response: { code: 'PLATFORM_OPERATOR_PROJECT_ACCESS_FORBIDDEN' },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent 10-file upload bursts into a single IAM resolution and isolates distinct credentials', async () => {
    const user2Id = new Types.ObjectId().toHexString();
    fetchSpy.mockImplementation((input: unknown, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('authorization');
      if (url.endsWith('/api/v1/auth/me')) {
        return Promise.resolve(
          response({
            id: auth === 'Bearer user-2' ? user2Id : userId,
            organizationId,
            name: auth === 'Bearer user-2' ? 'Second User' : 'Leader One',
          }),
        );
      }
      if (url.endsWith(`/api/v1/iam/projects/${projectId}`)) {
        return Promise.resolve(
          response({ id: projectId, organizationId, status: 'ACTIVE' }),
        );
      }
      if (url.endsWith(`/api/v1/iam/projects/${projectId}/settings-access`)) {
        return Promise.resolve(
          response({ canUpdateProject: auth !== 'Bearer user-2' }),
        );
      }
      if (url.includes(`/api/v1/iam/projects/${projectId}/memberships`)) {
        return Promise.resolve(
          response({
            data: [{ userId: user2Id, joinedAt: '2026-10-20T00:00:00.000Z' }],
            pagination: { totalPages: 1 },
          }),
        );
      }
      return Promise.resolve(response({}, 404));
    });

    const leaderHeaders = {
      authorization: 'Bearer leader-1',
      cookie: '__Host-session=leader-1',
      organizationId,
    };

    // 1. 10 concurrent calls (e.g. batch upload burst) coalesce into 1 IAM lookup (3 fetches)
    const burstActors = await Promise.all(
      Array.from({ length: 10 }, () =>
        service.resolveProject(leaderHeaders, projectId),
      ),
    );
    expect(burstActors).toHaveLength(10);
    expect(burstActors.every((actor) => actor.userId === userId)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    // 2. SEC-AUTH-007: Sequential follow-up requests do NOT reuse a stale 3s cache
    // (revoked memberships take effect immediately while in-flight bursts still coalesce)
    const followUp = await service.resolveProject(leaderHeaders, projectId);
    expect(followUp.userId).toBe(userId);
    expect(fetchSpy).toHaveBeenCalledTimes(6);

    // 3. A different user session is strictly isolated and resolved independently
    const secondUserActor = await service.resolveProject(
      {
        authorization: 'Bearer user-2',
        cookie: '__Host-session=user-2',
        organizationId,
      },
      projectId,
    );
    expect(secondUserActor).toMatchObject({
      userId: user2Id,
      canReview: false,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(10);
  });

  it('extracts taskParentId in resolveTask and resolves readable parent/child Tasks in the same Project', async () => {
    const parentId = new Types.ObjectId().toHexString();
    const childId = new Types.ObjectId().toHexString();
    const wrongProjectTaskId = new Types.ObjectId().toHexString();
    fetchSpy
      .mockResolvedValueOnce(
        response({
          id: userId,
          organizationId,
          name: 'Mina Member',
          roles: ['ADMIN'],
        }),
      )
      .mockResolvedValueOnce(
        response({ id: projectId, organizationId, status: 'ACTIVE' }),
      )
      .mockResolvedValueOnce(response({ canUpdateProject: true }))
      .mockResolvedValueOnce(
        response({
          id: taskId,
          projectId,
          parentId,
          key: 'FE-12',
          title: 'Subtask login',
          status: 'IN_PROGRESS',
        }),
      );

    const actor = await service.resolveTask({}, projectId, taskId);
    expect(actor.taskParentId).toBe(parentId);

    fetchSpy
      .mockResolvedValueOnce(
        response({
          id: parentId,
          projectId,
          key: 'FE-10',
          title: 'Epic authentication',
        }),
      )
      .mockResolvedValueOnce(
        response({
          items: [
            {
              id: childId,
              projectId,
              parentId: taskId,
              key: 'FE-13',
              title: 'Write login unit tests',
            },
            {
              id: wrongProjectTaskId,
              projectId: new Types.ObjectId().toHexString(),
              parentId: taskId,
              key: 'OTHER-1',
              title: 'Wrong project',
            },
          ],
        }),
      );

    const related = await service.resolveRelatedTasks({}, actor, taskId);
    expect(related).toEqual([
      {
        id: parentId,
        key: 'FE-10',
        title: 'Epic authentication',
        relation: 'PARENT',
      },
      {
        id: childId,
        key: 'FE-13',
        title: 'Write login unit tests',
        relation: 'CHILD',
      },
    ]);
  });

  it('degrades gracefully when parent or child Task lookup returns 403/404 or fails transiently', async () => {
    const parentId = new Types.ObjectId().toHexString();
    const childId = new Types.ObjectId().toHexString();
    const actor = {
      userId,
      userName: 'Mina Member',
      organizationId,
      projectId,
      canReview: false,
      canConfigure: false,
      taskParentId: parentId,
    };
    fetchSpy.mockResolvedValueOnce(response({}, 403)).mockResolvedValueOnce(
      response({
        items: [
          {
            id: childId,
            projectId,
            parentId: taskId,
            key: 'FE-14',
            title: 'Accessible child task',
          },
        ],
      }),
    );

    const related = await service.resolveRelatedTasks({}, actor, taskId);
    expect(related).toEqual([
      {
        id: childId,
        key: 'FE-14',
        title: 'Accessible child task',
        relation: 'CHILD',
      },
    ]);
  });

  it('falls back to /internal IAM routes for standalone Gateway IAM and reuses /internal across subsequent calls (PRE-GW-CAP-01)', async () => {
    const memberId = new Types.ObjectId().toHexString();
    fetchSpy.mockImplementation((input: unknown) => {
      const url = String(input);
      if (url.includes('/api/v1/')) {
        return Promise.resolve(response({ message: 'Cannot GET' }, 404));
      }
      if (url.endsWith('/internal/auth/me')) {
        return Promise.resolve(
          response({
            id: userId,
            organizationId,
            name: 'Leader Standalone',
            roles: ['MEMBER'],
          }),
        );
      }
      if (url.endsWith(`/internal/iam/projects/${projectId}`)) {
        return Promise.resolve(
          response({
            id: projectId,
            organizationId,
            status: 'ACTIVE',
            createdAt: '2026-10-01T00:00:00.000Z',
          }),
        );
      }
      if (url.endsWith(`/internal/iam/projects/${projectId}/settings-access`)) {
        return Promise.resolve(response({ canUpdateProject: true }));
      }
      if (url.includes(`/internal/iam/projects/${projectId}/memberships`)) {
        return Promise.resolve(
          response({
            data: [
              {
                userId: memberId,
                joinedAt: '2026-10-10T00:00:00.000Z',
                user: { fullName: 'Mina Member' },
              },
            ],
            pagination: { totalPages: 1 },
          }),
        );
      }
      if (url.endsWith(`/internal/iam/projects/${projectId}/leaders`)) {
        return Promise.resolve(
          response({
            data: [{ userId, fullName: 'Leader Standalone', status: 'ACTIVE' }],
          }),
        );
      }
      return Promise.resolve(response({}, 404));
    });

    const headers = {
      authorization: 'Bearer gw-token',
      organizationId,
    };
    const actor = await service.resolveProject(headers, projectId);
    expect(actor).toMatchObject({
      userId,
      organizationId,
      projectId,
      canReview: true,
      isLeader: true,
    });

    const roster = await service.listActiveRoster(actor, headers);
    expect(roster.members).toHaveLength(1);
    expect(roster.leaders).toHaveLength(1);

    const calledUrls = fetchSpy.mock.calls.map(([url]: [unknown]) =>
      String(url),
    );
    expect(calledUrls).toEqual([
      'http://iam.internal/api/v1/auth/me',
      'http://iam.internal/internal/auth/me',
      `http://iam.internal/internal/iam/projects/${projectId}`,
      `http://iam.internal/internal/iam/projects/${projectId}/settings-access`,
      `http://iam.internal/internal/iam/projects/${projectId}/memberships?page=1&pageSize=100&status=ACTIVE`,
      `http://iam.internal/internal/iam/projects/${projectId}/leaders`,
    ]);
  });

  it('does not retry /internal on a genuine 404 once /api/v1 prefix is confirmed', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        response({
          id: userId,
          organizationId,
          name: 'Monolith User',
          roles: ['MEMBER'],
        }),
      )
      .mockResolvedValueOnce(response({}, 404));

    await expect(service.resolveProject({}, projectId)).rejects.toMatchObject({
      status: 404,
      response: { code: 'PROJECT_NOT_FOUND' },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls.map(([url]: [unknown]) => String(url))).toEqual([
      'http://iam.internal/api/v1/auth/me',
      `http://iam.internal/api/v1/iam/projects/${projectId}`,
    ]);
  });

  it('resolves regular MEMBER joinedAt via iamConnection in standalone gw-capture when /memberships is 403 and fails closed for non-members (PRE-GW-CAP-01)', async () => {
    const joinedAt = new Date('2026-10-05T00:00:00.000Z');
    const findOne = jest
      .fn()
      .mockResolvedValueOnce({ joinedAt })
      .mockResolvedValueOnce(null);
    const mockIamConnection = {
      db: {
        collection: jest.fn().mockReturnValue({ findOne }),
      },
    };
    const standaloneService = new WorkNotesAuthorizationService(
      {
        getOrThrow: () => 'http://iam.internal',
        get: (key: string) =>
          key === 'BACKEND_TIMEOUT_MS' ? 2_000 : 'http://task.internal',
      } as unknown as ConfigService,
      undefined,
      mockIamConnection as unknown as import('mongoose').Connection,
    );

    fetchSpy.mockImplementation((input: unknown) => {
      const url = String(input);
      if (url.includes('/api/v1/')) {
        return Promise.resolve(response({ message: 'Cannot GET' }, 404));
      }
      if (url.endsWith('/internal/auth/me')) {
        return Promise.resolve(
          response({
            id: userId,
            organizationId,
            name: 'Regular Member',
            roles: ['MEMBER'],
          }),
        );
      }
      if (url.endsWith(`/internal/iam/projects/${projectId}`)) {
        return Promise.resolve(
          response({ id: projectId, organizationId, status: 'ACTIVE' }),
        );
      }
      if (url.endsWith(`/internal/iam/projects/${projectId}/settings-access`)) {
        return Promise.resolve(response({}, 403));
      }
      return Promise.resolve(response({}, 403));
    });

    const actor = await standaloneService.resolveProject(
      { authorization: 'Bearer member-tok', organizationId },
      projectId,
    );
    expect(actor).toMatchObject({
      userId,
      organizationId,
      projectId,
      canReview: false,
      joinedAt: joinedAt.toISOString(),
    });
    expect(findOne).toHaveBeenCalledWith(
      {
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        userId: new Types.ObjectId(userId),
        status: 'ACTIVE',
      },
      { projection: { joinedAt: 1, reactivatedAt: 1 } },
    );

    // Non-member or revoked member must fail closed with 404 PROJECT_NOT_FOUND
    await expect(
      standaloneService.resolveProject(
        { authorization: 'Bearer non-member-tok', organizationId },
        projectId,
      ),
    ).rejects.toMatchObject({
      status: 404,
      response: { code: 'PROJECT_NOT_FOUND' },
    });
  });
});
