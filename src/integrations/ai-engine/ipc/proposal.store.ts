import { randomBytes } from 'crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getSharedHttpRedisConnection } from '../../../common/redis/redis-connection';

const PROPOSAL_KEY_PREFIX = 'continuum:ai:op-proposal:';
const LOCK_KEY_PREFIX = 'continuum:ai:op-proposal-lock:';
const DEFAULT_PROPOSAL_TTL_MS = 10 * 60 * 1000; // 10 minutes
const COMMIT_LOCK_TTL_MS = 30_000;

export interface ProposalKvBackend {
  get(key: string): Promise<string | null>;
  setPx(key: string, value: string, ttlMs: number): Promise<void>;
  setNxPx(key: string, value: string, ttlMs: number): Promise<boolean>;
  del(key: string): Promise<void>;
  delIfMatch?(key: string, expectedValue: string): Promise<void>;
}

export interface StagedWriteOperation {
  name: string;
  args: Record<string, unknown>;
}

export interface ProposalExecutionResultItem {
  name: string;
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

export interface CreateProposalInput {
  actorId: string;
  organizationId: string;
  projectId: string;
  threadId: string;
  summary: string;
  writes: StagedWriteOperation[];
}

export interface CreatedProposal {
  proposalId: string;
  expiresAt: string;
}

export interface CommitProposalInput {
  proposalId: string;
  actorId: string;
  organizationId: string;
  threadId?: string;
  writesOverride?: StagedWriteOperation[];
  preflightFn: (writes: StagedWriteOperation[]) => Promise<{
    ok: boolean;
    items: Array<{ ok: boolean; error?: { code: string; message: string } }>;
  }>;
  executeFn: (write: StagedWriteOperation) => Promise<{
    ok: boolean;
    data?: unknown;
    error?: { code: string; message: string };
  }>;
}

export interface CommitProposalOutput {
  proposalId: string;
  alreadyCommitted: boolean;
  results: ProposalExecutionResultItem[];
}

interface StoredProposalRecord {
  proposalId: string;
  actorId: string;
  organizationId: string;
  projectId: string;
  threadId: string;
  summary: string;
  writes: StagedWriteOperation[];
  createdAt: string;
  expiresAtMs: number;
  status: 'pending' | 'committed';
  commitResults?: ProposalExecutionResultItem[];
  committedAt?: string;
}

export class ProposalStoreError extends Error {
  constructor(
    public readonly code:
      | 'PROPOSAL_NOT_FOUND'
      | 'PROPOSAL_EXPIRED'
      | 'PROPOSAL_FORBIDDEN'
      | 'PROPOSAL_IN_PROGRESS'
      | 'PROPOSAL_PREFLIGHT_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'ProposalStoreError';
  }
}

class RedisProposalKv implements ProposalKvBackend {
  constructor(private readonly config: ConfigService) {}

  private client() {
    return getSharedHttpRedisConnection(this.config);
  }

  async get(key: string): Promise<string | null> {
    const client = this.client();
    if (client.status === 'wait') {
      await client.connect();
    }
    return client.get(key);
  }

  async setPx(key: string, value: string, ttlMs: number): Promise<void> {
    const client = this.client();
    if (client.status === 'wait') {
      await client.connect();
    }
    await client.set(key, value, 'PX', Math.max(1000, Math.floor(ttlMs)));
  }

  async setNxPx(key: string, value: string, ttlMs: number): Promise<boolean> {
    const client = this.client();
    if (client.status === 'wait') {
      await client.connect();
    }
    const res = await client.set(
      key,
      value,
      'PX',
      Math.max(1000, Math.floor(ttlMs)),
      'NX',
    );
    return res === 'OK';
  }

  async del(key: string): Promise<void> {
    const client = this.client();
    if (client.status === 'wait') {
      await client.connect();
    }
    await client.del(key);
  }

  async delIfMatch(key: string, expectedValue: string): Promise<void> {
    const client = this.client();
    if (client.status === 'wait') {
      await client.connect();
    }
    const lua =
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
    await client.eval(lua, 1, key, expectedValue);
  }
}

@Injectable()
export class ProposalStore {
  private readonly logger = new Logger(ProposalStore.name);
  private readonly kv: ProposalKvBackend;
  private readonly ttlMs: number;

  constructor(
    config: ConfigService,
    @Optional() kv?: ProposalKvBackend,
    @Optional() ttlMs?: number,
  ) {
    this.kv = kv ?? new RedisProposalKv(config);
    this.ttlMs =
      typeof ttlMs === 'number' && ttlMs > 0 ? ttlMs : DEFAULT_PROPOSAL_TTL_MS;
  }

  private key(proposalId: string): string {
    return `${PROPOSAL_KEY_PREFIX}${proposalId}`;
  }

  private lockKey(proposalId: string): string {
    return `${LOCK_KEY_PREFIX}${proposalId}`;
  }

