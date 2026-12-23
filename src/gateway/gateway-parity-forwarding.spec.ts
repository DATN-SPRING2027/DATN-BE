import {
  BadRequestException,
  GatewayTimeoutException,
  type INestApplication,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Request, Response } from 'express';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApplication } from '../bootstrap';
import { GatewayAiController } from './gateway-ai.controller';
import { GatewayModule } from './gateway.module';
import { GatewayTaskWorkspaceController } from './gateway-task-workspace.controller';

describe('Gateway parity routes forwarding (G28-2, G28-3, G28-4)', () => {
  afterEach(() => jest.restoreAllMocks());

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

  describe('GatewayAiController Platform RAG Diagnostics (G28-2)', () => {
    function makeConfig(overrides: Record<string, unknown> = {}) {
      const values: Record<string, unknown> = {
        AI_ENGINE_SERVICE_URL: 'http://handover.test:3006',
        IAM_SERVICE_URL: 'http://iam.test:3001',
        BACKEND_TIMEOUT_MS: 5000,
        ...overrides,
      };
      return {
        get: (key: string) => values[key],
        getOrThrow: (key: string) => {
          if (values[key] === undefined) throw new Error(`Missing ${key}`);
          return values[key];
        },
      };
    }

    it('forwards list and detail RAG trace reads with auth/trace headers and falls back to IAM_SERVICE_URL when AI_ENGINE_SERVICE_URL is blank', async () => {
      const fetchMock = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          new globalThis.Response(
            JSON.stringify({ data: [{ traceId: 't-1' }], nextCursor: null }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new globalThis.Response(
            JSON.stringify({ trace: { traceId: 't-1' } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );

      const aiCtrl = new GatewayAiController(makeConfig() as never);
      const res1 = createResponse();
      await aiCtrl.listPlatformRagTraces(
        {
          method: 'GET',
          originalUrl:
            '/api/v1/platform/ai/diagnostics/traces?limit=25&projectId=507f1f77bcf86cd799439022',
          headers: {
            authorization: 'Bearer platform-jwt',
            'x-request-id': 'req-rag-1',
            traceparent:
              '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
          },
        } as unknown as Request,
        res1.response,
      );

      expect(fetchMock.mock.calls[0]?.[0]).toEqual(
        new URL(
          'http://handover.test:3006/internal/platform/ai/diagnostics/traces?limit=25&projectId=507f1f77bcf86cd799439022',
        ),
      );
      expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
        authorization: 'Bearer platform-jwt',
        'x-request-id': 'req-rag-1',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      });
      expect(res1.status).toHaveBeenCalledWith(200);

      const fallbackCtrl = new GatewayAiController(
        makeConfig({ AI_ENGINE_SERVICE_URL: '' }) as never,
      );
      const res2 = createResponse();
      await fallbackCtrl.getPlatformRagTrace(
        {
          method: 'GET',
          originalUrl: '/api/v1/platform/ai/diagnostics/traces/t-1',
          headers: { cookie: 'continuum_access=platform-cookie' },
        } as unknown as Request,
        res2.response,
      );
      expect(fetchMock.mock.calls[1]?.[0]).toEqual(
        new URL(
          'http://iam.test:3001/internal/platform/ai/diagnostics/traces/t-1',
        ),
      );
    });

    it('rejects traversal on traceId before fetch and maps timeout/unavailable to 504/503', async () => {
      const ctrl = new GatewayAiController(makeConfig() as never);
      const res = createResponse();
      const fetchMock = jest.spyOn(globalThis, 'fetch');

      await expect(
        ctrl.getPlatformRagTrace(
          {
            method: 'GET',
            originalUrl: '/api/v1/platform/ai/diagnostics/traces/..%2fsecrets',
            headers: {},
          } as Request,
          res.response,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(fetchMock).not.toHaveBeenCalled();

      const timeoutErr = new Error('timed out');
      timeoutErr.name = 'TimeoutError';
      fetchMock.mockRejectedValueOnce(timeoutErr);
      await expect(
        ctrl.listPlatformRagTraces(
          {
            method: 'GET',
            originalUrl: '/api/v1/platform/ai/diagnostics/traces',
            headers: {},
          } as Request,
          res.response,
        ),
      ).rejects.toThrow(GatewayTimeoutException);

      fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await expect(
        ctrl.listPlatformRagTraces(
          {
            method: 'GET',
            originalUrl: '/api/v1/platform/ai/diagnostics/traces',
            headers: {},
          } as Request,
          res.response,
        ),
      ).rejects.toThrow(ServiceUnavailableException);
    });
  });

  describe('GatewayTaskWorkspaceController Account Notifications (G28-3)', () => {
    const config = {
      get: (key: string) =>
        key === 'TASK_SERVICE_URL' ? 'http://task.test:3009' : undefined,
      getOrThrow: (key: string) =>
        key === 'IAM_SERVICE_URL' ? 'http://iam.test:3001' : 5000,
    };

    it('routes /notifications/account-events and /notifications/health to IAM_SERVICE_URL (not TASK_SERVICE_URL) and preserves headers', async () => {
      const fetchMock = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          new globalThis.Response(
            JSON.stringify({ items: [], nextCursor: null }),
            {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'x-request-id': 'req-notif-1',
              },
            },
          ),
        )
        .mockResolvedValueOnce(
          new globalThis.Response(
            JSON.stringify({ service: 'notification', status: 'ok' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );

      const ctrl = new GatewayTaskWorkspaceController(config as never);
      const res = createResponse();

      await ctrl.listAccountEvents(
        {
          method: 'GET',
          originalUrl: '/api/v1/notifications/account-events?limit=20',
          headers: {
            cookie: 'continuum_access=acct-jwt',
            'x-request-id': 'req-notif-1',
          },
        } as unknown as Request,
        res.response,
      );
      await ctrl.getNotificationHealth(
        {
          method: 'GET',
          originalUrl: '/api/v1/notifications/health',
          headers: {},
        } as Request,
        res.response,
      );

      expect(fetchMock.mock.calls[0]?.[0]).toEqual(
        new URL(
          'http://iam.test:3001/internal/notifications/account-events?limit=20',
        ),
      );
      expect(fetchMock.mock.calls[1]?.[0]).toEqual(
        new URL('http://iam.test:3001/internal/notifications/health'),
      );
      expect(res.setHeader).toHaveBeenCalledWith('cache-control', 'no-store');
      expect(res.status.mock.calls).toEqual([[200], [200]]);
    });
  });

  describe('GatewayModule end-to-end HTTP routing for new G28 routes', () => {
    let app: INestApplication;

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [GatewayModule],
      })
        .overrideProvider(ConfigService)
        .useValue({
          get: (name: string) =>
            name === 'AI_ENGINE_SERVICE_URL'
              ? 'http://ai.test:3006'
              : undefined,
          getOrThrow: (name: string) =>
            name === 'IAM_SERVICE_URL'
              ? 'http://iam.test:3001'
              : name === 'IAM_GATEWAY_SECRET'
                ? 'test-gateway-secret-at-least-32-characters'
                : 5000,
        })
        .compile();

      app = moduleRef.createNestApplication();
      configureApplication(app);
      await app.init();
    });

    afterAll(async () => {
      await app?.close();
    });

    it('routes RAG traces, account-events, notifications/health, and iam/projects/member-candidates over HTTP without 404s', async () => {
      const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(() =>
        Promise.resolve(
          new globalThis.Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );
      const server = app.getHttpServer() as App;

      await request(server)
        .get('/api/v1/platform/ai/diagnostics/traces?limit=10')
        .set('Authorization', 'Bearer operator-jwt')
        .expect(200);
      await request(server)
        .get('/api/v1/platform/ai/diagnostics/traces/trace-abc')
        .set('Authorization', 'Bearer operator-jwt')
        .expect(200);
      await request(server)
        .get('/api/v1/notifications/account-events?limit=20')
        .set('Cookie', 'continuum_access=user-jwt')
        .expect(200);
      await request(server).get('/api/v1/notifications/health').expect(200);
      await request(server)
        .get('/api/v1/iam/projects/member-candidates?search=thang')
        .set('Authorization', 'Bearer manager-jwt')
        .expect(200);
      await request(server)
        .get('/api/v1/ai-chat/projects/507f1f77bcf86cd799439022/ai-features')
        .set('Authorization', 'Bearer member-jwt')
        .expect(200);
      await request(server)
        .post(
          '/api/v1/ai-chat/projects/507f1f77bcf86cd799439022/knowledge-search',
        )
        .set('Authorization', 'Bearer member-jwt')
        .send({ query: 'retry policy' })
        .expect(200);
      await request(server)
        .post(
          '/api/v1/ai-chat/projects/507f1f77bcf86cd799439022/knowledge-search/resolve-source',
        )
        .set('Authorization', 'Bearer member-jwt')
        .send({ sourceRef: 'ref-1' })
        .expect(200);
      await request(server)
        .get(
          '/api/v1/ai-chat/projects/507f1f77bcf86cd799439022/tasks/507f1f77bcf86cd799439033/assistant/context',
        )
        .set('Authorization', 'Bearer member-jwt')
        .expect(200);
      await request(server)
        .post(
          '/api/v1/ai-chat/projects/507f1f77bcf86cd799439022/tasks/507f1f77bcf86cd799439033/assistant',
        )
        .set('Authorization', 'Bearer member-jwt')
        .send({ question: 'What is the status?' })
        .expect(200);
      await request(server)
        .post(
          '/api/v1/capture/projects/507f1f77bcf86cd799439022/assistant/work-notes/propose',
        )
        .set('Authorization', 'Bearer member-jwt')
        .send({ action: 'structure' })
        .expect(200);
      await request(server)
        .post(
          '/api/v1/projects/507f1f77bcf86cd799439022/knowledge-gaps/records',
        )
        .set('Authorization', 'Bearer leader-jwt')
        .set('Idempotency-Key', 'idem-gap-1')
        .send({ title: 'Missing runbook' })
        .expect(200);

      expect(
        fetchMock.mock.calls.map(([url]) =>
          url instanceof URL
            ? url.toString()
            : typeof url === 'string'
              ? url
              : url.url,
        ),
      ).toEqual([
        'http://ai.test:3006/internal/platform/ai/diagnostics/traces?limit=10',
        'http://ai.test:3006/internal/platform/ai/diagnostics/traces/trace-abc',
        'http://iam.test:3001/internal/notifications/account-events?limit=20',
        'http://iam.test:3001/internal/notifications/health',
        'http://iam.test:3001/internal/iam/projects/member-candidates?search=thang',
        'http://ai.test:3006/internal/ai-chat/projects/507f1f77bcf86cd799439022/ai-features',
        'http://ai.test:3006/internal/ai-chat/projects/507f1f77bcf86cd799439022/knowledge-search',
        'http://ai.test:3006/internal/ai-chat/projects/507f1f77bcf86cd799439022/knowledge-search/resolve-source',
        'http://ai.test:3006/internal/ai-chat/projects/507f1f77bcf86cd799439022/tasks/507f1f77bcf86cd799439033/assistant/context',
        'http://ai.test:3006/internal/ai-chat/projects/507f1f77bcf86cd799439022/tasks/507f1f77bcf86cd799439033/assistant',
        'http://ai.test:3006/internal/capture/projects/507f1f77bcf86cd799439022/assistant/work-notes/propose',
        'http://ai.test:3006/internal/projects/507f1f77bcf86cd799439022/knowledge-gaps/records',
      ]);
      expect(fetchMock.mock.calls[11]?.[1]?.headers).toMatchObject({
        'idempotency-key': 'idem-gap-1',
      });
    });

    it('propagates upstream 403/404 errors and rejects internal-only work-report-evidence with 404', async () => {
      const fetchMock = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          new globalThis.Response(
            JSON.stringify({ code: 'PLATFORM_FORBIDDEN' }),
            { status: 403, headers: { 'content-type': 'application/json' } },
          ),
        );
      const server = app.getHttpServer() as App;

      const forbiddenRes = await request(server)
        .get('/api/v1/platform/ai/diagnostics/traces')
        .expect(403);
      expect(forbiddenRes.body).toEqual({ code: 'PLATFORM_FORBIDDEN' });

      // G28-5: internal S2S route stays excluded from public GatewayModule
      await request(server)
        .get(
          '/api/v1/tasks/projects/507f1f77bcf86cd799439022/work-report-evidence',
        )
        .expect(404);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
