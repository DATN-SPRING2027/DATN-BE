import { ConfigService } from '@nestjs/config';
import { AiChatService } from './ai-chat.service';
import {
  RUN_CAPABILITY_HEADER,
  RunCapabilityStore,
  type CapabilityKvBackend,
} from './run-capability.store';

class MemoryKv implements CapabilityKvBackend {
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

describe('AiChatService + RunCapabilityStore integration', () => {
  const PROJECT_ID = '660000000000000000000001';
  const ACTOR_ID = '660000000000000000000101';
  const ORG_ID = '660000000000000000000099';

  it('mints X-Continuum-Run-Capability after project check and revokes when stream finishes', async () => {
    const kv = new MemoryKv();
    const config = new ConfigService({
      OPERATIONAL_IPC_ENABLED: true,
      SAG_CHAT_STREAM_TIMEOUT_MS: 60_000,
      JWT_ACCESS_SECRET: 'test-jwt-secret-must-be-32-chars-minimum-0123456789',
    });
    const capStore = new RunCapabilityStore(config, kv);

    const authMock = {
      getCurrentIdentity: jest.fn().mockResolvedValue({
        id: ACTOR_ID,
        email: 'an@continuum.vn',
        name: 'Nguyen An',
        organizationId: ORG_ID,
        roles: ['PROJECT_LEADER'],
      }),
    };
    const projectsMock = {
      get: jest.fn().mockResolvedValue({
        id: PROJECT_ID,
        organizationId: ORG_ID,
        status: 'ACTIVE',
      }),
    };

    let capturedCapabilityHeader = '';
    const aiEngineMock = {
      request: jest.fn().mockImplementation((req: { path: string }) => {
        if (req.path === '/api/v1/auth/continuum-login') {
          return Promise.resolve({
            status: 200,
            body: { access_token: 'aaa.bbb.ccc' },
          });
        }
        if (req.path === '/api/v1/agents/default') {
          return Promise.resolve({ status: 200, body: { id: 'agent-1' } });
        }
        return Promise.resolve({ status: 200, body: {} });
      }),
      requestStream: jest
        .fn()
        .mockImplementation((req: { headers?: Record<string, string> }) => {
          capturedCapabilityHeader = req.headers?.[RUN_CAPABILITY_HEADER] ?? '';
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `event: run.completed\ndata: ${JSON.stringify({ payload: { output: 'Done [R1]', answer_status: 'answered', citations: [] } })}\n\n`,
                ),
              );
              controller.close();
            },
          });
          return Promise.resolve({ status: 200, stream });
        }),
    };

    const iamScopeMock = {
      resolveProjectActorContext: jest.fn().mockResolvedValue({
        isProjectMember: true,
        projectId: PROJECT_ID,
        organizationId: ORG_ID,
      }),
    };

    const service = new AiChatService(
      authMock as never,
      projectsMock as never,
      aiEngineMock as never,
      iamScopeMock as never,
      undefined,
      undefined,
      undefined,
      undefined,
      capStore,
    );

    const stream = await service.openAskStream(
      { authorization: 'Bearer actor-jwt-123' },
      PROJECT_ID,
      'thread-1',
      { query: 'Dự án có mấy task quá hạn?' },
    );

    expect(capturedCapabilityHeader.length).toBeGreaterThanOrEqual(40);
    // While stream is still open, capability MUST resolve to the exact actor & project
    const resolvedBeforeClose = await capStore.resolve(
      capturedCapabilityHeader,
    );
    expect(resolvedBeforeClose?.actorId).toBe(ACTOR_ID);
    expect(resolvedBeforeClose?.allowedProjectIds).toEqual([PROJECT_ID]);

    const frames = [];
    for await (const frame of stream) {
      frames.push(frame);
    }
    expect(frames.length).toBeGreaterThan(0);

    // Immediately after stream completion, capability MUST be revoked!
    expect(await capStore.resolve(capturedCapabilityHeader)).toBeNull();
  });

  it('revokes capability immediately if unstarted (suspendedStart) generator is cancelled before first next()', async () => {
    const kv = new MemoryKv();
    const config = new ConfigService({
      OPERATIONAL_IPC_ENABLED: true,
      SAG_CHAT_STREAM_TIMEOUT_MS: 60_000,
      JWT_SECRET: 'test-jwt-secret-must-be-32-chars-minimum-0123456789',
    });
    const capStore = new RunCapabilityStore(config, kv);
    const authMock = {
      getCurrentIdentity: jest.fn().mockResolvedValue({
        id: ACTOR_ID,
        email: 'an@continuum.vn',
        name: 'Nguyen An',
        organizationId: ORG_ID,
        roles: ['PROJECT_LEADER'],
      }),
    };
    const projectsMock = { get: jest.fn() };
    const iamScopeMock = {
      resolveProjectActorContext: jest.fn().mockResolvedValue({
        isProjectMember: true,
        projectId: PROJECT_ID,
        organizationId: ORG_ID,
      }),
    };
    let capToken = '';
    const aiEngineMock = {
      request: jest.fn().mockImplementation((req: { path: string }) => {
        if (req.path === '/api/v1/auth/continuum-login') {
          return Promise.resolve({
            status: 200,
            body: { access_token: 'aaa.bbb.ccc' },
          });
        }
        return Promise.resolve({ status: 200, body: { id: 'agent-1' } });
      }),
      requestStream: jest
        .fn()
        .mockImplementation((req: { headers?: Record<string, string> }) => {
          capToken = req.headers?.[RUN_CAPABILITY_HEADER] ?? '';
          return Promise.resolve({
            status: 200,
            stream: new ReadableStream<Uint8Array>({ start() {} }),
          });
        }),
    };
    const service = new AiChatService(
      authMock as never,
      projectsMock as never,
      aiEngineMock as never,
      iamScopeMock as never,
      undefined,
      undefined,
      undefined,
      undefined,
      capStore,
    );
    const stream = await service.openAskStream(
      { authorization: 'Bearer actor-jwt-123' },
      PROJECT_ID,
      'thread-early',
      { query: 'Check tasks' },
    );
    expect(await capStore.resolve(capToken)).not.toBeNull();
    // Disconnect BEFORE calling .next() (suspendedStart trap!)
    await stream.return(undefined);
    expect(await capStore.resolve(capToken)).toBeNull();
  });
});
