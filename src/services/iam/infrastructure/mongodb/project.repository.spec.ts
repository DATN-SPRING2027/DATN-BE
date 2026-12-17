import { Types } from 'mongoose';
import type { Connection } from 'mongoose';
import { MongoProjectRepository } from './project.repository';
import { AuthorizationPolicy } from '../../application/authorization/authorization.policy';

const orgId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const userId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const projectId = 'cccccccccccccccccccccccc';
const otherProjectId = 'dddddddddddddddddddddddd';
const roleId = new Types.ObjectId('eeeeeeeeeeeeeeeeeeeeeeee');

function query<T>(value: T) {
  const result = {
    lean: jest.fn(),
    session: jest.fn(),
    exec: jest.fn().mockResolvedValue(value),
  };
  result.lean.mockReturnValue(result);
  result.session.mockReturnValue(result);
  return result;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function fixture(
  options: {
    activeOrganization?: boolean;
    assignmentProjectId?: string | null;
    assignmentCode?: string;
    roleCode?: string;
    permissions?: string[];
    activeProjectId?: string | null;
    projectVisibility?: 'PRIVATE' | 'PUBLIC';
  } = {},
) {
  const assignmentProjectId =
    options.assignmentProjectId === undefined
      ? projectId
      : options.assignmentProjectId;
  const project = {
    _id: new Types.ObjectId(projectId),
    organizationId: new Types.ObjectId(orgId),
    name: 'Example',
    code: 'EX',
    visibility: options.projectVisibility ?? 'PRIVATE',
    status: 'ACTIVE',
    createdBy: new Types.ObjectId(userId),
    createdAt: new Date('2026-09-01T00:00:00Z'),
    updatedAt: new Date('2026-09-01T00:00:00Z'),
  };
  const memberships = {
    exists: jest
      .fn()
      .mockResolvedValue(options.activeOrganization === false ? null : {}),
  };
  const assignments = {
    create: jest.fn().mockResolvedValue([{ _id: new Types.ObjectId() }]),
    find: jest.fn().mockReturnValue(
      query([
        {
          roleId,
          roleCode: options.assignmentCode ?? 'MEMBER',
          projectId:
            assignmentProjectId === null
              ? null
              : new Types.ObjectId(assignmentProjectId),
        },
      ]),
    ),
  };
  const leaderPermissions = [
    'project.read',
    'project.members.list',
    'project.members.add',
    'project.members.remove',
    'project.update',
    'project.visibility.manage',
  ];
  const roles = {
    findOne: jest.fn().mockReturnValue(
      query({
        _id: roleId,
        code: 'TEAM_LEADER',
        permissions: leaderPermissions,
      }),
    ),
    find: jest.fn().mockReturnValue(
      query([
        {
          _id: roleId,
          code: options.roleCode ?? 'MEMBER',
          permissions: options.permissions ?? ['project.read'],
        },
      ]),
    ),
  };
  const projectMemberships = {
    create: jest.fn().mockResolvedValue([{ _id: new Types.ObjectId() }]),
    find: jest.fn().mockReturnValue(
      query(
        options.activeProjectId === null
          ? []
          : [
              {
                projectId: new Types.ObjectId(
                  options.activeProjectId ?? projectId,
                ),
              },
            ],
      ),
    ),
  };
  const teams = { create: jest.fn().mockResolvedValue([]) };
  const projectListQuery = {
    sort: jest.fn(),
    skip: jest.fn(),
    limit: jest.fn(),
    lean: jest.fn(),
    exec: jest.fn().mockResolvedValue([project]),
  };
  projectListQuery.sort.mockReturnValue(projectListQuery);
  projectListQuery.skip.mockReturnValue(projectListQuery);
  projectListQuery.limit.mockReturnValue(projectListQuery);
  projectListQuery.lean.mockReturnValue(projectListQuery);
  const projects = {
    create: jest.fn().mockResolvedValue([{ toObject: () => project }]),
    findOne: jest.fn((filter?: { visibility?: 'PRIVATE' | 'PUBLIC' }) =>
      query(
        filter?.visibility && filter.visibility !== project.visibility
          ? null
          : project,
      ),
    ),
    find: jest.fn().mockReturnValue(projectListQuery),
    countDocuments: jest
      .fn()
      .mockReturnValue({ exec: jest.fn().mockResolvedValue(1) }),
  };
  const audit = { insertOne: jest.fn().mockResolvedValue({}) };
  const session = {
    withTransaction: jest.fn(async (work: () => Promise<void>) => work()),
    endSession: jest.fn().mockResolvedValue(undefined),
  };
  const collection = jest.fn().mockReturnValue(audit);
  const auditConnection = { collection };
  const useDb = jest.fn().mockReturnValue(auditConnection);
  const connection = {
    models: {
      continuum_iam_organization_memberships: memberships,
      continuum_iam_role_assignments: assignments,
      continuum_iam_roles: roles,
      continuum_iam_project_memberships: projectMemberships,
      continuum_iam_teams: teams,
      continuum_iam_projects: projects,
    },
    startSession: jest.fn().mockResolvedValue(session),
    useDb,
  } as unknown as Connection;
  return {
    repository: new MongoProjectRepository(
      new AuthorizationPolicy(),
      connection,
    ),
    memberships,
    assignments,
    roles,
    projectMemberships,
    teams,
    projects,
    projectListQuery,
    audit,
    session,
    connection,
    auditConnection,
    collection,
    useDb,
  };
}

describe('MongoProjectRepository visibility', () => {
  it('applies bounded literal search to visible project names and codes', async () => {
    const { repository, projects } = fixture();

    await repository.listVisible(orgId, userId, {
      page: 1,
      pageSize: 20,
      status: 'ACTIVE',
      q: 'QA.*',
    });

    const findCalls = projects.find.mock.calls as unknown as Array<
      [
        {
          $and: Array<{
            $or: Array<{
              name?: { $regex: string; $options: string };
              code?: { $regex: string; $options: string };
            }>;
          }>;
        },
      ]
    >;
    const filter = findCalls[0]?.[0];
    const byName = filter.$and[0]?.$or[0]?.name;
    const byCode = filter.$and[0]?.$or[1]?.code;
    expect(byName?.$options).toBe('i');
    expect(byName?.$regex).toContain('á');
    expect(byName?.$regex).toContain('\\x{0300}-\\x{036f}');
    expect(byName?.$regex).toContain('\\.');
    expect(byName?.$regex).toContain('\\*');
    expect(byCode).toEqual(byName);
  });

  it('allows organization ADMIN to read metadata without ProjectMembership', async () => {
    const { repository, projects, projectMemberships } = fixture({
      assignmentProjectId: null,
      assignmentCode: 'ADMIN',
      roleCode: 'ADMIN',
      permissions: [],
      activeProjectId: null,
    });
    const found = await repository.findVisible(orgId, userId, projectId);
    expect(found?.id).toBe(projectId);
    expect(projectMemberships.find).toHaveBeenCalled();
    expect(projects.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: new Types.ObjectId(orgId),
      }),
    );
  });

  it('allows a member only with active ProjectMembership and scoped Role permission', async () => {
    const { repository, projectMemberships } = fixture();
    expect((await repository.findVisible(orgId, userId, projectId))?.id).toBe(
      projectId,
    );
    expect(
      await repository.findVisible(orgId, userId, otherProjectId),
    ).toBeNull();
    expect(projectMemberships.find).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'ACTIVE' }),
      expect.any(Object),
    );
  });

  it('allows an active Organization member to read PUBLIC metadata without ProjectMembership', async () => {
    const { repository, projects } = fixture({
      assignmentProjectId: null,
      activeProjectId: null,
      projectVisibility: 'PUBLIC',
    });
    expect((await repository.findVisible(orgId, userId, projectId))?.id).toBe(
      projectId,
    );
    expect(projects.findOne).toHaveBeenCalledWith({
      _id: new Types.ObjectId(projectId),
      organizationId: new Types.ObjectId(orgId),
      visibility: 'PUBLIC',
    });
  });

  it('keeps a PRIVATE Project hidden from an active Organization member outside the Project', async () => {
    const { repository, projects } = fixture({
      assignmentProjectId: null,
      activeProjectId: null,
      projectVisibility: 'PRIVATE',
    });
    projects.findOne.mockReturnValue(query(null));
    expect(await repository.findVisible(orgId, userId, projectId)).toBeNull();
    expect(projects.findOne).toHaveBeenCalledWith({
      _id: new Types.ObjectId(projectId),
      organizationId: new Types.ObjectId(orgId),
      visibility: 'PUBLIC',
    });
  });

  it('does not make PUBLIC Projects visible without ACTIVE OrganizationMembership', async () => {
    const { repository, memberships, projects } = fixture({
      activeOrganization: false,
      projectVisibility: 'PUBLIC',
    });
    expect(await repository.findVisible(orgId, userId, projectId)).toBeNull();
    expect(memberships.exists).toHaveBeenCalledWith({
      organizationId: new Types.ObjectId(orgId),
      userId: new Types.ObjectId(userId),
      status: 'ACTIVE',
    });
    expect(projects.findOne).not.toHaveBeenCalled();
  });

  it('filters list before pagination to the authorized Project IDs and Organization', async () => {
    const { repository, projects } = fixture();
    const result = await repository.listVisible(orgId, userId, {
      page: 2,
      pageSize: 10,
      status: 'ACTIVE',
    });
    expect(result.totalItems).toBe(1);
    const expectedFilter = {
      organizationId: new Types.ObjectId(orgId),
      $or: [
        { visibility: 'PUBLIC' },
        { _id: { $in: [new Types.ObjectId(projectId)] } },
      ],
      status: 'ACTIVE',
    };
    expect(projects.find).toHaveBeenCalledWith(expectedFilter);
    expect(projects.countDocuments).toHaveBeenCalledWith(expectedFilter);
  });

  it('uses one lookahead row instead of counting when total metadata is omitted', async () => {
    const { repository, projects, projectListQuery } = fixture();
    const result = await repository.listVisible(orgId, userId, {
      page: 1,
      pageSize: 2,
      includeTotal: false,
    });

    expect(Array.isArray(result.data)).toBe(true);
    expect('hasMore' in result && result.hasMore).toBe(false);
    expect(result).not.toHaveProperty('totalItems');
    expect(projects.countDocuments).not.toHaveBeenCalled();
    expect(projectListQuery.limit).toHaveBeenCalledWith(3);
  });

  it('trims the lookahead row and reports hasMore for a full page', async () => {
    const { repository, projects } = fixture();
    const rows = [
      {
        _id: new Types.ObjectId(projectId),
        organizationId: new Types.ObjectId(orgId),
        name: 'One',
        code: 'ONE',
        visibility: 'PRIVATE',
        status: 'ACTIVE',
        createdBy: new Types.ObjectId(userId),
        createdAt: new Date('2026-09-01T00:00:00Z'),
        updatedAt: new Date('2026-09-01T00:00:00Z'),
      },
      {
        _id: new Types.ObjectId(otherProjectId),
        organizationId: new Types.ObjectId(orgId),
        name: 'Two',
        code: 'TWO',
        visibility: 'PRIVATE',
        status: 'ACTIVE',
        createdBy: new Types.ObjectId(userId),
        createdAt: new Date('2026-08-01T00:00:00Z'),
        updatedAt: new Date('2026-08-01T00:00:00Z'),
      },
      {
        _id: new Types.ObjectId('ffffffffffffffffffffffff'),
        organizationId: new Types.ObjectId(orgId),
        name: 'Three',
        code: 'THREE',
        visibility: 'PRIVATE',
        status: 'ACTIVE',
        createdBy: new Types.ObjectId(userId),
        createdAt: new Date('2026-07-01T00:00:00Z'),
        updatedAt: new Date('2026-07-01T00:00:00Z'),
      },
    ];
    const listQuery = {
      sort: jest.fn(),
      skip: jest.fn(),
      limit: jest.fn(),
      lean: jest.fn(),
      exec: jest.fn().mockResolvedValue(rows),
    };
    listQuery.sort.mockReturnValue(listQuery);
    listQuery.skip.mockReturnValue(listQuery);
    listQuery.limit.mockReturnValue(listQuery);
    listQuery.lean.mockReturnValue(listQuery);
    projects.find.mockReturnValueOnce(listQuery);

    const result = await repository.listVisible(orgId, userId, {
      page: 1,
      pageSize: 2,
      includeTotal: false,
    });

    expect(result.data.map((row) => row.id)).toEqual([
      projectId,
      otherProjectId,
    ]);
    expect(result).toMatchObject({ hasMore: true });
    expect(projects.countDocuments).not.toHaveBeenCalled();
    expect(listQuery.limit).toHaveBeenCalledWith(3);
  });

  it('loads role assignments and Project memberships concurrently for the read scope', async () => {
    const { repository, assignments, projectMemberships } = fixture();
    const pendingAssignments = deferred<unknown[]>();
    const pendingProjectMemberships = deferred<unknown[]>();
    const assignmentQuery = query<unknown[]>([]);
    const membershipQuery = query<unknown[]>([]);
    assignmentQuery.exec.mockReturnValue(pendingAssignments.promise);
    membershipQuery.exec.mockReturnValue(pendingProjectMemberships.promise);
    assignments.find.mockReturnValueOnce(assignmentQuery);
    projectMemberships.find.mockReturnValueOnce(membershipQuery);

    const result = repository.listVisible(orgId, userId, {
      page: 1,
      pageSize: 20,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(assignments.find).toHaveBeenCalledTimes(1);
    expect(projectMemberships.find).toHaveBeenCalledTimes(1);
    pendingAssignments.resolve([
      {
        roleId,
        roleCode: 'MEMBER',
        projectId: new Types.ObjectId(projectId),
      },
    ]);
    pendingProjectMemberships.resolve([
      { projectId: new Types.ObjectId(projectId) },
    ]);
    const page = await result;
    expect(Array.isArray(page.data)).toBe(true);
  });

  it.each([
    ['inactive organization membership', { activeOrganization: false }],
    ['inactive project membership', { activeProjectId: null }],
    ['missing permission', { permissions: [] }],
    ['mismatched Role code', { roleCode: 'TEAM_LEADER' }],
    ['organization-scoped assignment', { assignmentProjectId: null }],
  ])('denies %s', async (_case, options) => {
    const { repository, projects } = fixture(options);
    expect(await repository.findVisible(orgId, userId, projectId)).toBeNull();
    if (
      'activeOrganization' in options &&
      options.activeOrganization === false
    ) {
      expect(projects.findOne).not.toHaveBeenCalled();
    } else {
      expect(projects.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ visibility: 'PUBLIC' }),
      );
    }
  });
});

