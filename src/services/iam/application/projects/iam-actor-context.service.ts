import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Types, type Connection } from 'mongoose';
import { memoizeInRequest } from '../../../../common/http/request-context';
import { IAM_PERSISTENCE } from '../../infrastructure/persistence';
import { AccessTokenService } from '../authentication/access-token.service';
import {
  AuthenticationApplicationService,
  type AuthenticatedIdentity,
} from '../authentication/authentication.application.service';

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

export interface IamProjectSummary {
  id: string;
  organizationId: string;
  name: string;
  code: string;
  status: 'ACTIVE' | 'ARCHIVED';
  visibility: 'PRIVATE' | 'PUBLIC';
}

export interface IamProjectActorContext {
  actor: AuthenticatedIdentity;
  project: IamProjectSummary;
  isProjectMember: boolean;
  isLeader: boolean;
  isManager: boolean;
  joinedAt: string | null;
  canReview: boolean;
}

@Injectable()
export class IamActorContextService {
  constructor(
    private readonly auth: AuthenticationApplicationService,
    @Optional()
    @InjectConnection(IAM_PERSISTENCE.databaseName)
    private readonly connection?: Connection,
    @Optional()
    private readonly accessTokens?: AccessTokenService,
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

  /** Revalidates a media participant without trusting a browser's saved session context. */
  async isActiveMeetingMember(
    userId: string,
    organizationId: string,
    projectId: string,
  ): Promise<boolean> {
    if (
      ![userId, organizationId, projectId].every((id) => OBJECT_ID_RE.test(id))
    )
      return false;
    const db = this.db();
    const user = new Types.ObjectId(userId);
    const organization = new Types.ObjectId(organizationId);
    const project = new Types.ObjectId(projectId);
    const [account, orgMembership, projectMembership, projectRow] =
      await Promise.all([
        db
          .collection('users')
          .findOne({ _id: user, status: 'ACTIVE' }, { projection: { _id: 1 } }),
        db
          .collection('organization_memberships')
          .findOne(
            { userId: user, organizationId: organization, status: 'ACTIVE' },
            { projection: { _id: 1 } },
          ),
        db.collection('project_memberships').findOne(
          {
            userId: user,
            organizationId: organization,
            projectId: project,
            status: 'ACTIVE',
          },
          { projection: { _id: 1 } },
        ),
        db
          .collection('projects')
          .findOne(
            { _id: project, organizationId: organization, status: 'ACTIVE' },
            { projection: { _id: 1 } },
          ),
      ]);
    return Boolean(account && orgMembership && projectMembership && projectRow);
  }

  /**
   * Re-verifies active meeting member status and mints a short-lived organization
   * Bearer token for Operational IPC + SAG BFF turns without trusting browser cookies.
   */
  async mintShortLivedMeetingActorBearer(
    userId: string,
    organizationId: string,
    projectId: string,
  ): Promise<{ bearerHeader: string; name: string } | null> {
    if (
      ![userId, organizationId, projectId].every((id) =>
        OBJECT_ID_RE.test(id),
      ) ||
      !this.accessTokens
    ) {
      return null;
    }
    const db = this.db();
    const user = new Types.ObjectId(userId);
    const organization = new Types.ObjectId(organizationId);
    const project = new Types.ObjectId(projectId);
    const [
      account,
      orgMembership,
      projectMembership,
      projectRow,
      activeSession,
    ] = await Promise.all([
      db.collection('users').findOne(
        { _id: user, status: 'ACTIVE' },
        {
          projection: {
            _id: 1,
            email: 1,
            fullName: 1,
            name: 1,
            mutationFence: 1,
            securityFence: 1,
            tokenFence: 1,
          },
        },
      ),
      db
        .collection('organization_memberships')
        .findOne(
          { userId: user, organizationId: organization, status: 'ACTIVE' },
          { projection: { _id: 1, role: 1, roles: 1 } },
        ),
      db.collection('project_memberships').findOne(
        {
          userId: user,
          organizationId: organization,
          projectId: project,
          status: 'ACTIVE',
        },
        { projection: { _id: 1 } },
      ),
      db
        .collection('projects')
        .findOne(
          { _id: project, organizationId: organization, status: 'ACTIVE' },
          { projection: { _id: 1 } },
        ),
      db.collection('refresh_sessions').findOne(
        {
          userId: user,
          isRevoked: false,
          expiresAt: { $gt: new Date() },
          $or: [
            { context: 'ORGANIZATION', organizationId: organization },
            { context: { $exists: false }, organizationId: organization },
          ],
        },
        {
          sort: { expiresAt: -1, _id: -1 },
          projection: { _id: 1, sessionId: 1, userFence: 1 },
        },
      ),
    ]);
    if (
      !account ||
      !orgMembership ||
      !projectMembership ||
      !projectRow ||
      !activeSession
    ) {
      return null;
    }
    const rawSid: unknown = (activeSession as Record<string, unknown>)
      .sessionId;
    const rawSessionObjId: unknown = (activeSession as Record<string, unknown>)
      ._id;
    const sid =
      typeof rawSid === 'string' && rawSid.trim().length > 0
        ? rawSid.trim()
        : rawSessionObjId instanceof Types.ObjectId
          ? rawSessionObjId.toHexString()
          : typeof rawSessionObjId === 'string' &&
              OBJECT_ID_RE.test(rawSessionObjId)
            ? rawSessionObjId
            : null;
    if (!sid) {
      return null;
    }
    const email =
      typeof account.email === 'string' && account.email.trim()
        ? account.email.trim()
        : `${userId}@continuum.local`;
    const name =
      (typeof account.fullName === 'string' && account.fullName.trim()) ||
      (typeof account.name === 'string' && account.name.trim()) ||
      email;
    const rawRoles = Array.isArray(orgMembership.roles)
      ? orgMembership.roles.filter(
          (r: unknown): r is string => typeof r === 'string' && r.length > 0,
        )
      : typeof orgMembership.role === 'string' && orgMembership.role.length > 0
        ? [orgMembership.role]
        : ['MEMBER'];
    const accountRec = account as Record<string, unknown>;
    const fenceCandidate =
      accountRec.mutationFence ??
      accountRec.securityFence ??
      accountRec.tokenFence;
    const userFence =
      typeof fenceCandidate === 'number' &&
      Number.isSafeInteger(fenceCandidate) &&
      fenceCandidate >= 0
        ? fenceCandidate
        : 0;
    if (
      typeof activeSession.userFence === 'number' &&
      activeSession.userFence !== userFence
    ) {
      return null;
    }
    const jwt = this.accessTokens.signAccessToken({
      sub: userId.toLowerCase(),
      email,
      context: 'ORGANIZATION',
      orgId: organizationId.toLowerCase(),
      roles: rawRoles.length > 0 ? rawRoles : ['MEMBER'],
      activeProjectId: projectId.toLowerCase(),
      sid,
      userFence,
    });
    return { bearerHeader: `Bearer ${jwt}`, name };
  }

  async resolveProjectActorContext(input: {
    authorization?: string;
    cookie?: string;
    actor?: AuthenticatedIdentity;
    projectId: string;
    organizationHeader?: string;
    requireActiveProject?: boolean;
  }): Promise<IamProjectActorContext> {
    if (!OBJECT_ID_RE.test(input.projectId)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Invalid projectId format.',
      });
    }
    const actor =
      input.actor ??
      (await this.auth.getCurrentIdentity(input.authorization, input.cookie));
    const normalizedProjectId = input.projectId.toLowerCase();
    const orgIdStr = actor.organizationId.toLowerCase();

