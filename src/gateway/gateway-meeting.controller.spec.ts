import {
  BadRequestException,
  GatewayTimeoutException,
  type INestApplication,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Request, Response } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApplication } from '../bootstrap';
import { MeetingConfig } from '../services/meeting/meeting.config';
import { MeetingController } from '../services/meeting/meeting.controller';
import { MeetingJavisInternalController } from '../services/meeting/meeting-javis-internal.controller';
import { MeetingJavisVoiceService } from '../services/meeting/meeting-javis-voice.service';
import { MeetingService } from '../services/meeting/meeting.service';
import { configureServiceApplication } from '../services/service-bootstrap';
import { GatewayMeetingController } from './gateway-meeting.controller';
import { GatewayModule } from './gateway.module';

describe('GatewayMeetingController unit forwarding', () => {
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

  function makeConfig(overrides: Record<string, unknown> = {}) {
    const values: Record<string, unknown> = {
      IAM_SERVICE_URL: 'http://127.0.0.1:3101',
      MEETING_SERVICE_URL: 'http://127.0.0.1:3109',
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

  it('prefers MEETING_SERVICE_URL, falls back to AI_ENGINE_SERVICE_URL, and finally IAM_SERVICE_URL', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new globalThis.Response(
          JSON.stringify({ data: [], nextCursor: null }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
      ),
    );

    const dedicatedController = new GatewayMeetingController(
      makeConfig() as never,
    );
    const res1 = createResponse();
    await dedicatedController.listMeetings(
      {
        method: 'GET',
        originalUrl:
          '/api/v1/meetings/projects/507f1f77bcf86cd799439011?limit=20&status=OPEN',
        headers: {
          authorization: 'Bearer user-jwt',
          'x-expected-organization-id': '507f1f77bcf86cd799439001',
          'x-request-id': 'req-meet-1',
          traceparent:
            '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        },
      } as unknown as Request,
      res1.response,
    );
    expect(fetchMock.mock.calls[0]?.[0]).toEqual(
      new URL(
        'http://127.0.0.1:3109/internal/meetings/projects/507f1f77bcf86cd799439011?limit=20&status=OPEN',
      ),
    );
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
      authorization: 'Bearer user-jwt',
      'x-expected-organization-id': '507f1f77bcf86cd799439001',
      'x-request-id': 'req-meet-1',
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    });

    const aiFallbackController = new GatewayMeetingController(
      makeConfig({
        MEETING_SERVICE_URL: '   ',
        AI_ENGINE_SERVICE_URL: 'http://127.0.0.1:3106',
      }) as never,
    );
    const res2 = createResponse();
    await aiFallbackController.createMeeting(
      {
        method: 'POST',
        originalUrl: '/api/v1/meetings/projects/507f1f77bcf86cd799439011',
        headers: {
          'content-type': 'application/json',
          cookie: 'continuum_access=jwt; continuum_csrf=csrf1',
          'x-csrf-token': 'csrf1',
        },
        body: { title: 'Sprint Review' },
      } as unknown as Request,
      res2.response,
    );
    expect(fetchMock.mock.calls[1]?.[0]).toEqual(
      new URL(
        'http://127.0.0.1:3106/internal/meetings/projects/507f1f77bcf86cd799439011',
      ),
    );
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(
      JSON.stringify({ title: 'Sprint Review' }),
    );

    const iamFallbackController = new GatewayMeetingController(
      makeConfig({
        MEETING_SERVICE_URL: '',
        AI_ENGINE_SERVICE_URL: '',
      }) as never,
    );
    const res3 = createResponse();
    await iamFallbackController.listMeetings(
      {
        method: 'GET',
        originalUrl: '/api/v1/meetings/projects/507f1f77bcf86cd799439011',
        headers: {},
      } as Request,
      res3.response,
    );
    expect(fetchMock.mock.calls[2]?.[0]).toEqual(
      new URL(
        'http://127.0.0.1:3101/internal/meetings/projects/507f1f77bcf86cd799439011',
      ),
    );
  });

  it('forwards join, end, inviteJavis, removeJavis, and detail with >= 15s lock-operation timeout and propagates 403/404/409', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new globalThis.Response(JSON.stringify({ id: 'm1' }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new globalThis.Response(JSON.stringify({ token: 'lk-jwt' }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new globalThis.Response(
          JSON.stringify({ code: 'MEETING_HOST_REQUIRED' }),
          {
            status: 403,
            headers: { 'content-type': 'application/json' },
          },
        ),
      )
      .mockResolvedValueOnce(
        new globalThis.Response(JSON.stringify({ code: 'MEETING_ENDED' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new globalThis.Response(JSON.stringify({ id: 'm1' }), { status: 200 }),
      );

    const controller = new GatewayMeetingController(makeConfig() as never);
    const res = createResponse();

    await controller.getMeeting(
      {
        method: 'GET',
        originalUrl: '/api/v1/meetings/507f1f77bcf86cd799439022',
        headers: {},
      } as Request,
      res.response,
    );
    await controller.joinMeeting(
      {
        method: 'POST',
        originalUrl: '/api/v1/meetings/507f1f77bcf86cd799439022/join',
        headers: { 'content-type': 'application/json' },
        body: {},
      } as unknown as Request,
      res.response,
    );
    await controller.endMeeting(
      {
        method: 'POST',
        originalUrl: '/api/v1/meetings/507f1f77bcf86cd799439022/end',
        headers: { 'content-type': 'application/json' },
        body: {},
      } as unknown as Request,
      res.response,
    );
    await controller.inviteJavis(
      {
        method: 'POST',
        originalUrl: '/api/v1/meetings/507f1f77bcf86cd799439022/javis',
        headers: { 'content-type': 'application/json' },
        body: {},
      } as unknown as Request,
      res.response,
    );
    await controller.removeJavis(
      {
        method: 'DELETE',
        originalUrl: '/api/v1/meetings/507f1f77bcf86cd799439022/javis',
        headers: {},
      } as Request,
      res.response,
    );

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(timeoutSpy).toHaveBeenCalledWith(15_000);
    expect(res.status.mock.calls).toEqual([[200], [200], [403], [409], [200]]);
  });

  it('rejects path traversal before fetch and maps upstream timeout to 504 and network errors to 503', async () => {
    const controller = new GatewayMeetingController(makeConfig() as never);
    const res = createResponse();
    const fetchMock = jest.spyOn(globalThis, 'fetch');

    await expect(
      controller.getMeeting(
        {
          method: 'GET',
          originalUrl: '/api/v1/meetings/..%2fadmin',
          headers: {},
        } as Request,
        res.response,
      ),
    ).rejects.toThrow(BadRequestException);
    expect(fetchMock).not.toHaveBeenCalled();

    const timeoutErr = new Error('timeout');
    timeoutErr.name = 'TimeoutError';
    fetchMock.mockRejectedValueOnce(timeoutErr);
    await expect(
      controller.listMeetings(
        {
          method: 'GET',
          originalUrl: '/api/v1/meetings/projects/507f1f77bcf86cd799439011',
          headers: {},
        } as Request,
        res.response,
      ),
    ).rejects.toThrow(GatewayTimeoutException);

    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(
      controller.listMeetings(
        {
          method: 'GET',
          originalUrl: '/api/v1/meetings/projects/507f1f77bcf86cd799439011',
          headers: {},
        } as Request,
        res.response,
      ),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('maps mid-body upstream disconnects and timeouts during arrayBuffer() to 503/504 without writing response headers', async () => {
    const controller = new GatewayMeetingController(
      makeConfig({ MEETING_SERVICE_URL: 'http://127.0.0.1:3106' }) as never,
    );
    const res = createResponse();

    const dropResponse = {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      arrayBuffer: jest
        .fn()
        .mockRejectedValue(new TypeError('terminated: upstream socket closed')),
    } as unknown as globalThis.Response;
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(dropResponse);

    await expect(
      controller.listMeetings(
        {
          method: 'GET',
          originalUrl: '/api/v1/meetings/projects/507f1f77bcf86cd799439011',
          headers: {},
        } as Request,
        res.response,
      ),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();

    const timeoutError = new Error('body read timed out');
    timeoutError.name = 'TimeoutError';
    const timeoutResponse = {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      arrayBuffer: jest.fn().mockRejectedValue(timeoutError),
    } as unknown as globalThis.Response;
    fetchMock.mockResolvedValueOnce(timeoutResponse);

    await expect(
      controller.listMeetings(
        {
          method: 'GET',
          originalUrl: '/api/v1/meetings/projects/507f1f77bcf86cd799439011',
          headers: {},
        } as Request,
        res.response,
      ),
    ).rejects.toThrow(GatewayTimeoutException);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
  });
});

describe('GatewayModule Meet HTTP boundary & raw webhook preservation', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [GatewayModule],
    })
      .overrideProvider(ConfigService)
      .useValue({
        get: (name: string) =>
          name === 'MEETING_SERVICE_URL'
            ? 'http://meeting.test:3009'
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

  afterEach(() => jest.restoreAllMocks());

  it('forwards POST /api/v1/meetings/webhook raw application/webhook+json bytes verbatim without JSON re-serialization', async () => {
    const rawWebhookPayload =
      '{   "event" : "participant_joined",\n  "id": "evt-42",\n  "room": { "name": "meet-507f1f77bcf86cd799439022" } }';
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new globalThis.Response(null, { status: 204 }));

    await request(app.getHttpServer() as App)
      .post('/api/v1/meetings/webhook')
      .set('Content-Type', 'application/webhook+json')
      .set('Authorization', 'signed-livekit-jwt-token')
      .send(rawWebhookPayload)
      .expect(204);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toEqual(
      new URL('http://meeting.test:3009/internal/meetings/webhook'),
    );
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({
      'content-type': 'application/webhook+json',
      authorization: 'signed-livekit-jwt-token',
    });
    const sentBytes = init?.body as Uint8Array;
    expect(sentBytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(sentBytes).toString('utf8')).toBe(rawWebhookPayload);
  });

  it('rejects oversized webhook payloads (>256 KiB) with 413 before forwarding', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch');

    await request(app.getHttpServer() as App)
      .post('/api/v1/meetings/webhook')
      .set('Content-Type', 'application/webhook+json')
      .send('x'.repeat(262_145))
      .expect(413);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 404 for loopback-only internal Javis route under both /api/v1 and /internal and never proxies it through GatewayModule', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch');

    await request(app.getHttpServer() as App)
      .post('/api/v1/internal/meetings/507f1f77bcf86cd799439022/javis/ask')
      .set('Authorization', 'Bearer leaked-secret')
      .send({ transcript: 'hello' })
      .expect(404);

    await request(app.getHttpServer() as App)
      .post('/internal/meetings/507f1f77bcf86cd799439022/javis/ask')
      .set('Authorization', 'Bearer leaked-secret')
      .send({ transcript: 'hello' })
      .expect(404);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('mounts MeetingJavisInternalController at unified /internal/meetings/:meetingId/javis/ask in both Monolith and Standalone Handover', async () => {
    const workerSecret = 'w'.repeat(40);
    const prevSecret = process.env.JAVIS_WORKER_SECRET;
    process.env.JAVIS_WORKER_SECRET = workerSecret;

    const createSseResponse = () =>
      new globalThis.Response(
        'event: run.completed\ndata: {"payload":{"output":"ok"}}\n\n',
        {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        },
      );

    const openSagVoiceStream = jest.fn().mockImplementation(() =>
      Promise.resolve({
        response: createSseResponse(),
        cleanup: jest.fn().mockResolvedValue(undefined),
      }),
    );

    const buildApp = async (mode: 'monolith' | 'standalone') => {
      const mod = await Test.createTestingModule({
        controllers: [MeetingJavisInternalController],
        providers: [
          MeetingConfig,
          {
            provide: MeetingJavisVoiceService,
            useValue: { openSagVoiceStream },
          },
        ],
      }).compile();
      const instance = mod.createNestApplication();
      if (mode === 'monolith') {
        configureApplication(instance);
      } else {
        configureServiceApplication(instance);
      }
      await instance.init();
      return instance;
    };

    const monolithApp = await buildApp('monolith');
    const standaloneApp = await buildApp('standalone');

    try {
      const payload = {
        sessionId: '550e8400-e29b-41d4-a716-446655440000',
        actorId: '507f1f77bcf86cd799439011',
        scope: 'ROOM',
        query: 'Status update',
      };

      for (const instance of [monolithApp, standaloneApp]) {
        await request(instance.getHttpServer() as App)
          .post('/internal/meetings/507f1f77bcf86cd799439022/javis/ask')
          .set('Authorization', `Bearer ${workerSecret}`)
          .send(payload)
          .expect(200);

        await request(instance.getHttpServer() as App)
          .post('/internal/meetings/507f1f77bcf86cd799439022/javis/ask')
          .set('Authorization', 'Bearer wrong-secret')
          .send(payload)
          .expect(401);
      }

      // Rolling-upgrade compatibility: Monolith continues accepting the deprecated
      // /api/v1/internal/meetings/:meetingId/javis/ask path with identical auth checks.
      await request(monolithApp.getHttpServer() as App)
        .post('/api/v1/internal/meetings/507f1f77bcf86cd799439022/javis/ask')
        .set('Authorization', `Bearer ${workerSecret}`)
        .send(payload)
        .expect(200);

      await request(monolithApp.getHttpServer() as App)
        .post('/api/v1/internal/meetings/507f1f77bcf86cd799439022/javis/ask')
        .set('Authorization', 'Bearer wrong-secret')
        .send(payload)
        .expect(401);

      // Old double-prefixed standalone path must not exist
      await request(standaloneApp.getHttpServer() as App)
        .post('/internal/internal/meetings/507f1f77bcf86cd799439022/javis/ask')
        .set('Authorization', `Bearer ${workerSecret}`)
        .send(payload)
        .expect(404);
    } finally {
      await monolithApp.close();
      await standaloneApp.close();
      if (prevSecret === undefined) {
        delete process.env.JAVIS_WORKER_SECRET;
      } else {
        process.env.JAVIS_WORKER_SECRET = prevSecret;
      }
    }
  });

  it('serves Meet list endpoint through GatewayModule -> standalone Handover MeetingController when Meet env is enabled and returns 503 MEETING_DISABLED when disabled', async () => {
    const savedEnv = { ...process.env };
    let internalApp: INestApplication | undefined;
    let gatewayApp: INestApplication | undefined;
    try {
      process.env.NODE_ENV = 'test';
      process.env.MEETING_ENABLED = 'true';
      process.env.LIVEKIT_URL = 'ws://127.0.0.1:7880';
      process.env.LIVEKIT_API_URL = '';
      process.env.LIVEKIT_API_KEY = 'lk-test-key';
      process.env.LIVEKIT_API_SECRET = 'k'.repeat(32);
      process.env.LIVEKIT_AUTO_CREATE_DISABLED = 'true';

      const enabledConfig = new MeetingConfig();
      const internalModule = await Test.createTestingModule({
        controllers: [MeetingController],
        providers: [
          {
            provide: MeetingService,
            useValue: {
              list: jest.fn().mockImplementation(() => {
                enabledConfig.assertEnabled();
                return Promise.resolve({ items: [], nextCursor: null });
              }),
            },
          },
        ],
      }).compile();
      internalApp = internalModule.createNestApplication();
      configureServiceApplication(internalApp);
      await internalApp.listen(0, '127.0.0.1');

      const { port } = (
        internalApp.getHttpServer() as Server
      ).address() as AddressInfo;
      const internalBaseUrl = `http://127.0.0.1:${port}`;

      const gatewayModule = await Test.createTestingModule({
        imports: [GatewayModule],
      })
        .overrideProvider(ConfigService)
        .useValue({
          get: (name: string) =>
            name === 'MEETING_SERVICE_URL' ? internalBaseUrl : undefined,
          getOrThrow: (name: string) =>
            name === 'IAM_SERVICE_URL'
              ? internalBaseUrl
              : name === 'IAM_GATEWAY_SECRET'
                ? 'test-gateway-secret-at-least-32-characters'
                : 5000,
        })
        .compile();
      gatewayApp = gatewayModule.createNestApplication();
      configureApplication(gatewayApp);
      await gatewayApp.init();

      const res = await request(gatewayApp.getHttpServer() as App)
        .get('/api/v1/meetings/projects/507f1f77bcf86cd799439011')
        .set('Authorization', 'Bearer test-user-token')
        .expect(200);
      expect(res.body).toEqual({ items: [], nextCursor: null });
    } finally {
      await gatewayApp?.close();
      await internalApp?.close();
      process.env = savedEnv;
    }
  });

  it('delivers exact raw webhook bytes end-to-end from GatewayModule to a real service-bootstrap internal MeetingController over HTTP', async () => {
    const webhookSpy = jest.fn().mockResolvedValue(undefined);
    const internalModule = await Test.createTestingModule({
      controllers: [MeetingController],
      providers: [
        { provide: MeetingService, useValue: { webhook: webhookSpy } },
      ],
    }).compile();
    const internalApp = internalModule.createNestApplication();
    configureServiceApplication(internalApp);
    await internalApp.listen(0, '127.0.0.1');

    let gatewayApp: INestApplication | undefined;
    try {
      const internalServer = internalApp.getHttpServer() as Server;
      const { port } = internalServer.address() as AddressInfo;
      const internalBaseUrl = `http://127.0.0.1:${port}`;

      // 1. Direct internal service-bootstrap boundary check (/internal/meetings/webhook)
      const directRaw = '{  "event" : "room_started",\n  "id": "evt-direct" }';
      await request(internalApp.getHttpServer() as App)
        .post('/internal/meetings/webhook')
        .set('Content-Type', 'application/webhook+json')
        .set('Authorization', 'direct-signed-jwt')
        .send(directRaw)
        .expect(204);
      expect(webhookSpy).toHaveBeenCalledWith(
        Buffer.from(directRaw, 'utf8'),
        'direct-signed-jwt',
      );
      webhookSpy.mockClear();

      // 2. Two-hop live loopback check: GatewayModule -> real fetch -> service-bootstrap internal MeetingController
      const gatewayModule = await Test.createTestingModule({
        imports: [GatewayModule],
      })
        .overrideProvider(ConfigService)
        .useValue({
          get: (name: string) =>
            name === 'MEETING_SERVICE_URL' ? internalBaseUrl : undefined,
          getOrThrow: (name: string) =>
            name === 'IAM_SERVICE_URL'
              ? internalBaseUrl
              : name === 'IAM_GATEWAY_SECRET'
                ? 'test-gateway-secret-at-least-32-characters'
                : 5000,
        })
        .compile();
      gatewayApp = gatewayModule.createNestApplication();
      configureApplication(gatewayApp);
      await gatewayApp.init();

      const proxiedRaw =
        '{   "event" : "room_finished",\n  "id": "evt-proxied",\n  "room": { "name": "meet-507f1f77bcf86cd799439022" } }';
      await request(gatewayApp.getHttpServer() as App)
        .post('/api/v1/meetings/webhook')
        .set('Content-Type', 'application/webhook+json')
        .set('Authorization', 'proxied-signed-jwt')
        .send(proxiedRaw)
        .expect(204);

      expect(webhookSpy).toHaveBeenCalledTimes(1);
      expect(webhookSpy).toHaveBeenCalledWith(
        Buffer.from(proxiedRaw, 'utf8'),
        'proxied-signed-jwt',
      );
    } finally {
      await gatewayApp?.close();
      await internalApp.close();
    }
  });
});
