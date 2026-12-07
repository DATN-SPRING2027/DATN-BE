import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { AiConflictsController } from './ai-conflicts.controller';
import type { AiEngineClient } from './ai-engine.port';
import { HttpAiEngineClient } from './http-ai-engine.client';
import type { AuthenticationApplicationService } from '../../services/iam/application/authentication/authentication.application.service';
import type {
  IamActorContextService,
  IamProjectActorContext,
} from '../../services/iam/application/projects/iam-actor-context.service';

const ORG_ID = '507f1f77bcf86cd799439011';
const PROJECT_ID = '507f1f77bcf86cd799439022';
const USER_ID = '507f1f77bcf86cd799439033';

function makeScope(
  overrides: Partial<IamProjectActorContext> = {},
): IamProjectActorContext {
  return {
    actor: {
      id: USER_ID,
      email: 'leader@continuum.local',
      name: 'Leader',
      organizationId: ORG_ID,
      roles: ['MEMBER'],
    },
    project: {
      id: PROJECT_ID,
      organizationId: ORG_ID,
      name: 'Alpha',
      code: 'ALP',
      status: 'ACTIVE',
      visibility: 'PRIVATE',
    },
    isProjectMember: true,
    isLeader: true,
    isManager: false,
    joinedAt: '2026-01-01T00:00:00.000Z',
    canReview: true,
    ...overrides,
  };
}

function makeResponse() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  return {
    res: {
      setHeader: (name: string, value: string) => {
        headers[name.toLowerCase()] = value;
      },
      status: (code: number) => {
        statusCode = code;
      },
    } as unknown as Response,
    getStatus: () => statusCode,
    headers,
  };
}

