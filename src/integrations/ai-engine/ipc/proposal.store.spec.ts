import { ConfigService } from '@nestjs/config';
import {
  ProposalStore,
  ProposalStoreError,
  type ProposalKvBackend,
} from './proposal.store';

class InMemoryProposalKv implements ProposalKvBackend {
  private readonly store = new Map<
    string,
    { value: string; expiresAt: number }
  >();

  get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return Promise.resolve(null);
    if (Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return Promise.resolve(null);
    }
    return Promise.resolve(entry.value);
  }

  setPx(key: string, value: string, ttlMs: number): Promise<void> {
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
    return Promise.resolve();
  }

  async setNxPx(key: string, value: string, ttlMs: number): Promise<boolean> {
    const existing = await this.get(key);
    if (existing !== null) return false;
    await this.setPx(key, value, ttlMs);
    return true;
  }

  del(key: string): Promise<void> {
    this.store.delete(key);
    return Promise.resolve();
  }
}

describe('ProposalStore', () => {
  const config = new ConfigService({});

  it('executes writes exactly once across repeated commits (idempotent)', async () => {
    const kv = new InMemoryProposalKv();
    const store = new ProposalStore(config, kv);

    const created = await store.create({
      actorId: 'actor-1',
      organizationId: 'org-1',
      projectId: 'proj-1',
      threadId: 'thread-1',
      summary: 'Create 2 tasks',
      writes: [
        {
          name: 'continuum_create_task',
          args: { projectId: 'proj-1', title: 'A' },
        },
        {
          name: 'continuum_create_task',
          args: { projectId: 'proj-1', title: 'B' },
        },
      ],
    });

    const preflightFn = jest
      .fn()
      .mockResolvedValue({ ok: true, items: [{ ok: true }, { ok: true }] });
    const executeFn = jest
      .fn()
      .mockImplementation((w: { args: Record<string, unknown> }) =>
        Promise.resolve({
          ok: true,
          data: { title: w.args.title },
        }),
      );

    const first = await store.commit({
      proposalId: created.proposalId,
      actorId: 'actor-1',
      organizationId: 'org-1',
      threadId: 'thread-1',
      preflightFn,
      executeFn,
    });
    expect(first.alreadyCommitted).toBe(false);
    expect(first.results).toHaveLength(2);
    expect(executeFn).toHaveBeenCalledTimes(2);

    // Second commit MUST be idempotent: zero additional executions!
    const second = await store.commit({
      proposalId: created.proposalId,
      actorId: 'actor-1',
      organizationId: 'org-1',
      threadId: 'thread-1',
      preflightFn,
      executeFn,
    });
    expect(second.alreadyCommitted).toBe(true);
    expect(second.results).toEqual(first.results);
    expect(executeFn).toHaveBeenCalledTimes(2);
  });

  it('rejects commits from a different actor or different thread', async () => {
    const kv = new InMemoryProposalKv();
    const store = new ProposalStore(config, kv);

    const created = await store.create({
      actorId: 'actor-1',
      organizationId: 'org-1',
      projectId: 'proj-1',
      threadId: 'thread-1',
      summary: 'Transition task',
      writes: [
        {
          name: 'continuum_transition_task',
          args: { projectId: 'proj-1', taskId: 't1', toStatus: 'BLOCKED' },
        },
      ],
    });

    const executeFn = jest.fn();
    await expect(
      store.commit({
        proposalId: created.proposalId,
        actorId: 'actor-attacker',
        organizationId: 'org-1',
        threadId: 'thread-1',
        preflightFn: jest
          .fn()
          .mockResolvedValue({ ok: true, items: [{ ok: true }] }),
        executeFn,
      }),
    ).rejects.toMatchObject({ code: 'PROPOSAL_FORBIDDEN' });

    await expect(
      store.commit({
        proposalId: created.proposalId,
        actorId: 'actor-1',
        organizationId: 'org-1',
        threadId: 'thread-other',
        preflightFn: jest
          .fn()
          .mockResolvedValue({ ok: true, items: [{ ok: true }] }),
        executeFn,
      }),
    ).rejects.toMatchObject({ code: 'PROPOSAL_FORBIDDEN' });
    expect(executeFn).not.toHaveBeenCalled();
  });

  it('fails closed with zero writes executed when permissions are revoked before commit', async () => {
    const kv = new InMemoryProposalKv();
    const store = new ProposalStore(config, kv);

    const created = await store.create({
      actorId: 'actor-1',
      organizationId: 'org-1',
      projectId: 'proj-1',
      threadId: 'thread-1',
      summary: 'Transition task',
      writes: [
        {
          name: 'continuum_transition_task',
          args: { projectId: 'proj-1', taskId: 't1', toStatus: 'BLOCKED' },
        },
      ],
    });

    const executeFn = jest.fn();
    await expect(
      store.commit({
        proposalId: created.proposalId,
        actorId: 'actor-1',
        organizationId: 'org-1',
        threadId: 'thread-1',
        preflightFn: jest.fn().mockResolvedValue({
          ok: false,
          items: [
            {
              ok: false,
              error: { code: 'FORBIDDEN', message: 'Membership revoked' },
            },
          ],
        }),
        executeFn,
      }),
    ).rejects.toBeInstanceOf(ProposalStoreError);
    expect(executeFn).not.toHaveBeenCalled();
  });

  it('rejects expired proposals cleanly', async () => {
    const kv = new InMemoryProposalKv();
    const store = new ProposalStore(config, kv, 20);
    const created = await store.create({
      actorId: 'actor-1',
      organizationId: 'org-1',
      projectId: 'proj-1',
      threadId: 'thread-1',
      summary: 'Old write',
      writes: [
        {
          name: 'continuum_create_task',
          args: { projectId: 'proj-1', title: 'Old' },
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 45));
    await expect(
      store.commit({
        proposalId: created.proposalId,
        actorId: 'actor-1',
        organizationId: 'org-1',
        threadId: 'thread-1',
        preflightFn: jest.fn(),
        executeFn: jest.fn(),
      }),
    ).rejects.toMatchObject({ code: 'PROPOSAL_EXPIRED' });
  });
});