describe('MongoProjectRepository creation', () => {
  const input = { name: 'Example', code: 'EX' };

  it('bootstraps the creator as a Project TEAM_LEADER with project permissions in one transaction', async () => {
    const {
      repository,
      projects,
      audit,
      session,
      useDb,
      collection,
      projectMemberships,
      teams,
      assignments,
      roles,
    } = fixture();
    const created = await repository.create(orgId, userId, input);
    expect(created.id).toBe(projectId);
    expect(session.withTransaction).toHaveBeenCalledTimes(1);
    expect(projects.create).toHaveBeenCalledWith(
      [
        {
          organizationId: new Types.ObjectId(orgId),
          name: 'Example',
          code: 'EX',
          visibility: 'PRIVATE',
          status: 'ACTIVE',
          createdBy: new Types.ObjectId(userId),
        },
      ],
      { session },
    );
    expect(roles.findOne).toHaveBeenCalledWith({ code: 'TEAM_LEADER' });
    expect(projectMemberships.create).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          organizationId: new Types.ObjectId(orgId),
          projectId: new Types.ObjectId(projectId),
          userId: new Types.ObjectId(userId),
          status: 'ACTIVE',
        }),
      ],
      { session },
    );
    expect(assignments.create).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          organizationId: new Types.ObjectId(orgId),
          projectId: new Types.ObjectId(projectId),
          userId: new Types.ObjectId(userId),
          roleId,
          roleCode: 'TEAM_LEADER',
          assignedBy: new Types.ObjectId(userId),
        }),
      ],
      { session },
    );
    expect(assignments.create).toHaveBeenCalledTimes(1);
    expect(teams.create).not.toHaveBeenCalled();
    expect(useDb).toHaveBeenCalledWith('continuum_audit', { useCache: true });
    expect(collection).toHaveBeenCalledWith('audit_logs_iam');
    expect(audit.insertOne).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'project.create',
        projectId,
        actorUserId: userId,
      }),
      { session },
    );
    expect(session.endSession).toHaveBeenCalled();
  });

  it('fails closed without a configured TEAM_LEADER role with project permissions', async () => {
    const {
      repository,
      projects,
      projectMemberships,
      assignments,
      audit,
      roles,
      teams,
    } = fixture();
    roles.findOne.mockReturnValue(
      query({
        _id: roleId,
        code: 'TEAM_LEADER',
        permissions: ['project.read'],
      }),
    );

    await expect(repository.create(orgId, userId, input)).rejects.toThrow(
      'Project bootstrap requires a TEAM_LEADER Role with project permissions',
    );
    expect(projects.create).not.toHaveBeenCalled();
    expect(projectMemberships.create).not.toHaveBeenCalled();
    expect(assignments.create).not.toHaveBeenCalled();
    expect(teams.create).not.toHaveBeenCalled();
    expect(audit.insertOne).not.toHaveBeenCalled();
  });

  it('fails closed when the TEAM_LEADER Role is missing', async () => {
    const {
      repository,
      projects,
      projectMemberships,
      assignments,
      audit,
      roles,
      teams,
    } = fixture();
    roles.findOne.mockReturnValue(query(null));

    await expect(repository.create(orgId, userId, input)).rejects.toThrow(
      'Project bootstrap requires a TEAM_LEADER Role with project permissions',
    );
    expect(projects.create).not.toHaveBeenCalled();
    expect(projectMemberships.create).not.toHaveBeenCalled();
    expect(assignments.create).not.toHaveBeenCalled();
    expect(teams.create).not.toHaveBeenCalled();
    expect(audit.insertOne).not.toHaveBeenCalled();
  });

  it('maps unique-code races to 409 without writing an audit event', async () => {
    const { repository, projects, audit, session } = fixture();
    projects.create.mockRejectedValue(
      Object.assign(new Error('duplicate'), { code: 11000 }),
    );
    await expect(repository.create(orgId, userId, input)).rejects.toMatchObject(
      {
        status: 409,
      },
    );
    expect(audit.insertOne).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalled();
  });

  it('fails the mutation if the audit write fails', async () => {
    const { repository, audit, session, projectMemberships, assignments } =
      fixture();
    audit.insertOne.mockRejectedValue(new Error('audit unavailable'));
    await expect(repository.create(orgId, userId, input)).rejects.toThrow(
      'audit unavailable',
    );
    expect(session.withTransaction).toHaveBeenCalledTimes(1);
    expect(projectMemberships.create).toHaveBeenCalled();
    expect(assignments.create).toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalled();
  });

  it('does not report an audit duplicate as a Project code conflict', async () => {
    const { repository, audit } = fixture();
    audit.insertOne.mockRejectedValue(
      Object.assign(new Error('audit duplicate'), { code: 11000 }),
    );
    await expect(repository.create(orgId, userId, input)).rejects.toMatchObject(
      { code: 11000 },
    );
  });

  it('supports PUBLIC visibility and initial memberUserIds in the creation transaction', async () => {
    const memberHex = 'ffffffffffffffffffffffff';
    const {
      repository,
      projects,
      projectMemberships,
      assignments,
      roles,
      memberships,
    } = fixture({ projectVisibility: 'PUBLIC' });
    (memberships as unknown as { find: jest.Mock }).find = jest
      .fn()
      .mockReturnValue(query([{ userId: new Types.ObjectId(memberHex) }]));
    roles.findOne
      .mockReturnValueOnce(
        query({
          _id: roleId,
          code: 'TEAM_LEADER',
          permissions: [
            'project.read',
            'project.members.list',
            'project.members.add',
            'project.members.remove',
            'project.update',
            'project.visibility.manage',
          ],
        }),
      )
      .mockReturnValueOnce(
        query({
          _id: roleId,
          code: 'MEMBER',
          permissions: ['project.read'],
        }),
      );

    const created = await repository.create(orgId, userId, {
      name: 'Example',
      code: 'EX',
      visibility: 'PUBLIC',
      memberUserIds: [memberHex, userId],
    });
    expect(created.visibility).toBe('PUBLIC');
    expect(projects.create).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          visibility: 'PUBLIC',
        }),
      ],
      expect.any(Object),
    );
    expect(projectMemberships.create).toHaveBeenCalledTimes(2);
    expect(assignments.create).toHaveBeenCalledTimes(2);
  });

  it('assigns TEAM_LEADER to leaderUserIds and fails closed when MEMBER role is missing for regular members', async () => {
    const memberHex = 'ffffffffffffffffffffffff';
    const leaderHex = '111111111111111111111111';
    const {
      repository,
      roles,
      memberships,
      projectMemberships,
      assignments,
      session,
      connection,
    } = fixture();
    (memberships as unknown as { find: jest.Mock }).find = jest
      .fn()
      .mockReturnValue(
        query([
          { userId: new Types.ObjectId(memberHex) },
          { userId: new Types.ObjectId(leaderHex) },
        ]),
      );
    (connection.models as Record<string, unknown>).continuum_iam_users = {
      find: jest
        .fn()
        .mockReturnValue(
          query([
            { _id: new Types.ObjectId(memberHex) },
            { _id: new Types.ObjectId(leaderHex) },
          ]),
        ),
    };
    roles.findOne
      .mockReturnValueOnce(
        query({
          _id: roleId,
          code: 'TEAM_LEADER',
          permissions: [
            'project.read',
            'project.members.list',
            'project.members.add',
            'project.members.remove',
            'project.update',
            'project.visibility.manage',
          ],
        }),
      )
      .mockReturnValueOnce(query(null));

    await expect(
      repository.create(orgId, userId, {
        name: 'Example',
        code: 'EX',
        memberUserIds: [memberHex],
        leaderUserIds: [leaderHex],
      }),
    ).rejects.toThrow('Project member bootstrap requires a MEMBER Role');

    const memberRoleId = new Types.ObjectId('222222222222222222222222');
    roles.findOne
      .mockReturnValueOnce(
        query({
          _id: roleId,
          code: 'TEAM_LEADER',
          permissions: [
            'project.read',
            'project.members.list',
            'project.members.add',
            'project.members.remove',
            'project.update',
            'project.visibility.manage',
          ],
        }),
      )
      .mockReturnValueOnce(
        query({
          _id: memberRoleId,
          code: 'MEMBER',
          permissions: ['project.read'],
        }),
      );
    await repository.create(orgId, userId, {
      name: 'Example',
      code: 'EX',
      memberUserIds: [memberHex],
      leaderUserIds: [leaderHex],
    });
    expect(projectMemberships.create).toHaveBeenLastCalledWith(
      [
        expect.objectContaining({
          userId: new Types.ObjectId(memberHex),
          status: 'ACTIVE',
        }),
        expect.objectContaining({
          userId: new Types.ObjectId(leaderHex),
          status: 'ACTIVE',
        }),
      ],
      expect.objectContaining({ session, ordered: true }),
    );
    expect(assignments.create).toHaveBeenLastCalledWith(
      [
        expect.objectContaining({
          userId: new Types.ObjectId(memberHex),
          roleId: memberRoleId,
          roleCode: 'MEMBER',
        }),
        expect.objectContaining({
          userId: new Types.ObjectId(leaderHex),
          roleId,
          roleCode: 'TEAM_LEADER',
        }),
      ],
      expect.objectContaining({ session, ordered: true }),
    );
  });

  it('lists active organization member candidates excluding creator', async () => {
    const candidateHex = 'ffffffffffffffffffffffff';
    const { repository, memberships, assignments, connection } = fixture();
    (memberships as unknown as { find: jest.Mock }).find = jest
      .fn()
      .mockReturnValue(
        query([
          { userId: new Types.ObjectId(userId) },
          { userId: new Types.ObjectId(candidateHex) },
        ]),
      );
    (connection.models as Record<string, unknown>).continuum_iam_users = {
      find: jest.fn().mockReturnValue({
        sort: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue([
          {
            _id: new Types.ObjectId(candidateHex),
            email: 'grace@example.com',
            fullName: 'Grace Hopper',
            avatarUrl: null,
          },
        ]),
      }),
    };
    assignments.find.mockReturnValue(
      query([
        {
          userId: new Types.ObjectId(candidateHex),
          roleCode: 'ADMIN',
        },
      ]),
    );
    const candidates = await repository.listOrganizationMemberCandidates(
      orgId,
      userId,
      'grace',
    );
    expect(candidates).toEqual([
      {
        userId: candidateHex,
        fullName: 'Grace Hopper',
        email: 'grace@example.com',
        avatarUrl: null,
        roleCode: 'ADMIN',
      },
    ]);
  });
});
