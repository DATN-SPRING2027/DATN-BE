import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Types, type Connection } from 'mongoose';
import type {
  AuthenticatedIdentity,
  AuthenticationApplicationService,
} from '../../iam/application/authentication/authentication.application.service';
import { HandoverIamScopeService } from '../../iam/application/projects/handover-iam-scope.service';
import { HandoverOffboardingController } from '../controllers/handover-offboarding.controller';
import { HandoverOffboardingService } from './handover-offboarding.service';
import type { HandoverRepository } from './handover.repository';

type Doc = Record<string, unknown>;

function oid(): Types.ObjectId {
  return new Types.ObjectId();
}

function matchesFilter(doc: Doc, filter: Doc): boolean {
  for (const [key, expected] of Object.entries(filter)) {
    const actual = doc[key];
    if (expected === null) {
      if (actual !== null && actual !== undefined) return false;
      continue;
    }
    if (expected instanceof Types.ObjectId) {
      if (
        !(actual instanceof Types.ObjectId) ||
        actual.toHexString() !== expected.toHexString()
      ) {
        return false;
      }
      continue;
    }
    if (
      typeof expected === 'object' &&
      expected !== null &&
      '$in' in expected &&
      Array.isArray((expected as { $in: unknown[] }).$in)
    ) {
      const list = (expected as { $in: unknown[] }).$in;
      const matched = list.some((item) => {
        if (item === null || item === undefined) {
          return actual === null || actual === undefined;
        }
        if (
          item instanceof Types.ObjectId &&
          actual instanceof Types.ObjectId
        ) {
          return item.toHexString() === actual.toHexString();
        }
        return actual === item;
      });
      if (!matched) return false;
      continue;
    }
    if (actual !== expected) return false;
  }
  return true;
}

interface FakeIamDbFixture {
  users?: Doc[];
  organization_memberships?: Doc[];
  project_memberships?: Doc[];
  role_assignments?: Doc[];
  projects?: Doc[];
}

function createFakeIamConnection(fixture: FakeIamDbFixture) {
  const collections: Record<string, Doc[]> = {
    users: fixture.users ?? [],
    organization_memberships: fixture.organization_memberships ?? [],
    project_memberships: fixture.project_memberships ?? [],
    role_assignments: fixture.role_assignments ?? [],
    projects: fixture.projects ?? [],
  };

  const findOneCalls: Array<{ collection: string; filter: Doc }> = [];
  const findCalls: Array<{
    collection: string;
    filter: Doc;
    options?: Record<string, unknown>;
  }> = [];

  const db = {
    collection: (name: string) => ({
      findOne: jest.fn((filter: Doc) => {
        findOneCalls.push({ collection: name, filter });
        const rows = collections[name] ?? [];
        return Promise.resolve(
          rows.find((row) => matchesFilter(row, filter)) ?? null,
        );
      }),
      find: jest.fn((filter: Doc, options?: Record<string, unknown>) => {
        findCalls.push({ collection: name, filter, options });
        const rows = (collections[name] ?? []).filter((row) =>
          matchesFilter(row, filter),
        );
        return {
          toArray: jest.fn(() => Promise.resolve(rows)),
        };
      }),
    }),
  };

  return {
    connection: { db } as unknown as Connection,
    findOneCalls,
    findCalls,
  };
}

function createMockHandoversRepo(rows: Doc[]) {
  const selectSpy = jest.fn();
  const sortSpy = jest.fn();
  const limitSpy = jest.fn();
  const leanSpy = jest.fn();
  const execSpy = jest.fn(() => Promise.resolve(rows));

  const chain = {
    select: (spec: Record<string, 0 | 1>) => {
      selectSpy(spec);
      return chain;
    },
    sort: (spec: Record<string, 1 | -1>) => {
      sortSpy(spec);
      return chain;
    },
    limit: (n: number) => {
      limitSpy(n);
      return chain;
    },
    session: () => chain,
    lean: () => {
      leanSpy();
      return { exec: execSpy, cursor: () => rows };
    },
    exec: execSpy,
  };

  const findSpy = jest.fn(() => chain);

  const repository = {
    handovers: {
      find: findSpy,
    },
  } as unknown as HandoverRepository;

  return {
    repository,
    findSpy,
    selectSpy,
    sortSpy,
    limitSpy,
    leanSpy,
    execSpy,
  };
}

