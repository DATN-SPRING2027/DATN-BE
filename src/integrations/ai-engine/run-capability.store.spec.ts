import { ConfigService } from '@nestjs/config';
import {
  RunCapabilityStore,
  type CapabilityKvBackend,
} from './run-capability.store';

class InMemoryTtlKv implements CapabilityKvBackend {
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

  del(key: string): Promise<void> {
    this.store.delete(key);
    return Promise.resolve();
  }
}

describe('RunCapabilityStore', () => {
  const config = new ConfigService({
    OPERATIONAL_IPC_ENABLED: true,
    SAG_CHAT_STREAM_TIMEOUT_MS: 120_000,
    JWT_SECRET: 'test-jwt-secret-must-be-32-chars-minimum-0123456789',
  });

  it('mints an opaque 256-bit capability, encrypts auth material at rest, and resolves exact scope', async () => {
    const kv = new InMemoryTtlKv();
    const store = new RunCapabilityStore(config, kv);

    const minted = await store.mint({
      actorId: '660000000000000000000101',
      organizationId: '660000000000000000000099',
      projectId: '660000000000000000000001',
      allowedProjectIds: ['660000000000000000000001'],
      threadId: 'thread-abc',
      authorizationHeader: 'Bearer super-secret-jwt-value',
    });

    expect(minted.capability.length).toBeGreaterThanOrEqual(40);
    // Raw JWT must NOT appear in plaintext inside Redis values
    const rawValues = Array.from(
      (
        kv as unknown as { store: Map<string, { value: string }> }
      ).store.values(),
    ).map((e) => e.value);
    expect(rawValues.join('\n')).not.toContain('super-secret-jwt-value');

    const resolved = await store.resolve(minted.capability);
    expect(resolved).not.toBeNull();
    expect(resolved?.actorId).toBe('660000000000000000000101');
    expect(resolved?.organizationId).toBe('660000000000000000000099');
    expect(resolved?.projectId).toBe('660000000000000000000001');
    expect(resolved?.allowedProjectIds).toEqual(['660000000000000000000001']);
    expect(resolved?.authorizationHeader).toBe('Bearer super-secret-jwt-value');
  });

  it('rejects expired capabilities and revokes immediately on stream completion', async () => {
    const kv = new InMemoryTtlKv();
    const store = new RunCapabilityStore(config, kv);

    const shortLived = await store.mint({
      actorId: '660000000000000000000101',
      organizationId: '660000000000000000000099',
      projectId: '660000000000000000000001',
      allowedProjectIds: ['660000000000000000000001'],
      threadId: 'thread-short',
      ttlMs: 25,
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(await store.resolve(shortLived.capability)).toBeNull();

    const revocable = await store.mint({
      actorId: '660000000000000000000101',
      organizationId: '660000000000000000000099',
      projectId: '660000000000000000000001',
      allowedProjectIds: ['660000000000000000000001'],
      threadId: 'thread-rev',
    });
    expect(await store.resolve(revocable.capability)).not.toBeNull();
    await store.revoke(revocable.capability);
    expect(await store.resolve(revocable.capability)).toBeNull();
  });

  it('rejects unknown or malformed capability tokens', async () => {
    const kv = new InMemoryTtlKv();
    const store = new RunCapabilityStore(config, kv);
    expect(await store.resolve('')).toBeNull();
    expect(await store.resolve('nonexistent-token')).toBeNull();
  });
});
