import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getSharedHttpRedisConnection } from './redis-connection';
import {
  createRedisUnavailableException,
  isRedisUnavailableError,
} from './redis-error.util';

export const DEFAULT_PRINCIPAL_REVOCATION_PREFIX =
  'continuum:sag:principal_rev';

export function resolvePrincipalRevocationPrefix(
  config?: ConfigService,
): string {
  const raw =
    config?.get<string>('CONTINUUM_PRINCIPAL_REVOCATION_PREFIX') ??
    config?.get<string>('SAG_CONTINUUM_PRINCIPAL_REVOCATION_PREFIX') ??
    process.env.CONTINUUM_PRINCIPAL_REVOCATION_PREFIX ??
    process.env.SAG_CONTINUUM_PRINCIPAL_REVOCATION_PREFIX ??
    DEFAULT_PRINCIPAL_REVOCATION_PREFIX;
  const cleaned = raw.trim().replace(/:+$/, '');
  return cleaned || DEFAULT_PRINCIPAL_REVOCATION_PREFIX;
}

function normalizeId(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Publishes monotonic principal revocation epochs into the canonical Redis
 * namespace shared between Continuum BE and SAG (Priority 0 / TB4).
 *
 * Keys are persistent (no TTL expiry) monotonic integers; SAG embeds the live
 * Redis boot nonce (`instance_id`) and epoch snapshot into every Continuum JWT
 * at mint time and verifies them via a single pipelined `MGET` on every request
 * (0s revocation window, multi-replica atomic, fail-closed `503` on Redis outage).
 */
@Injectable()
export class PrincipalRevocationService {
  private readonly logger = new Logger(PrincipalRevocationService.name);
  private readonly prefix: string;

  constructor(private readonly config: ConfigService) {
    this.prefix = resolvePrincipalRevocationPrefix(config);
  }

  userEpochKey(userId: string): string {
    return `${this.prefix}:user:${normalizeId(userId)}`;
  }

  orgUserEpochKey(organizationId: string, userId: string): string {
    return `${this.prefix}:org:${normalizeId(organizationId)}:user:${normalizeId(userId)}`;
  }

  projectUserEpochKey(projectId: string, userId: string): string {
    return `${this.prefix}:project:${normalizeId(projectId)}:user:${normalizeId(userId)}`;
  }

  projectAllEpochKey(projectId: string): string {
    return `${this.prefix}:project:${normalizeId(projectId)}`;
  }

  async bumpUser(userId: string): Promise<number> {
    const cleaned = normalizeId(userId);
    if (!cleaned) return 0;
    return this.incrKey(this.userEpochKey(cleaned), 'user');
  }

  async bumpOrgUser(organizationId: string, userId: string): Promise<number> {
    const org = normalizeId(organizationId);
    const user = normalizeId(userId);
    if (!org || !user) return 0;
    return this.incrKey(this.orgUserEpochKey(org, user), 'org_user');
  }

  async bumpProjectUser(projectId: string, userId: string): Promise<number> {
    const project = normalizeId(projectId);
    const user = normalizeId(userId);
    if (!project || !user) return 0;
    return this.incrKey(
      this.projectUserEpochKey(project, user),
      'project_user',
    );
  }

  async bumpProjectAll(projectId: string): Promise<number> {
    const project = normalizeId(projectId);
    if (!project) return 0;
    return this.incrKey(this.projectAllEpochKey(project), 'project_all');
  }

  private async incrKey(key: string, scope: string): Promise<number> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const client = getSharedHttpRedisConnection(this.config);
        if (client.status === 'wait') {
          await client.connect();
        }
        const nextEpoch = await client.incr(key);
        return Number(nextEpoch);
      } catch (error) {
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          continue;
        }
        this.logger.error(
          `Failed to bump principal revocation epoch (${scope}): ${error instanceof Error ? error.message : String(error)}`,
        );
        if (isRedisUnavailableError(error)) {
          throw createRedisUnavailableException();
        }
        throw error;
      }
    }
    return 0;
  }
}
