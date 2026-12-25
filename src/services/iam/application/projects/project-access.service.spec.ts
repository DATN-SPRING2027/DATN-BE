import type { AuthenticatedIdentity } from '../authentication/authentication.application.service';
import type { ProjectAccessRepository } from './project-access.repository';
import { ProjectAccessService } from './project-access.service';

describe('ProjectAccessService', () => {
  const actor: AuthenticatedIdentity = {
    id: 'user-leader-1',
    organizationId: 'org-1',
    email: 'leader@example.test',
    name: 'Project Leader',
    roles: ['TEAM_LEADER'],
  };
  const projectId = 'proj-1';

  let listMemberCandidates: jest.Mock;
  let browseMemberCandidates: jest.Mock;
  let hasReadAccess: jest.Mock;
  let listMembers: jest.Mock;
  let addMember: jest.Mock;
  let listLeaders: jest.Mock;
  let listLeaderCandidates: jest.Mock;
  let updateSettings: jest.Mock;
  let deleteProject: jest.Mock;
  let service: ProjectAccessService;

  beforeEach(() => {
    listMemberCandidates = jest.fn();
    browseMemberCandidates = jest.fn();
    hasReadAccess = jest.fn().mockResolvedValue(false);
    listMembers = jest.fn();
    addMember = jest.fn();
    listLeaders = jest.fn();
    listLeaderCandidates = jest.fn();
    updateSettings = jest.fn();
    deleteProject = jest.fn();
    const repository: ProjectAccessRepository = {
      changeVisibility: jest.fn(),
      updateSettings,
      deleteProject,
      listLeaders,
      listLeaderCandidates,
      listMembers,
      listMemberCandidates,
      browseMemberCandidates,
      addMember,
      removeMember: jest.fn(),
      assignLeader: jest.fn(),
      changeLeader: jest.fn(),
      revokeLeader: jest.fn(),
    };
    service = new ProjectAccessService(repository, undefined, undefined, {
      hasReadAccess,
    } as never);
  });

  it('delegates Project deletion with trusted organization, actor and project', async () => {
    deleteProject.mockResolvedValue(undefined);
    await expect(
      service.deleteProject(actor, projectId),
    ).resolves.toBeUndefined();
    expect(deleteProject).toHaveBeenCalledWith(
      'org-1',
      'user-leader-1',
      'proj-1',
    );
  });

  it('delegates Project settings updates with trusted organization, actor and project', async () => {
    updateSettings.mockResolvedValue({ id: projectId, name: 'Updated' });
    await expect(
      service.updateSettings(actor, projectId, { name: 'Updated' }),
    ).resolves.toMatchObject({ name: 'Updated' });
    expect(updateSettings).toHaveBeenCalledWith(
      'org-1',
      'user-leader-1',
      'proj-1',
      {
        name: 'Updated',
      },
    );
  });

  it('returns Leader and candidate projections without widening their fields', async () => {
    const leaders = [{ userId: 'user-2', role: 'TEAM_LEADER' as const }];
    const candidates = [{ userId: 'user-3', email: 'candidate@example.test' }];
    listLeaders.mockResolvedValue(leaders);
    listLeaderCandidates.mockResolvedValue(candidates);

    await expect(service.listLeaders(actor, projectId)).resolves.toEqual({
      data: leaders,
    });
    await expect(
      service.listLeaderCandidates(actor, projectId, 'candidate@example.test'),
    ).resolves.toEqual({ data: candidates });
    expect(listLeaders).toHaveBeenCalledWith('org-1', 'proj-1');
    expect(listLeaderCandidates).toHaveBeenCalledWith(
      'org-1',
      'proj-1',
      'candidate@example.test',
    );
  });

  it('delegates listMemberCandidates with actor organizationId and projectId', async () => {
    const candidates = [
      {
        userId: 'user-2',
        email: 'member@example.test',
        fullName: 'Dev Member',
        avatarUrl: null,
        organizationMembershipStatus: 'ACTIVE' as const,
        isProjectMember: false,
      },
    ];
    listMemberCandidates.mockResolvedValue(candidates);

    const result = await service.listMemberCandidates(
      actor,
      projectId,
      'member@example.test',
    );

    expect(listMemberCandidates).toHaveBeenCalledWith(
      'org-1',
      'proj-1',
      'member@example.test',
    );
    expect(result).toEqual({ data: candidates });
  });

  it('lists organization members on a blank search only for organization directory readers', async () => {
    const people = [{ userId: 'user-9' }];
    browseMemberCandidates.mockResolvedValue(people);
    listMemberCandidates.mockResolvedValue([]);

    await expect(
      service.listMemberCandidates(actor, projectId, ' '),
    ).resolves.toEqual({ data: [] });
    expect(browseMemberCandidates).not.toHaveBeenCalled();

    hasReadAccess.mockResolvedValue(true);
    await expect(
      service.listMemberCandidates(actor, projectId),
    ).resolves.toEqual({ data: people });
    expect(hasReadAccess).toHaveBeenLastCalledWith('org-1', 'user-leader-1');
    expect(browseMemberCandidates).toHaveBeenCalledWith('org-1', 'proj-1');

    // MCP keys never browse, and a search never widens to the directory.
    browseMemberCandidates.mockClear();
    await service.listMemberCandidates(
      { ...actor, mcpGrant: {} as never },
      projectId,
    );
    await service.listMemberCandidates(actor, projectId, 'member@example.test');
    expect(browseMemberCandidates).not.toHaveBeenCalled();
  });

  it('passes a blank search through without a term for actors who must search', async () => {
    listMemberCandidates.mockResolvedValue([]);
    await expect(
      service.listMemberCandidates(actor, projectId),
    ).resolves.toEqual({ data: [] });
    await expect(
      service.listMemberCandidates(actor, projectId, '   '),
    ).resolves.toEqual({ data: [] });

    expect(listMemberCandidates).toHaveBeenNthCalledWith(
      1,
      'org-1',
      'proj-1',
      undefined,
    );
    expect(listMemberCandidates).toHaveBeenNthCalledWith(
      2,
      'org-1',
      'proj-1',
      undefined,
    );
  });

  it('delegates listMembers and returns paginated result', async () => {
    listMembers.mockResolvedValue({
      data: [
        {
          id: 'mem-1',
          organizationId: 'org-1',
          projectId: 'proj-1',
          userId: 'user-leader-1',
          status: 'ACTIVE',
          joinedAt: '2026-10-19T00:00:00.000Z',
          user: {
            id: 'user-leader-1',
            email: 'leader@example.test',
            fullName: 'Project Leader',
            avatarUrl: null,
          },
        },
      ],
      totalItems: 1,
    });

    const result = await service.listMembers(actor, projectId, {
      page: 1,
      pageSize: 20,
    });

    expect(listMembers).toHaveBeenCalledWith('org-1', 'proj-1', {
      page: 1,
      pageSize: 20,
    });
    expect(result.pagination).toEqual({
      page: 1,
      pageSize: 20,
      totalItems: 1,
      totalPages: 1,
    });
    expect(result.data).toHaveLength(1);
    expect(result.data[0].user?.email).toBe('leader@example.test');
  });

  it('delegates addMember to repository with actor organizationId and actor id', async () => {
    addMember.mockResolvedValue({
      id: 'mem-2',
      organizationId: 'org-1',
      projectId: 'proj-1',
      userId: 'user-2',
      status: 'ACTIVE',
      joinedAt: '2026-10-19T00:00:00.000Z',
    });

    const result = await service.addMember(actor, projectId, 'user-2');

    expect(addMember).toHaveBeenCalledWith(
      'org-1',
      'user-leader-1',
      'proj-1',
      'user-2',
    );
    expect(result.userId).toBe('user-2');
  });

  it('B05: bumps principal revocation on initial removeMember and safely re-emits on idempotent INACTIVE retry after transient Redis failure', async () => {
    const removeMember = jest
      .fn()
      .mockResolvedValueOnce({ userId: 'user-9', alreadyInactive: false })
      .mockResolvedValueOnce({ userId: 'user-9', alreadyInactive: true });
    const bumpProjectUser = jest
      .fn()
      .mockRejectedValueOnce(new Error('REDIS_TRANSIENT_FAILURE'))
      .mockResolvedValueOnce(2);
    const notifyProjectMemberRemoved = jest.fn().mockResolvedValue(undefined);
    const repository: ProjectAccessRepository = {
      changeVisibility: jest.fn(),
      updateSettings: jest.fn(),
      deleteProject: jest.fn(),
      listLeaders: jest.fn(),
      listLeaderCandidates: jest.fn(),
      listMembers: jest.fn(),
      listMemberCandidates: jest.fn(),
      browseMemberCandidates: jest.fn(),
      addMember: jest.fn(),
      removeMember,
      assignLeader: jest.fn(),
      changeLeader: jest.fn(),
      revokeLeader: jest.fn(),
    };
    const svc = new ProjectAccessService(
      repository,
      { notifyProjectMemberRemoved } as never,
      { bumpProjectUser } as never,
    );

    // Attempt 1: MongoDB commits INACTIVE, Redis bump fails transiently
    await expect(svc.removeMember(actor, projectId, 'mem-9')).rejects.toThrow(
      'REDIS_TRANSIENT_FAILURE',
    );
    expect(bumpProjectUser).toHaveBeenCalledTimes(1);
    expect(bumpProjectUser).toHaveBeenLastCalledWith(projectId, 'user-9');

    // Attempt 2: Idempotent retry on INACTIVE membership still re-emits TB4 revocation
    await expect(
      svc.removeMember(actor, projectId, 'mem-9'),
    ).resolves.toBeUndefined();
    expect(bumpProjectUser).toHaveBeenCalledTimes(2);
    expect(bumpProjectUser).toHaveBeenLastCalledWith(projectId, 'user-9');
    expect(notifyProjectMemberRemoved).toHaveBeenCalledTimes(1);
  });
});
