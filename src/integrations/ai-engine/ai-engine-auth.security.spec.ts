import {
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import {
  DEFAULT_PRINCIPAL_REVOCATION_PREFIX,
  PrincipalRevocationService,
} from '../../common/redis/principal-revocation.service';
import type { AuthSecurityStore } from '../../services/iam/application/authentication/auth-security.store';
import {
  AuthenticationApplicationService,
  type AuthenticatedIdentity,
} from '../../services/iam/application/authentication/authentication.application.service';
import type { AccessTokenService } from '../../services/iam/application/authentication/access-token.service';
import type { AuthenticationRepositoryPort } from '../../services/iam/application/authentication/authentication.repository';
import type { LoginEligibilityPolicy } from '../../services/iam/application/authentication/login-eligibility.policy';
import type { OrganizationContextResolver } from '../../services/iam/application/authentication/organization-context.resolver';
import type { PasswordResetOutboxStore } from '../../services/iam/application/authentication/password-reset.store';
import { PasswordResetService } from '../../services/iam/application/authentication/password-reset.service';
import type { AuthorizationEvidenceProvider } from '../../services/iam/application/authorization/authorization-evidence.provider';
import type { AuthorizationPolicy } from '../../services/iam/application/authorization/authorization.policy';
import type { PasswordCredentialService } from '../../services/iam/application/credentials/password-credential.service';
import { ProjectAccessService } from '../../services/iam/application/projects/project-access.service';
import type { ProjectAccessRepository } from '../../services/iam/application/projects/project-access.repository';
import type { IamActorContextService } from '../../services/iam/application/projects/iam-actor-context.service';
import type { ProjectService } from '../../services/iam/application/projects/project.service';
import { UserDirectoryService } from '../../services/iam/application/users/user-directory.service';
import type { UserDirectoryRepository } from '../../services/iam/application/users/user-directory.repository';
import { AiEngineAuthController } from './ai-engine-auth.controller';
import type { AiEngineClient } from './ai-engine.port';
import { SagPrincipalVerificationService } from './sag-principal-verification.service';

const ORG_ID = '651000000000000000000001';
const PROJ_ID = '65200000000000000000000a';
const USER_ID = '65900000000000000000000c';
const ADMIN_ID = '659000000000000000000001';
const MEM_ID = '657000000000000000000001';
const VALID_STATE = '11111111-2222-4333-8444-555555555555';

function makeResponse() {
  const headers = new Map<string, string>();
  const res = {
    setHeader: jest.fn((k: string, v: string) => {
      headers.set(k.toLowerCase(), v);
    }),
    redirect: jest.fn(),
  } as unknown as Response;
  return { res, headers };
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const hdr = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
  ).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${hdr}.${body}.sig-placeholder`;
}

function makeRedisOutageError(): Error {
  return Object.assign(new Error('Redis connect ECONNREFUSED 127.0.0.1:6380'), {
    code: 'ECONNREFUSED',
  });
}

function makeControllerHarness(opts?: {
  verificationResult?: { active: boolean; reason?: string; actorName?: string };
  verificationThrows?: Error;
  redisDownOnStore?: boolean;
  redisDownOnConsume?: boolean;
}) {
  const kv = new Map<string, string>();
  const securityStore: AuthSecurityStore = {
    consumeRateLimit: jest.fn().mockResolvedValue(true),
    clearRateLimit: jest.fn().mockResolvedValue(undefined),
    revokeToken: jest.fn().mockResolvedValue(undefined),
    isTokenRevoked: jest.fn().mockResolvedValue(false),
    storeOneTimeToken: jest.fn((key: string, val: string) => {
      if (opts?.redisDownOnStore) {
        return Promise.reject(makeRedisOutageError());
      }
      kv.set(key, val);
      return Promise.resolve();
    }),
    consumeOneTimeToken: jest.fn((key: string) => {
      if (opts?.redisDownOnConsume) {
        return Promise.reject(makeRedisOutageError());
      }
      const v = kv.get(key) ?? null;
      kv.delete(key);
      return Promise.resolve(v);
    }),
  };

  const actor: AuthenticatedIdentity = {
    id: USER_ID,
    email: 'member@datn.test',
    name: 'Active Member',
    organizationId: ORG_ID,
    roles: ['MEMBER'],
  };
  const auth = {
    getCurrentIdentity: jest.fn().mockResolvedValue(actor),
  } as unknown as AuthenticationApplicationService;

  const projects = {} as unknown as ProjectService;
  const config = {
    get: jest.fn((key: string) => {
      if (key === 'SAG_WEB_BASE_URL') return 'http://localhost:3002';
      if (key === 'CONTINUUM_WEB_BASE_URL') return 'http://localhost:3000';
      return undefined;
    }),
  } as unknown as ConfigService;

  const aiEngineRequest = jest.fn().mockResolvedValue({
    status: 200,
    body: {
      access_token: makeFakeJwt({
        sub: USER_ID,
        iss: 'continuum-sag-session',
        aud: 'sag-api',
      }),
    },
  });
  const aiEngine = {
    request: aiEngineRequest,
  } as unknown as AiEngineClient;

  const actorContext = {
    resolveProjectActorContext: jest.fn().mockResolvedValue({
      isProjectMember: true,
      isLeader: false,
      isManager: false,
      project: { id: PROJ_ID, organizationId: ORG_ID, status: 'ACTIVE' },
    }),
    listActiveMemberProjects: jest
      .fn()
      .mockResolvedValue([{ id: PROJ_ID, name: 'Alpha' }]),
  } as unknown as IamActorContextService;

  const verifyActiveProjectSession = jest.fn(() => {
    if (opts?.verificationThrows) {
      return Promise.reject(opts.verificationThrows);
    }
    return Promise.resolve(
      opts?.verificationResult ?? {
        active: true,
        actorName: 'Active Member',
      },
    );
  });
  const principalVerification = {
    verifyActiveProjectSession,
  } as unknown as SagPrincipalVerificationService;

  const controller = new AiEngineAuthController(
    auth,
    projects,
    config,
    aiEngine,
    actorContext,
    securityStore,
    principalVerification,
  );

  return {
    controller,
    kv,
    aiEngineRequest,
    verifyActiveProjectSession,
    securityStore,
  };
}

describe('Priority 0 TB4 Direct SAG Auth & Principal Revocation Security Regressions', () => {
  it('stores only session metadata (NEVER raw SAG JWTs) in Redis during sag-login, enforces no-store, and blocks cross-site GET CSRF', async () => {
    const { controller, kv, aiEngineRequest } = makeControllerHarness();
    const { res, headers } = makeResponse();
    const accessJwt = makeFakeJwt({
      sub: USER_ID,
      sid: 'sess-12345',
      userFence: 4,
    });
    const req = {
      headers: { authorization: `Bearer ${accessJwt}` },
    } as unknown as Request;

    const out = await controller.initiateSagLoginPost(
      { projectId: PROJ_ID, state: VALID_STATE },
      req,
      res,
    );

    expect(out.code).toBeTruthy();
    expect(headers.get('cache-control')).toBe('no-store');
    expect(headers.get('referrer-policy')).toBe('no-referrer');
    // Must NOT call SAG /continuum-login before sag-exchange re-verifies live membership!
    expect(aiEngineRequest).not.toHaveBeenCalled();

    const storedRaw = kv.get(`sag-sso:${out.code}`);
    expect(storedRaw).toBeDefined();
    const parsed = JSON.parse(storedRaw ?? '{}') as Record<string, unknown>;
    expect(parsed.accessToken).toBeUndefined();
    expect(parsed.userId).toBe(USER_ID);
    expect(parsed.projectId).toBe(PROJ_ID);
    expect(parsed.sessionId).toBe('sess-12345');
    expect(parsed.userFence).toBe(4);
    expect(typeof parsed.tokenDigest).toBe('string');

    // Cross-site GET login CSRF must be rejected with 403
    const { res: resGet } = makeResponse();
    await expect(
      controller.loginToSag(
        VALID_STATE,
        PROJ_ID,
        undefined,
        undefined,
        'cross-site',
        req,
        resGet,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('denies sag-exchange (401 SAG_SSO_SESSION_REVOKED, 0 SAG mint calls) when membership/user/session was revoked after sag-login', async () => {
    for (const reason of [
      'PROJECT_MEMBERSHIP_INACTIVE',
      'ORG_MEMBERSHIP_INACTIVE',
      'USER_INACTIVE',
      'USER_FENCE_MISMATCH',
      'SESSION_REVOKED',
      'TOKEN_REVOKED',
      'PROJECT_INACTIVE',
    ]) {
      const { controller, aiEngineRequest, verifyActiveProjectSession } =
        makeControllerHarness({
          verificationResult: { active: false, reason },
        });
      const { res: res1 } = makeResponse();
      const accessJwt = makeFakeJwt({ sub: USER_ID, sid: 's1', userFence: 1 });
      const login = await controller.initiateSagLoginPost(
        { projectId: PROJ_ID, state: VALID_STATE },
        {
          headers: { authorization: `Bearer ${accessJwt}` },
        } as unknown as Request,
        res1,
      );

      const { res: res2 } = makeResponse();
      await expect(
        controller.exchangeSagCode(
          { code: login.code, state: VALID_STATE },
          res2,
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(verifyActiveProjectSession).toHaveBeenCalledTimes(1);
      expect(aiEngineRequest).not.toHaveBeenCalled();
    }
  });

  it('enforces single-use one-time code consumption and strict state binding on sag-exchange', async () => {
    const { controller, aiEngineRequest } = makeControllerHarness();
    const { res: r1 } = makeResponse();
    const login = await controller.initiateSagLoginPost(
      { projectId: PROJ_ID, state: VALID_STATE },
      { headers: {} } as unknown as Request,
      r1,
    );

    // First valid exchange succeeds and mints fresh JWT
    const { res: r2, headers: h2 } = makeResponse();
    const ex1 = await controller.exchangeSagCode(
      { code: login.code, state: VALID_STATE },
      r2,
    );
    expect(ex1.accessToken.split('.')).toHaveLength(3);
    expect(h2.get('cache-control')).toBe('no-store');
    expect(aiEngineRequest).toHaveBeenCalledTimes(1);

    // Replay of the same code MUST fail with 401
    const { res: r3 } = makeResponse();
    await expect(
      controller.exchangeSagCode({ code: login.code, state: VALID_STATE }, r3),
    ).rejects.toThrow(UnauthorizedException);

    // State mismatch burns the code and fails with 401
    const { res: r4 } = makeResponse();
    const login2 = await controller.initiateSagLoginPost(
      { projectId: PROJ_ID, state: VALID_STATE },
      { headers: {} } as unknown as Request,
      r4,
    );
    const { res: r5 } = makeResponse();
    await expect(
      controller.exchangeSagCode(
        { code: login2.code, state: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
        r5,
      ),
    ).rejects.toThrow(UnauthorizedException);
    const { res: r6 } = makeResponse();
    await expect(
      controller.exchangeSagCode({ code: login2.code, state: VALID_STATE }, r6),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('fails closed with HTTP 503 REDIS_UNAVAILABLE (H-05) on sag-login & sag-exchange when Redis is unavailable (no silent Map fallback)', async () => {
    const hStore = makeControllerHarness({ redisDownOnStore: true });
    const { res: r1 } = makeResponse();
    await expect(
      hStore.controller.initiateSagLoginPost(
        { projectId: PROJ_ID, state: VALID_STATE },
        { headers: {} } as unknown as Request,
        r1,
      ),
    ).rejects.toThrow(ServiceUnavailableException);

    const hConsume = makeControllerHarness({ redisDownOnConsume: true });
    const { res: r2 } = makeResponse();
    const login = await hConsume.controller.initiateSagLoginPost(
      { projectId: PROJ_ID, state: VALID_STATE },
      { headers: {} } as unknown as Request,
      r2,
    );
    const { res: r3 } = makeResponse();
    await expect(
      hConsume.controller.exchangeSagCode(
        { code: login.code, state: VALID_STATE },
        r3,
      ),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(hConsume.aiEngineRequest).not.toHaveBeenCalled();
  });

  it('SagPrincipalVerificationService fails closed (503) on MongoDB or Redis unavailability and rejects revoked tokens', async () => {
    // Missing MongoDB connection -> 503 IAM_SCOPE_UNAVAILABLE
    const noDbSvc = new SagPrincipalVerificationService(undefined, undefined);
    await expect(
      noDbSvc.verifyActiveProjectSession({
        userId: USER_ID,
        organizationId: ORG_ID,
        projectId: PROJ_ID,
      }),
    ).rejects.toThrow(ServiceUnavailableException);

    // Redis outage during token blacklist check -> 503 REDIS_UNAVAILABLE
    const failingStore = {
      isTokenRevoked: jest.fn().mockRejectedValue(makeRedisOutageError()),
    } as unknown as AuthSecurityStore;
    const redisDownSvc = new SagPrincipalVerificationService(
      undefined,
      failingStore,
    );
    await expect(
      redisDownSvc.verifyActiveProjectSession({
        userId: USER_ID,
        organizationId: ORG_ID,
        projectId: PROJ_ID,
        tokenDigest: 'abc123',
      }),
    ).rejects.toThrow(ServiceUnavailableException);

    // Blacklisted token -> active: false (TOKEN_REVOKED)
    const revokedStore = {
      isTokenRevoked: jest.fn().mockResolvedValue(true),
    } as unknown as AuthSecurityStore;
    const revokedSvc = new SagPrincipalVerificationService(
      undefined,
      revokedStore,
    );
    const res = await revokedSvc.verifyActiveProjectSession({
      userId: USER_ID,
      organizationId: ORG_ID,
      projectId: PROJ_ID,
      tokenDigest: 'revoked-digest',
    });
    expect(res).toEqual({ active: false, reason: 'TOKEN_REVOKED' });
  });

  it('PrincipalRevocationService uses canonical lowercase Redis keys matching SAG byte-for-byte', () => {
    const config = {
      get: jest.fn().mockReturnValue(undefined),
    } as unknown as ConfigService;
    const svc = new PrincipalRevocationService(config);
    expect(svc.userEpochKey(USER_ID.toUpperCase())).toBe(
      `${DEFAULT_PRINCIPAL_REVOCATION_PREFIX}:user:${USER_ID}`,
    );
    expect(
      svc.orgUserEpochKey(ORG_ID.toUpperCase(), USER_ID.toUpperCase()),
    ).toBe(
      `${DEFAULT_PRINCIPAL_REVOCATION_PREFIX}:org:${ORG_ID}:user:${USER_ID}`,
    );
    expect(
      svc.projectUserEpochKey(PROJ_ID.toUpperCase(), USER_ID.toUpperCase()),
    ).toBe(
      `${DEFAULT_PRINCIPAL_REVOCATION_PREFIX}:project:${PROJ_ID}:user:${USER_ID}`,
    );
    expect(svc.projectAllEpochKey(PROJ_ID.toUpperCase())).toBe(
      `${DEFAULT_PRINCIPAL_REVOCATION_PREFIX}:project:${PROJ_ID}`,
    );
  });

  it('IAM revocation mutations synchronously bump project-user, project-all, and user revocation epochs', async () => {
    const bumpProjectUser = jest.fn().mockResolvedValue(1);
    const bumpProjectAll = jest.fn().mockResolvedValue(1);
    const bumpUser = jest.fn().mockResolvedValue(1);
    const revSvc = {
      bumpProjectUser,
      bumpProjectAll,
      bumpUser,
    } as unknown as PrincipalRevocationService;

    const projRepo = {
      removeMember: jest.fn().mockResolvedValue({ userId: USER_ID }),
      deleteProject: jest.fn().mockResolvedValue(undefined),
    } as unknown as ProjectAccessRepository;
    const projAccess = new ProjectAccessService(projRepo, undefined, revSvc);
    const adminActor: AuthenticatedIdentity = {
      id: ADMIN_ID,
      email: 'admin@datn.test',
      name: 'Org Admin',
      organizationId: ORG_ID,
      roles: ['ADMIN'],
    };

    await projAccess.removeMember(adminActor, PROJ_ID, MEM_ID);
    expect(bumpProjectUser).toHaveBeenCalledWith(PROJ_ID, USER_ID);

    await projAccess.deleteProject(adminActor, PROJ_ID);
    expect(bumpProjectAll).toHaveBeenCalledWith(PROJ_ID);

    const userRepo = {
      isAdmin: jest.fn().mockResolvedValue(true),
      find: jest
        .fn()
        .mockResolvedValue({ id: USER_ID, status: 'ACTIVE', name: 'Member' }),
      update: jest.fn().mockResolvedValue({
        id: USER_ID,
        status: 'SUSPENDED',
        name: 'Member',
      }),
    } as unknown as UserDirectoryRepository;
    const userDir = new UserDirectoryService(userRepo, revSvc);
    await userDir.update(adminActor, USER_ID, { status: 'SUSPENDED' });
    expect(bumpUser).toHaveBeenCalledWith(USER_ID);
  });

  it('closes V-TB4-01 & V-TB4-02: bumps user revocation epoch on password reset, refresh-cookie-only logout, and refresh replay theft', async () => {
    const bumpUser = jest.fn().mockResolvedValue(1);
    const revSvc = { bumpUser } as unknown as PrincipalRevocationService;

    // 1. V-TB4-01: PasswordResetService.completeReset bumps user epoch post-commit
    const resetRepo = {
      findAccountById: jest
        .fn()
        .mockResolvedValue({ userId: USER_ID, status: 'ACTIVE' }),
      resetPassword: jest.fn().mockResolvedValue(true),
    } as unknown as AuthenticationRepositoryPort;
    const resetSec = {
      consumeRateLimit: jest.fn().mockResolvedValue(true),
    } as unknown as AuthSecurityStore;
    const resetOutbox = {
      claimPasswordResetToken: jest.fn().mockResolvedValue({
        userId: USER_ID,
        userScopeHash: 'scope-hash',
        tokenHash: 'hash',
        claimId: 'claim',
      }),
      consumeClaimedPasswordResetToken: jest.fn().mockResolvedValue(true),
      releasePasswordResetToken: jest.fn().mockResolvedValue(undefined),
    } as unknown as PasswordResetOutboxStore;
    const resetCreds = {
      hashPassword: jest.fn().mockResolvedValue('$2b$12$fakehash'),
    } as unknown as PasswordCredentialService;
    const resetSvc = new PasswordResetService(
      resetRepo,
      resetSec,
      resetOutbox,
      resetCreds,
      { get: jest.fn() } as unknown as ConfigService,
      revSvc,
    );
    const validResetToken = 'A'.repeat(43);
    await resetSvc.completeReset({
      token: validResetToken,
      password: 'NewStrongPassword!2026',
      sourceIp: '127.0.0.1',
    });
    expect(bumpUser).toHaveBeenCalledWith(USER_ID);

    // 2. V-TB4-02: refresh-cookie-only logout & refresh-token replay theft both bump user epoch
    bumpUser.mockClear();
    const validRefresh = Buffer.alloc(32, 7).toString('base64url');
    const authRepo = {
      findRefreshSessionForRotation: jest.fn().mockResolvedValue({
        outcome: 'REVOKED',
        userId: USER_ID,
        sessionId: 'sess-replay',
        expiresAt: new Date(Date.now() + 60_000),
      }),
      revokeRefreshSessionByHash: jest.fn().mockResolvedValue(true),
      rotateRefreshSession: jest
        .fn()
        .mockResolvedValue({ outcome: 'REPLAYED' }),
    } as unknown as AuthenticationRepositoryPort;
    const authSvc = new AuthenticationApplicationService(
      authRepo,
      {} as unknown as LoginEligibilityPolicy,
      {} as unknown as OrganizationContextResolver,
      {} as unknown as PasswordCredentialService,
      {} as unknown as AccessTokenService,
      {
        revokeToken: jest.fn(),
        isTokenRevoked: jest.fn(),
      } as unknown as AuthSecurityStore,
      {} as unknown as AuthorizationEvidenceProvider,
      {} as unknown as AuthorizationPolicy,
      undefined,
      revSvc,
    );

    // Refresh-cookie-only logout (no access token!) MUST bump user epoch
    await authSvc.logout(undefined, `continuum_refresh=${validRefresh}`);
    expect(bumpUser).toHaveBeenCalledTimes(1);
    expect(bumpUser).toHaveBeenCalledWith(USER_ID);

    // Refresh-token replay theft MUST bump user epoch and throw 401
    bumpUser.mockClear();
    await expect(
      authSvc.refresh(
        validRefresh,
        'csrf-tok-1234567890',
        'csrf-tok-1234567890',
      ),
    ).rejects.toThrow(UnauthorizedException);
    expect(bumpUser).toHaveBeenCalledTimes(1);
    expect(bumpUser).toHaveBeenCalledWith(USER_ID);
  });
});