  async create(input: CreateProposalInput): Promise<CreatedProposal> {
    const proposalId = `prop_${randomBytes(16).toString('hex')}`;
    const now = Date.now();
    const expiresAtMs = now + this.ttlMs;
    const record: StoredProposalRecord = {
      proposalId,
      actorId: input.actorId,
      organizationId: input.organizationId,
      projectId: input.projectId,
      threadId: input.threadId,
      summary: input.summary.slice(0, 300),
      writes: input.writes,
      createdAt: new Date(now).toISOString(),
      expiresAtMs,
      status: 'pending',
    };
    await this.kv.setPx(
      this.key(proposalId),
      JSON.stringify(record),
      this.ttlMs,
    );
    return {
      proposalId,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  async commit(input: CommitProposalInput): Promise<CommitProposalOutput> {
    const lockToken = `${input.actorId}:${randomBytes(8).toString('hex')}`;
    const lockAcquired = await this.kv.setNxPx(
      this.lockKey(input.proposalId),
      lockToken,
      COMMIT_LOCK_TTL_MS,
    );
    if (!lockAcquired) {
      throw new ProposalStoreError(
        'PROPOSAL_IN_PROGRESS',
        `Proposal ${input.proposalId} is currently being committed.`,
      );
    }

    try {
      const raw = await this.kv.get(this.key(input.proposalId));
      if (!raw) {
        throw new ProposalStoreError(
          'PROPOSAL_EXPIRED',
          `Proposal ${input.proposalId} does not exist or has expired.`,
        );
      }

      const record = JSON.parse(raw) as StoredProposalRecord;
      if (
        record.actorId !== input.actorId ||
        record.organizationId !== input.organizationId
      ) {
        throw new ProposalStoreError(
          'PROPOSAL_FORBIDDEN',
          'Proposal is bound to a different actor or organization.',
        );
      }
      if (
        input.threadId &&
        record.threadId &&
        record.threadId !== input.threadId
      ) {
        throw new ProposalStoreError(
          'PROPOSAL_FORBIDDEN',
          'Proposal is bound to a different conversation thread.',
        );
      }
      if (record.status === 'committed') {
        return {
          proposalId: record.proposalId,
          alreadyCommitted: true,
          results: record.commitResults ?? [],
        };
      }
      if (Date.now() >= record.expiresAtMs) {
        await this.kv.del(this.key(record.proposalId)).catch(() => undefined);
        throw new ProposalStoreError(
          'PROPOSAL_EXPIRED',
          `Proposal ${record.proposalId} has expired.`,
        );
      }

      let effectiveWrites = record.writes;
      if (input.writesOverride !== undefined) {
        if (
          !Array.isArray(input.writesOverride) ||
          input.writesOverride.length === 0 ||
          input.writesOverride.length > record.writes.length
        ) {
          throw new ProposalStoreError(
            'PROPOSAL_FORBIDDEN',
            'Patched draft writes must be a non-empty subset of staged writes.',
          );
        }
        // Match each override item in order against original staged writes (preventing tool swap & locking projectId)
        let cursor = 0;
        const mergedList: StagedWriteOperation[] = [];
        for (const patch of input.writesOverride) {
          while (
            cursor < record.writes.length &&
            record.writes[cursor].name !== patch.name
          ) {
            cursor++;
          }
          if (cursor >= record.writes.length) {
            throw new ProposalStoreError(
              'PROPOSAL_FORBIDDEN',
              `Tool '${patch.name}' was not part of the original staged proposal.`,
            );
          }
          const orig = record.writes[cursor++];
          mergedList.push({
            name: orig.name,
            args: {
              ...orig.args,
              ...patch.args,
              ...(typeof orig.args.projectId === 'string' || record.projectId
                ? { projectId: orig.args.projectId ?? record.projectId }
                : {}),
            },
          });
        }
        effectiveWrites = mergedList;
      }

      // Mandatory live re-validation & preflight immediately before executing any write
      const preflight = await input.preflightFn(effectiveWrites);
      if (!preflight.ok) {
        const firstErr = preflight.items.find((item) => !item.ok)?.error;
        throw new ProposalStoreError(
          'PROPOSAL_PREFLIGHT_FAILED',
          firstErr?.message ??
            'Live preflight permission/validation check failed before commit.',
        );
      }

      const results: ProposalExecutionResultItem[] = [];
      for (const write of effectiveWrites) {
        try {
          const res = await input.executeFn(write);
          results.push({
            name: write.name,
            ok: res.ok,
            ...(res.data !== undefined ? { data: res.data } : {}),
            ...(res.error ? { error: res.error } : {}),
          });
        } catch (error) {
          // Record failure without aborting commit state persistence so prior
          // already-executed writes are NEVER re-executed on a retry!
          results.push({
            name: write.name,
            ok: false,
            error: {
              code: 'TOOL_EXECUTION_EXCEPTION',
              message:
                error instanceof Error
                  ? error.message
                  : 'Unexpected tool execution error.',
            },
          });
        }
      }

      const updated: StoredProposalRecord = {
        ...record,
        status: 'committed',
        commitResults: results,
        committedAt: new Date().toISOString(),
      };
      const remainingTtl = Math.max(60_000, record.expiresAtMs - Date.now());
      await this.kv.setPx(
        this.key(record.proposalId),
        JSON.stringify(updated),
        remainingTtl,
      );

      this.logger.log(
        JSON.stringify({
          event: 'operational_proposal_committed',
          proposalId: record.proposalId,
          actorId: record.actorId,
          organizationId: record.organizationId,
          projectId: record.projectId,
          writeCount: record.writes.length,
          succeeded: results.filter((r) => r.ok).length,
        }),
      );

      return {
        proposalId: record.proposalId,
        alreadyCommitted: false,
        results,
      };
    } finally {
      const lKey = this.lockKey(input.proposalId);
      if (this.kv.delIfMatch) {
        await this.kv.delIfMatch(lKey, lockToken).catch(() => undefined);
      } else {
        await this.kv.del(lKey).catch(() => undefined);
      }
    }
  }
}
