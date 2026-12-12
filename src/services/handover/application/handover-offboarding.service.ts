import {
  HttpException,
  HttpStatus,
  Injectable,
  Optional,
} from '@nestjs/common';
import { Types } from 'mongoose';
import {
  HandoverIamScopeService,
  type OrgAdminOffboardingVisibleProject,
} from '../../iam/application/projects/handover-iam-scope.service';
import { RedisService } from '../infrastructure/redis/redis.service';
import { HandoverRepository } from './handover.repository';

const MAX_OFFBOARDING_REFERENCES = 500;
const OFFBOARDING_READ_RATE_LIMIT = { limit: 180, windowSeconds: 60 } as const;

export interface OffboardingSummaryRequestHeaders {
  authorization?: string;
  cookie?: string;
  organizationId?: string;
  expectedOrganizationId?: string;
  requestId?: string;
}

export interface MemberOffboardingHandoverCountsDto {
  openAsDepartingCount: number;
  pendingSuccessorCount: number;
  openAsCoordinatorCount: number;
  openAsSuccessorCount: number;
  activeProjectCount: number;
  activeProjectsWithoutOpenHandoverCount: number;
  hiddenPrivateProjectCount: number;
}

export interface VisibleProjectOffboardingHandoverDto {
  projectId: string;
  key: string;
  name: string;
  openAsDepartingCount: number;
  pendingSuccessorCount: number;
  openAsCoordinatorCount: number;
  openAsSuccessorCount: number;
  openHandoverIds: string[];
  canInitiateHandover: boolean;
  canOpenHandoverWorkspace: boolean;
}

export interface CoordinatorRecoveryRefDto {
  projectId: string;
  handoverId: string;
  isRestrictedProject: true;
}

export interface MemberOffboardingHandoverSummaryDto {
  organizationId: string;
  targetUserId: string;
  checkedAt: string;
  counts: MemberOffboardingHandoverCountsDto;
  visibleProjects: VisibleProjectOffboardingHandoverDto[];
  coordinatorRecoveryRefs: CoordinatorRecoveryRefDto[];
}

interface OffboardingHandoverProjection {
  _id: Types.ObjectId;
  projectId: Types.ObjectId;
  departingUserId: string;
  assignedLeaderId: string;
  successorUserId: string | null;
}

@Injectable()
export class HandoverOffboardingService {
  constructor(
    private readonly repository: HandoverRepository,
    private readonly iamScope: HandoverIamScopeService,
    @Optional()
    private readonly redis?: RedisService,
  ) {}

