import {
  BadGatewayException,
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAiEngineClient } from './http-ai-engine.client';

describe('HttpAiEngineClient', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.MockedFunction<typeof fetch>;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function makeClient(overrides: Record<string, unknown> = {}) {
    const values: Record<string, unknown> = {
      SAG_API_BASE_URL: 'http://127.0.0.1:8000',
      SAG_BFF_SERVICE_TOKEN: 's'.repeat(40),
      BACKEND_TIMEOUT_MS: 5000,
      SAG_CHAT_STREAM_TIMEOUT_MS: 120000,
      ...overrides,
    };
    const config = {
      get: jest.fn((key: string) => values[key]),
      getOrThrow: jest.fn((key: string) => {
        if (values[key] === undefined) {
          throw new Error(`Missing config ${key}`);
        }
        return values[key];
      }),
    } as unknown as ConfigService;
    return new HttpAiEngineClient(config);
  }

  it('throws 503 AI_ENGINE_NOT_CONFIGURED when SAG env vars are missing', async () => {
    const client = makeClient({ SAG_API_BASE_URL: '' });
    await expect(
      client.request({
        path: '/api/v1/auth/continuum-login',
        method: 'POST',
        headers: {},
        body: {},
      }),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects unlisted paths, path traversal, and cross-origin URLs', async () => {
    const client = makeClient();
    for (const badPath of [
      '/api/v1/sources',
      '/api/v1/agents/a1/threads/../secrets',
      'https://evil.example/api/v1/agents/default',
      '/admin/metrics',
    ]) {
      await expect(
        client.request({
          path: badPath,
          method: 'GET',
          headers: { Authorization: 'Bearer token' },
        }),
      ).rejects.toThrow(BadGatewayException);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('attaches X-SAG-BFF-Service-Token on continuum-login and omits it on Bearer agent calls', async () => {
    const client = makeClient();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: 'a.b.c' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await client.request({
      path: '/api/v1/auth/continuum-login',
      method: 'POST',
      headers: { 'X-Continuum-User-Id': '507f1f77bcf86cd799439011' },
      body: {},
    });

    const loginInit = fetchMock.mock.calls[0]?.[1];
    const loginHeaders = new Headers(loginInit?.headers);
    expect(loginHeaders.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'agent-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await client.request({
      path: '/api/v1/agents/default',
      method: 'GET',
      headers: { Authorization: 'Bearer user.jwt.token' },
    });

    const agentInit = fetchMock.mock.calls[1]?.[1];
    const agentHeaders = new Headers(agentInit?.headers);
    expect(agentHeaders.get('Authorization')).toBe('Bearer user.jwt.token');
    expect(agentHeaders.get('X-SAG-BFF-Service-Token')).toBeNull();
  });

  it('supports PATCH and DELETE on allowlisted agent thread paths and handles 204 responses', async () => {
    const client = makeClient();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));

    const result = await client.request<void>({
      path: '/api/v1/agents/agent_1/threads/thread_1',
      method: 'DELETE',
      headers: { Authorization: 'Bearer user.jwt.token' },
    });

    expect(result).toEqual({ status: 204, body: undefined });
  });

  it('opens an SSE stream on allowlisted /ask path and maps upstream 4xx/5xx/timeout safely', async () => {
    const client = makeClient();
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('event: message.delta\ndata: {}\n\n'),
        );
        controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      }),
    );

    const abortController = new AbortController();
    const opened = await client.requestStream({
      path: '/api/v1/agents/agent_1/threads/thread_1/ask',
      method: 'POST',
      headers: { Authorization: 'Bearer user.jwt.token' },
      body: { query: 'Hello', web_enabled: false, knowledge_only: true },
      signal: abortController.signal,
    });

    expect(opened.status).toBe(200);
    expect(opened.stream).toBeDefined();

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Thread not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      client.requestStream({
        path: '/api/v1/agents/agent_1/threads/missing/ask',
        method: 'POST',
        headers: { Authorization: 'Bearer user.jwt.token' },
        body: { query: 'Hello' },
      }),
    ).rejects.toThrow(HttpException);

    const timeoutErr = new Error('The operation was aborted due to timeout');
    timeoutErr.name = 'TimeoutError';
    fetchMock.mockRejectedValueOnce(timeoutErr);
    await expect(
      client.requestStream({
        path: '/api/v1/agents/agent_1/threads/thread_1/ask',
        method: 'POST',
        headers: { Authorization: 'Bearer user.jwt.token' },
        body: { query: 'Hello' },
      }),
    ).rejects.toThrow(GatewayTimeoutException);
  });

  it('maps upstream SAG 401/403/400 errors to 502 BadGatewayException and preserves base URL path prefixes', async () => {
    const prefixedClient = makeClient({
      SAG_API_BASE_URL: 'https://gateway.internal/sag/',
    });

    for (const upstreamStatus of [400, 401, 403]) {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: 'upstream failure' }), {
          status: upstreamStatus,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await expect(
        prefixedClient.request({
          path: '/api/v1/agents/default',
          method: 'GET',
          headers: { Authorization: 'Bearer token' },
        }),
      ).rejects.toThrow(BadGatewayException);
    }

    const calledUrl = fetchMock.mock.calls[0]?.[0] as URL;
    expect(calledUrl.toString()).toBe(
      'https://gateway.internal/sag/api/v1/agents/default',
    );
  });

  it('allows POST /api/v1/projects/:projectId/handover/assist with X-SAG-BFF-Service-Token and rejects arbitrary POST paths (C03)', async () => {
    const client = makeClient();
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ task: 'SOURCE_PROPOSAL', candidates: [] }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
    );

    const res = await client.request({
      path: '/api/v1/projects/751a2b3c4d5e6f7a8b9c0d20/handover/assist',
      method: 'POST',
      headers: {
        'X-Continuum-User-Id': '651a2b3c4d5e6f7a8b9c0d11',
        'X-Continuum-Organization-Id': '651a2b3c4d5e6f7a8b9c0d10',
        'X-Continuum-Tenant-Id': '651a2b3c4d5e6f7a8b9c0d10',
        'X-Continuum-Project-Id': '751a2b3c4d5e6f7a8b9c0d20',
        'X-Continuum-Security-Partition': '751a2b3c4d5e6f7a8b9c0d20',
      },
      body: { task: 'SOURCE_PROPOSAL', query: 'runbook', sources: [] },
    });

    expect(res.status).toBe(200);
    const assistInit = fetchMock.mock.calls[0]?.[1];
    const assistHeaders = new Headers(assistInit?.headers);
    expect(assistHeaders.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ sections: [], citations: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const searchRes = await client.request({
      path: '/api/v1/search',
      method: 'POST',
      headers: {
        Authorization: 'Bearer sag.project.token',
        'X-SAG-BFF-Service-Token': 'forged-service-token',
      },
      body: { query: 'handover runbook', save_exploration: false },
    });
    expect(searchRes.status).toBe(200);
    const searchHeaders = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(searchHeaders.get('Authorization')).toBe('Bearer sag.project.token');
    expect(searchHeaders.get('X-SAG-BFF-Service-Token')).toBeNull();

    await expect(
      client.request({
        path: '/api/v1/connectors/sync',
        method: 'POST',
        headers: {},
        body: { query: 'forbidden connector path' },
      }),
    ).rejects.toBeInstanceOf(BadGatewayException);

    await expect(
      client.request({
        path: '/api/v1/search/eval-compare',
        method: 'POST',
        headers: {},
        body: { query: 'forbidden search subpath' },
      }),
    ).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('supports answer feedback, share, regenerate stream, and platform feedback allowlists with safe 400/409 error mapping', async () => {
    const client = makeClient();

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          message_id: 'm1',
          rating: 'LIKE',
          updated_at: '2026-10-30T09:00:00Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const putFeedback = await client.request({
      path: '/api/v1/agents/agent_1/threads/thread_1/messages/m1/feedback',
      method: 'PUT',
      headers: {
        Authorization: 'Bearer user.jwt.token',
        'X-SAG-BFF-Service-Token': 'forged',
      },
      body: { rating: 'LIKE' },
    });
    expect(putFeedback.status).toBe(200);
    const feedbackHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(feedbackHeaders.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));
    expect(feedbackHeaders.get('Authorization')).toBe('Bearer user.jwt.token');

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const deleteShare = await client.request({
      path: '/api/v1/projects/507f1f77bcf86cd799439033/shares/sh_1',
      method: 'DELETE',
      headers: { 'X-Continuum-User-Id': '507f1f77bcf86cd799439011' },
    });
    expect(deleteShare.status).toBe(204);
    const shareHeaders = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(shareHeaders.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          totals: { likes: 2, dislikes: 1 },
          items: [],
          next_cursor: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const adminPage = await client.request({
      path: '/api/v1/platform/ai/feedback?limit=20',
      method: 'GET',
      headers: {},
    });
    expect(adminPage.status).toBe(200);
    const adminHeaders = new Headers(fetchMock.mock.calls[2]?.[1]?.headers);
    expect(adminHeaders.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Invalid feedback cursor' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      client.request({
        path: '/api/v1/platform/ai/feedback?cursor=bad',
        method: 'GET',
        headers: {},
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ detail: 'Target message is not branchable' }),
        {
          status: 400,
          headers: { 'content-type': 'application/json' },
        },
      ),
    );
    await expect(
      client.request({
        path: '/api/v1/agents/agent_1/threads/thread_1/messages/m1/branch',
        method: 'POST',
        headers: { Authorization: 'Bearer user.jwt.token' },
        body: {},
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Generation already active' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      client.requestStream({
        path: '/api/v1/agents/agent_1/threads/thread_1/messages/m1/regenerate',
        method: 'POST',
        headers: { Authorization: 'Bearer user.jwt.token' },
        body: {},
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    ['PUT', 'feedback'],
    ['DELETE', 'feedback'],
    ['POST', 'shares'],
    ['POST', 'branch'],
  ] as const)(
    'authenticates answer mutation %s /%s with the configured service token and the original owner bearer',
    async (method, action) => {
      const client = makeClient();
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));

      await client.request({
        path: `/api/v1/agents/agent_1/threads/thread_1/messages/m1/${action}`,
        method,
        headers: {
          Authorization: 'Bearer owner.jwt.token',
          'X-SAG-BFF-Service-Token': 'untrusted-token',
        },
      });

      const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
      expect(headers.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));
      expect(headers.get('Authorization')).toBe('Bearer owner.jwt.token');
    },
  );

  it('keeps feedback reads bearer-only and authenticates regeneration without adding a service token to ordinary ask streams', async () => {
    const client = makeClient();
    fetchMock.mockResolvedValueOnce(Response.json({ feedback: null }));
    await client.request({
      path: '/api/v1/agents/agent_1/threads/thread_1/messages/m1/feedback',
      method: 'GET',
      headers: {
        Authorization: 'Bearer owner.jwt.token',
        'X-SAG-BFF-Service-Token': 'untrusted-token',
      },
    });
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get(
        'X-SAG-BFF-Service-Token',
      ),
    ).toBeNull();

    for (const action of ['messages/m1/regenerate', 'ask']) {
      fetchMock.mockResolvedValueOnce(
        new Response('event: run.started\ndata: {}\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
      const opened = await client.requestStream({
        path: `/api/v1/agents/agent_1/threads/thread_1/${action}`,
        method: 'POST',
        headers: {
          Authorization: 'Bearer owner.jwt.token',
          'X-SAG-BFF-Service-Token': 'untrusted-token',
        },
        body: {},
      });
      await opened.stream.cancel();
      const headers = new Headers(fetchMock.mock.calls.at(-1)?.[1]?.headers);
      expect(headers.get('Authorization')).toBe('Bearer owner.jwt.token');
      expect(headers.get('X-SAG-BFF-Service-Token')).toBe(
        action === 'ask' ? null : 's'.repeat(40),
      );
    }
  });

  it('authenticates internal provider-context capture on an ask stream', async () => {
    const client = makeClient();
    fetchMock.mockResolvedValueOnce(
      new Response('event: run.started\ndata: {}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    const opened = await client.requestStream({
      path: '/api/v1/agents/agent_1/threads/thread_1/ask',
      method: 'POST',
      headers: {
        Authorization: 'Bearer owner.jwt.token',
        'X-Continuum-Rag-Trace': '1',
      },
      body: {},
    });
    await opened.stream.cancel();
    const headers = new Headers(fetchMock.mock.calls.at(-1)?.[1]?.headers);
    expect(headers.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));
  });

  it('allowlists POST /api/v1/projects/:projectId/mind-map with BFF service token and maps upstream 400 -> 400 and 503 -> 503', async () => {
    const client = makeClient();

    fetchMock.mockResolvedValueOnce(
      Response.json({
        projectId: '507f1f77bcf86cd799439033',
        topic: null,
        status: 'empty',
        generationMode: 'none',
        fallbackReason: null,
        scopeFingerprint: '0'.repeat(64),
        coverage: {
          accessibleReadyDocumentCount: 0,
          usedDocumentCount: 0,
          omittedDocumentCount: 0,
          pendingDocumentCount: 0,
          truncatedDocumentCount: 0,
          evidenceUnitCount: 0,
        },
        tree: null,
        citations: [],
        generatedAt: '2026-10-30T16:00:00Z',
      }),
    );

    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const ok = await client.request({
      path: '/api/v1/projects/507f1f77bcf86cd799439033/mind-map',
      method: 'POST',
      headers: {
        'X-Continuum-User-Id': '507f1f77bcf86cd799439011',
        'X-SAG-BFF-Service-Token': 'forged-token',
      },
      body: { topic: 'Handover' },
    });
    expect(ok.status).toBe(200);
    expect(timeoutSpy).toHaveBeenCalledWith(120000);
    timeoutSpy.mockClear();

    // GET /api/v1/projects/:projectId/mind-map uses fast backendTimeoutMs (5000ms) with BFF service token
    fetchMock.mockResolvedValueOnce(Response.json({ status: 'uninitialized' }));
    const getOk = await client.request({
      path: '/api/v1/projects/507f1f77bcf86cd799439033/mind-map?topic=Handover',
      method: 'GET',
      headers: {
        'X-Continuum-User-Id': '507f1f77bcf86cd799439011',
        'X-SAG-BFF-Service-Token': 'forged-token',
      },
    });
    expect(getOk.status).toBe(200);
    expect(timeoutSpy).toHaveBeenCalledWith(5000);
    timeoutSpy.mockRestore();
    const reqHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(reqHeaders.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));
    const getHeaders = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(getHeaders.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));

    // Upstream 400 -> BadRequestException
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Invalid topic' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      client.request({
        path: '/api/v1/projects/507f1f77bcf86cd799439033/mind-map',
        method: 'POST',
        headers: {},
        body: {},
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Upstream 503 on mind-map (DB/store query failure) -> ServiceUnavailableException (503)
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Database unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      client.request({
        path: '/api/v1/projects/507f1f77bcf86cd799439033/mind-map',
        method: 'POST',
        headers: {},
        body: {},
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    // Path traversal or unlisted method on mind-map must fail closed with BadGatewayException
    await expect(
      client.request({
        path: '/api/v1/projects/507f1f77bcf86cd799439033/../other/mind-map',
        method: 'POST',
        headers: {},
        body: {},
      }),
    ).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('allowlists POST /api/v1/internal/dm-assistant/answer with 45s timeout (504 on timeout), BFF service token, and 503 preservation', async () => {
    const client = makeClient();
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');

    fetchMock.mockResolvedValueOnce(
      Response.json({
        status: 'ANSWERED',
        answerText: 'Hôm qua chốt PAY-123 [M1].',
        citedRefIds: ['M1'],
        coverageNote: null,
        model: 'gpt-4o-mini',
        usage: {
          inputTokens: 100,
          cachedTokens: 0,
          outputTokens: 20,
          totalTokens: 120,
          calls: 1,
        },
      }),
    );

    const res = await client.request({
      path: '/api/v1/internal/dm-assistant/answer',
      method: 'POST',
      headers: {
        'X-Continuum-Organization-Id': '507f1f77bcf86cd799439001',
        'X-Continuum-User-Id': '507f1f77bcf86cd799439002',
        'X-Continuum-Conversation-Id': '507f1f77bcf86cd799439003',
        'X-Request-Id': 'req-dm-1',
        'X-SAG-BFF-Service-Token': 'forged-client-token',
      },
      body: {
        question: 'Hôm qua chốt gì?',
        timezone: 'Asia/Ho_Chi_Minh',
        referenceNowIso: '2026-11-28T09:00:00.000Z',
        queryMode: 'TIME_WINDOW',
        partialCoverage: false,
        coverageHint: null,
        messages: [],
      },
    });
    expect(res.status).toBe(200);
    // Default DM assistant SAG timeout is 45_000ms (never falls back to 5_000ms BACKEND_TIMEOUT_MS)
    expect(timeoutSpy).toHaveBeenCalledWith(45000);

    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));
    expect(headers.get('X-Continuum-Organization-Id')).toBe(
      '507f1f77bcf86cd799439001',
    );
    expect(headers.get('X-Continuum-User-Id')).toBe('507f1f77bcf86cd799439002');
    expect(headers.get('X-Continuum-Conversation-Id')).toBe(
      '507f1f77bcf86cd799439003',
    );
    expect(headers.get('X-Request-Id')).toBe('req-dm-1');

    // Custom CHAT_DM_ASSISTANT_SAG_TIMEOUT_MS is honored
    timeoutSpy.mockClear();
    const customClient = makeClient({
      CHAT_DM_ASSISTANT_SAG_TIMEOUT_MS: 62000,
    });
    fetchMock.mockResolvedValueOnce(
      Response.json({ status: 'INSUFFICIENT_EVIDENCE' }),
    );
    await customClient.request({
      path: '/api/v1/internal/dm-assistant/answer',
      method: 'POST',
      headers: {},
      body: {},
    });
    expect(timeoutSpy).toHaveBeenCalledWith(62000);
    timeoutSpy.mockRestore();

    // Upstream 503 MUST be preserved as ServiceUnavailableException (AI_ENGINE_UNAVAILABLE), NOT collapsed to 502
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'llm_unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      client.request({
        path: '/api/v1/internal/dm-assistant/answer',
        method: 'POST',
        headers: {},
        body: {},
      }),
    ).rejects.toMatchObject({
      status: 503,
      response: { code: 'AI_ENGINE_UNAVAILABLE' },
    });

    // Upstream 502 stays BadGatewayException (AI_ENGINE_UPSTREAM_ERROR)
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'schema_validation_error' }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      client.request({
        path: '/api/v1/internal/dm-assistant/answer',
        method: 'POST',
        headers: {},
        body: {},
      }),
    ).rejects.toMatchObject({
      status: 502,
      response: { code: 'AI_ENGINE_UPSTREAM_ERROR' },
    });

    // AbortSignal.timeout TimeoutError maps to 504 GatewayTimeoutException (AI_ENGINE_TIMEOUT)
    const timeoutErr = new Error('The operation was aborted due to timeout');
    timeoutErr.name = 'TimeoutError';
    fetchMock.mockRejectedValueOnce(timeoutErr);
    await expect(
      client.request({
        path: '/api/v1/internal/dm-assistant/answer',
        method: 'POST',
        headers: {},
        body: {},
      }),
    ).rejects.toMatchObject({
      status: 504,
      response: { code: 'AI_ENGINE_TIMEOUT' },
    });

    // Non-POST methods must fail closed
    await expect(
      client.request({
        path: '/api/v1/internal/dm-assistant/answer',
        method: 'GET',
        headers: {},
      }),
    ).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('allowlists POST conflict resolve/reopen with BFF service token, rejects malformed/traversal/wrong-method paths, and maps 400/404/409/422/401/403/5xx safely (G28-7)', async () => {
    const client = makeClient();
    const projectId = '507f1f77bcf86cd799439022';

    // 1. Valid resolve & reopen POST routes succeed with server-enforced BFF token
    for (const action of ['resolve', 'reopen'] as const) {
      fetchMock.mockResolvedValueOnce(
        Response.json({
          id: 'res_123-abc',
          status: action === 'resolve' ? 'ACTIVE' : 'PENDING_REVIEW',
        }),
      );
      const res = await client.request({
        path: `/api/v1/projects/${projectId}/conflicts/res_123-abc/${action}`,
        method: 'POST',
        headers: {
          'X-Continuum-User-Id': '507f1f77bcf86cd799439033',
          'X-Continuum-Role': 'LEADER',
          'X-Continuum-Capabilities': 'conflict.resolve,knowledge.verify',
          'X-SAG-BFF-Service-Token': 'forged-client-token',
        },
        body:
          action === 'resolve'
            ? { action: 'WINNER_A', reason: 'Verified source' }
            : { reason: 'New evidence arrived' },
      });
      expect(res.status).toBe(200);
      const sentHeaders = new Headers(
        fetchMock.mock.calls.at(-1)?.[1]?.headers,
      );
      expect(sentHeaders.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));
      expect(sentHeaders.get('X-Continuum-Role')).toBe('LEADER');
      expect(sentHeaders.get('X-Continuum-Capabilities')).toBe(
        'conflict.resolve,knowledge.verify',
      );
    }

    // 2. Wrong methods, unknown actions, oversized/invalid IDs, and path traversals must fail closed 502 before fetch
    fetchMock.mockClear();
    const invalidCalls: Array<{
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      path: string;
    }> = [
      {
        method: 'PUT',
        path: `/api/v1/projects/${projectId}/conflicts/res-1/resolve`,
      },
      {
        method: 'DELETE',
        path: `/api/v1/projects/${projectId}/conflicts/res-1/reopen`,
      },
      {
        method: 'PATCH',
        path: `/api/v1/projects/${projectId}/conflicts/res-1/resolve`,
      },
      {
        method: 'POST',
        path: `/api/v1/projects/${projectId}/conflicts/res-1/delete`,
      },
      {
        method: 'POST',
        path: `/api/v1/projects/${projectId}/conflicts/res-1/resolve/extra`,
      },
      {
        method: 'POST',
        path: `/api/v1/projects/${projectId}/conflicts/${'a'.repeat(65)}/resolve`,
      },
      {
        method: 'POST',
        path: `/api/v1/projects/${'p'.repeat(65)}/conflicts/res-1/resolve`,
      },
      {
        method: 'POST',
        path: `/api/v1/projects/${projectId}/conflicts/bad:id/resolve`,
      },
      {
        method: 'POST',
        path: `/api/v1/projects/${projectId}/conflicts/../other/resolve`,
      },
      {
        method: 'POST',
        path: `/api/v1/projects/${projectId}/conflicts/%2e%2e/reopen`,
      },
      {
        method: 'POST',
        path: `/api/v1/projects/${projectId}/conflicts/a%2fb/resolve`,
      },
    ];
    for (const invalid of invalidCalls) {
      await expect(
        client.request({
          path: invalid.path,
          method: invalid.method,
          headers: {},
          body: {},
        }),
      ).rejects.toBeInstanceOf(BadGatewayException);
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. Safe upstream HTTP error mapping on conflict routes (400/422/404/409/401/403/500)
    const statusExpectations: Array<[number, number, string]> = [
      [400, 400, 'VALIDATION_FAILED'],
      [422, 422, 'VALIDATION_FAILED'],
      [404, 404, 'CONFLICT_NOT_FOUND'],
      [409, 409, 'CONFLICT_STATE_ERROR'],
      [401, 502, 'AI_ENGINE_AUTH_FAILED'],
      [403, 502, 'AI_ENGINE_AUTH_FAILED'],
      [429, 429, 'AI_ENGINE_RATE_LIMITED'],
      [500, 502, 'AI_ENGINE_UPSTREAM_ERROR'],
    ];
    for (const [
      upstreamStatus,
      expectedStatus,
      expectedCode,
    ] of statusExpectations) {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: 'internal sag detail' }), {
          status: upstreamStatus,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await expect(
        client.request({
          path: `/api/v1/projects/${projectId}/conflicts/res-1/resolve`,
          method: 'POST',
          headers: {},
          body: { action: 'WINNER_A' },
        }),
      ).rejects.toMatchObject({
        status: expectedStatus,
        response: { code: expectedCode },
      });
    }
  });

  it('propagates caller AbortSignal cancellation on JSON requests without masking timeouts', async () => {
    const client = makeClient();
    const controller = new AbortController();
    fetchMock.mockImplementationOnce((_url, init) => {
      return new Promise((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        sig?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const promise = client.request({
      path: '/api/v1/search',
      method: 'POST',
      headers: { Authorization: 'Bearer user.jwt.token' },
      body: { query: 'test', answer_mode: 'none' },
      signal: controller.signal,
    });
    controller.abort();

    await expect(promise).rejects.toMatchObject({
      status: 503,
      response: { code: 'AI_ENGINE_REQUEST_ABORTED' },
    });
  });

  it('S04: preserves upstream 503 as 503 AI_ENGINE_UNAVAILABLE on POST /api/v1/search while keeping 502 as AI_ENGINE_UPSTREAM_ERROR', async () => {
    const client = makeClient();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'embedding queue busy' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      client.request({
        path: '/api/v1/search',
        method: 'POST',
        headers: { Authorization: 'Bearer user.jwt.token' },
        body: { query: 'rate limit', answer_mode: 'none' },
      }),
    ).rejects.toMatchObject({
      status: 503,
      response: { code: 'AI_ENGINE_UNAVAILABLE' },
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'bad gateway' }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      client.request({
        path: '/api/v1/search',
        method: 'POST',
        headers: { Authorization: 'Bearer user.jwt.token' },
        body: { query: 'rate limit', answer_mode: 'none' },
      }),
    ).rejects.toMatchObject({
      status: 502,
      response: { code: 'AI_ENGINE_UPSTREAM_ERROR' },
    });
  });
});