    if (
      Array.isArray(actor.mcpGrant?.allowedProjectIds) &&
      !actor.mcpGrant.allowedProjectIds.some(
        (id) => id.toLowerCase() === normalizedProjectId,
      )
    ) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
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

    const memoKey = `${actor.id.toLowerCase()}:${actor.mcpGrant?.keyId ?? 'session'}:${orgIdStr}:${normalizedProjectId}:${input.requireActiveProject ? 'active' : 'any'}`;
    return memoizeInRequest('iam:project-actor-context', memoKey, async () => {
      const db = this.db();
      const orgObjId = new Types.ObjectId(orgIdStr);
      const projectObjId = new Types.ObjectId(normalizedProjectId);
      const actorObjId = new Types.ObjectId(actor.id.toLowerCase());

      const [project, membership, roleAssignments] = await Promise.all([
        db.collection('projects').findOne(
          {
            _id: projectObjId,
            organizationId: orgObjId,
          },
          {
            projection: {
              _id: 1,
              organizationId: 1,
              name: 1,
              code: 1,
              status: 1,
              visibility: 1,
            },
          },
        ),
        db.collection('project_memberships').findOne(
          {
            organizationId: orgObjId,
            projectId: projectObjId,
            userId: actorObjId,
            status: 'ACTIVE',
          },
          { projection: { _id: 1, status: 1, joinedAt: 1 } },
        ),
        db
          .collection('role_assignments')
          .find(
            {
              organizationId: orgObjId,
              userId: actorObjId,
              $or: [
                { projectId: { $exists: false } },
                { projectId: null },
                { projectId: projectObjId },
              ],
            },
            { projection: { projectId: 1, roleCode: 1 } },
          )
          .toArray(),
      ]);

      if (
        !project ||
        (input.requireActiveProject !== false && project.status !== 'ACTIVE')
      ) {
        throw new NotFoundException({
          code: 'PROJECT_NOT_FOUND',
          message: 'Project not found.',
        });
      }

      const isProjectMember = Boolean(membership);
      const isLeader =
        isProjectMember &&
        roleAssignments.some(
          (row) =>
            row.projectId instanceof Types.ObjectId &&
            row.projectId.equals(projectObjId) &&
            row.roleCode === 'TEAM_LEADER',
        );
      const isManager =
        roleAssignments.some(
          (row) =>
            (row.projectId === null || row.projectId === undefined) &&
            row.roleCode === 'ADMIN',
        ) ||
        (Array.isArray(actor.roles) && actor.roles.includes('ADMIN'));

      const joinedAtDate =
        membership?.joinedAt instanceof Date &&
        Number.isFinite(membership.joinedAt.getTime())
          ? membership.joinedAt
          : null;

      return {
        actor,
        project: {
          id: normalizedProjectId,
          organizationId: orgIdStr,
          name: typeof project.name === 'string' ? project.name : 'Project',
          code: typeof project.code === 'string' ? project.code : 'PRJ',
          status: project.status === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE',
          visibility: project.visibility === 'PUBLIC' ? 'PUBLIC' : 'PRIVATE',
        },
        isProjectMember,
        isLeader,
        isManager,
        joinedAt: joinedAtDate ? joinedAtDate.toISOString() : null,
        canReview: isLeader || isManager,
      };
    });
  }

  /**
   * Lists ONLY ACTIVE projects in the actor's active Organization where the
   * actor has an explicit ACTIVE project membership (`SEC-AUTH-001` / Trap 5).
   * Never includes unjoined PUBLIC projects, unjoined PRIVATE projects, or
   * ARCHIVED projects.
   */
  async listActiveMemberProjects(
    actor: AuthenticatedIdentity,
    maxCount = 256,
  ): Promise<IamProjectSummary[]> {
    const orgIdStr = actor.organizationId.toLowerCase();
    const actorIdStr = actor.id.toLowerCase();
    if (!OBJECT_ID_RE.test(orgIdStr) || !OBJECT_ID_RE.test(actorIdStr)) {
      return [];
    }
    const db = this.db();
    const orgObjId = new Types.ObjectId(orgIdStr);
    const actorObjId = new Types.ObjectId(actorIdStr);

    const memberships = await db
      .collection('project_memberships')
      .find(
        {
          organizationId: orgObjId,
          userId: actorObjId,
          status: 'ACTIVE',
        },
        { projection: { projectId: 1 } },
      )
      .limit(maxCount + 1)
      .toArray();

    const allowedProjectIds = actor.mcpGrant?.allowedProjectIds;
    const allowedSet = Array.isArray(allowedProjectIds)
      ? new Set(allowedProjectIds.map((id) => id.toLowerCase()))
      : null;
    if (allowedSet && allowedSet.size === 0) {
      return [];
    }

    const projectObjIds = memberships
      .map((row) => row.projectId as unknown)
      .filter((id): id is Types.ObjectId => id instanceof Types.ObjectId)
      .filter(
        (id) => !allowedSet || allowedSet.has(id.toHexString().toLowerCase()),
      );
    if (projectObjIds.length === 0) {
      return [];
    }

    const projects = await db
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
            organizationId: 1,
            name: 1,
            code: 1,
            status: 1,
            visibility: 1,
          },
        },
      )
      .limit(maxCount + 1)
      .toArray();

    return projects.map((project) => ({
      id: project._id.toHexString().toLowerCase(),
      organizationId: orgIdStr,
      name: typeof project.name === 'string' ? project.name : 'Project',
      code: typeof project.code === 'string' ? project.code : 'PRJ',
      status: 'ACTIVE' as const,
      visibility: project.visibility === 'PUBLIC' ? 'PUBLIC' : 'PRIVATE',
    }));
  }
}
