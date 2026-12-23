import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getSharedHttpRedisConnection } from '../../common/redis/redis-connection';
import {
  createRedisUnavailableException,
  isRedisUnavailableError,
} from '../../common/redis/redis-error.util';

export const RUN_CAPABILITY_HEADER = 'X-Continuum-Run-Capability';
const KEY_PREFIX = 'continuum:ai:run-cap:';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

export interface CapabilityKvBackend {
  get(key: string): Promise<string | null>;
  setPx(key: string, value: string, ttlMs: number): Promise<void>;
  del(key: string): Promise<void>;
}

export interface MintRunCapabilityInput {
  actorId: string;
  organizationId: string;
  projectId: string;
  allowedProjectIds: string[];
  threadId: string;
  authorizationHeader?: string;
  cookieHeader?: string;
  voiceScope?: 'ROOM' | 'PRIVATE';
  ttlMs?: number;
}

export interface MintedRunCapability {
  capability: string;
  expiresAt: number;
}

export interface ResolvedRunCapability {
  actorId: string;
  organizationId: string;
  projectId: string;
  allowedProjectIds: string[];
  threadId: string;
  expiresAt: number;
  voiceScope?: 'ROOM' | 'PRIVATE';
  authorizationHeader?: string;
  cookieHeader?: string;
}

interface StoredCapabilityPayload {
  actorId: string;
  organizationId: string;
  projectId: string;
  allowedProjectIds: string[];
  threadId: string;
  expiresAt: number;
  voiceScope?: 'ROOM' | 'PRIVATE';
  authEnc?: string;
}

class RedisCapabilityKv implements CapabilityKvBackend {
  constructor(private readonly config: ConfigService) {}

  private client() {
    return getSharedHttpRedisConnection(this.config);
  }

  async get(key: string): Promise<string | null> {
    try {
      const client = this.client();
      if (client.status === 'wait') {
        await client.connect();
      }
      return await client.get(key);
    } catch (error) {
      if (isRedisUnavailableError(error)) {
        throw createRedisUnavailableException();
      }
      throw error;
    }
  }

  async setPx(key: string, value: string, ttlMs: number): Promise<void> {
    try {
      const client = this.client();
      if (client.status === 'wait') {
        await client.connect();
      }
      await client.set(key, value, 'PX', Math.max(1000, Math.floor(ttlMs)));
    } catch (error) {
      if (isRedisUnavailableError(error)) {
        throw createRedisUnavailableException();
      }
      throw error;
    }
  }

  async del(key: string): Promise<void> {
    const client = this.client();
    if (client.status === 'wait') {
      await client.connect();
    }
    await client.del(key);
  }
}

@Injectable()
export class RunCapabilityStore {
  private readonly logger = new Logger(RunCapabilityStore.name);
  private readonly kv: CapabilityKvBackend;
  private readonly encKey: Buffer;
  private readonly defaultTtlMs: number;
  private readonly enabled: boolean;

