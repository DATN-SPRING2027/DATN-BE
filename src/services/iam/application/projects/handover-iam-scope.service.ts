import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Types, type Connection } from 'mongoose';
import { IAM_PERSISTENCE } from '../../infrastructure/persistence';
import { extractCsrfCookie } from '../../../../common/security/csrf';
import {
  AuthenticationApplicationService,
  validCsrfPair,
  type AuthenticatedIdentity,
} from '../authentication/authentication.application.service';

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

export interface HandoverProjectActorContext {
  userId: string;
  userName: string;
  organizationId: string;
  projectId: string;
  projectVisibility: 'PRIVATE' | 'PUBLIC';
  isProjectMember: boolean;
  isProjectLeader: boolean;
  canAdministerCoordinator: boolean;
}

export interface OrgAdminOffboardingVisibleProject {
  projectId: string;
  key: string;
  name: string;
  targetRole: 'TEAM_LEADER' | 'MEMBER';
  callerIsProjectLeader: boolean;
}

export interface OrgAdminOffboardingScope {
  organizationId: string;
  actorUserId: string;
  targetUserId: string;
  targetMembershipStatus: string;
  visibleProjects: OrgAdminOffboardingVisibleProject[];
  restrictedProjectIds: string[];
}

@Injectable()
export class HandoverIamScopeService {
  constructor(
    private readonly authService: AuthenticationApplicationService,
    @Optional()
    @InjectConnection(IAM_PERSISTENCE.databaseName)
    private readonly connection?: Connection,
  ) {}

  private db() {
    if (!this.connection?.db) {
      throw new ServiceUnavailableException({
        code: 'IAM_DATABASE_UNAVAILABLE',
        message: 'IAM persistence is unavailable.',
      });
    }
    return this.connection.db;
  }

  async authenticateActor(
    authorization: string | undefined,
    cookieHeader: string | undefined,
  ): Promise<AuthenticatedIdentity> {
    return this.authService.getCurrentIdentity(authorization, cookieHeader);
  }

  assertValidCsrf(
    cookieHeader: string | undefined,
    csrfHeader: string | undefined,
  ): void {
    const trimmed = typeof csrfHeader === 'string' ? csrfHeader.trim() : '';
    const cookieToken = extractCsrfCookie(cookieHeader);
    if (!validCsrfPair(cookieToken, trimmed)) {
      throw new ForbiddenException({
        code: 'CSRF_TOKEN_INVALID',
        message: 'Missing or invalid CSRF token.',
      });
    }
  }

