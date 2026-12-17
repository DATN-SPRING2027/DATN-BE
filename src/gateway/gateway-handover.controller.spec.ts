import {
  GatewayTimeoutException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { GatewayHandoverController } from './gateway-handover.controller';

describe('GatewayHandoverController forwarding', () => {
  afterEach(() => jest.restoreAllMocks());

  const config = {
    getOrThrow: (key: string) =>
      key === 'HANDOVER_SERVICE_URL' ? 'http://127.0.0.1:3106' : 5000,
  };

  function createResponse() {
    const setHeader = jest.fn();
    const status = jest.fn().mockReturnThis();
    const send = jest.fn().mockReturnThis();
    return {
      response: { setHeader, status, send } as unknown as Response,
      setHeader,
      status,
      send,
    };
  }

  it('forwards mutation headers and preserves ETag, Cache-Control, and Idempotency-Replayed headers', async () => {
    const controller = new GatewayHandoverController(config as never);
    const upstream = new globalThis.Response(
      JSON.stringify({
        operationId: '550e8400-e29b-41d4-a716-446655440000',
        handoverId: '222222222222222222222222',
        version: 2,
        status: 'OPEN',
        revisionId: '333333333333333333333333',
        replayed: true,
      }),
      {
        status: 201,
        headers: {
          'cache-control': 'no-store',
          'content-type': 'application/json',
          etag: '"handover:222222222222222222222222:2"',
          'idempotency-replayed': 'true',
        },
      },
    );
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(upstream);
    const responseState = createResponse();

    await controller.publishHandoverRevision(
      {
        method: 'POST',
        originalUrl:
          '/api/v1/handover/projects/111111111111111111111111/handovers/222222222222222222222222/revisions',
        headers: {
          'content-type': 'application/json',
          cookie: 'continuum_access=jwt; continuum_csrf=csrf123',
          'x-csrf-token': 'csrf123',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655440000',
          'if-match': '"handover:222222222222222222222222:1"',
          'x-organization-id': '444444444444444444444444',
        },
        body: {
          expectedDraftVersion: 1,
          itemReviews: [],
          gapAssignments: [],
          reviewNote: 'ok',
        },
      } as unknown as Request,
      responseState.response,
    );

    expect(fetchMock.mock.calls[0]?.[0]).toEqual(
      new URL(
        'http://127.0.0.1:3106/internal/handover/projects/111111111111111111111111/handovers/222222222222222222222222/revisions',
      ),
    );
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
      'content-type': 'application/json',
      cookie: 'continuum_access=jwt; continuum_csrf=csrf123',
      'x-csrf-token': 'csrf123',
      'idempotency-key': '550e8400-e29b-41d4-a716-446655440000',
      'if-match': '"handover:222222222222222222222222:1"',
      'x-organization-id': '444444444444444444444444',
    });
    expect(responseState.setHeader).toHaveBeenCalledWith(
      'etag',
      '"handover:222222222222222222222222:2"',
    );
    expect(responseState.setHeader).toHaveBeenCalledWith(
      'idempotency-replayed',
      'true',
    );
    expect(responseState.status).toHaveBeenCalledWith(201);
  });

  it('forwards Handover Copilot routes with idempotency/etag headers and uses LLM timeout for plans and ask', async () => {
    const controller = new GatewayHandoverController(config as never);
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new globalThis.Response(JSON.stringify({ enabled: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new globalThis.Response(JSON.stringify({ planId: 'plan-1' }), {
          status: 201,
          headers: {
            'content-type': 'application/json',
            'idempotency-replayed': 'false',
          },
        }),
      )
      .mockResolvedValueOnce(
        new globalThis.Response(JSON.stringify({ answer: 'grounded' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

    const res1 = createResponse();
    await controller.getHandoverCopilotWorkspace(
      {
        method: 'GET',
        originalUrl:
          '/api/v1/handover/projects/111111111111111111111111/handovers/222222222222222222222222/copilot',
        headers: { authorization: 'Bearer successor-jwt' },
      } as unknown as Request,
      res1.response,
    );
    const res2 = createResponse();
    await controller.generateHandoverCopilotPlan(
      {
        method: 'POST',
        originalUrl:
          '/api/v1/handover/projects/111111111111111111111111/handovers/222222222222222222222222/copilot/plans',
        headers: {
          authorization: 'Bearer successor-jwt',
          'idempotency-key': 'idem-plan-1',
        },
        body: { includeG06Enrichment: false },
      } as unknown as Request,
      res2.response,
    );
    const res3 = createResponse();
    await controller.askHandoverCopilot(
      {
        method: 'POST',
        originalUrl:
          '/api/v1/handover/projects/111111111111111111111111/handovers/222222222222222222222222/copilot/ask',
        headers: { authorization: 'Bearer successor-jwt' },
        body: { question: 'Where to start?' },
      } as unknown as Request,
      res3.response,
    );

    expect(
      fetchMock.mock.calls.map(([u]) =>
        u instanceof URL ? u.toString() : typeof u === 'string' ? u : u.url,
      ),
    ).toEqual([
      'http://127.0.0.1:3106/internal/handover/projects/111111111111111111111111/handovers/222222222222222222222222/copilot',
      'http://127.0.0.1:3106/internal/handover/projects/111111111111111111111111/handovers/222222222222222222222222/copilot/plans',
      'http://127.0.0.1:3106/internal/handover/projects/111111111111111111111111/handovers/222222222222222222222222/copilot/ask',
    ]);
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({
      'idempotency-key': 'idem-plan-1',
    });
    expect(timeoutSpy.mock.calls).toEqual([[5000], [105000], [105000]]);
  });

  it('maps upstream TimeoutError to 504 and network errors to 503', async () => {
    const controller = new GatewayHandoverController(config as never);
    const responseState = createResponse();
    const timeoutErr = new Error('timed out');
    timeoutErr.name = 'TimeoutError';

    jest.spyOn(globalThis, 'fetch').mockRejectedValueOnce(timeoutErr);
    await expect(
      controller.listHandovers(
        {
          method: 'GET',
          originalUrl:
            '/api/v1/handover/projects/111111111111111111111111/handovers',
          headers: {},
        } as Request,
        responseState.response,
      ),
    ).rejects.toThrow(GatewayTimeoutException);

    jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(
      controller.listHandovers(
        {
          method: 'GET',
          originalUrl:
            '/api/v1/handover/projects/111111111111111111111111/handovers',
          headers: {},
        } as Request,
        responseState.response,
      ),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('forwards 5-step departing-preview, auto-bundle, quick-accept, and quick-transfer routes', async () => {
    const controller = new GatewayHandoverController(config as never);
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new globalThis.Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const responseState = createResponse();

    await controller.previewDepartingMember(
      {
        method: 'GET',
        originalUrl:
          '/api/v1/handover/projects/111111111111111111111111/handovers/departing-preview?departingUserId=222222222222222222222222',
        headers: {},
      } as Request,
      responseState.response,
    );
    await controller.autoBundleHandover(
      {
        method: 'POST',
        originalUrl:
          '/api/v1/handover/projects/111111111111111111111111/handovers/333333333333333333333333/auto-bundle',
        headers: {},
        body: {},
      } as Request,
      responseState.response,
    );
    await controller.quickAcceptHandover(
      {
        method: 'POST',
        originalUrl:
          '/api/v1/handover/projects/111111111111111111111111/handovers/333333333333333333333333/quick-accept',
        headers: {},
        body: {},
      } as Request,
      responseState.response,
    );
    await controller.quickTransferHandoverTasks(
      {
        method: 'POST',
        originalUrl:
          '/api/v1/handover/projects/111111111111111111111111/handovers/333333333333333333333333/quick-transfer',
        headers: {},
        body: {},
      } as Request,
      responseState.response,
    );

    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('derives LLM-assisted route timeouts from SAG_LLM_TIMEOUT_MS + 15s headroom (including auto-bundle and jobs/*/retry) and forwards x-expected-organization-id', async () => {
    const dynamicConfig = {
      getOrThrow: (key: string) =>
        key === 'HANDOVER_SERVICE_URL' ? 'http://127.0.0.1:3106' : 10_000,
      get: (key: string) =>
        key === 'SAG_LLM_TIMEOUT_MS' ? 120_000 : undefined,
    };
    const controller = new GatewayHandoverController(dynamicConfig as never);
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new globalThis.Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const responseState = createResponse();

    await controller.askHandoverQuestion(
      {
        method: 'POST',
        originalUrl:
          '/api/v1/handover/projects/111111111111111111111111/handovers/333333333333333333333333/questions',
        headers: {
          'x-expected-organization-id': '444444444444444444444444',
        },
        body: { question: 'Status?' },
      } as unknown as Request,
      responseState.response,
    );
    await controller.autoBundleHandover(
      {
        method: 'POST',
        originalUrl:
          '/api/v1/handover/projects/111111111111111111111111/handovers/333333333333333333333333/auto-bundle',
        headers: {},
        body: {},
      } as Request,
      responseState.response,
    );
    await controller.retryHandoverJob(
      {
        method: 'POST',
        originalUrl:
          '/api/v1/handover/projects/111111111111111111111111/handovers/333333333333333333333333/jobs/555555555555555555555555/retry',
        headers: {},
        body: {},
      } as Request,
      responseState.response,
    );
    await controller.listHandovers(
      {
        method: 'GET',
        originalUrl:
          '/api/v1/handover/projects/111111111111111111111111/handovers',
        headers: {},
      } as Request,
      responseState.response,
    );

    expect(timeoutSpy).toHaveBeenNthCalledWith(1, 135_000);
    expect(timeoutSpy).toHaveBeenNthCalledWith(2, 135_000);
    expect(timeoutSpy).toHaveBeenNthCalledWith(3, 135_000);
    expect(timeoutSpy).toHaveBeenNthCalledWith(4, 10_000);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
      'x-expected-organization-id': '444444444444444444444444',
    });
  });

  it('forwards GET /api/v1/handover/organizations/:organizationId/members/:userId/offboarding-summary with auth/org headers and no-store cache control (G03)', async () => {
    const controller = new GatewayHandoverController(config as never);
    const payload = {
      organizationId: '444444444444444444444444',
      targetUserId: '555555555555555555555555',
      checkedAt: '2026-12-08T10:00:00.000Z',
      counts: {
        openAsDepartingCount: 1,
        pendingSuccessorCount: 1,
        openAsCoordinatorCount: 0,
        openAsSuccessorCount: 0,
        activeProjectCount: 2,
        activeProjectsWithoutOpenHandoverCount: 1,
        hiddenPrivateProjectCount: 1,
      },
      visibleProjects: [],
      coordinatorRecoveryRefs: [],
    };
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          'cache-control': 'no-store',
          'content-type': 'application/json',
          'x-request-id': 'req-g03-1',
        },
      }),
    );
    const responseState = createResponse();

    await controller.getMemberOffboardingSummary(
      {
        method: 'GET',
        originalUrl:
          '/api/v1/handover/organizations/444444444444444444444444/members/555555555555555555555555/offboarding-summary',
        headers: {
          authorization: 'Bearer admin-jwt',
          cookie: 'continuum_access=jwt',
          'x-expected-organization-id': '444444444444444444444444',
          'x-organization-id': '444444444444444444444444',
          'x-request-id': 'req-g03-1',
        },
      } as unknown as Request,
      responseState.response,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toEqual(
      new URL(
        'http://127.0.0.1:3106/internal/handover/organizations/444444444444444444444444/members/555555555555555555555555/offboarding-summary',
      ),
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'GET',
      redirect: 'manual',
      headers: {
        authorization: 'Bearer admin-jwt',
        cookie: 'continuum_access=jwt',
        'x-expected-organization-id': '444444444444444444444444',
        'x-organization-id': '444444444444444444444444',
        'x-request-id': 'req-g03-1',
      },
    });
    expect(responseState.setHeader).toHaveBeenCalledWith(
      'cache-control',
      'no-store',
    );
    expect(responseState.setHeader).toHaveBeenCalledWith(
      'x-request-id',
      'req-g03-1',
    );
    expect(responseState.status).toHaveBeenCalledWith(200);
    expect(responseState.send).toHaveBeenCalledWith(
      Buffer.from(JSON.stringify(payload)),
    );
  });
});
