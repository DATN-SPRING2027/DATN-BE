import {
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrincipalRevocationService } from '../../../../common/redis/principal-revocation.service';
import type { AuthenticatedIdentity } from '../authentication/authentication.application.service';
import {
  ORGANIZATION_MEMBERSHIP_READ_REPOSITORY,
  type OrganizationMembershipReadRepository,
} from '../organizations/organization-membership-read.repository';
import { NotificationService } from '../../../notification/notification.service';
import {
  PROJECT_ACCESS_REPOSITORY,
  type ProjectAccessRepository,
  type ProjectMembershipListQuery,
  type ProjectSettingsUpdateInput,
} from './project-access.repository';

@Injectable()
export class ProjectAccessService {
  constructor(
    @Inject(PROJECT_ACCESS_REPOSITORY)
    private readonly repository: ProjectAccessRepository,
    @Optional()
    private readonly notificationService?: NotificationService,
    @Optional()
    private readonly principalRevocation?: PrincipalRevocationService,
    @Optional()
    @Inject(ORGANIZATION_MEMBERSHIP_READ_REPOSITORY)
    private readonly organizationMemberships?: OrganizationMembershipReadRepository,
  ) {}

  private assertMcpProjectAllowed(
    actor: AuthenticatedIdentity,
    projectId: string,
  ): void {
    const allowed = actor.mcpGrant?.allowedProjectIds;
    if (
      Array.isArray(allowed) &&
      !allowed.some((id) => id.toLowerCase() === projectId.trim().toLowerCase())
    ) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }
  }

  updateSettings(
    actor: AuthenticatedIdentity,
    projectId: string,
    input: ProjectSettingsUpdateInput,
  ) {
    this.assertMcpProjectAllowed(actor, projectId);
    return this.repository.updateSettings(
      actor.organizationId,
      actor.id,
      projectId,
      input,
    );
  }

  async deleteProject(actor: AuthenticatedIdentity, projectId: string) {
    this.assertMcpProjectAllowed(actor, projectId);
    await this.repository.deleteProject(
      actor.organizationId,
      actor.id,
      projectId,
    );
    if (this.principalRevocation) {
      await this.principalRevocation.bumpProjectAll(projectId);
    }
  }

  changeVisibility(
    actor: AuthenticatedIdentity,
    projectId: string,
    visibility: 'PRIVATE' | 'PUBLIC',
  ) {
    this.assertMcpProjectAllowed(actor, projectId);
    return this.repository.changeVisibility(
      actor.organizationId,
      actor.id,
      projectId,
      visibility,
    );
  }

  async listMembers(
    actor: AuthenticatedIdentity,
    projectId: string,
    query: ProjectMembershipListQuery,
  ) {
    this.assertMcpProjectAllowed(actor, projectId);
    const result = await this.repository.listMembers(
      actor.organizationId,
      projectId,
      query,
    );
    return {
      data: result.data,
      pagination: {
        page: query.page,
        pageSize: query.pageSize,
        totalItems: result.totalItems,
        totalPages: Math.ceil(result.totalItems / query.pageSize),
      },
    };
  }

  async listMemberCandidates(
    actor: AuthenticatedIdentity,
    projectId: string,
    search?: string,
  ) {
    this.assertMcpProjectAllowed(actor, projectId);
    const searchTerm = search?.trim();
    // SEC-AUTH-012: a blank search lists people only for actors who can already
    // read the organization directory. MCP keys and Project Leaders must search.
    if (
      !searchTerm &&
      !actor.mcpGrant &&
      (await this.organizationMemberships?.hasReadAccess(
        actor.organizationId,
        actor.id,
      ))
    ) {
      return {
        data: await this.repository.browseMemberCandidates(
          actor.organizationId,
          projectId,
        ),
      };
    }
    const candidates = await this.repository.listMemberCandidates(
      actor.organizationId,
      projectId,
      searchTerm && searchTerm.length > 0 ? searchTerm : undefined,
    );
    return { data: candidates };
  }

  async listLeaders(actor: AuthenticatedIdentity, projectId: string) {
    this.assertMcpProjectAllowed(actor, projectId);
    const leaders = await this.repository.listLeaders(
      actor.organizationId,
      projectId,
    );
    return { data: leaders };
  }

  async listLeaderCandidates(
    actor: AuthenticatedIdentity,
    projectId: string,
    search?: string,
  ) {
    this.assertMcpProjectAllowed(actor, projectId);
    const candidates = await this.repository.listLeaderCandidates(
      actor.organizationId,
      projectId,
      search,
    );
    return { data: candidates };
  }

  async addMember(
    actor: AuthenticatedIdentity,
    projectId: string,
    userId: string,
    role?: 'MEMBER' | 'TEAM_LEADER',
  ) {
    const result = role
      ? await this.repository.addMember(
          actor.organizationId,
          actor.id,
          projectId,
          userId,
          role,
        )
      : await this.repository.addMember(
          actor.organizationId,
          actor.id,
          projectId,
          userId,
        );

    if (this.notificationService) {
      const eventId = `add:${result.id}:${Date.now()}`;
      if (role === 'TEAM_LEADER') {
        await this.notificationService.notifyProjectLeaderAssigned({
          actorId: actor.id,
          recipientUserIds: [userId],
          organizationId: actor.organizationId,
          projectId,
          eventId,
        });
      } else {
        await this.notificationService.notifyProjectMemberAdded({
          actorId: actor.id,
          recipientUserIds: [userId],
          organizationId: actor.organizationId,
          projectId,
          eventId,
        });
      }
    }

    return result;
  }

  async removeMember(
    actor: AuthenticatedIdentity,
    projectId: string,
    membershipId: string,
  ) {
    const removed = await this.repository.removeMember(
      actor.organizationId,
      actor.id,
      projectId,
      membershipId,
    );
    if (
      removed &&
      typeof removed === 'object' &&
      typeof removed.userId === 'string' &&
      removed.userId &&
      this.principalRevocation
    ) {
      await this.principalRevocation.bumpProjectUser(projectId, removed.userId);
    }

    if (this.notificationService) {
      await this.notificationService.notifyProjectMemberRemoved({
        actorId: actor.id,
        membershipId,
        organizationId: actor.organizationId,
        projectId,
        eventId: `remove:${membershipId}`,
      });
    }
  }

  async assignLeader(
    actor: AuthenticatedIdentity,
    projectId: string,
    userId: string,
  ) {
    const result = await this.repository.assignLeader(
      actor.organizationId,
      actor.id,
      projectId,
      userId,
    );

    if (this.notificationService) {
      await this.notificationService.notifyProjectLeaderAssigned({
        actorId: actor.id,
        recipientUserIds: [userId],
        organizationId: actor.organizationId,
        projectId,
        eventId: `assign:${userId}:${Date.now()}`,
      });
    }

    return result;
  }

  async changeLeader(
    actor: AuthenticatedIdentity,
    projectId: string,
    previousUserId: string,
    nextUserId: string,
  ) {
    const result = await this.repository.changeLeader(
      actor.organizationId,
      actor.id,
      projectId,
      previousUserId,
      nextUserId,
    );

    if (this.notificationService) {
      await this.notificationService.notifyProjectLeaderChanged({
        actorId: actor.id,
        previousLeaderUserId: previousUserId,
        nextLeaderUserId: nextUserId,
        organizationId: actor.organizationId,
        projectId,
        eventId: `change:${previousUserId}:${nextUserId}:${Date.now()}`,
      });
    }

    return result;
  }

  async revokeLeader(
    actor: AuthenticatedIdentity,
    projectId: string,
    userId: string,
  ) {
    const result = await this.repository.revokeLeader(
      actor.organizationId,
      actor.id,
      projectId,
      userId,
    );

    if (this.notificationService) {
      await this.notificationService.notifyProjectLeaderRevoked({
        actorId: actor.id,
        recipientUserId: userId,
        organizationId: actor.organizationId,
        projectId,
        eventId: `revoke:${userId}:${Date.now()}`,
      });
    }

    return result;
  }
}
