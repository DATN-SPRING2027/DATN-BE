import {
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  InternalServerErrorException,
  Injectable,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { createHash, randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import type { Connection, Model, PipelineStage } from 'mongoose';
import {
  AUDIT_DATABASE_NAME,
  IAM_AUDIT_COLLECTION_NAME,
} from '../../../../common/mongodb/database-names';
import type {
  AcceptInvitationAcknowledgement,
  AcceptInvitationResult,
  InvitationResolution,
  OrganizationInvitationRepository as OrganizationInvitationRepositoryPort,
  RecipientInvitation,
  RecipientInvitationDetail,
  RecipientInvitationPage,
  RecipientInvitationStatus,
} from '../../application/organizations/organization-invitation.repository';
import { IAM_PERSISTENCE } from '../persistence';

interface RecipientInvitationRow {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  email: string;
  roleCode?: 'ADMIN' | 'MEMBER';
  projectRoleCode?: 'TEAM_LEADER' | 'MEMBER';
  accessScope?: 'ORGANIZATION' | 'SPECIFIC_PROJECTS';
  projectIds?: string[];
  requireApproval?: boolean;
  status: RecipientInvitationStatus;
  version: number;
  invitedBy: Types.ObjectId;
  expiresAt: Date;
  createdAt: Date;
  organizationName: string;
}

interface RoleDocument {
  _id: Types.ObjectId;
  code: 'ADMIN' | 'TEAM_LEADER' | 'MEMBER';
  isSystem: boolean;
}

interface RoleAssignmentDocument {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  projectId?: Types.ObjectId | null;
  userId: Types.ObjectId;
  roleId: Types.ObjectId;
  roleCode: 'ADMIN' | 'TEAM_LEADER' | 'MEMBER';
  assignedBy: Types.ObjectId;
  mutationFence: number;
}

interface RecipientInvitationListRow {
  data: RecipientInvitationRow[];
  total: Array<{ count: number }>;
}

interface AccountDocument {
  _id: Types.ObjectId;
  email: string;
  status: string;
}

interface MembershipDocument {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  userId: Types.ObjectId;
  status: string;
  version: number;
  mutationFence?: number;
}

interface OperationDocument {
  _id: Types.ObjectId;
  actorUserId: Types.ObjectId;
  organizationId: Types.ObjectId;
  contractVersion: number;
  invitationId: Types.ObjectId;
  membershipId: Types.ObjectId;
  targetUserId: Types.ObjectId;
  keyHash: string;
  fingerprintHash: string;
  command: string;
  status: 'COMMITTED';
  httpStatus: 200;
  resultBody: AcceptInvitationAcknowledgement;
  committedAt: Date;
  expiresAt: Date;
}

const operationRetentionMs = 24 * 60 * 60 * 1000;
const modelName = (name: string) => `${IAM_PERSISTENCE.databaseName}_${name}`;

@Injectable()
export class MongoOrganizationInvitationRepository implements OrganizationInvitationRepositoryPort {
  constructor(
    @Optional()
    @InjectConnection(IAM_PERSISTENCE.databaseName)
    private readonly connection?: Connection,
  ) {}

  async listForRecipient(
    _userId: string,
    email: string,
    now: Date,
    page: number,
    pageSize: number,
  ): Promise<RecipientInvitationPage> {
    const pipeline: PipelineStage[] = [
      ...this.recipientJoinStages(email),
      {
        $match: {
          status: 'PENDING',
          expiresAt: { $gt: now },
        },
      },
      { $sort: { createdAt: -1, _id: -1 } },
      {
        $facet: {
          data: [{ $skip: (page - 1) * pageSize }, { $limit: pageSize }],
          total: [{ $count: 'count' }],
        },
      },
    ];
    const result = await this.invitations()
      .aggregate<RecipientInvitationListRow>(pipeline)
      .exec();
    const facet = result[0] ?? { data: [], total: [] };
    return {
      data: facet.data.map((row) => this.mapInvitation(row)),
      pagination: {
        page,
        pageSize,
        totalItems: facet.total[0]?.count ?? 0,
        totalPages: Math.ceil((facet.total[0]?.count ?? 0) / pageSize),
      },
    };
  }

  async getForRecipient(
    invitationId: string,
    _userId: string,
    email: string,
    now: Date,
  ): Promise<RecipientInvitationDetail | null> {
    const [row] = await this.invitations()
      .aggregate<RecipientInvitationRow>([
        ...this.recipientJoinStages(email),
        { $match: { _id: new Types.ObjectId(invitationId) } },
        { $limit: 1 },
      ])
      .exec();
    if (!row) return null;
    const invitation = this.mapInvitation(row);
    if (
      invitation.status === 'PENDING' &&
      row.expiresAt.getTime() <= now.getTime()
    )
      invitation.status = 'EXPIRED';
    return { invitation };
  }

  async resolveByTokenHash(
    tokenHash: string,
    now: Date,
  ): Promise<InvitationResolution | null> {
    const row = await this.invitations()
      .findOne({ contractVersion: 3, tokenHash })
      .lean()
      .exec();
    if (!row) return null;
    const organization = await this.model<{
      _id: Types.ObjectId;
      name: string;
    }>('organizations')
      .findById(row.organizationId, { name: 1 })
      .lean()
      .exec();
    if (!organization) return null;
    const status =
      row.status === 'PENDING' && row.expiresAt.getTime() <= now.getTime()
        ? 'EXPIRED'
        : row.status;
    // SEC-BE-006: Redact invitedEmail & organizationName once an invitation is terminal.
    const isPending = status === 'PENDING';
    return {
      invitation: {
        id: row._id.toHexString(),
        organizationId: row.organizationId.toHexString(),
        status,
        version: row.version,
        expiresAt: row.expiresAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
        invitedEmail: isPending ? row.email : '',
        organizationName: isPending ? organization.name : '',
      },
    };
  }

  async acceptForRecipient(input: {
    invitationId: string;
    actorUserId: string;
    authenticatedEmail: string;
    expectedMembershipVersion: number;
    expectedInvitationVersion: number;
    readinessReady: boolean;
    idempotencyKey: string;
    now: Date;
  }): Promise<AcceptInvitationResult> {
    const actorUserId = new Types.ObjectId(input.actorUserId);
    const invitationId = new Types.ObjectId(input.invitationId);
    const keyHash = sha256(input.idempotencyKey);
    const fingerprintHash = sha256(
      JSON.stringify({
        command: 'ACCEPT',
        invitationId: input.invitationId,
        expectedMembershipVersion: input.expectedMembershipVersion,
        expectedInvitationVersion: input.expectedInvitationVersion,
      }),
    );
    const session = await this.connectionOrThrow().startSession();
    let result: AcceptInvitationResult | undefined;
    try {
      await session.withTransaction(async () => {
        const actor = await this.model<AccountDocument>('users')
          .findOne({ _id: actorUserId, status: 'ACTIVE' })
          .session(session)
          .lean()
          .exec();
        if (!actor)
          throw new UnauthorizedException({ code: 'AUTHENTICATION_REQUIRED' });
        const invitation = await this.invitations()
          .findOne({ _id: invitationId, contractVersion: 3 })
          .session(session)
          .lean()
          .exec();
        if (!invitation)
          throw new ConflictException({ code: 'INVITATION_NOT_ACCEPTABLE' });
        const currentEmail = normalizeEmail(actor.email);
        if (
          currentEmail !== input.authenticatedEmail ||
          currentEmail !== normalizeEmail(invitation.email)
        )
          throw new ForbiddenException({ code: 'INVITATION_EMAIL_MISMATCH' });

        const prior = await this.model<OperationDocument>(
          'membership_operations',
        )
          .findOne({
            actorUserId,
            organizationId: invitation.organizationId,
            keyHash,
            contractVersion: 3,
            command: 'ACCEPT',
          })
          .session(session)
          .lean()
          .exec();
        if (prior && prior.expiresAt.getTime() > input.now.getTime()) {
          if (
            prior.fingerprintHash !== fingerprintHash ||
            !prior.invitationId.equals(invitationId)
          )
            throw new ConflictException({ code: 'IDEMPOTENCY_KEY_REUSED' });
          result = { acknowledgement: prior.resultBody, replayed: true };
          return;
        }
        if (!input.readinessReady)
          throw new ServiceUnavailableException({
            code: 'IAM_MEMBERSHIP_DEPENDENCY_UNAVAILABLE',
          });
        if (prior)
          await this.model<OperationDocument>('membership_operations')
            .deleteOne(
              { _id: prior._id, expiresAt: { $lte: input.now } },
              { session },
            )
            .exec();

        if (invitation.expiresAt.getTime() <= input.now.getTime())
          throw new GoneException({ code: 'INVITATION_EXPIRED' });
        if (
          invitation.status !== 'PENDING' ||
          invitation.version !== input.expectedInvitationVersion
        )
          throw new ConflictException({ code: 'INVITATION_NOT_ACCEPTABLE' });
        const organization = await this.model<{ _id: Types.ObjectId }>(
          'organizations',
        )
          .findById(invitation.organizationId, { _id: 1 })
          .session(session)
          .lean()
          .exec();
        if (!organization)
          throw new ConflictException({ code: 'INVITATION_NOT_ACCEPTABLE' });
        const existingMembership = await this.model<MembershipDocument>(
          'organization_memberships',
        )
          .findOne({
            organizationId: invitation.organizationId,
            userId: actorUserId,
          })
          .session(session)
          .lean()
          .exec();
        if (
          (existingMembership?.version ?? 0) !== input.expectedMembershipVersion
        )
          throw new ConflictException({ code: 'MEMBERSHIP_VERSION_CONFLICT' });
        if (existingMembership)
          throw new ConflictException({ code: 'INVITATION_NOT_ACCEPTABLE' });

        let invitedRoleCode: 'ADMIN' | 'MEMBER' | undefined =
          invitation.roleCode === 'ADMIN' || invitation.roleCode === 'MEMBER'
            ? invitation.roleCode
            : undefined;
        let invitedProjectRoleCode: 'TEAM_LEADER' | 'MEMBER' | undefined =
          invitation.projectRoleCode === 'TEAM_LEADER' ||
          invitation.projectRoleCode === 'MEMBER'
            ? invitation.projectRoleCode
            : undefined;
        let invitedAccessScope:
          'ORGANIZATION' | 'SPECIFIC_PROJECTS' | undefined =
          invitation.accessScope === 'ORGANIZATION' ||
          invitation.accessScope === 'SPECIFIC_PROJECTS'
            ? invitation.accessScope
            : undefined;
        let invitedProjectIds: string[] = Array.isArray(invitation.projectIds)
          ? invitation.projectIds.filter(
              (id): id is string =>
                typeof id === 'string' && /^[a-f\d]{24}$/i.test(id),
            )
          : [];
        let invitedRequireApproval: boolean =
          invitation.requireApproval === true;

        const outboxModel = this.optionalModel<{
          payload?: {
            roleCode?: string;
            projectRoleCode?: string;
            accessScope?: string;
            projectIds?: unknown;
            requireApproval?: unknown;
          };
        }>('outbox_events');
        if (typeof outboxModel?.findOne === 'function') {
          const outboxEvent = await outboxModel
            .findOne({
              eventName: 'ORGANIZATION_INVITATION_EMAIL_REQUESTED',
              aggregateType: 'ORGANIZATION_INVITATION',
              aggregateId: invitation._id.toHexString(),
            })
            .session(session)
            .lean()
            .exec();
          const outboxPayload = outboxEvent?.payload;
          if (!invitedRoleCode) {
            const outboxRoleCode = outboxPayload?.roleCode;
            if (outboxRoleCode === 'ADMIN' || outboxRoleCode === 'MEMBER') {
              invitedRoleCode = outboxRoleCode;
            }
          }
          if (!invitedProjectRoleCode) {
            const outboxProjectRoleCode = outboxPayload?.projectRoleCode;
            if (
              outboxProjectRoleCode === 'TEAM_LEADER' ||
              outboxProjectRoleCode === 'MEMBER'
            ) {
              invitedProjectRoleCode = outboxProjectRoleCode;
            }
          }
          if (!invitedAccessScope) {
            const outboxAccessScope = outboxPayload?.accessScope;
            if (
              outboxAccessScope === 'ORGANIZATION' ||
              outboxAccessScope === 'SPECIFIC_PROJECTS'
            ) {
              invitedAccessScope = outboxAccessScope;
            }
          }
          if (
            invitedProjectIds.length === 0 &&
            Array.isArray(outboxPayload?.projectIds)
          ) {
            invitedProjectIds = outboxPayload.projectIds.filter(
              (id): id is string =>
                typeof id === 'string' && /^[a-f\d]{24}$/i.test(id),
            );
          }
          if (outboxPayload?.requireApproval === true) {
            invitedRequireApproval = true;
          }
        }
        const targetRoleCode: 'ADMIN' | 'MEMBER' =
          invitedRoleCode === 'ADMIN' ? 'ADMIN' : 'MEMBER';
        if (
          invitedProjectRoleCode === 'TEAM_LEADER' &&
          (invitedAccessScope !== 'SPECIFIC_PROJECTS' ||
            invitedProjectIds.length === 0)
        )
          throw new ConflictException({ code: 'INVITATION_NOT_ACCEPTABLE' });
        const targetRole = await this.model<RoleDocument>('roles')
          .findOne({ code: targetRoleCode, isSystem: true })
          .session(session)
          .lean()
          .exec();
        if (!targetRole)
          throw new ServiceUnavailableException({
            code: 'IAM_MEMBERSHIP_DEPENDENCY_UNAVAILABLE',
          });
        const existingAssignments = await this.model<RoleAssignmentDocument>(
          'role_assignments',
        )
          .find({
            organizationId: invitation.organizationId,
            userId: actorUserId,
            $or: [{ projectId: { $exists: false } }, { projectId: null }],
          })
          .session(session)
          .lean()
          .exec();
        if (existingAssignments.length > 1)
          throw new ServiceUnavailableException({
            code: 'IAM_MEMBERSHIP_DEPENDENCY_UNAVAILABLE',
          });
        const existingAssignment = existingAssignments[0];
        if (
          existingAssignment &&
          existingAssignment.roleCode !== targetRoleCode
        )
          throw new ServiceUnavailableException({
            code: 'IAM_MEMBERSHIP_DEPENDENCY_UNAVAILABLE',
          });

        const initialMembershipStatus: 'ACTIVE' | 'SUSPENDED' =
          invitedRequireApproval ? 'SUSPENDED' : 'ACTIVE';
        const membershipId = new Types.ObjectId();
        await this.model<MembershipDocument>('organization_memberships').create(
          [
            {
              _id: membershipId,
              organizationId: invitation.organizationId,
              userId: actorUserId,
              status: initialMembershipStatus,
              version: 1,
              mutationFence: 0,
            },
          ],
          { session },
        );
        if (!existingAssignment) {
          await this.model<RoleAssignmentDocument>('role_assignments').create(
            [
              {
                organizationId: invitation.organizationId,
                projectId: null,
                userId: actorUserId,
                roleId: targetRole._id,
                roleCode: targetRoleCode,
                assignedBy: invitation.invitedBy ?? actorUserId,
                mutationFence: 1,
              },
            ],
            { session },
          );
        }

        const shouldProvisionProjects =
          invitedProjectIds.length > 0 ||
          invitedAccessScope === 'SPECIFIC_PROJECTS';
        if (shouldProvisionProjects) {
          const candidateObjectIds = [
            ...new Set(invitedProjectIds.map((id) => id.toLowerCase())),
          ].map((id) => new Types.ObjectId(id));
          const projectsModel = this.optionalModel<{
            _id: Types.ObjectId;
            organizationId: Types.ObjectId;
            status: string;
          }>('projects');
          let targetProjectIds: Types.ObjectId[] = [];
          if (typeof projectsModel?.find === 'function') {
            const projectFilter: Record<string, unknown> = {
              organizationId: invitation.organizationId,
              status: 'ACTIVE',
              $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }],
            };
            if (candidateObjectIds.length > 0) {
              projectFilter._id = { $in: candidateObjectIds };
            }
            const activeProjects = await projectsModel
              .find(projectFilter, { _id: 1 })
              .session(session)
              .lean()
              .exec();
            targetProjectIds = activeProjects.map((p) => p._id);
            if (
              candidateObjectIds.length > 0 &&
              targetProjectIds.length !== candidateObjectIds.length
            )
              throw new ConflictException({
                code: 'INVITATION_NOT_ACCEPTABLE',
              });
          } else if (invitedProjectRoleCode === 'TEAM_LEADER') {
            throw new ServiceUnavailableException({
              code: 'IAM_MEMBERSHIP_DEPENDENCY_UNAVAILABLE',
            });
          } else {
            targetProjectIds = candidateObjectIds;
          }

          if (targetProjectIds.length > 0) {
            const desiredProjectRoleCode: 'TEAM_LEADER' | 'MEMBER' =
              invitedProjectRoleCode === 'TEAM_LEADER'
                ? 'TEAM_LEADER'
                : 'MEMBER';
            const projectRole = await this.model<RoleDocument>('roles')
              .findOne({ code: desiredProjectRoleCode, isSystem: true })
              .session(session)
              .lean()
              .exec();
            if (!projectRole)
              throw new ServiceUnavailableException({
                code: 'IAM_MEMBERSHIP_DEPENDENCY_UNAVAILABLE',
              });
            const projectMembershipsModel = this.optionalModel<{
              _id: Types.ObjectId;
              organizationId: Types.ObjectId;
              projectId: Types.ObjectId;
              userId: Types.ObjectId;
              status: 'ACTIVE' | 'INACTIVE';
              joinedAt: Date;
            }>('project_memberships');

            for (const projectId of targetProjectIds) {
              if (
                typeof projectMembershipsModel?.findOne === 'function' &&
                typeof projectMembershipsModel?.create === 'function'
              ) {
                const existingPm = await projectMembershipsModel
                  .findOne({
                    organizationId: invitation.organizationId,
                    projectId,
                    userId: actorUserId,
                  })
                  .session(session)
                  .lean()
                  .exec();
                if (!existingPm) {
                  await projectMembershipsModel.create(
                    [
                      {
                        organizationId: invitation.organizationId,
                        projectId,
                        userId: actorUserId,
                        status: 'ACTIVE',
                        joinedAt: input.now,
                      },
                    ],
                    { session },
                  );
                } else if (
                  existingPm.status !== 'ACTIVE' &&
                  typeof projectMembershipsModel.updateOne === 'function'
                ) {
                  await projectMembershipsModel.updateOne(
                    { _id: existingPm._id },
                    { $set: { status: 'ACTIVE' } },
                    { session },
                  );
                }
              }

              const existingProjectAssignments =
                await this.model<RoleAssignmentDocument>('role_assignments')
                  .find({
                    organizationId: invitation.organizationId,
                    projectId,
                    userId: actorUserId,
                  })
                  .session(session)
                  .lean()
                  .exec();
              if (existingProjectAssignments.length === 0) {
                await this.model<RoleAssignmentDocument>(
                  'role_assignments',
                ).create(
                  [
                    {
                      organizationId: invitation.organizationId,
                      projectId,
                      userId: actorUserId,
                      roleId: projectRole._id,
                      roleCode: desiredProjectRoleCode,
                      assignedBy: invitation.invitedBy ?? actorUserId,
                      mutationFence: 1,
                    },
                  ],
                  { session },
                );
              }
            }
          }
        }
        const accepted = await this.invitations()
          .findOneAndUpdate(
            {
              _id: invitationId,
              organizationId: invitation.organizationId,
              contractVersion: 3,
              status: 'PENDING',
              version: input.expectedInvitationVersion,
              expiresAt: { $gt: input.now },
            },
            {
              $set: {
                status: 'ACCEPTED',
                acceptedAt: input.now,
                acceptedBy: actorUserId,
              },
              $inc: { version: 1 },
            },
            { new: true, session },
          )
          .lean()
          .exec();
        if (!accepted)
          throw new ConflictException({ code: 'INVITATION_NOT_ACCEPTABLE' });

        const operationId = new Types.ObjectId();
        const acknowledgement: AcceptInvitationAcknowledgement = {
          operationId: operationId.toHexString(),
          membership: {
            id: membershipId.toHexString(),
            organizationId: invitation.organizationId.toHexString(),
            userId: actorUserId.toHexString(),
            status: initialMembershipStatus,
            version: 1,
          },
          invitation: {
            id: accepted._id.toHexString(),
            status: 'ACCEPTED',
            version: accepted.version,
            expiresAt: accepted.expiresAt.toISOString(),
          },
        };
        await this.model<OperationDocument>('membership_operations').create(
          [
            {
              _id: operationId,
              actorUserId,
              organizationId: invitation.organizationId,
              contractVersion: 3,
              invitationId,
              membershipId,
              targetUserId: actorUserId,
              keyHash,
              fingerprintHash,
              command: 'ACCEPT',
              status: 'COMMITTED',
              httpStatus: 200,
              resultBody: acknowledgement,
              committedAt: input.now,
              expiresAt: new Date(input.now.getTime() + operationRetentionMs),
            },
          ],
          { session },
        );
        await this.connectionOrThrow()
          .useDb(AUDIT_DATABASE_NAME, { useCache: true })
          .collection(IAM_AUDIT_COLLECTION_NAME)
          .insertOne(
            {
              eventId: randomUUID(),
              schemaVersion: 2,
              operationId: operationId.toHexString(),
              organizationId: invitation.organizationId.toHexString(),
              actorUserId: actorUserId.toHexString(),
              scope: 'ORGANIZATION',
              result: 'SUCCESS',
              action: 'ORGANIZATION_INVITATION_ACCEPTED',
              reasonCode: 'INVITATION_ACCEPTED',
              occurredAt: input.now,
              membershipId: membershipId.toHexString(),
              targetResource: 'ORGANIZATION_MEMBERSHIP',
              targetResourceId: membershipId.toHexString(),
              invitationIds: [invitationId.toHexString()],
              before: {
                membershipStatus: 'ABSENT',
                membershipVersion: 0,
                invitationStatus: 'PENDING',
                invitationVersion: invitation.version,
              },
              after: {
                membershipStatus: initialMembershipStatus,
                membershipVersion: 1,
                invitationStatus: 'ACCEPTED',
                invitationVersion: accepted.version,
              },
            },
            { session },
          );
        result = { acknowledgement, replayed: false };
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (isDuplicateKey(error)) {
        const prior = await this.model<OperationDocument>(
          'membership_operations',
        )
          .findOne({
            actorUserId,
            keyHash,
            command: 'ACCEPT',
            contractVersion: 3,
          })
          .lean()
          .exec();
        if (prior && prior.expiresAt.getTime() > input.now.getTime()) {
          if (prior.fingerprintHash !== fingerprintHash)
            throw new ConflictException({ code: 'IDEMPOTENCY_KEY_REUSED' });
          return { acknowledgement: prior.resultBody, replayed: true };
        }
        throw new ConflictException({ code: 'INVITATION_NOT_ACCEPTABLE' });
      }
      throw new InternalServerErrorException({
        code: 'IAM_MEMBERSHIP_MUTATION_FAILED',
      });
    } finally {
      await session.endSession();
    }
    if (!result) throw new Error('Invitation acceptance returned no result');
    return result;
  }

  private recipientJoinStages(email: string): PipelineStage[] {
    return [
      {
        $match: {
          contractVersion: 3,
          email,
        },
      },
      {
        $lookup: {
          from: 'organizations',
          localField: 'organizationId',
          foreignField: '_id',
          as: 'organization',
        },
      },
      { $unwind: '$organization' },
      {
        $project: {
          _id: 1,
          organizationId: 1,
          email: 1,
          status: 1,
          version: 1,
          expiresAt: 1,
          createdAt: 1,
          organizationName: '$organization.name',
        },
      },
    ];
  }

  private mapInvitation(row: RecipientInvitationRow): RecipientInvitation {
    return {
      id: row._id.toHexString(),
      organizationId: row.organizationId.toHexString(),
      status: row.status,
      version: row.version,
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      invitedEmail: row.email,
      organizationName: row.organizationName,
    };
  }

  private invitations(): Model<RecipientInvitationRow> {
    return this.model<RecipientInvitationRow>('organization_invitations');
  }

  private optionalModel<T>(name: string): Model<T> | undefined {
    return this.connectionOrThrow().models[modelName(name)] as
      Model<T> | undefined;
  }

  private model<T>(name: string): Model<T> {
    const model = this.connectionOrThrow().models[modelName(name)] as
      Model<T> | undefined;
    if (!model)
      throw new ServiceUnavailableException({
        code: 'IAM_MEMBERSHIP_DEPENDENCY_UNAVAILABLE',
      });
    return model;
  }

  private connectionOrThrow(): Connection {
    if (!this.connection)
      throw new ServiceUnavailableException({
        code: 'IAM_MEMBERSHIP_DEPENDENCY_UNAVAILABLE',
      });
    return this.connection;
  }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isDuplicateKey(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 11000
  );
}