  async resolveProjectActorContext(input: {
    actor: AuthenticatedIdentity;
    projectId: string;
    organizationHeader?: string;
    expectedOrganizationId?: string;
  }): Promise<HandoverProjectActorContext> {
    if (!OBJECT_ID_RE.test(input.projectId)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Invalid projectId format.',
      });
    }
    const normalizedProjectId = input.projectId.toLowerCase();
    const orgIdStr = input.actor.organizationId.toLowerCase();

    if (
      Array.isArray(input.actor.mcpGrant?.allowedProjectIds) &&
      !input.actor.mcpGrant.allowedProjectIds.some(
        (id) => id.toLowerCase() === normalizedProjectId,
      )
    ) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }

    if (
      input.expectedOrganizationId !== undefined &&
      input.expectedOrganizationId.trim() !== '' &&
      input.expectedOrganizationId.trim().toLowerCase() !== orgIdStr
    ) {
      throw new ConflictException({
        code: 'ORGANIZATION_CONTEXT_MISMATCH',
        message: 'The active organization changed. Refresh and retry.',
      });
    }

    if (
      input.organizationHeader !== undefined &&
      input.organizationHeader.trim() !== '' &&
      input.organizationHeader.trim().toLowerCase() !== orgIdStr
    ) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }

    const db = this.db();
    const orgObjId = new Types.ObjectId(orgIdStr);
    const projectObjId = new Types.ObjectId(normalizedProjectId);
    const actorObjId = new Types.ObjectId(input.actor.id.toLowerCase());

    const project = await db.collection('projects').findOne({
      _id: projectObjId,
      organizationId: orgObjId,
    });
    if (!project || project.status !== 'ACTIVE') {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }

    const [activeMembership, projectLeaderRole, orgAdminRole] =
      await Promise.all([
        db.collection('project_memberships').findOne({
          organizationId: orgObjId,
          projectId: projectObjId,
          userId: actorObjId,
          status: 'ACTIVE',
        }),
        db.collection('role_assignments').findOne({
          organizationId: orgObjId,
          projectId: projectObjId,
          userId: actorObjId,
          roleCode: 'TEAM_LEADER',
        }),
        db.collection('role_assignments').findOne({
          organizationId: orgObjId,
          projectId: { $in: [null, undefined] },
          userId: actorObjId,
          roleCode: 'ADMIN',
        }),
      ]);

    const isProjectMember = Boolean(activeMembership);
    const isProjectLeader = isProjectMember && Boolean(projectLeaderRole);
    const isOrgAdmin =
      Boolean(orgAdminRole) ||
      (Array.isArray(input.actor.roles) && input.actor.roles.includes('ADMIN'));
    const canAdministerCoordinator = isProjectLeader || isOrgAdmin;
    const visibility =
      project.visibility === 'PUBLIC' ? 'PUBLIC' : ('PRIVATE' as const);

    if (
      !isProjectMember &&
      !canAdministerCoordinator &&
      visibility === 'PRIVATE'
    ) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }

    return {
      userId: input.actor.id.toLowerCase(),
      userName: input.actor.name,
      organizationId: orgIdStr,
      projectId: normalizedProjectId,
      projectVisibility: visibility,
      isProjectMember,
      isProjectLeader,
      canAdministerCoordinator,
    };
  }

  async assertHistoricalDepartingMember(
    organizationId: string,
    projectId: string,
    departingUserId: string,
  ): Promise<void> {
    if (!OBJECT_ID_RE.test(departingUserId)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Invalid departingUserId.',
      });
    }
    const db = this.db();
    const orgObjId = new Types.ObjectId(organizationId.toLowerCase());
    const projectObjId = new Types.ObjectId(projectId.toLowerCase());
    const userObjId = new Types.ObjectId(departingUserId.toLowerCase());

    const [user, orgMembership, projectMembership] = await Promise.all([
      db.collection('users').findOne({ _id: userObjId }),
      db.collection('organization_memberships').findOne({
        organizationId: orgObjId,
        userId: userObjId,
      }),
      db.collection('project_memberships').findOne({
        organizationId: orgObjId,
        projectId: projectObjId,
        userId: userObjId,
      }),
    ]);

    const validOrgHistory =
      orgMembership &&
      (orgMembership.status === 'ACTIVE' ||
        orgMembership.status === 'SUSPENDED' ||
        orgMembership.status === 'REMOVED');
    const validProjectHistory =
      projectMembership &&
      (projectMembership.status === 'ACTIVE' ||
        projectMembership.status === 'INACTIVE');

    if (!user || !validOrgHistory || !validProjectHistory) {
      throw new UnprocessableEntityException({
        code: 'DEPARTING_USER_OUT_OF_SCOPE',
        message:
          'Departing user has no active or historical membership in this project.',
      });
    }
  }

  async assertEligibleCoordinator(
    organizationId: string,
    projectId: string,
    assignedLeaderId: string,
  ): Promise<void> {
    if (!OBJECT_ID_RE.test(assignedLeaderId)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Invalid assignedLeaderId.',
      });
    }
    const db = this.db();
    const orgObjId = new Types.ObjectId(organizationId.toLowerCase());
    const projectObjId = new Types.ObjectId(projectId.toLowerCase());
    const userObjId = new Types.ObjectId(assignedLeaderId.toLowerCase());

    const [user, orgMembership, projectMembership, leaderRole] =
      await Promise.all([
        db.collection('users').findOne({ _id: userObjId }),
        db.collection('organization_memberships').findOne({
          organizationId: orgObjId,
          userId: userObjId,
        }),
        db.collection('project_memberships').findOne({
          organizationId: orgObjId,
          projectId: projectObjId,
          userId: userObjId,
          status: 'ACTIVE',
        }),
        db.collection('role_assignments').findOne({
          organizationId: orgObjId,
          projectId: projectObjId,
          userId: userObjId,
          roleCode: 'TEAM_LEADER',
        }),
      ]);

    if (
      !user ||
      user.status !== 'ACTIVE' ||
      !orgMembership ||
      orgMembership.status !== 'ACTIVE' ||
      !projectMembership ||
      !leaderRole
    ) {
      throw new UnprocessableEntityException({
        code: 'COORDINATOR_NOT_ELIGIBLE',
        message:
          'Assigned coordinator D must be an active Project Leader in this project.',
      });
    }
  }

  async assertEligibleActiveProjectMember(
    organizationId: string,
    projectId: string,
    userId: string,
    errorCode = 'MEMBER_NOT_ELIGIBLE',
  ): Promise<void> {
    if (!OBJECT_ID_RE.test(userId)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Invalid user identifier.',
      });
    }
    const db = this.db();
    const orgObjId = new Types.ObjectId(organizationId.toLowerCase());
    const projectObjId = new Types.ObjectId(projectId.toLowerCase());
    const userObjId = new Types.ObjectId(userId.toLowerCase());

    const [user, orgMembership, projectMembership] = await Promise.all([
      db.collection('users').findOne({ _id: userObjId }),
      db.collection('organization_memberships').findOne({
        organizationId: orgObjId,
        userId: userObjId,
      }),
      db.collection('project_memberships').findOne({
        organizationId: orgObjId,
        projectId: projectObjId,
        userId: userObjId,
        status: 'ACTIVE',
      }),
    ]);

    if (
      !user ||
      user.status !== 'ACTIVE' ||
      !orgMembership ||
      orgMembership.status !== 'ACTIVE' ||
      !projectMembership
    ) {
      throw new UnprocessableEntityException({
        code: errorCode,
        message: 'Target user must be an active member of this project.',
      });
    }
  }

  async resolveActiveProjectMemberScope(
    organizationId: string,
    projectId: string,
    userId: string,
  ): Promise<{
    isProjectMember: boolean;
    isProjectLeader: boolean;
    isActiveOrgMember?: boolean;
  }> {
    if (!OBJECT_ID_RE.test(userId)) {
      return {
        isProjectMember: false,
        isProjectLeader: false,
        isActiveOrgMember: false,
      };
    }
    const db = this.db();
    const orgObjId = new Types.ObjectId(organizationId.toLowerCase());
    const projectObjId = new Types.ObjectId(projectId.toLowerCase());
    const userObjId = new Types.ObjectId(userId.toLowerCase());

    const [user, orgMembership, projectMembership, leaderRole] =
      await Promise.all([
        db.collection('users').findOne({ _id: userObjId }),
        db.collection('organization_memberships').findOne({
          organizationId: orgObjId,
          userId: userObjId,
        }),
        db.collection('project_memberships').findOne({
          organizationId: orgObjId,
          projectId: projectObjId,
          userId: userObjId,
          status: 'ACTIVE',
        }),
        db.collection('role_assignments').findOne({
          organizationId: orgObjId,
          projectId: projectObjId,
          userId: userObjId,
          roleCode: 'TEAM_LEADER',
        }),
      ]);

    const isActiveOrgMember = Boolean(
      user &&
      user.status === 'ACTIVE' &&
      orgMembership &&
      orgMembership.status === 'ACTIVE',
    );
    const isProjectMember = Boolean(isActiveOrgMember && projectMembership);
    return {
      isProjectMember,
      isProjectLeader: isProjectMember && Boolean(leaderRole),
      isActiveOrgMember,
    };
  }

  async listDepartingMemberProjects(
    actor: HandoverProjectActorContext,
    departingUserId: string,
  ): Promise<
    Array<{
      projectId: string;
      key: string;
      name: string;
      membershipStatus: string;
    }>
  > {
    if (!OBJECT_ID_RE.test(departingUserId)) {
      return [];
    }
    const db = this.db();
    const orgObjId = new Types.ObjectId(actor.organizationId.toLowerCase());
    const departingObjId = new Types.ObjectId(departingUserId.toLowerCase());
    const actorObjId = new Types.ObjectId(actor.userId.toLowerCase());

    const [departingMemberships, actorMemberships] = await Promise.all([
      db
        .collection('project_memberships')
        .find({
          organizationId: orgObjId,
          userId: departingObjId,
          status: { $in: ['ACTIVE', 'INACTIVE'] },
        })
        .toArray(),
      db
        .collection('project_memberships')
        .find({
          organizationId: orgObjId,
          userId: actorObjId,
          status: 'ACTIVE',
        })
        .toArray(),
    ]);

    if (departingMemberships.length === 0) {
      return [];
    }

    const statusByProjectId = new Map<string, string>();
    const projectObjIds: Types.ObjectId[] = [];
    for (const row of departingMemberships) {
      if (row.projectId instanceof Types.ObjectId) {
        const hex = row.projectId.toHexString().toLowerCase();
        statusByProjectId.set(hex, String(row.status || 'ACTIVE'));
        projectObjIds.push(row.projectId);
      }
    }

    const actorProjectIds = new Set(
      actorMemberships
        .map((m) =>
          m.projectId instanceof Types.ObjectId
            ? m.projectId.toHexString().toLowerCase()
            : '',
        )
        .filter(Boolean),
    );

    const projects = await db
      .collection('projects')
      .find({
        _id: { $in: projectObjIds },
        organizationId: orgObjId,
        status: 'ACTIVE',
      })
      .toArray();

    return projects
      .filter((p) => {
        const hex =
          p._id instanceof Types.ObjectId
            ? p._id.toHexString().toLowerCase()
            : '';
        return (
          Boolean(hex) &&
          (actorProjectIds.has(hex) || p.visibility === 'PUBLIC')
        );
      })
      .map((p) => {
        const projectId = p._id.toHexString().toLowerCase();
        return {
          projectId,
          key: typeof p.key === 'string' && p.key ? p.key : 'PRJ',
          name: typeof p.name === 'string' && p.name ? p.name : 'Project',
          membershipStatus: statusByProjectId.get(projectId) ?? 'ACTIVE',
        };
      });
  }

  async resolveOrgAdminOffboardingScope(
    actor: AuthenticatedIdentity | null | undefined,
    organizationId: string,
    targetUserId: string,
    options?: {
      organizationHeader?: string;
      expectedOrganizationId?: string;
    },
  ): Promise<OrgAdminOffboardingScope> {
    if (
      !actor ||
      typeof actor.id !== 'string' ||
      actor.id.trim() === '' ||
      typeof actor.organizationId !== 'string' ||
      actor.organizationId.trim() === ''
    ) {
      throw new UnauthorizedException({
        code: 'AUTHENTICATION_FAILED',
        message: 'Authentication failed.',
      });
    }

    if (!OBJECT_ID_RE.test(organizationId)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Invalid organizationId format.',
      });
    }
    if (!OBJECT_ID_RE.test(targetUserId)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Invalid userId format.',
      });
    }

    const forbidden = () =>
      new ForbiddenException({
        code: 'HANDOVER_OFFBOARDING_FORBIDDEN',
        message: 'Active organization administrator access is required.',
      });

    if (
      !OBJECT_ID_RE.test(actor.id) ||
      !OBJECT_ID_RE.test(actor.organizationId)
    ) {
      throw forbidden();
    }

    const normalizedOrgId = organizationId.toLowerCase();
    const normalizedTargetId = targetUserId.toLowerCase();
    const actorOrgId = actor.organizationId.toLowerCase();
    const actorId = actor.id.toLowerCase();

    if (
      options?.expectedOrganizationId !== undefined &&
      options.expectedOrganizationId.trim() !== '' &&
      options.expectedOrganizationId.trim().toLowerCase() !== actorOrgId
    ) {
      throw new ConflictException({
        code: 'ORGANIZATION_CONTEXT_MISMATCH',
        message: 'The active organization changed. Refresh and retry.',
      });
    }

    if (
      options?.organizationHeader !== undefined &&
      options.organizationHeader.trim() !== '' &&
      options.organizationHeader.trim().toLowerCase() !== normalizedOrgId
    ) {
      throw forbidden();
    }

    if (normalizedOrgId !== actorOrgId) {
      throw forbidden();
    }

    if (Array.isArray(actor.mcpGrant?.allowedProjectIds)) {
      throw forbidden();
    }

    const db = this.db();
    const orgObjId = new Types.ObjectId(normalizedOrgId);
    const actorObjId = new Types.ObjectId(actorId);
    const targetObjId = new Types.ObjectId(normalizedTargetId);

    const [
      callerUser,
      callerOrgMembership,
      callerAdminRole,
      targetOrgMembership,
    ] = await Promise.all([
      db
        .collection('users')
        .findOne({ _id: actorObjId }, { projection: { _id: 1, status: 1 } }),
      db.collection('organization_memberships').findOne(
        {
          organizationId: orgObjId,
          userId: actorObjId,
          status: 'ACTIVE',
        },
        { projection: { _id: 1, status: 1 } },
      ),
      db.collection('role_assignments').findOne(
        {
          organizationId: orgObjId,
          projectId: null,
          userId: actorObjId,
          roleCode: 'ADMIN',
        },
        { projection: { _id: 1, roleCode: 1 } },
      ),
      db.collection('organization_memberships').findOne(
        {
          organizationId: orgObjId,
          userId: targetObjId,
        },
        { projection: { _id: 1, status: 1 } },
      ),
    ]);

    // Enforce caller authorization BEFORE target lookup so unauthorized callers
    // cannot enumerate whether a target user exists in the organization.
    if (
      !callerUser ||
      callerUser.status !== 'ACTIVE' ||
      !callerOrgMembership ||
      !callerAdminRole
    ) {
      throw forbidden();
    }

    if (!targetOrgMembership) {
      throw new NotFoundException({
        code: 'ORGANIZATION_MEMBER_NOT_FOUND',
        message: 'Organization member not found.',
      });
    }

    const targetMembershipStatus =
      typeof targetOrgMembership.status === 'string'
        ? targetOrgMembership.status
        : 'ACTIVE';

    const targetMemberships = await db
      .collection('project_memberships')
      .find(
        {
          organizationId: orgObjId,
          userId: targetObjId,
          status: 'ACTIVE',
        },
        { projection: { projectId: 1 } },
      )
      .toArray();

    const seenProjectHex = new Set<string>();
    const projectObjIds: Types.ObjectId[] = [];
    for (const row of targetMemberships) {
      if (row.projectId instanceof Types.ObjectId) {
        const hex = row.projectId.toHexString().toLowerCase();
        if (!seenProjectHex.has(hex)) {
          seenProjectHex.add(hex);
          projectObjIds.push(row.projectId);
        }
      }
    }

    if (projectObjIds.length === 0) {
      return {
        organizationId: normalizedOrgId,
        actorUserId: actorId,
        targetUserId: normalizedTargetId,
        targetMembershipStatus,
        visibleProjects: [],
        restrictedProjectIds: [],
      };
    }

    const [projects, callerMemberships, targetLeaderRoles, callerLeaderRoles] =
      await Promise.all([
        db
          .collection('projects')
          .find(
            {
              _id: { $in: projectObjIds },
              organizationId: orgObjId,
              status: 'ACTIVE',
            },
            {
              projection: {
                _id: 1,
                code: 1,
                key: 1,
                name: 1,
                visibility: 1,
              },
            },
          )
          .toArray(),
        db
          .collection('project_memberships')
          .find(
            {
              organizationId: orgObjId,
              projectId: { $in: projectObjIds },
              userId: actorObjId,
              status: 'ACTIVE',
            },
            { projection: { projectId: 1 } },
          )
          .toArray(),
        db
          .collection('role_assignments')
          .find(
            {
              organizationId: orgObjId,
              projectId: { $in: projectObjIds },
              userId: targetObjId,
              roleCode: 'TEAM_LEADER',
            },
            { projection: { projectId: 1 } },
          )
          .toArray(),
        db
          .collection('role_assignments')
          .find(
            {
              organizationId: orgObjId,
              projectId: { $in: projectObjIds },
              userId: actorObjId,
              roleCode: 'TEAM_LEADER',
            },
            { projection: { projectId: 1 } },
          )
          .toArray(),
      ]);

    const toProjectIdSet = (rows: ReadonlyArray<Record<string, unknown>>) =>
      new Set(
        rows
          .map((row) =>
            row.projectId instanceof Types.ObjectId
              ? row.projectId.toHexString().toLowerCase()
              : '',
          )
          .filter(Boolean),
      );

    const callerMemberProjectIds = toProjectIdSet(callerMemberships);
    const targetLeaderProjectIds = toProjectIdSet(targetLeaderRoles);
    const callerLeaderProjectIds = toProjectIdSet(callerLeaderRoles);

    const visibleProjects: OrgAdminOffboardingVisibleProject[] = [];
    const restrictedProjectIds: string[] = [];

    for (const project of projects) {
      if (!(project._id instanceof Types.ObjectId)) {
        continue;
      }
      const projectId = project._id.toHexString().toLowerCase();
      const isPublic = project.visibility === 'PUBLIC';
      const callerIsProjectMember = callerMemberProjectIds.has(projectId);

      if (callerIsProjectMember || isPublic) {
        const rawCode =
          typeof project.code === 'string' && project.code.trim()
            ? project.code.trim()
            : '';
        const rawKey =
          typeof project.key === 'string' && project.key.trim()
            ? project.key.trim()
            : '';
        const rawName =
          typeof project.name === 'string' && project.name.trim()
            ? project.name.trim()
            : '';

        visibleProjects.push({
          projectId,
          key: rawCode || rawKey || 'PRJ',
          name: rawName || 'Project',
          targetRole: targetLeaderProjectIds.has(projectId)
            ? 'TEAM_LEADER'
            : 'MEMBER',
          callerIsProjectLeader:
            callerIsProjectMember && callerLeaderProjectIds.has(projectId),
        });
      } else {
        restrictedProjectIds.push(projectId);
      }
    }

    visibleProjects.sort(
      (a, b) =>
        a.key.localeCompare(b.key) ||
        a.name.localeCompare(b.name) ||
        a.projectId.localeCompare(b.projectId),
    );
    restrictedProjectIds.sort();

    return {
      organizationId: normalizedOrgId,
      actorUserId: actorId,
      targetUserId: normalizedTargetId,
      targetMembershipStatus,
      visibleProjects,
      restrictedProjectIds,
    };
  }

  async resolveUserDisplayNames(
    userIds: readonly string[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!this.connection?.db) return out;
    const uniqueHex = [
      ...new Set(
        userIds
          .map((id) => (typeof id === 'string' ? id.trim().toLowerCase() : ''))
          .filter((id) => OBJECT_ID_RE.test(id)),
      ),
    ];
    if (uniqueHex.length === 0) return out;
    try {
      const rows = await this.connection.db
        .collection('users')
        .find(
          { _id: { $in: uniqueHex.map((id) => new Types.ObjectId(id)) } },
          { projection: { _id: 1, fullName: 1, name: 1 } },
        )
        .toArray();
      for (const row of rows) {
        if (!(row._id instanceof Types.ObjectId)) continue;
        const label =
          (typeof row.fullName === 'string' && row.fullName.trim()) ||
          (typeof row.name === 'string' && row.name.trim()) ||
          '';
        if (label) {
          out.set(row._id.toHexString().toLowerCase(), label);
        }
      }
    } catch {
      // Display names are optional enrichment for AI context; fail safely.
    }
    return out;
  }
}