function createHarness(input: {
  actor?: AuthenticatedIdentity | Error;
  iam: FakeIamDbFixture;
  openHandovers?: Doc[];
  redis?: { consumeRateLimit: jest.Mock };
}) {
  const { connection, findOneCalls, findCalls } = createFakeIamConnection(
    input.iam,
  );
  const getCurrentIdentity = jest.fn(() => {
    if (input.actor instanceof Error) {
      return Promise.reject(input.actor);
    }
    if (!input.actor) {
      return Promise.reject(
        new UnauthorizedException({
          code: 'AUTHENTICATION_FAILED',
          message: 'Authentication failed.',
        }),
      );
    }
    return Promise.resolve(input.actor);
  });

  const authService = {
    getCurrentIdentity,
  } as unknown as AuthenticationApplicationService;

  const iamScope = new HandoverIamScopeService(authService, connection);
  const repoMock = createMockHandoversRepo(input.openHandovers ?? []);
  const service = new HandoverOffboardingService(
    repoMock.repository,
    iamScope,
    input.redis as never,
  );

  return {
    iamScope,
    service,
    repoMock,
    findOneCalls,
    findCalls,
    getCurrentIdentity,
  };
}

describe('G03 Handover-Aware IAM Offboarding Safe Metadata Bridge', () => {
  it('returns safe aggregate counts, visibleProjects, and restricted coordinatorRecoveryRefs with ZERO private project or content leak', async () => {
    const orgId = oid();
    const adminId = oid();
    const targetId = oid();
    const otherDepartingId = oid();
    const successorId = oid();
    const leaderId = oid();

    const publicProjectId = oid();
    const privateProjectId = oid();
    const memberPrivateProjectId = oid();

    const handoverPublicDeparting = oid();
    const handoverPrivateDepartingPending = oid();
    const handoverPrivateCoordinator = oid();
    const handoverMemberPrivateSuccessor = oid();

    const adminActor: AuthenticatedIdentity = {
      id: adminId.toHexString(),
      email: 'admin@acme.test',
      name: 'Org Admin',
      organizationId: orgId.toHexString(),
      roles: ['ADMIN'],
    };

    const { service, repoMock, findCalls } = createHarness({
      actor: adminActor,
      iam: {
        users: [{ _id: adminId, status: 'ACTIVE' }],
        organization_memberships: [
          { organizationId: orgId, userId: adminId, status: 'ACTIVE' },
          { organizationId: orgId, userId: targetId, status: 'ACTIVE' },
        ],
        role_assignments: [
          {
            organizationId: orgId,
            projectId: null,
            userId: adminId,
            roleCode: 'ADMIN',
          },
          // Admin is TEAM_LEADER in memberPrivateProjectId, NOT a member of privateProjectId,
          // and NOT a leader in publicProjectId.
          {
            organizationId: orgId,
            projectId: memberPrivateProjectId,
            userId: adminId,
            roleCode: 'TEAM_LEADER',
          },
          {
            organizationId: orgId,
            projectId: privateProjectId,
            userId: targetId,
            roleCode: 'TEAM_LEADER',
          },
        ],
        project_memberships: [
          {
            organizationId: orgId,
            projectId: publicProjectId,
            userId: targetId,
            status: 'ACTIVE',
          },
          {
            organizationId: orgId,
            projectId: privateProjectId,
            userId: targetId,
            status: 'ACTIVE',
          },
          {
            organizationId: orgId,
            projectId: memberPrivateProjectId,
            userId: targetId,
            status: 'ACTIVE',
          },
          // Admin is an active member ONLY of memberPrivateProjectId
          {
            organizationId: orgId,
            projectId: memberPrivateProjectId,
            userId: adminId,
            status: 'ACTIVE',
          },
        ],
        projects: [
          {
            _id: publicProjectId,
            organizationId: orgId,
            code: 'PUB1',
            name: 'Public Platform',
            visibility: 'PUBLIC',
            status: 'ACTIVE',
          },
          {
            _id: privateProjectId,
            organizationId: orgId,
            code: 'SECRET-MA',
            name: 'Confidential Acquisition Alpha',
            visibility: 'PRIVATE',
            status: 'ACTIVE',
          },
          {
            _id: memberPrivateProjectId,
            organizationId: orgId,
            code: 'PRIV-SHARED',
            name: 'Shared Private Ops',
            visibility: 'PRIVATE',
            status: 'ACTIVE',
          },
        ],
      },
      openHandovers: [
        {
          _id: handoverPublicDeparting,
          projectId: publicProjectId,
          departingUserId: targetId.toHexString(),
          assignedLeaderId: leaderId.toHexString(),
          successorUserId: successorId.toHexString(),
          title: 'SENSITIVE HANDOVER TITLE MUST NEVER LEAK',
        },
        {
          _id: handoverPrivateDepartingPending,
          projectId: privateProjectId,
          departingUserId: targetId.toHexString(),
          assignedLeaderId: leaderId.toHexString(),
          successorUserId: null,
          title: 'SECRET M&A DEPARTURE DETAILS',
        },
        {
          _id: handoverPrivateCoordinator,
          projectId: privateProjectId,
          departingUserId: otherDepartingId.toHexString(),
          assignedLeaderId: targetId.toHexString(),
          successorUserId: successorId.toHexString(),
          title: 'SECRET COORDINATOR HANDOVER',
        },
        {
          _id: handoverMemberPrivateSuccessor,
          projectId: memberPrivateProjectId,
          departingUserId: otherDepartingId.toHexString(),
          assignedLeaderId: adminId.toHexString(),
          successorUserId: targetId.toHexString(),
        },
      ],
    });

    const summary = await service.getMemberOffboardingSummary(
      orgId.toHexString(),
      targetId.toHexString(),
      { authorization: 'Bearer valid-jwt' },
    );

    expect(summary.organizationId).toBe(orgId.toHexString());
    expect(summary.targetUserId).toBe(targetId.toHexString());
    expect(Number.isNaN(Date.parse(summary.checkedAt))).toBe(false);

    expect(summary.counts).toEqual({
      openAsDepartingCount: 2,
      pendingSuccessorCount: 1,
      openAsCoordinatorCount: 1,
      openAsSuccessorCount: 1,
      activeProjectCount: 3,
      // memberPrivateProjectId has no open departing handover for targetId
      activeProjectsWithoutOpenHandoverCount: 1,
      hiddenPrivateProjectCount: 1,
    });

    expect(summary.visibleProjects).toEqual([
      {
        projectId: memberPrivateProjectId.toHexString(),
        key: 'PRIV-SHARED',
        name: 'Shared Private Ops',
        openAsDepartingCount: 0,
        pendingSuccessorCount: 0,
        openAsCoordinatorCount: 0,
        openAsSuccessorCount: 1,
        openHandoverIds: [handoverMemberPrivateSuccessor.toHexString()],
        // Caller is active TEAM_LEADER in memberPrivateProjectId AND target has 0 open departing handover
        canInitiateHandover: true,
        canOpenHandoverWorkspace: true,
      },
      {
        projectId: publicProjectId.toHexString(),
        key: 'PUB1',
        name: 'Public Platform',
        openAsDepartingCount: 1,
        pendingSuccessorCount: 0,
        openAsCoordinatorCount: 0,
        openAsSuccessorCount: 0,
        openHandoverIds: [handoverPublicDeparting.toHexString()],
        canInitiateHandover: false,
        canOpenHandoverWorkspace: true,
      },
    ]);

    expect(summary.coordinatorRecoveryRefs).toEqual([
      {
        projectId: privateProjectId.toHexString(),
        handoverId: handoverPrivateCoordinator.toHexString(),
        isRestrictedProject: true,
      },
    ]);

    // STRICT ZERO-LEAK GUARANTEE: private project name/code and handover titles must NEVER appear anywhere
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('SECRET-MA');
    expect(serialized).not.toContain('Confidential Acquisition Alpha');
    expect(serialized).not.toContain('SENSITIVE HANDOVER TITLE');
    expect(serialized).not.toContain('SECRET M&A DEPARTURE DETAILS');
    expect(serialized).not.toContain('SECRET COORDINATOR HANDOVER');
    // Private departing handover ID must NOT leak into visibleProjects or coordinatorRecoveryRefs
    expect(serialized).not.toContain(
      handoverPrivateDepartingPending.toHexString(),
    );

    // ZERO N+1 GUARANTEE: exactly 1 bounded metadata-only Handover query + bounded batch IAM queries
    expect(repoMock.findSpy).toHaveBeenCalledTimes(1);
    expect(repoMock.selectSpy).toHaveBeenCalledWith({
      _id: 1,
      projectId: 1,
      departingUserId: 1,
      assignedLeaderId: 1,
      successorUserId: 1,
    });
    expect(repoMock.limitSpy).not.toHaveBeenCalled();
    expect(findCalls.map((c) => c.collection).sort()).toEqual([
      'project_memberships',
      'project_memberships',
      'projects',
      'role_assignments',
      'role_assignments',
    ]);
  });

  it('tracks pendingSuccessorCount accurately when departing handover has null successorUserId', async () => {
    const orgId = oid();
    const adminId = oid();
    const targetId = oid();
    const projectId = oid();
    const handoverId = oid();

    const { service } = createHarness({
      actor: {
        id: adminId.toHexString(),
        email: 'admin@acme.test',
        name: 'Admin',
        organizationId: orgId.toHexString(),
        roles: ['ADMIN'],
      },
      iam: {
        users: [{ _id: adminId, status: 'ACTIVE' }],
        organization_memberships: [
          { organizationId: orgId, userId: adminId, status: 'ACTIVE' },
          { organizationId: orgId, userId: targetId, status: 'ACTIVE' },
        ],
        role_assignments: [
          {
            organizationId: orgId,
            projectId: null,
            userId: adminId,
            roleCode: 'ADMIN',
          },
          {
            organizationId: orgId,
            projectId,
            userId: adminId,
            roleCode: 'TEAM_LEADER',
          },
        ],
        project_memberships: [
          {
            organizationId: orgId,
            projectId,
            userId: targetId,
            status: 'ACTIVE',
          },
          {
            organizationId: orgId,
            projectId,
            userId: adminId,
            status: 'ACTIVE',
          },
        ],
        projects: [
          {
            _id: projectId,
            organizationId: orgId,
            code: 'CORE',
            name: 'Core Engineering',
            visibility: 'PRIVATE',
            status: 'ACTIVE',
          },
        ],
      },
      openHandovers: [
        {
          _id: handoverId,
          projectId,
          departingUserId: targetId.toHexString(),
          assignedLeaderId: adminId.toHexString(),
          successorUserId: null,
        },
      ],
    });

    const summary = await service.getMemberOffboardingSummary(
      orgId.toHexString(),
      targetId.toHexString(),
      { authorization: 'Bearer valid-jwt' },
    );

    expect(summary.counts).toEqual({
      openAsDepartingCount: 1,
      pendingSuccessorCount: 1,
      openAsCoordinatorCount: 0,
      openAsSuccessorCount: 0,
      activeProjectCount: 1,
      activeProjectsWithoutOpenHandoverCount: 0,
      hiddenPrivateProjectCount: 0,
    });
    expect(summary.visibleProjects[0]).toMatchObject({
      projectId: projectId.toHexString(),
      key: 'CORE',
      openAsDepartingCount: 1,
      pendingSuccessorCount: 1,
      openHandoverIds: [handoverId.toHexString()],
      canInitiateHandover: false,
      canOpenHandoverWorkspace: true,
    });
    expect(summary.coordinatorRecoveryRefs).toEqual([]);
  });

  it.each([0, 499, 500, 501, 1000])(
    'counts all roles while bounding references for %i rows',
    async (size) => {
      const orgId = oid();
      const adminId = oid();
      const targetId = oid();
      const publicProjId = oid();
      const privateProjId = oid();
      const ids = Array.from({ length: size }, () => oid());

      const { service, repoMock } = createHarness({
        actor: {
          id: adminId.toHexString(),
          email: 'admin@acme.test',
          name: 'Admin',
          organizationId: orgId.toHexString(),
          roles: ['ADMIN'],
        },
        iam: {
          users: [{ _id: adminId, status: 'ACTIVE' }],
          organization_memberships: [
            { organizationId: orgId, userId: adminId, status: 'ACTIVE' },
            { organizationId: orgId, userId: targetId, status: 'ACTIVE' },
          ],
          role_assignments: [
            {
              organizationId: orgId,
              projectId: null,
              userId: adminId,
              roleCode: 'ADMIN',
            },
            {
              organizationId: orgId,
              projectId: publicProjId,
              userId: adminId,
              roleCode: 'TEAM_LEADER',
            },
          ],
          project_memberships: [
            {
              organizationId: orgId,
              projectId: publicProjId,
              userId: targetId,
              status: 'ACTIVE',
            },
            {
              organizationId: orgId,
              projectId: privateProjId,
              userId: targetId,
              status: 'ACTIVE',
            },
            {
              organizationId: orgId,
              projectId: publicProjId,
              userId: adminId,
              status: 'ACTIVE',
            },
          ],
          projects: [
            {
              _id: publicProjId,
              organizationId: orgId,
              code: 'PUB',
              name: 'Public App',
              visibility: 'PUBLIC',
              status: 'ACTIVE',
            },
            {
              _id: privateProjId,
              organizationId: orgId,
              code: 'VAULT',
              name: 'Private Vault',
              visibility: 'PRIVATE',
              status: 'ACTIVE',
            },
          ],
        },
        openHandovers: ids.map((_id, i) => ({
          _id,
          projectId: publicProjId,
          assignedLeaderId: targetId.toHexString(),
          departingUserId:
            i >= 500 ? targetId.toHexString() : adminId.toHexString(),
          successorUserId: ' ',
        })),
      });

      const summary = await service.getMemberOffboardingSummary(
        orgId.toHexString(),
        targetId.toHexString(),
        { authorization: 'Bearer valid-jwt' },
      );

      const departing = Math.max(0, size - 500);
      expect(summary.counts).toEqual({
        openAsDepartingCount: departing,
        pendingSuccessorCount: departing,
        openAsCoordinatorCount: size,
        openAsSuccessorCount: 0,
        activeProjectCount: 2,
        activeProjectsWithoutOpenHandoverCount: departing ? 1 : 2,
        hiddenPrivateProjectCount: 1,
      });
      expect(summary.visibleProjects).toEqual([
        {
          projectId: publicProjId.toHexString(),
          key: 'PUB',
          name: 'Public App',
          openAsDepartingCount: departing,
          pendingSuccessorCount: departing,
          openAsCoordinatorCount: size,
          openAsSuccessorCount: 0,
          openHandoverIds: ids.slice(0, 500).map((id) => id.toHexString()),
          canInitiateHandover: departing === 0,
          canOpenHandoverWorkspace: true,
        },
      ]);
      expect(summary.coordinatorRecoveryRefs).toEqual([]);
      expect(JSON.stringify(summary)).not.toContain('VAULT');
      expect(JSON.stringify(summary)).not.toContain('Private Vault');
      expect(repoMock.findSpy).toHaveBeenCalledTimes(1);
    },
  );

  it('denies non-admin callers (MEMBER and Project TEAM_LEADER without Org ADMIN) with 403 and never leaks target existence', async () => {
    const orgId = oid();
    const projectLeaderId = oid();
    const projectId = oid();
    const nonExistentTargetId = oid();

    const { service, repoMock } = createHarness({
      actor: {
        id: projectLeaderId.toHexString(),
        email: 'leader@acme.test',
        name: 'Project Leader Only',
        organizationId: orgId.toHexString(),
        roles: ['MEMBER'],
      },
      iam: {
        users: [{ _id: projectLeaderId, status: 'ACTIVE' }],
        organization_memberships: [
          { organizationId: orgId, userId: projectLeaderId, status: 'ACTIVE' },
        ],
        role_assignments: [
          // Project TEAM_LEADER only — NO org-level ADMIN role!
          {
            organizationId: orgId,
            projectId,
            userId: projectLeaderId,
            roleCode: 'TEAM_LEADER',
          },
        ],
      },
    });

    await expect(
      service.getMemberOffboardingSummary(
        orgId.toHexString(),
        nonExistentTargetId.toHexString(),
        { authorization: 'Bearer valid-jwt' },
      ),
    ).rejects.toThrow(ForbiddenException);

    // Must reject with 403 BEFORE querying Handover repository
    expect(repoMock.findSpy).not.toHaveBeenCalled();
  });

  it('denies demoted or suspended Org Admin even if JWT still carries ADMIN claim (server-side DB check)', async () => {
    const orgId = oid();
    const suspendedAdminId = oid();
    const targetId = oid();

    const { service, repoMock } = createHarness({
      actor: {
        id: suspendedAdminId.toHexString(),
        email: 'former-admin@acme.test',
        name: 'Former Admin',
        organizationId: orgId.toHexString(),
        roles: ['ADMIN'],
      },
      iam: {
        users: [{ _id: suspendedAdminId, status: 'ACTIVE' }],
        organization_memberships: [
          // Suspended org membership!
          {
            organizationId: orgId,
            userId: suspendedAdminId,
            status: 'SUSPENDED',
          },
          { organizationId: orgId, userId: targetId, status: 'ACTIVE' },
        ],
        role_assignments: [
          {
            organizationId: orgId,
            projectId: null,
            userId: suspendedAdminId,
            roleCode: 'ADMIN',
          },
        ],
      },
    });

    await expect(
      service.getMemberOffboardingSummary(
        orgId.toHexString(),
        targetId.toHexString(),
        { authorization: 'Bearer stale-jwt' },
      ),
    ).rejects.toThrow(ForbiddenException);

    expect(repoMock.findSpy).not.toHaveBeenCalled();
  });

  it('returns 404 for cross-org target user with zero cross-org existence leak', async () => {
    const orgA = oid();
    const orgB = oid();
    const adminA = oid();
    const userInOrgB = oid();

    const { service, repoMock } = createHarness({
      actor: {
        id: adminA.toHexString(),
        email: 'admin@orga.test',
        name: 'Admin A',
        organizationId: orgA.toHexString(),
        roles: ['ADMIN'],
      },
      iam: {
        users: [{ _id: adminA, status: 'ACTIVE' }],
        organization_memberships: [
          { organizationId: orgA, userId: adminA, status: 'ACTIVE' },
          // Target belongs ONLY to orgB, NOT orgA!
          { organizationId: orgB, userId: userInOrgB, status: 'ACTIVE' },
        ],
        role_assignments: [
          {
            organizationId: orgA,
            projectId: null,
            userId: adminA,
            roleCode: 'ADMIN',
          },
        ],
      },
    });

    await expect(
      service.getMemberOffboardingSummary(
        orgA.toHexString(),
        userInOrgB.toHexString(),
        { authorization: 'Bearer valid-jwt' },
      ),
    ).rejects.toThrow(NotFoundException);

    expect(repoMock.findSpy).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated requests with 401 and cross-org organizationId param with 403', async () => {
    const orgA = oid();
    const orgB = oid();
    const adminA = oid();
    const targetId = oid();

    const unauth = createHarness({ iam: {} });
    await expect(
      unauth.service.getMemberOffboardingSummary(
        orgA.toHexString(),
        targetId.toHexString(),
        {},
      ),
    ).rejects.toThrow(UnauthorizedException);
    expect(unauth.repoMock.findSpy).not.toHaveBeenCalled();

    const crossOrg = createHarness({
      actor: {
        id: adminA.toHexString(),
        email: 'admin@orga.test',
        name: 'Admin A',
        organizationId: orgA.toHexString(),
        roles: ['ADMIN'],
      },
      iam: {
        users: [{ _id: adminA, status: 'ACTIVE' }],
        organization_memberships: [
          { organizationId: orgA, userId: adminA, status: 'ACTIVE' },
        ],
        role_assignments: [
          {
            organizationId: orgA,
            projectId: null,
            userId: adminA,
            roleCode: 'ADMIN',
          },
        ],
      },
    });

    await expect(
      crossOrg.service.getMemberOffboardingSummary(
        orgB.toHexString(),
        targetId.toHexString(),
        { authorization: 'Bearer valid-jwt' },
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(crossOrg.repoMock.findSpy).not.toHaveBeenCalled();
  });

  it('validates ObjectId params (400), rejects project-scoped MCP keys (403), and detects org header mismatch (409)', async () => {
    const orgId = oid();
    const otherOrgId = oid();
    const adminId = oid();
    const targetId = oid();

    const { service } = createHarness({
      actor: {
        id: adminId.toHexString(),
        email: 'admin@acme.test',
        name: 'Admin',
        organizationId: orgId.toHexString(),
        roles: ['ADMIN'],
      },
      iam: {},
    });

    await expect(
      service.getMemberOffboardingSummary('not-an-id', targetId.toHexString(), {
        authorization: 'Bearer valid-jwt',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.getMemberOffboardingSummary(orgId.toHexString(), 'bad-user-id', {
        authorization: 'Bearer valid-jwt',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.getMemberOffboardingSummary(
        orgId.toHexString(),
        targetId.toHexString(),
        {
          authorization: 'Bearer valid-jwt',
          expectedOrganizationId: otherOrgId.toHexString(),
        },
      ),
    ).rejects.toThrow(ConflictException);

    const mcpScoped = createHarness({
      actor: {
        id: adminId.toHexString(),
        email: 'admin@acme.test',
        name: 'Admin',
        organizationId: orgId.toHexString(),
        roles: ['ADMIN'],
        mcpGrant: {
          keyId: oid().toHexString(),
          scope: 'PROJECT_SCOPED' as never,
          allowedProjectIds: [oid().toHexString()],
        },
      },
      iam: {
        users: [{ _id: adminId, status: 'ACTIVE' }],
        organization_memberships: [
          { organizationId: orgId, userId: adminId, status: 'ACTIVE' },
          { organizationId: orgId, userId: targetId, status: 'ACTIVE' },
        ],
        role_assignments: [
          {
            organizationId: orgId,
            projectId: null,
            userId: adminId,
            roleCode: 'ADMIN',
          },
        ],
      },
    });

    await expect(
      mcpScoped.service.getMemberOffboardingSummary(
        orgId.toHexString(),
        targetId.toHexString(),
        { authorization: 'Bearer ctm_mcp_key' },
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('supports post-offboarding historical recovery checks when target org membership is already SUSPENDED or REMOVED', async () => {
    const orgId = oid();
    const adminId = oid();
    const removedTargetId = oid();
    const projectId = oid();
    const openHandoverId = oid();

    const { service } = createHarness({
      actor: {
        id: adminId.toHexString(),
        email: 'admin@acme.test',
        name: 'Admin',
        organizationId: orgId.toHexString(),
        roles: ['ADMIN'],
      },
      iam: {
        users: [{ _id: adminId, status: 'ACTIVE' }],
        organization_memberships: [
          { organizationId: orgId, userId: adminId, status: 'ACTIVE' },
          {
            organizationId: orgId,
            userId: removedTargetId,
            status: 'SUSPENDED',
          },
        ],
        role_assignments: [
          {
            organizationId: orgId,
            projectId: null,
            userId: adminId,
            roleCode: 'ADMIN',
          },
        ],
        project_memberships: [],
      },
      openHandovers: [
        {
          _id: openHandoverId,
          projectId,
          departingUserId: removedTargetId.toHexString(),
          assignedLeaderId: removedTargetId.toHexString(),
          successorUserId: null,
        },
      ],
    });

    const summary = await service.getMemberOffboardingSummary(
      orgId.toHexString(),
      removedTargetId.toHexString(),
      { authorization: 'Bearer valid-jwt' },
    );

    expect(summary.counts).toEqual({
      openAsDepartingCount: 1,
      pendingSuccessorCount: 1,
      openAsCoordinatorCount: 1,
      openAsSuccessorCount: 0,
      activeProjectCount: 0,
      activeProjectsWithoutOpenHandoverCount: 0,
      hiddenPrivateProjectCount: 0,
    });
    expect(summary.visibleProjects).toEqual([]);
    // Fail-closed: non-visible project with open coordinator role still surfaces safe recovery ref
    expect(summary.coordinatorRecoveryRefs).toEqual([
      {
        projectId: projectId.toHexString(),
        handoverId: openHandoverId.toHexString(),
        isRestrictedProject: true,
      },
    ]);
  });

  it('enforces read rate limits (429) and fails open on transient Redis outage', async () => {
    const orgId = oid();
    const adminId = oid();
    const targetId = oid();
    const baseIam: FakeIamDbFixture = {
      users: [{ _id: adminId, status: 'ACTIVE' }],
      organization_memberships: [
        { organizationId: orgId, userId: adminId, status: 'ACTIVE' },
        { organizationId: orgId, userId: targetId, status: 'ACTIVE' },
      ],
      role_assignments: [
        {
          organizationId: orgId,
          projectId: null,
          userId: adminId,
          roleCode: 'ADMIN',
        },
      ],
    };
    const actor: AuthenticatedIdentity = {
      id: adminId.toHexString(),
      email: 'admin@acme.test',
      name: 'Admin',
      organizationId: orgId.toHexString(),
      roles: ['ADMIN'],
    };

    const rateLimited = createHarness({
      actor,
      iam: baseIam,
      redis: { consumeRateLimit: jest.fn().mockResolvedValue(false) },
    });
    let rateLimitError: unknown;
    try {
      await rateLimited.service.getMemberOffboardingSummary(
        orgId.toHexString(),
        targetId.toHexString(),
        { authorization: 'Bearer valid-jwt' },
      );
    } catch (err) {
      rateLimitError = err;
    }
    expect(rateLimitError).toBeInstanceOf(HttpException);
    expect((rateLimitError as HttpException).getStatus()).toBe(
      HttpStatus.TOO_MANY_REQUESTS,
    );
    expect(rateLimited.repoMock.findSpy).not.toHaveBeenCalled();

    const redisDown = createHarness({
      actor,
      iam: baseIam,
      redis: {
        consumeRateLimit: jest
          .fn()
          .mockRejectedValue(new Error('Redis connection refused')),
      },
    });
    const result = await redisDown.service.getMemberOffboardingSummary(
      orgId.toHexString(),
      targetId.toHexString(),
      { authorization: 'Bearer valid-jwt' },
    );
    expect(result.counts.activeProjectCount).toBe(0);
  });

  it('HandoverOffboardingController sets Cache-Control: no-store and rejects conflicting org headers with 409', async () => {
    const orgId = oid().toHexString();
    const otherOrgId = oid().toHexString();
    const userId = oid().toHexString();
    const stubResult = {
      organizationId: orgId,
      targetUserId: userId,
      checkedAt: new Date().toISOString(),
      counts: {
        openAsDepartingCount: 0,
        pendingSuccessorCount: 0,
        openAsCoordinatorCount: 0,
        openAsSuccessorCount: 0,
        activeProjectCount: 0,
        activeProjectsWithoutOpenHandoverCount: 0,
        hiddenPrivateProjectCount: 0,
      },
      visibleProjects: [],
      coordinatorRecoveryRefs: [],
    };
    const getMemberOffboardingSummary = jest.fn().mockResolvedValue(stubResult);
    const controller = new HandoverOffboardingController({
      getMemberOffboardingSummary,
    } as unknown as HandoverOffboardingService);

    const setHeader = jest.fn();
    const response = { setHeader } as unknown as Response;

    const payload = await controller.getMemberOffboardingSummary(
      orgId,
      userId,
      {
        headers: {
          cookie: 'continuum_access=jwt',
          'x-expected-organization-id': orgId,
          'x-request-id': 'req-123',
        },
      } as unknown as Request,
      response,
    );

    expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(getMemberOffboardingSummary).toHaveBeenCalledWith(orgId, userId, {
      authorization: undefined,
      cookie: 'continuum_access=jwt',
      organizationId: orgId,
      expectedOrganizationId: orgId,
      requestId: 'req-123',
    });
    expect(payload).toEqual(stubResult);

    await expect(
      controller.getMemberOffboardingSummary(
        orgId,
        userId,
        {
          headers: {
            'x-expected-organization-id': orgId,
            'x-organization-id': otherOrgId,
          },
        } as unknown as Request,
        response,
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('resolveOrgAdminOffboardingScope classifies targetRole, callerIsProjectLeader, excludes ARCHIVED/INACTIVE projects, and handles code/key fallback', async () => {
    const orgId = oid();
    const adminId = oid();
    const targetId = oid();
    const activePublicId = oid();
    const archivedPublicId = oid();
    const inactiveMembershipProjId = oid();
    const privateNonMemberId = oid();

    const actor: AuthenticatedIdentity = {
      id: adminId.toHexString(),
      email: 'admin@acme.test',
      name: 'Org Admin',
      organizationId: orgId.toHexString(),
      roles: ['ADMIN'],
    };

    const { iamScope } = createHarness({
      actor,
      iam: {
        users: [{ _id: adminId, status: 'ACTIVE' }],
        organization_memberships: [
          { organizationId: orgId, userId: adminId, status: 'ACTIVE' },
          { organizationId: orgId, userId: targetId, status: 'ACTIVE' },
        ],
        role_assignments: [
          {
            organizationId: orgId,
            projectId: null,
            userId: adminId,
            roleCode: 'ADMIN',
          },
          {
            organizationId: orgId,
            projectId: activePublicId,
            userId: targetId,
            roleCode: 'TEAM_LEADER',
          },
        ],
        project_memberships: [
          {
            organizationId: orgId,
            projectId: activePublicId,
            userId: targetId,
            status: 'ACTIVE',
          },
          {
            organizationId: orgId,
            projectId: archivedPublicId,
            userId: targetId,
            status: 'ACTIVE',
          },
          {
            organizationId: orgId,
            projectId: inactiveMembershipProjId,
            userId: targetId,
            status: 'INACTIVE',
          },
          {
            organizationId: orgId,
            projectId: privateNonMemberId,
            userId: targetId,
            status: 'ACTIVE',
          },
        ],
        projects: [
          {
            _id: activePublicId,
            organizationId: orgId,
            key: 'LEGACY-KEY',
            name: 'Active Public Project',
            visibility: 'PUBLIC',
            status: 'ACTIVE',
          },
          {
            _id: archivedPublicId,
            organizationId: orgId,
            code: 'ARCH',
            name: 'Archived Project',
            visibility: 'PUBLIC',
            status: 'ARCHIVED',
          },
          {
            _id: inactiveMembershipProjId,
            organizationId: orgId,
            code: 'OLD',
            name: 'Old Project',
            visibility: 'PUBLIC',
            status: 'ACTIVE',
          },
          {
            _id: privateNonMemberId,
            organizationId: orgId,
            code: 'TOP-SECRET',
            name: 'Top Secret Board',
            visibility: 'PRIVATE',
            status: 'ACTIVE',
          },
        ],
      },
    });

    const scope = await iamScope.resolveOrgAdminOffboardingScope(
      actor,
      orgId.toHexString(),
      targetId.toHexString(),
    );

    expect(scope.visibleProjects).toEqual([
      {
        projectId: activePublicId.toHexString(),
        key: 'LEGACY-KEY',
        name: 'Active Public Project',
        targetRole: 'TEAM_LEADER',
        callerIsProjectLeader: false,
      },
    ]);
    expect(scope.restrictedProjectIds).toEqual([
      privateNonMemberId.toHexString(),
    ]);
    expect(JSON.stringify(scope)).not.toContain('TOP-SECRET');
    expect(JSON.stringify(scope)).not.toContain('Top Secret Board');
    expect(JSON.stringify(scope)).not.toContain('ARCH');
    expect(JSON.stringify(scope)).not.toContain('OLD');
  });

  it('fails closed with 401 when resolveOrgAdminOffboardingScope receives missing actor', async () => {
    const { iamScope } = createHarness({ iam: {} });
    await expect(
      iamScope.resolveOrgAdminOffboardingScope(
        null,
        oid().toHexString(),
        oid().toHexString(),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });
});
