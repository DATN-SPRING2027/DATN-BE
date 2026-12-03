import * as net from 'net';
import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import { AccessTokenService } from '../../../services/iam/application/authentication/access-token.service';
import { AuthenticationApplicationService } from '../../../services/iam/application/authentication/authentication.application.service';
import { IamActorContextService } from '../../../services/iam/application/projects/iam-actor-context.service';
import {
  RunCapabilityStore,
  type CapabilityKvBackend,
} from '../run-capability.store';
import { encodeIpcFrame, IpcFrameDecoder } from './ipc-frame.codec';
import { OperationalIpcServer } from './operational-ipc.server';
import { ProposalStore, type ProposalKvBackend } from './proposal.store';

class MemoryKv implements CapabilityKvBackend, ProposalKvBackend {
  private readonly map = new Map<
    string,
    { value: string; expiresAt: number }
  >();

  get(key: string): Promise<string | null> {
    const e = this.map.get(key);
    if (!e) return Promise.resolve(null);
    if (Date.now() >= e.expiresAt) {
      this.map.delete(key);
      return Promise.resolve(null);
    }
    return Promise.resolve(e.value);
  }

  setPx(key: string, value: string, ttlMs: number): Promise<void> {
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
    return Promise.resolve();
  }

  async setNxPx(key: string, value: string, ttlMs: number): Promise<boolean> {
    if ((await this.get(key)) !== null) return false;
    await this.setPx(key, value, ttlMs);
    return true;
  }

  del(key: string): Promise<void> {
    this.map.delete(key);
    return Promise.resolve();
  }
}

function sendFrameOverTcp(
  port: number,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const decoder = new IpcFrameDecoder((msg) => {
      socket.end();
      resolve(msg as Record<string, unknown>);
    });
    socket.on('connect', () => {
      socket.write(encodeIpcFrame(payload));
    });
    socket.on('data', (chunk) => decoder.push(chunk));
    socket.on('error', reject);
  });
}