describe('AiConflictsController (Continuum BFF reviewer authorization)', () => {
  const getCurrentIdentityMock = jest.fn();
  const resolveProjectActorContextMock = jest.fn();
  const requestMock = jest.fn();

  const auth = {
    getCurrentIdentity: getCurrentIdentityMock,
  } as unknown as AuthenticationApplicationService;
  const actorContext = {
    resolveProjectActorContext: resolveProjectActorContextMock,
  } as unknown as IamActorContextService;
  const aiEngine = {
    request: requestMock,
  } as unknown as AiEngineClient;

  let controller: AiConflictsController;

  beforeEach(() => {
    jest.resetAllMocks();
    controller = new AiConflictsController(auth, aiEngine, actorContext);
  });

  it('allows an active Project Leader to resolve a conflict and asserts server-derived reviewer headers', async () => {
    const scope = makeScope({ isLeader: true, canReview: true });
    getCurrentIdentityMock.mockResolvedValue(scope.actor);
    resolveProjectActorContextMock.mockResolvedValue(scope);
    requestMock.mockResolvedValue({
      status: 200,
      body: { id: 'res-1', status: 'ACTIVE' },
    });

    const { res, getStatus } = makeResponse();
    const result = await controller.resolveConflict(
      PROJECT_ID,
      'res-1',
      { action: 'WINNER_B', reason: 'Verified v2 runbook' },
      'Bearer session-jwt',
      undefined,
      {
        headers: {
          'x-continuum-role': 'SPOOFED_ADMIN',
          'x-sag-bff-service-token': 'spoofed-secret',
        },
      } as unknown as Request,
      res,
    );

    expect(getStatus()).toBe(200);
    expect(result).toEqual({ id: 'res-1', status: 'ACTIVE' });
    expect(requestMock).toHaveBeenCalledWith({
      path: `/api/v1/projects/${PROJECT_ID}/conflicts/res-1/resolve`,
      method: 'POST',
      headers: {
        'X-Continuum-User-Id': USER_ID,
        'X-Continuum-Organization-Id': ORG_ID,
        'X-Continuum-Tenant-Id': ORG_ID,
        'X-Continuum-Project-Id': PROJECT_ID,
        'X-Continuum-Security-Partition': PROJECT_ID,
        'X-Continuum-Role': 'LEADER',
        'X-Continuum-Capabilities': 'conflict.resolve,knowledge.verify',
      },
      body: { action: 'WINNER_B', reason: 'Verified v2 runbook' },
    });
  });

  it('allows an active Organization Manager project member to reopen a conflict with ADMIN role header', async () => {
    const scope = makeScope({
      isLeader: false,
      isManager: true,
      canReview: true,
    });
    getCurrentIdentityMock.mockResolvedValue(scope.actor);
    resolveProjectActorContextMock.mockResolvedValue(scope);
    requestMock.mockResolvedValue({
      status: 200,
      body: { id: 'res-1', status: 'PENDING_REVIEW' },
    });

    const { res } = makeResponse();
    await controller.reopenConflict(
      PROJECT_ID,
      'res-1',
      { reason: 'Needs further review' },
      'Bearer session-jwt',
      undefined,
      { headers: {} } as unknown as Request,
      res,
    );

    expect(requestMock).toHaveBeenCalledWith({
      path: `/api/v1/projects/${PROJECT_ID}/conflicts/res-1/reopen`,
      method: 'POST',
      headers: {
        'X-Continuum-User-Id': USER_ID,
        'X-Continuum-Organization-Id': ORG_ID,
        'X-Continuum-Tenant-Id': ORG_ID,
        'X-Continuum-Project-Id': PROJECT_ID,
        'X-Continuum-Security-Partition': PROJECT_ID,
        'X-Continuum-Role': 'ADMIN',
        'X-Continuum-Capabilities': 'conflict.resolve,knowledge.verify',
      },
      body: { reason: 'Needs further review' },
    });
  });

  it('rejects a regular project MEMBER (canReview: false) with 403 and never calls SAG', async () => {
    const scope = makeScope({
      isLeader: false,
      isManager: false,
      canReview: false,
    });
    getCurrentIdentityMock.mockResolvedValue(scope.actor);
    resolveProjectActorContextMock.mockResolvedValue(scope);

    const { res } = makeResponse();
    await expect(
      controller.resolveConflict(
        PROJECT_ID,
        'res-1',
        { action: 'WINNER_A' },
        'Bearer member-jwt',
        undefined,
        { headers: {} } as unknown as Request,
        res,
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('rejects a non-member with 404 PROJECT_NOT_FOUND and rejects malformed resolutionId with 400', async () => {
    const scope = makeScope({ isProjectMember: false, canReview: true });
    getCurrentIdentityMock.mockResolvedValue(scope.actor);
    resolveProjectActorContextMock.mockResolvedValue(scope);

    const { res } = makeResponse();
    await expect(
      controller.resolveConflict(
        PROJECT_ID,
        'res-1',
        { action: 'WINNER_A' },
        'Bearer outsider-jwt',
        undefined,
        { headers: {} } as unknown as Request,
        res,
      ),
    ).rejects.toThrow(NotFoundException);

    await expect(
      controller.resolveConflict(
        PROJECT_ID,
        '../evil',
        { action: 'WINNER_A' },
        'Bearer leader-jwt',
        undefined,
        { headers: {} } as unknown as Request,
        res,
      ),
    ).rejects.toThrow(BadRequestException);
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe('AiConflictsController + real HttpAiEngineClient integration (G28-7)', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.MockedFunction<typeof fetch>;
  const getCurrentIdentityMock = jest.fn();
  const resolveProjectActorContextMock = jest.fn();

  const auth = {
    getCurrentIdentity: getCurrentIdentityMock,
  } as unknown as AuthenticationApplicationService;
  const actorContext = {
    resolveProjectActorContext: resolveProjectActorContextMock,
  } as unknown as IamActorContextService;

  let controller: AiConflictsController;

  beforeEach(() => {
    jest.resetAllMocks();
    fetchMock = jest.fn();
    global.fetch = fetchMock;
    const config = {
      get: (key: string) =>
        key === 'SAG_API_BASE_URL'
          ? 'http://127.0.0.1:8000'
          : key === 'SAG_BFF_SERVICE_TOKEN'
            ? 's'.repeat(40)
            : undefined,
      getOrThrow: (key: string) => (key === 'BACKEND_TIMEOUT_MS' ? 5000 : ''),
    } as unknown as ConfigService;
    controller = new AiConflictsController(
      auth,
      new HttpAiEngineClient(config),
      actorContext,
    );
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('executes live resolve and reopen through real HttpAiEngineClient without 502 and enforces server-derived headers', async () => {
    const leaderScope = makeScope({ isLeader: true, canReview: true });
    getCurrentIdentityMock.mockResolvedValue(leaderScope.actor);
    resolveProjectActorContextMock.mockResolvedValue(leaderScope);
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'res-42',
          status: 'ACTIVE',
          resolution_mode: 'MANUAL',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const { res, getStatus } = makeResponse();
    const resolved = await controller.resolveConflict(
      PROJECT_ID,
      'res-42',
      { action: 'WINNER_B', reason: 'Verified v2' },
      'Bearer session-jwt',
      undefined,
      {
        headers: {
          'x-continuum-role': 'SPOOFED',
          'x-sag-bff-service-token': 'forged',
        },
      } as unknown as Request,
      res,
    );

    expect(getStatus()).toBe(200);
    expect(resolved).toMatchObject({ id: 'res-42', status: 'ACTIVE' });
    const [resolveUrl, resolveInit] = fetchMock.mock.calls[0] ?? [];
    expect(resolveUrl).toEqual(
      new URL(
        `http://127.0.0.1:8000/api/v1/projects/${PROJECT_ID}/conflicts/res-42/resolve`,
      ),
    );
    expect(resolveInit?.method).toBe('POST');
    const resolveHeaders = new Headers(resolveInit?.headers);
    expect(resolveHeaders.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));
    expect(resolveHeaders.get('X-Continuum-Role')).toBe('LEADER');
    expect(resolveHeaders.get('X-Continuum-Capabilities')).toBe(
      'conflict.resolve,knowledge.verify',
    );

    const managerScope = makeScope({
      isLeader: false,
      isManager: true,
      canReview: true,
    });
    resolveProjectActorContextMock.mockResolvedValue(managerScope);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'res-42', status: 'PENDING_REVIEW' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const reopenRes = makeResponse();
    const reopened = await controller.reopenConflict(
      PROJECT_ID,
      'res-42',
      { reason: 'Need second review' },
      'Bearer session-jwt',
      undefined,
      { headers: {} } as unknown as Request,
      reopenRes.res,
    );
    expect(reopenRes.getStatus()).toBe(200);
    expect(reopened).toMatchObject({ id: 'res-42', status: 'PENDING_REVIEW' });
    const reopenHeaders = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(reopenHeaders.get('X-SAG-BFF-Service-Token')).toBe('s'.repeat(40));
    expect(reopenHeaders.get('X-Continuum-Role')).toBe('ADMIN');
  });

  it('propagates SAG 422/409/404/timeout cleanly and blocks archived projects before calling fetch', async () => {
    const scope = makeScope({ isLeader: true, canReview: true });
    getCurrentIdentityMock.mockResolvedValue(scope.actor);
    resolveProjectActorContextMock.mockResolvedValue(scope);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Unsupported action' }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      controller.resolveConflict(
        PROJECT_ID,
        'res-42',
        { action: 'INVALID' },
        'Bearer jwt',
        undefined,
        { headers: {} } as unknown as Request,
        makeResponse().res,
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'VALIDATION_FAILED' },
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Document revoked' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      controller.reopenConflict(
        PROJECT_ID,
        'res-42',
        { reason: 'Retry' },
        'Bearer jwt',
        undefined,
        { headers: {} } as unknown as Request,
        makeResponse().res,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CONFLICT_STATE_ERROR' },
    });

    const timeoutErr = new Error('timed out');
    timeoutErr.name = 'TimeoutError';
    fetchMock.mockRejectedValueOnce(timeoutErr);
    await expect(
      controller.resolveConflict(
        PROJECT_ID,
        'res-42',
        { action: 'WINNER_A' },
        'Bearer jwt',
        undefined,
        { headers: {} } as unknown as Request,
        makeResponse().res,
      ),
    ).rejects.toMatchObject({
      status: 504,
      response: { code: 'AI_ENGINE_TIMEOUT' },
    });

    // Archived / revoked project membership fails closed with 404 and never reaches fetch
    fetchMock.mockClear();
    resolveProjectActorContextMock.mockResolvedValue(
      makeScope({
        project: {
          id: PROJECT_ID,
          organizationId: ORG_ID,
          name: 'Alpha',
          code: 'ALP',
          status: 'ARCHIVED',
          visibility: 'PRIVATE',
        },
      }),
    );
    await expect(
      controller.resolveConflict(
        PROJECT_ID,
        'res-42',
        { action: 'WINNER_A' },
        'Bearer jwt',
        undefined,
        { headers: {} } as unknown as Request,
        makeResponse().res,
      ),
    ).rejects.toThrow(NotFoundException);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
