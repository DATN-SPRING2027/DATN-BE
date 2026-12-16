import {
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Types, type Connection } from 'mongoose';
import {
  createRedisUnavailableException,
  isRedisUnavailableError,
} from '../../common/redis/redis-error.util';
import {
  AUTH_SECURITY_STORE,
  type AuthSecurityStore,
} from '../../services/iam/application/authentication/auth-security.store';
import { IAM_PERSISTENCE } from '../../services/iam/infrastructure/persistence';

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

export interface VerifyActiveSagProjectSessionInput {
  readonly userId: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly sessionId?: string;
  readonly userFence?: number;
  readonly tokenDigest?: string;
}

export interface VerifyActiveSagProjectSessionResult {
  readonly active: boolean;
  readonly reason?: string;
  readonly actorName?: string;
}

/**
 * Live authoritative IAM + session verification used by `POST /ai-engine/auth/sag-exchange`
 * (Priority 0 / TB4 Vector C) so a pre-revocation 30s one-time SSO code can NEVER be
 * exchanged for a fresh SAG JWT after project removal, org suspension, user suspension,
 * logout, or revoke-all-sessions. Fails closed (`503`) on DB or Redis unavailability.
 */
@Injectable()
export class SagPrincipalVerificationService {
  constructor(
    @Optional()
    @InjectConnection(IAM_PERSISTENCE.databaseName)
    private readonly connection?: Connection,
    @Optional()
    @Inject(AUTH_SECURITY_STORE)
    private readonly securityStore?: AuthSecurityStore,
  ) {}

  async verifyActiveProjectSession(
    input: VerifyActiveSagProjectSessionInput,
  ): Promise<VerifyActiveSagProjectSessionResult> {
    if (
      ![input.userId, input.organizationId, input.projectId].every((id) =>
        OBJECT_ID_RE.test(id),
      )
    ) {
      return { active: false, reason: 'INVALID_SCOPE_IDS' };
    }

    if (input.tokenDigest && this.securityStore) {
      let revoked = false;
      try {
        revoked = await this.securityStore.isTokenRevoked(input.tokenDigest);
      } catch (error) {
        if (isRedisUnavailableError(error)) {
          throw createRedisUnavailableException();
        }
        throw error;
      }
      if (revoked) {
        return { active: false, reason: 'TOKEN_REVOKED' };
      }
    }

    if (!this.connection?.db) {
      throw new ServiceUnavailableException({
        code: 'IAM_SCOPE_UNAVAILABLE',
        message: 'Project membership verification is temporarily unavailable.',
      });
    }

    const db = this.connection.db;
    const userObjId = new Types.ObjectId(input.userId);
    const orgObjId = new Types.ObjectId(input.organizationId);
    const projectObjId = new Types.ObjectId(input.projectId);
    const now = new Date();

    const sessionFilter: Record<string, unknown> = {
      userId: userObjId,
      isRevoked: false,
      expiresAt: { $gt: now },
    };
    if (input.sessionId && input.sessionId.trim()) {
      const sid = input.sessionId.trim();
      sessionFilter.$or = OBJECT_ID_RE.test(sid)
        ? [{ sessionId: sid }, { _id: new Types.ObjectId(sid) }]
        : [{ sessionId: sid }];
    }

    const [
      account,
      orgMembership,
      projectMembership,
      projectRow,
      activeSession,
    ] = await Promise.all([
      db.collection('users').findOne(
        { _id: userObjId, status: 'ACTIVE' },
        {
          projection: {
            _id: 1,
            name: 1,
            fullName: 1,
            email: 1,
            mutationFence: 1,
          },
        },
      ),
      db
        .collection('organization_memberships')
        .findOne(
          { userId: userObjId, organizationId: orgObjId, status: 'ACTIVE' },
          { projection: { _id: 1 } },
        ),
      db.collection('project_memberships').findOne(
        {
          userId: userObjId,
          organizationId: orgObjId,
          projectId: projectObjId,
          status: 'ACTIVE',
        },
        { projection: { _id: 1 } },
      ),
      db
        .collection('projects')
        .findOne(
          { _id: projectObjId, organizationId: orgObjId, status: 'ACTIVE' },
          { projection: { _id: 1 } },
        ),
      db
        .collection('refresh_sessions')
        .findOne(sessionFilter, { projection: { _id: 1 } }),
    ]);

    if (!account) {
      return { active: false, reason: 'USER_INACTIVE' };
    }
    const accountRecord = account as Record<string, unknown>;
    if (typeof input.userFence === 'number') {
      const currentFence =
        typeof accountRecord.mutationFence === 'number'
          ? accountRecord.mutationFence
          : 0;
      if (currentFence !== input.userFence) {
        return { active: false, reason: 'USER_FENCE_MISMATCH' };
      }
    }
    if (!activeSession) {
      return { active: false, reason: 'SESSION_REVOKED' };
    }
    if (!orgMembership) {
      return { active: false, reason: 'ORG_MEMBERSHIP_INACTIVE' };
    }
    if (!projectRow) {
      return { active: false, reason: 'PROJECT_INACTIVE' };
    }
    if (!projectMembership) {
      return { active: false, reason: 'PROJECT_MEMBERSHIP_INACTIVE' };
    }

    const actorName =
      (typeof accountRecord.fullName === 'string' &&
        accountRecord.fullName.trim()) ||
      (typeof accountRecord.name === 'string' && accountRecord.name.trim()) ||
      (typeof accountRecord.email === 'string' && accountRecord.email.trim()) ||
      undefined;

    return { active: true, ...(actorName ? { actorName } : {}) };
  }
}