  constructor(
    private readonly config: ConfigService,
    @Optional() kv?: CapabilityKvBackend,
  ) {
    this.kv = kv ?? new RedisCapabilityKv(config);
    this.enabled = config.get<boolean>('OPERATIONAL_IPC_ENABLED') === true;
    const streamBudgetMs = Number(
      config.get<number>('SAG_CHAT_STREAM_TIMEOUT_MS') ?? 120_000,
    );
    this.defaultTtlMs =
      (Number.isFinite(streamBudgetMs) && streamBudgetMs > 0
        ? streamBudgetMs
        : 120_000) + 30_000;

    const configuredSecret =
      config.get<string>('OPERATIONAL_CAPABILITY_ENC_SECRET')?.trim() ||
      config.get<string>('JWT_SECRET')?.trim() ||
      '';
    const nodeEnv = (config.get<string>('NODE_ENV') ?? 'development').trim();
    if (this.enabled && nodeEnv === 'production' && !configuredSecret) {
      throw new Error(
        'OPERATIONAL_CAPABILITY_ENC_SECRET or JWT_SECRET is required in production when OPERATIONAL_IPC_ENABLED=true.',
      );
    }
    const secretSource = configuredSecret || randomBytes(32).toString('hex');
    this.encKey = createHash('sha256')
      .update(`continuum:run-cap:v1:${secretSource}`)
      .digest();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  private storageKey(capability: string): string {
    const digest = createHash('sha256').update(capability).digest('hex');
    return `${KEY_PREFIX}${digest}`;
  }

  private encryptAuth(auth: {
    authorizationHeader?: string;
    cookieHeader?: string;
  }): string | undefined {
    if (!auth.authorizationHeader && !auth.cookieHeader) {
      return undefined;
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encKey, iv);
    const plaintext = Buffer.from(JSON.stringify(auth), 'utf8');
    const ciphertext = Buffer.concat([
      cipher.update(plaintext),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ciphertext]).toString('base64');
  }

  private decryptAuth(
    encoded?: string,
  ): { authorizationHeader?: string; cookieHeader?: string } | null {
    if (!encoded) {
      return {};
    }
    try {
      const raw = Buffer.from(encoded, 'base64');
      if (raw.length < 28) {
        return null;
      }
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const ciphertext = raw.subarray(28);
      const decipher = createDecipheriv('aes-256-gcm', this.encKey, iv);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
      ]).toString('utf8');
      const parsed = JSON.parse(plaintext) as Record<string, unknown>;
      return {
        ...(typeof parsed.authorizationHeader === 'string'
          ? { authorizationHeader: parsed.authorizationHeader }
          : {}),
        ...(typeof parsed.cookieHeader === 'string'
          ? { cookieHeader: parsed.cookieHeader }
          : {}),
      };
    } catch {
      return null;
    }
  }

  async mint(input: MintRunCapabilityInput): Promise<MintedRunCapability> {
    const capability = randomBytes(32).toString('base64url');
    const ttlMs =
      typeof input.ttlMs === 'number' && input.ttlMs > 0
        ? Math.floor(input.ttlMs)
        : this.defaultTtlMs;
    const expiresAt = Date.now() + ttlMs;
    const payload: StoredCapabilityPayload = {
      actorId: input.actorId,
      organizationId: input.organizationId,
      projectId: input.projectId,
      allowedProjectIds: [...input.allowedProjectIds],
      threadId: input.threadId,
      expiresAt,
      ...(input.voiceScope ? { voiceScope: input.voiceScope } : {}),
      authEnc: this.encryptAuth({
        authorizationHeader: input.authorizationHeader,
        cookieHeader: input.cookieHeader,
      }),
    };
    await this.kv.setPx(
      this.storageKey(capability),
      JSON.stringify(payload),
      ttlMs,
    );
    return { capability, expiresAt };
  }

  async resolve(capability: string): Promise<ResolvedRunCapability | null> {
    const trimmed = typeof capability === 'string' ? capability.trim() : '';
    if (!trimmed || !TOKEN_PATTERN.test(trimmed)) {
      return null;
    }
    const raw = await this.kv.get(this.storageKey(trimmed));
    if (!raw) {
      return null;
    }
    let parsed: StoredCapabilityPayload;
    try {
      parsed = JSON.parse(raw) as StoredCapabilityPayload;
    } catch {
      return null;
    }
    if (
      typeof parsed.expiresAt !== 'number' ||
      Date.now() >= parsed.expiresAt
    ) {
      await this.revoke(trimmed).catch(() => undefined);
      return null;
    }
    const auth = this.decryptAuth(parsed.authEnc);
    if (auth === null) {
      return null;
    }
    return {
      actorId: parsed.actorId,
      organizationId: parsed.organizationId,
      projectId: parsed.projectId,
      allowedProjectIds: Array.isArray(parsed.allowedProjectIds)
        ? [...parsed.allowedProjectIds]
        : [parsed.projectId],
      threadId: parsed.threadId,
      expiresAt: parsed.expiresAt,
      ...(parsed.voiceScope === 'ROOM' || parsed.voiceScope === 'PRIVATE'
        ? { voiceScope: parsed.voiceScope }
        : {}),
      ...auth,
    };
  }

  async revoke(capability: string): Promise<void> {
    const trimmed = typeof capability === 'string' ? capability.trim() : '';
    if (!trimmed) {
      return;
    }
    try {
      await this.kv.del(this.storageKey(trimmed));
    } catch (error) {
      this.logger.warn(
        `Failed to revoke run capability: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