  private async assertReadRateLimit(
    organizationId: string,
    actorUserId: string,
  ): Promise<void> {
    if (!this.redis || typeof this.redis.consumeRateLimit !== 'function') {
      return;
    }
    let allowed = true;
    try {
      allowed = await this.redis.consumeRateLimit(
        `handover:read:${organizationId.toLowerCase()}:${actorUserId.toLowerCase()}`,
        OFFBOARDING_READ_RATE_LIMIT.limit,
        OFFBOARDING_READ_RATE_LIMIT.windowSeconds,
      );
    } catch {
      // Do not hard-fail read-only advisory summary on transient Redis errors.
      return;
    }
    if (!allowed) {
      throw new HttpException(
        {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many handover requests. Please retry later.',
          details: {
            bucket: 'read',
            retryAfterSeconds: OFFBOARDING_READ_RATE_LIMIT.windowSeconds,
          },
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async getMemberOffboardingSummary(
    organizationId: string,
    targetUserId: string,
    headers: OffboardingSummaryRequestHeaders,
  ): Promise<MemberOffboardingHandoverSummaryDto> {
    const actor = await this.iamScope.authenticateActor(
      headers.authorization,
      headers.cookie,
    );

    const scope = await this.iamScope.resolveOrgAdminOffboardingScope(
      actor,
      organizationId,
      targetUserId,
      {
        organizationHeader: headers.organizationId,
        expectedOrganizationId: headers.expectedOrganizationId,
      },
    );

    await this.assertReadRateLimit(scope.organizationId, scope.actorUserId);

    const targetLower = scope.targetUserId.toLowerCase();

    // Stream metadata in bounded batches: NEVER fetches handover titles,
    // task titles, document titles, work notes, item bodies, or AI chat.
    const openHandovers = this.repository.handovers
      .find({
        schemaVersion: 2,
        organizationId: new Types.ObjectId(scope.organizationId),
        status: 'OPEN',
        $or: [
          { departingUserId: targetLower },
          { assignedLeaderId: targetLower },
          { successorUserId: targetLower },
        ],
      })
      .select({
        _id: 1,
        projectId: 1,
        departingUserId: 1,
        assignedLeaderId: 1,
        successorUserId: 1,
      })
      .sort({ _id: 1 })
      .lean<OffboardingHandoverProjection[]>()
      .cursor({ batchSize: MAX_OFFBOARDING_REFERENCES });

    const visibleByProjectId = new Map<
      string,
      {
        project: OrgAdminOffboardingVisibleProject;
        openAsDepartingCount: number;
        pendingSuccessorCount: number;
        openAsCoordinatorCount: number;
        openAsSuccessorCount: number;
        openHandoverIdSet: Set<string>;
      }
    >();

    for (const project of scope.visibleProjects) {
      const projectId = project.projectId.toLowerCase();
      visibleByProjectId.set(projectId, {
        project,
        openAsDepartingCount: 0,
        pendingSuccessorCount: 0,
        openAsCoordinatorCount: 0,
        openAsSuccessorCount: 0,
        openHandoverIdSet: new Set<string>(),
      });
    }

    const restrictedProjectIdSet = new Set(
      scope.restrictedProjectIds.map((id) => id.toLowerCase()),
    );
    const activeProjectIdSet = new Set<string>([
      ...visibleByProjectId.keys(),
      ...restrictedProjectIdSet,
    ]);
    const activeProjectsWithOpenDepartingHandover = new Set<string>();

    let openAsDepartingCount = 0;
    let pendingSuccessorCount = 0;
    let openAsCoordinatorCount = 0;
    let openAsSuccessorCount = 0;

    const coordinatorRecoveryRefs: CoordinatorRecoveryRefDto[] = [];
    const seenRecoveryHandoverIds = new Set<string>();

    let referenceCount = 0;
    for await (const handover of openHandovers) {
      const handoverId = handover._id.toHexString().toLowerCase();
      const projectId = handover.projectId.toHexString().toLowerCase();

      const isDeparting =
        typeof handover.departingUserId === 'string' &&
        handover.departingUserId.toLowerCase() === targetLower;
      const isCoordinator =
        typeof handover.assignedLeaderId === 'string' &&
        handover.assignedLeaderId.toLowerCase() === targetLower;
      const isSuccessor =
        typeof handover.successorUserId === 'string' &&
        handover.successorUserId.toLowerCase() === targetLower;

      if (!isDeparting && !isCoordinator && !isSuccessor) {
        continue;
      }

      const isPendingSuccessor =
        isDeparting &&
        (handover.successorUserId === null ||
          handover.successorUserId === undefined ||
          (typeof handover.successorUserId === 'string' &&
            handover.successorUserId.trim() === ''));

      if (isDeparting) {
        openAsDepartingCount += 1;
        if (activeProjectIdSet.has(projectId)) {
          activeProjectsWithOpenDepartingHandover.add(projectId);
        }
      }
      if (isPendingSuccessor) {
        pendingSuccessorCount += 1;
      }
      if (isCoordinator) {
        openAsCoordinatorCount += 1;
      }
      if (isSuccessor) {
        openAsSuccessorCount += 1;
      }

      const visibleBucket = visibleByProjectId.get(projectId);
      if (visibleBucket) {
        if (isDeparting) visibleBucket.openAsDepartingCount += 1;
        if (isPendingSuccessor) visibleBucket.pendingSuccessorCount += 1;
        if (isCoordinator) visibleBucket.openAsCoordinatorCount += 1;
        if (isSuccessor) visibleBucket.openAsSuccessorCount += 1;
      }

      // Cap only returned references. Every row contributes to readiness.
      if (referenceCount >= MAX_OFFBOARDING_REFERENCES) continue;
      if (visibleBucket) {
        referenceCount += 1;
        visibleBucket.openHandoverIdSet.add(handoverId);
      } else if (isCoordinator && !seenRecoveryHandoverIds.has(handoverId)) {
        referenceCount += 1;
        seenRecoveryHandoverIds.add(handoverId);
        coordinatorRecoveryRefs.push({
          projectId,
          handoverId,
          isRestrictedProject: true,
        });
      }
    }

    const activeProjectCount = activeProjectIdSet.size;
    const activeProjectsWithoutOpenHandoverCount = Math.max(
      0,
      activeProjectCount - activeProjectsWithOpenDepartingHandover.size,
    );
    const hiddenPrivateProjectCount = restrictedProjectIdSet.size;

    const visibleProjects: VisibleProjectOffboardingHandoverDto[] = [
      ...visibleByProjectId.values(),
    ].map((bucket) => ({
      projectId: bucket.project.projectId.toLowerCase(),
      key: bucket.project.key,
      name: bucket.project.name,
      openAsDepartingCount: bucket.openAsDepartingCount,
      pendingSuccessorCount: bucket.pendingSuccessorCount,
      openAsCoordinatorCount: bucket.openAsCoordinatorCount,
      openAsSuccessorCount: bucket.openAsSuccessorCount,
      openHandoverIds: [...bucket.openHandoverIdSet].sort(),
      canInitiateHandover:
        bucket.project.callerIsProjectLeader &&
        bucket.openAsDepartingCount === 0,
      canOpenHandoverWorkspace: true,
    }));

    return {
      organizationId: scope.organizationId,
      targetUserId: scope.targetUserId,
      checkedAt: new Date().toISOString(),
      counts: {
        openAsDepartingCount,
        pendingSuccessorCount,
        openAsCoordinatorCount,
        openAsSuccessorCount,
        activeProjectCount,
        activeProjectsWithoutOpenHandoverCount,
        hiddenPrivateProjectCount,
      },
      visibleProjects,
      coordinatorRecoveryRefs,
    };
  }
}