describe('OperationalIpcServer (real TCP loopback socket + MsgPack framing)', () => {
  const PROJECT_OK = '660000000000000000000001';
  const PROJECT_OTHER = '660000000000000000000999';
  const ACTOR_ID = '660000000000000000000101';
  const ORG_ID = '660000000000000000000099';

  let server: OperationalIpcServer;
  let capStore: RunCapabilityStore;
  let proposalStore: ProposalStore;
  let mcpToolsMock: { callTool: jest.Mock };
  let authMock: { getCurrentIdentity: jest.Mock };
  let projectServiceMock: { get: jest.Mock };
  let port: number;
  let validCap: string;

  beforeEach(async () => {
    const kv = new MemoryKv();
    const config = new ConfigService({
      NODE_ENV: 'test',
      OPERATIONAL_IPC_ENABLED: true,
      OPERATIONAL_IPC_TRANSPORT: 'tcp_loopback',
      OPERATIONAL_IPC_HOST: '127.0.0.1',
      OPERATIONAL_IPC_PORT: 0,
      SAG_CHAT_STREAM_TIMEOUT_MS: 60_000,
      JWT_ACCESS_SECRET: 'test-jwt-secret-must-be-32-chars-minimum-0123456789',
    });
    capStore = new RunCapabilityStore(config, kv);
    proposalStore = new ProposalStore(config, kv);

    mcpToolsMock = {
      callTool: jest
        .fn()
        .mockImplementation(
          async (_ctx: unknown, toolName: string, args: unknown) => {
            await new Promise((r) => setTimeout(r, 20));
            return {
              content: [{ type: 'text', text: '{}' }],
              structuredContent: { tool: toolName, args },
            };
          },
        ),
    };
    authMock = {
      getCurrentIdentity: jest.fn().mockResolvedValue({
        id: ACTOR_ID,
        email: 'an@continuum.vn',
        name: 'Nguyen An',
        organizationId: ORG_ID,
        roles: ['PROJECT_LEADER'],
      }),
    };
    projectServiceMock = {
      get: jest.fn().mockResolvedValue({
        id: PROJECT_OK,
        organizationId: ORG_ID,
        status: 'ACTIVE',
      }),
    };

    server = new OperationalIpcServer(
      config,
      capStore,
      proposalStore,
      mcpToolsMock as never,
      authMock as never,
      projectServiceMock as never,
    );
    await server.start();
    port = server.getListeningPort();

    const minted = await capStore.mint({
      actorId: ACTOR_ID,
      organizationId: ORG_ID,
      projectId: PROJECT_OK,
      allowedProjectIds: [PROJECT_OK],
      threadId: 'thread-1',
      authorizationHeader: 'Bearer valid-actor-jwt',
    });
    validCap = minted.capability;
  });

  afterEach(async () => {
    await server.stop();
  });

  it('serves filtered 31-tool catalog excluding recursive, binary, and org-wide denylist tools', async () => {
    const resp = await sendFrameOverTcp(port, {
      v: 1,
      id: 'c1',
      op: 'catalog.get',
      depth: 0,
    });
    expect(resp.ok).toBe(true);
    const tools = resp.tools as Array<{ name: string; output_hint?: string }>;
    expect(tools).toHaveLength(31);
    const names = new Set(tools.map((t) => t.name));
    expect(names.has('continuum_search_knowledge')).toBe(false);
    expect(names.has('continuum_ask_knowledge')).toBe(false);
    expect(names.has('continuum_chat')).toBe(false);
    expect(names.has('continuum_upload_document_file')).toBe(false);
    expect(names.has('continuum_create_project')).toBe(false);
    expect(names.has('continuum_list_tasks')).toBe(true);
    expect(typeof resp.hash).toBe('string');
  });

  it('executes tools.call_batch in parallel and enforces project scope & denylist', async () => {
    const resp = await sendFrameOverTcp(port, {
      v: 1,
      id: 'b1',
      op: 'tools.call_batch',
      cap: validCap,
      depth: 0,
      calls: [
        { name: 'continuum_list_tasks', args: { projectId: PROJECT_OK } },
        { name: 'continuum_list_sprints', args: { projectId: PROJECT_OK } },
        // Denylisted tool must be rejected without calling McpToolsService
        {
          name: 'continuum_ask_knowledge',
          args: { projectId: PROJECT_OK, query: 'loop' },
        },
        // Write tool MUST be rejected inside tools.call_batch
        {
          name: 'continuum_create_task',
          args: { projectId: PROJECT_OK, title: 'Sneaky write' },
        },
        // Out-of-scope projectId MUST be rejected
        { name: 'continuum_list_tasks', args: { projectId: PROJECT_OTHER } },
      ],
    });
    expect(resp.ok).toBe(true);
    const results = resp.results as Array<{
      ok: boolean;
      data?: unknown;
      error?: { code: string };
    }>;
    expect(results).toHaveLength(5);
    expect(results[0].ok).toBe(true);
    expect(results[1].ok).toBe(true);
    expect(results[2].ok).toBe(false);
    expect(results[2].error?.code).toBe('TOOL_DENIED');
    expect(results[3].ok).toBe(false);
    expect(results[3].error?.code).toBe('WRITE_NOT_ALLOWED_IN_BATCH');
    expect(results[4].ok).toBe(false);
    expect(results[4].error?.code).toBe('PROJECT_SCOPE_FORBIDDEN');
    // Only the 2 valid read calls should reach McpToolsService, with actor strictly scoped to PROJECT_OK
    expect(mcpToolsMock.callTool).toHaveBeenCalledTimes(2);
    const firstCtx = (
      mcpToolsMock.callTool.mock.calls[0] as [
        { actor: { id: string; mcpGrant: { allowedProjectIds: string[] } } },
      ]
    )[0];
    expect(firstCtx.actor.id).toBe(ACTOR_ID);
    expect(firstCtx.actor.mcpGrant.allowedProjectIds).toEqual([PROJECT_OK]);
  });

  it('rejects recursion depth > 0 and invalid capability tokens', async () => {
    const deepResp = await sendFrameOverTcp(port, {
      v: 1,
      id: 'd1',
      op: 'tools.call_batch',
      cap: validCap,
      depth: 1,
      calls: [
        { name: 'continuum_list_tasks', args: { projectId: PROJECT_OK } },
      ],
    });
    expect(deepResp.ok).toBe(false);
    expect((deepResp.error as { code: string }).code).toBe(
      'RECURSION_DEPTH_EXCEEDED',
    );

    const badCapResp = await sendFrameOverTcp(port, {
      v: 1,
      id: 'd2',
      op: 'tools.call_batch',
      cap: 'forged-cap',
      depth: 0,
      calls: [
        { name: 'continuum_list_tasks', args: { projectId: PROJECT_OK } },
      ],
    });
    expect(badCapResp.ok).toBe(false);
    expect((badCapResp.error as { code: string }).code).toBe(
      'CAPABILITY_INVALID',
    );
  });

  it('supports preflight -> proposals.create -> proposals.commit round-trip over socket', async () => {
    const writes = [
      {
        name: 'continuum_create_task',
        args: { projectId: PROJECT_OK, title: 'Socket Task' },
      },
    ];
    const pf = await sendFrameOverTcp(port, {
      v: 1,
      id: 'p1',
      op: 'writes.preflight',
      cap: validCap,
      depth: 0,
      writes,
    });
    expect(pf.ok).toBe(true);

    const created = await sendFrameOverTcp(port, {
      v: 1,
      id: 'p2',
      op: 'proposals.create',
      cap: validCap,
      depth: 0,
      writes,
      thread_id: 'thread-1',
      summary: 'Create Socket Task',
    });
    expect(created.ok).toBe(true);
    const proposalId = created.proposal_id as string;
    expect(proposalId).toMatch(/^prop_/);
    expect(mcpToolsMock.callTool).not.toHaveBeenCalled();

    const committed = await sendFrameOverTcp(port, {
      v: 1,
      id: 'p3',
      op: 'proposals.commit',
      cap: validCap,
      depth: 0,
      proposal_id: proposalId,
    });
    expect(committed.ok).toBe(true);
    expect(committed.already_committed).toBe(false);
    expect(mcpToolsMock.callTool).toHaveBeenCalledTimes(1);

    // Repeat commit is idempotent
    const repeat = await sendFrameOverTcp(port, {
      v: 1,
      id: 'p4',
      op: 'proposals.commit',
      cap: validCap,
      depth: 0,
      proposal_id: proposalId,
    });
    expect(repeat.ok).toBe(true);
    expect(repeat.already_committed).toBe(true);
    expect(mcpToolsMock.callTool).toHaveBeenCalledTimes(1);
  });

  it('prevents privilege escalation of READ_ONLY MCP key and rejects mismatched thread_id & NaN depth', async () => {
    // P0 #1: READ_ONLY MCP key MUST stay READ_ONLY (cannot preflight or create write proposals)
    authMock.getCurrentIdentity.mockResolvedValueOnce({
      id: ACTOR_ID,
      email: 'an@continuum.vn',
      name: 'Nguyen An',
      organizationId: ORG_ID,
      roles: ['PROJECT_LEADER'],
      mcpGrant: {
        keyId: 'key-ro-1',
        scope: 'READ_ONLY',
        allowedProjectIds: [PROJECT_OK],
      },
    });
    const pfRo = await sendFrameOverTcp(port, {
      v: 1,
      id: 'ro1',
      op: 'writes.preflight',
      cap: validCap,
      depth: 0,
      writes: [
        {
          name: 'continuum_create_task',
          args: { projectId: PROJECT_OK, title: 'Blocked RO' },
        },
      ],
    });
    expect(pfRo.ok).toBe(true);
    expect(pfRo.preflight_ok).toBe(false);

    // P1 #7: Mismatched thread_id in proposals.create MUST be rejected
    const badThread = await sendFrameOverTcp(port, {
      v: 1,
      id: 'th1',
      op: 'proposals.create',
      cap: validCap,
      depth: 0,
      writes: [
        {
          name: 'continuum_create_task',
          args: { projectId: PROJECT_OK, title: 'Cross Thread' },
        },
      ],
      thread_id: 'thread-hijack',
      summary: 'Hijack',
    });
    expect(badThread.ok).toBe(false);
    expect((badThread.error as { code: string }).code).toBe(
      'PROPOSAL_THREAD_MISMATCH',
    );

    // P2 #17: String depth MUST be rejected
    const strDepth = await sendFrameOverTcp(port, {
      v: 1,
      id: 'dp1',
      op: 'tools.call_batch',
      cap: validCap,
      depth: '1',
      calls: [],
    });
    expect(strDepth.ok).toBe(false);
    expect((strDepth.error as { code: string }).code).toBe(
      'RECURSION_DEPTH_EXCEEDED',
    );
  });

  it('sanitizes JS Date and undefined values on wire (no MsgPack Timestamp or ExtType)', async () => {
    // P0 #2: Ensure Date becomes ISO string and undefined keys are stripped
    const dt = new Date('2026-12-02T10:00:00.000Z');
    mcpToolsMock.callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: { createdAt: dt, optionalNote: undefined, count: 3 },
    });
    const resp = await sendFrameOverTcp(port, {
      v: 1,
      id: 'dt1',
      op: 'tools.call_batch',
      cap: validCap,
      depth: 0,
      calls: [
        { name: 'continuum_list_tasks', args: { projectId: PROJECT_OK } },
      ],
    });
    expect(resp.ok).toBe(true);
    const first = (
      resp.results as Array<{ ok: boolean; data: Record<string, unknown> }>
    )[0];
    expect(first.ok).toBe(true);
    expect(first.data.createdAt).toBe('2026-12-02T10:00:00.000Z');
    expect('optionalNote' in first.data).toBe(false);
  });

  it('O4.2: blocks personal continuum_notifications tool in shared ROOM voiceScope while allowing it in PRIVATE voiceScope', async () => {
    const roomCap = await capStore.mint({
      actorId: ACTOR_ID,
      organizationId: ORG_ID,
      projectId: PROJECT_OK,
      allowedProjectIds: [PROJECT_OK],
      threadId: 'meeting-voice:m1:a1',
      authorizationHeader: 'Bearer valid-token',
      voiceScope: 'ROOM',
    });
    const roomResp = await sendFrameOverTcp(port, {
      v: 1,
      id: 'rv1',
      op: 'tools.call_batch',
      cap: roomCap.capability,
      depth: 0,
      calls: [{ name: 'continuum_notifications', args: { action: 'LIST' } }],
    });
    expect(roomResp.ok).toBe(true);
    const roomFirst = (
      roomResp.results as Array<{ ok: boolean; error?: { code: string } }>
    )[0];
    expect(roomFirst.ok).toBe(false);
    expect(roomFirst.error?.code).toBe('SCOPE_NOT_ALLOWED_IN_ROOM_VOICE');

    mcpToolsMock.callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: { items: [], unreadCount: 0 },
    });
    const privCap = await capStore.mint({
      actorId: ACTOR_ID,
      organizationId: ORG_ID,
      projectId: PROJECT_OK,
      allowedProjectIds: [PROJECT_OK],
      threadId: 'meeting-voice:m1:a1',
      authorizationHeader: 'Bearer valid-token',
      voiceScope: 'PRIVATE',
    });
    const privResp = await sendFrameOverTcp(port, {
      v: 1,
      id: 'pv1',
      op: 'tools.call_batch',
      cap: privCap.capability,
      depth: 0,
      calls: [{ name: 'continuum_notifications', args: { action: 'LIST' } }],
    });
    const privFirst = (privResp.results as Array<{ ok: boolean }>)[0];
    expect(privFirst.ok).toBe(true);
  });

  it('PR #167 P1: blocks role-restricted reads (work reports, handovers, member candidates) in ROOM scope while allowing them in PRIVATE scope', async () => {
    const roomCap = await capStore.mint({
      actorId: ACTOR_ID,
      organizationId: ORG_ID,
      projectId: PROJECT_OK,
      allowedProjectIds: [PROJECT_OK],
      threadId: 'meeting-voice:m1:a1',
      authorizationHeader: 'Bearer valid-token',
      voiceScope: 'ROOM',
    });
    const roomResp = await sendFrameOverTcp(port, {
      v: 1,
      id: 'rr-room',
      op: 'tools.call_batch',
      cap: roomCap.capability,
      depth: 0,
      calls: [
        {
          name: 'continuum_list_work_reports',
          args: { projectId: PROJECT_OK, scope: 'LEADER' },
        },
        {
          name: 'continuum_list_handovers',
          args: { projectId: PROJECT_OK },
        },
        {
          name: 'continuum_manage_project_members',
          args: { projectId: PROJECT_OK, action: 'LIST_CANDIDATES' },
        },
      ],
    });
    expect(roomResp.ok).toBe(true);
    const results = roomResp.results as Array<{
      ok: boolean;
      error?: { code: string };
    }>;
    expect(results).toHaveLength(3);
    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('SCOPE_NOT_ALLOWED_IN_ROOM_VOICE');
    }

    // Same work-reports read succeeds in PRIVATE voiceScope
    mcpToolsMock.callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: { data: [{ id: 'wr-1', status: 'APPROVED' }] },
    });
    const privCap = await capStore.mint({
      actorId: ACTOR_ID,
      organizationId: ORG_ID,
      projectId: PROJECT_OK,
      allowedProjectIds: [PROJECT_OK],
      threadId: 'meeting-voice:m1:a1',
      authorizationHeader: 'Bearer valid-token',
      voiceScope: 'PRIVATE',
    });
    const privResp = await sendFrameOverTcp(port, {
      v: 1,
      id: 'rr-priv',
      op: 'tools.call_batch',
      cap: privCap.capability,
      depth: 0,
      calls: [
        {
          name: 'continuum_list_work_reports',
          args: { projectId: PROJECT_OK, scope: 'LEADER' },
        },
      ],
    });
    expect((privResp.results as Array<{ ok: boolean }>)[0].ok).toBe(true);
  });

  it('PR #167 P1: proposals.cancel permanently invalidates a staged proposal so later commit is rejected', async () => {
    const created = await sendFrameOverTcp(port, {
      v: 1,
      id: 'can-create',
      op: 'proposals.create',
      cap: validCap,
      depth: 0,
      thread_id: 'thread-1',
      summary: 'Create task to cancel',
      writes: [
        {
          name: 'continuum_create_task',
          args: { projectId: PROJECT_OK, title: 'Cancelled task' },
        },
      ],
    });
    expect(created.ok).toBe(true);
    const proposalId = created.proposal_id as string;

    const cancelled = await sendFrameOverTcp(port, {
      v: 1,
      id: 'can-exec',
      op: 'proposals.cancel',
      cap: validCap,
      depth: 0,
      proposal_id: proposalId,
    });
    expect(cancelled.ok).toBe(true);
    expect(cancelled.already_cancelled).toBe(false);

    // Subsequent commit MUST fail with PROPOSAL_CANCELLED and zero tool executions
    mcpToolsMock.callTool.mockClear();
    const commitAfterCancel = await sendFrameOverTcp(port, {
      v: 1,
      id: 'can-commit',
      op: 'proposals.commit',
      cap: validCap,
      depth: 0,
      proposal_id: proposalId,
    });
    expect(commitAfterCancel.ok).toBe(false);
    expect((commitAfterCancel.error as { code: string }).code).toBe(
      'PROPOSAL_CANCELLED',
    );
    expect(mcpToolsMock.callTool).not.toHaveBeenCalled();
  });

  it('PR #167 P1: ProposalStore persists per-write progress & deterministic idempotencyKey so retries never re-run completed writes', async () => {
    const kvMap = new Map<string, string>();
    const kv = {
      get: (k: string) => Promise.resolve(kvMap.get(k) ?? null),
      setPx: (k: string, v: string) => {
        kvMap.set(k, v);
        return Promise.resolve();
      },
      setNxPx: (k: string, v: string) => {
        if (kvMap.has(k)) return Promise.resolve(false);
        kvMap.set(k, v);
        return Promise.resolve(true);
      },
      del: (k: string) => {
        kvMap.delete(k);
        return Promise.resolve();
      },
    };
    const store = new ProposalStore(new ConfigService({}), kv);
    const created = await store.create({
      actorId: ACTOR_ID,
      organizationId: ORG_ID,
      projectId: PROJECT_OK,
      threadId: 'thread-batch',
      summary: '2 tasks',
      writes: [
        {
          name: 'continuum_create_task',
          args: { projectId: PROJECT_OK, title: 'Task 1' },
        },
        {
          name: 'continuum_create_task',
          args: { projectId: PROJECT_OK, title: 'Task 2' },
        },
      ],
    });

    const executedCalls: Array<{ title: unknown; idempotencyKey: unknown }> =
      [];
    // Simulate a process crash right after write 0 persists, before write 1 finishes:
    // we inject a crash on kv.setPx during write 1 by aborting on the 2nd executeFn call
    // after write 0 already persisted its checkpoint.
    let firstAttempt = true;
    await expect(
      store.commit({
        proposalId: created.proposalId,
        actorId: ACTOR_ID,
        organizationId: ORG_ID,
        threadId: 'thread-batch',
        supportsIdempotencyKeyFn: (name) => name === 'continuum_create_task',
        preflightFn: () =>
          Promise.resolve({ ok: true, items: [{ ok: true }, { ok: true }] }),
        executeFn: (write) => {
          executedCalls.push({
            title: write.args.title,
            idempotencyKey: write.args.idempotencyKey,
          });
          if (write.args.title === 'Task 2' && firstAttempt) {
            firstAttempt = false;
            // Simulate hard process exit (release lock externally and reject before write 1 persists)
            kvMap.delete(`continuum:ai:op-proposal-lock:${created.proposalId}`);
            throw new Error('SIMULATED_CRASH');
          }
          return Promise.resolve({
            ok: true,
            data: { title: write.args.title },
          });
        },
      }),
    ).resolves.toBeDefined();

    // Now test genuine mid-batch crash recovery where status='committing' and partialResults=[done, null]
    const created2 = await store.create({
      actorId: ACTOR_ID,
      organizationId: ORG_ID,
      projectId: PROJECT_OK,
      threadId: 'thread-batch-2',
      summary: '2 tasks resume',
      writes: [
        {
          name: 'continuum_create_task',
          args: { projectId: PROJECT_OK, title: 'Already Done' },
        },
        {
          name: 'continuum_create_task',
          args: { projectId: PROJECT_OK, title: 'Pending Second' },
        },
      ],
    });
    const rawKey = `continuum:ai:op-proposal:${created2.proposalId}`;
    const stored = JSON.parse(kvMap.get(rawKey)!) as Record<string, unknown>;
    stored.status = 'committing';
    stored.effectiveWrites = [
      {
        name: 'continuum_create_task',
        args: {
          projectId: PROJECT_OK,
          title: 'Already Done',
          idempotencyKey: `${created2.proposalId}:w0`,
        },
      },
      {
        name: 'continuum_create_task',
        args: {
          projectId: PROJECT_OK,
          title: 'Pending Second',
          idempotencyKey: `${created2.proposalId}:w1`,
        },
      },
    ];
    stored.partialResults = [
      { name: 'continuum_create_task', ok: true, data: { key: 'BE-1' } },
      null,
    ];
    kvMap.set(rawKey, JSON.stringify(stored));

    const resumedCalls: Array<{ title: unknown; idempotencyKey: unknown }> = [];
    const resumed = await store.commit({
      proposalId: created2.proposalId,
      actorId: ACTOR_ID,
      organizationId: ORG_ID,
      threadId: 'thread-batch-2',
      supportsIdempotencyKeyFn: (name) => name === 'continuum_create_task',
      preflightFn: () => Promise.resolve({ ok: true, items: [] }),
      executeFn: (write) => {
        resumedCalls.push({
          title: write.args.title,
          idempotencyKey: write.args.idempotencyKey,
        });
        return Promise.resolve({ ok: true, data: { key: 'BE-2' } });
      },
    });
    // Write 0 MUST NOT re-execute! Only Write 1 runs, with stable deterministic idempotencyKey.
    expect(resumedCalls).toEqual([
      {
        title: 'Pending Second',
        idempotencyKey: `${created2.proposalId}:w1`,
      },
    ]);
    expect(resumed.results).toHaveLength(2);
    expect(resumed.results[0].data).toEqual({ key: 'BE-1' });
    expect(resumed.results[1].data).toEqual({ key: 'BE-2' });
    // First batch also attached deterministic idempotencyKey per write index!
    expect(executedCalls[0].idempotencyKey).toBe(`${created.proposalId}:w0`);
    expect(executedCalls[1].idempotencyKey).toBe(`${created.proposalId}:w1`);
  });

  it('PR #167 P1: mintShortLivedMeetingActorBearer mints a session-bound JWT accepted by real AuthenticationApplicationService.getCurrentIdentity', async () => {
    const jwtSecret =
      'test-meeting-voice-jwt-secret-must-be-at-least-32-chars!!';
    const tokenConfig = new ConfigService({ JWT_SECRET: jwtSecret });
    const realAccessTokens = new AccessTokenService(tokenConfig);
    const activeSid = '550e8400-e29b-41d4-a716-446655440000';

    let sessionActive = true;
    const fakeDb = {
      collection: (name: string) => ({
        findOne: jest.fn(() => {
          if (name === 'users') {
            return Promise.resolve({
              _id: new Types.ObjectId(ACTOR_ID),
              email: 'an@continuum.vn',
              fullName: 'Nguyen An',
              status: 'ACTIVE',
              mutationFence: 2,
            });
          }
          if (name === 'organization_memberships') {
            return Promise.resolve({
              _id: new Types.ObjectId(),
              roles: ['PROJECT_LEADER'],
            });
          }
          if (name === 'project_memberships' || name === 'projects') {
            return Promise.resolve({ _id: new Types.ObjectId() });
          }
          if (name === 'refresh_sessions') {
            return Promise.resolve(
              sessionActive
                ? {
                    _id: new Types.ObjectId(),
                    sessionId: activeSid,
                    userFence: 2,
                  }
                : null,
            );
          }
          return Promise.resolve(null);
        }),
      }),
    };

    const realAuth = new AuthenticationApplicationService(
      {
        findProfileById: jest.fn().mockResolvedValue({
          id: ACTOR_ID,
          name: 'Nguyen An',
          status: 'ACTIVE',
          mutationFence: 2,
        }),
        findActiveOrganizationMembershipIds: jest
          .fn()
          .mockResolvedValue([ORG_ID]),
        hasActiveRefreshSession: jest
          .fn()
          .mockImplementation((_sub: string, sid: string) =>
            Promise.resolve(sessionActive && sid === activeSid),
          ),
      } as never,
      {} as never,
      {
        resolveForUser: jest.fn().mockResolvedValue({
          outcome: 'RESOLVED',
          context: { orgId: ORG_ID, roles: ['PROJECT_LEADER'] },
        }),
      },
      {} as never,
      realAccessTokens,
      {
        isTokenRevoked: jest.fn().mockResolvedValue(false),
      } as never,
      {} as never,
      {} as never,
    );

    const iamCtx = new IamActorContextService(
      realAuth,
      { db: fakeDb } as never,
      realAccessTokens,
    );

    const minted = await iamCtx.mintShortLivedMeetingActorBearer(
      ACTOR_ID,
      ORG_ID,
      PROJECT_OK,
    );
    expect(minted).not.toBeNull();

    // Real AuthenticationApplicationService.getCurrentIdentity MUST accept the minted meeting bearer!
    const verified = await realAuth.getCurrentIdentity(
      minted!.bearerHeader,
      undefined,
    );
    expect(verified).toMatchObject({
      id: ACTOR_ID,
      organizationId: ORG_ID,
      roles: ['PROJECT_LEADER'],
    });

    // When the participant logs out (no active refresh session), both minting & verification fail closed!
    sessionActive = false;
    await expect(
      iamCtx.mintShortLivedMeetingActorBearer(ACTOR_ID, ORG_ID, PROJECT_OK),
    ).resolves.toBeNull();
    await expect(
      realAuth.getCurrentIdentity(minted!.bearerHeader, undefined),
    ).rejects.toThrow();
  });
});
