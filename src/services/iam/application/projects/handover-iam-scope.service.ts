import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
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
  ): Promise<{ isProjectMember: boolean; isProjectLeader: boolean }> {
    if (!OBJECT_ID_RE.test(userId)) {
      return { isProjectMember: false, isProjectLeader: false };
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

    const isProjectMember = Boolean(
      user &&
      user.status === 'ACTIVE' &&
      orgMembership &&
      orgMembership.status === 'ACTIVE' &&
      projectMembership,
    );
    return {
      isProjectMember,
      isProjectLeader: isProjectMember && Boolean(leaderRole),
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
