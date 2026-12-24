import {
  ConflictException,
  Inject,
  Injectable,
  HttpException,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  clearRequestMemo,
  memoizeInRequest,
} from '../../../../common/http/request-context';
import { readCookieValue } from '../../../../common/http/cookies';
import { PrincipalRevocationService } from '../../../../common/redis/principal-revocation.service';
import { validCsrfPair as compareCsrfPair } from '../../../../common/security/csrf';
import { AccessTokenError, AccessTokenService } from './access-token.service';
import type { AccessTokenClaims } from './access-token.types';
import {
  AUTH_SECURITY_STORE,
  type AuthSecurityStore,
} from './auth-security.store';
import {
  AUTHENTICATION_REPOSITORY,
  type AuthenticationAccount,
  type AuthenticationRepositoryPort,
  type LoginOrganizationOption,
  type NewRefreshSession,
  type RefreshSessionContext,
} from './authentication.repository';
import { LOGIN_ELIGIBILITY_POLICY } from './login-eligibility.policy';
import type { LoginEligibilityPolicy } from './login-eligibility.policy';
import { ORGANIZATION_CONTEXT_RESOLVER } from './organization-context.resolver';
import type {
  OrganizationContextResolution,
  OrganizationContextResolver,
} from './organization-context.resolver';
import { PasswordCredentialService } from '../credentials/password-credential.service';
import { PasswordHashFormatError } from '../credentials/password-credential.service';
import {
  classifyGoogleOAuthError,
  createGoogleOAuthRequestId,
  logGoogleOAuthStage,
} from './google-oauth.observability';
import {
  AUTHORIZATION_EVIDENCE_PROVIDER,
  type AuthorizationEvidenceProvider,
} from '../authorization/authorization-evidence.provider';
import {
  AuthorizationPolicy,
  PLATFORM_PERMISSIONS,
} from '../authorization/authorization.policy';
import type { PlatformPermission } from '../authorization/authorization.policy';
import {
  MCP_API_KEY_REPOSITORY,
  type McpApiKeyRepositoryPort,
} from '../mcp-api-keys/mcp-api-key.repository';
import type { McpKeyScopeMode } from '../mcp-api-keys/mcp-api-key.types';

export interface LoginInput {
  email: string;
  password: string;
  organizationId?: string;
  sourceIp?: string;
}

export interface GoogleIdentityInput {
  subject: string;
  email: string;
  emailVerified: boolean;
  name?: string;
}

export interface AuthenticatedMcpGrant {
  keyId: string;
  scope: McpKeyScopeMode;
  allowedProjectIds: string[] | null;
}

export interface AuthenticatedIdentity {
  id: string;
  email: string;
  name: string;
  organizationId: string;
  roles: string[];
  mcpGrant?: AuthenticatedMcpGrant;
}

export interface AuthenticatedAccountIdentity {
  id: string;
  email: string;
  name: string;
  context: 'ACCOUNT';
}

export interface AuthenticatedPlatformSubject {
  id: string;
  email: string;
  name: string;
}

export interface AuthenticatedPlatformSession extends AuthenticatedPlatformSubject {
  context: 'PLATFORM';
  permissions: PlatformPermission[];
}

export interface LoginResult {
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  user: AuthenticatedIdentity | AuthenticatedAccountIdentity;
}

export interface PlatformLoginResult {
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  user: AuthenticatedPlatformSubject;
}

export interface RefreshResult {
  accessToken: string;
  refreshToken: string;
}

export class RefreshCsrfError extends Error {
  constructor() {
    super('Refresh CSRF comparison failed');
    this.name = RefreshCsrfError.name;
  }
}

export class RefreshConcurrentConflictError extends UnauthorizedException {
  constructor() {
    super({
      code: 'AUTH_REFRESH_CONCURRENT',
      message:
        'Refresh token was just rotated by a concurrent request. Retry with the updated session.',
    });
    this.name = RefreshConcurrentConflictError.name;
  }
}

const REFRESH_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const DUMMY_BCRYPT_HASH =
  '$2b$12$C6UzMDM.H6dfI/f/IKcEeO7H4Q4oO3J4M8L7X2v1Z0yK6pQ9W5e2a';

export function validCsrfPair(
  cookieValue: string | undefined,
  headerValue: string | undefined,
): boolean {
  return compareCsrfPair(cookieValue, headerValue);
}

function validRefreshCredential(value: string | undefined): value is string {
  if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === 32 && bytes.toString('base64url') === value;
}

function unauthorized(): UnauthorizedException {
  return new UnauthorizedException({
    code: 'AUTHENTICATION_FAILED',
    message: 'Authentication failed.',
  });
}

export function readCookie(
  cookieHeader: string | undefined,
  name: string,
): string | undefined {
  return readCookieValue(cookieHeader, name);
}

export function extractAccessToken(
  authorization: string | undefined,
  cookieHeader: string | undefined,
): string | undefined {
  if (authorization !== undefined) {
    if (authorization.length > 8200) return undefined;
    const match = /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(authorization);
    return match?.[1];
  }

  const token = readCookie(cookieHeader, 'continuum_access');
  return token && token.length <= 8192 ? token : undefined;
}

function extractRefreshTokens(cookieHeader: string | undefined): string[] {
  const tokens = [
    readCookie(cookieHeader, '__Secure-refresh'),
    readCookie(cookieHeader, 'continuum_refresh'),
  ];
  return [...new Set(tokens.filter(validRefreshCredential))];
}

@Injectable()
export class AuthenticationApplicationService {
  private readonly logger = new Logger(AuthenticationApplicationService.name);

  constructor(
    @Inject(AUTHENTICATION_REPOSITORY)
    private readonly repository: AuthenticationRepositoryPort,
    @Inject(LOGIN_ELIGIBILITY_POLICY)
    private readonly eligibilityPolicy: LoginEligibilityPolicy,
    @Inject(ORGANIZATION_CONTEXT_RESOLVER)
    private readonly organizationResolver: OrganizationContextResolver,
    private readonly credentials: PasswordCredentialService,
    private readonly accessTokens: AccessTokenService,
    @Inject(AUTH_SECURITY_STORE)
    private readonly securityStore: AuthSecurityStore,
    @Inject(AUTHORIZATION_EVIDENCE_PROVIDER)
    private readonly authorizationEvidence: AuthorizationEvidenceProvider,
    private readonly authorizationPolicy: AuthorizationPolicy,
    @Optional()
    @Inject(MCP_API_KEY_REPOSITORY)
    private readonly mcpApiKeys?: McpApiKeyRepositoryPort,
    @Optional()
    private readonly principalRevocation?: PrincipalRevocationService,
  ) {}

  async login(input: LoginInput): Promise<LoginResult> {
    const { account, needsRehash } = await this.authenticateCredentials(input);
    if (!input.organizationId) {
      await this.rehashPasswordIfNeeded(account, input.password, needsRehash);
      return this.issueAccountSession(account);
    }

    const organization = await this.organizationResolver.resolveForUser(
      account.userId,
      input.organizationId,
    );
    if (organization.outcome === 'ORGANIZATION_SELECTION_REQUIRED') {
      throw new ConflictException({
        code: 'ORGANIZATION_SELECTION_REQUIRED',
        message: 'Select an organization to continue.',
        details: { organizations: organization.organizations },
      });
    }
    if (organization.outcome === 'NO_ELIGIBLE_ORGANIZATION') {
      throw unauthorized();
    }
    if (organization.outcome !== 'RESOLVED') throw unauthorized();

    await this.rehashPasswordIfNeeded(account, input.password, needsRehash);
    const identity: AuthenticatedIdentity = {
      id: account.userId,
      email: account.email,
      name: account.name,
      organizationId: organization.context.orgId,
      roles: organization.context.roles,
    };
    const credentials = await this.issueSession(
      account.userId,
      'ORGANIZATION',
      {
        sub: identity.id,
        email: identity.email,
        orgId: identity.organizationId,
        roles: identity.roles,
      },
    );
    return { ...credentials, user: identity };
  }

  async loginWithGoogle(
    identity: GoogleIdentityInput,
    requestedOrganizationId?: string,
    requestId?: string,
  ): Promise<LoginResult> {
    const correlationId = createGoogleOAuthRequestId(requestId);
    logGoogleOAuthStage({
      requestId: correlationId,
      stage: 'verified_identity_validation',
      status: 'started',
    });
    if (
      identity.emailVerified !== true ||
      !identity.subject.trim() ||
      !identity.email.trim()
    ) {
      logGoogleOAuthStage({
        requestId: correlationId,
        stage: 'verified_identity_validation',
        status: 'failed',
        errorCode: 'GOOGLE_IDENTITY_INVALID',
      });
      throw unauthorized();
    }
    logGoogleOAuthStage({
      requestId: correlationId,
      stage: 'verified_identity_validation',
      status: 'succeeded',
    });

    logGoogleOAuthStage({
      requestId: correlationId,
      stage: 'account_resolution',
      status: 'started',
    });
    let account: AuthenticationAccount;
    try {
      account = await this.resolveGoogleAccount(identity, correlationId);
      logGoogleOAuthStage({
        requestId: correlationId,
        stage: 'account_resolution',
        status: 'succeeded',
      });
    } catch (error) {
      logGoogleOAuthStage({
        requestId: correlationId,
        stage: 'account_resolution',
        status: 'failed',
        errorCode: classifyGoogleOAuthError(
          error,
          'GOOGLE_ACCOUNT_RESOLUTION_FAILED',
        ),
      });
      throw error;
    }

    const eligibility = this.eligibilityPolicy.evaluate({
      userStatus: account.status,
    });
    if (eligibility.outcome !== 'ELIGIBLE' || account.twoFactorEnabled) {
      logGoogleOAuthStage({
        requestId: correlationId,
        stage: 'account_eligibility',
        status: 'failed',
        errorCode: 'GOOGLE_ACCOUNT_NOT_ELIGIBLE',
      });
      throw unauthorized();
    }
    logGoogleOAuthStage({
      requestId: correlationId,
      stage: 'account_eligibility',
      status: 'succeeded',
    });

    if (!requestedOrganizationId) {
      logGoogleOAuthStage({
        requestId: correlationId,
        stage: 'organization_resolution',
        status: 'skipped',
      });
      return this.issueAccountSession(account, correlationId);
    }

    logGoogleOAuthStage({
      requestId: correlationId,
      stage: 'organization_resolution',
      status: 'started',
    });
    let organization: Awaited<
      ReturnType<OrganizationContextResolver['resolveForUser']>
    >;
    try {
      organization = await this.organizationResolver.resolveForUser(
        account.userId,
        requestedOrganizationId,
      );
    } catch (error) {
      logGoogleOAuthStage({
        requestId: correlationId,
        stage: 'organization_resolution',
        status: 'failed',
        errorCode: classifyGoogleOAuthError(
          error,
          'ORGANIZATION_RESOLUTION_FAILED',
        ),
      });
      throw error;
    }

    if (organization.outcome === 'ORGANIZATION_SELECTION_REQUIRED') {
      logGoogleOAuthStage({
        requestId: correlationId,
        stage: 'organization_resolution',
        status: 'failed',
        errorCode: 'ORGANIZATION_SELECTION_REQUIRED',
      });
      throw new ConflictException({
        code: 'ORGANIZATION_SELECTION_REQUIRED',
        message: 'Select an organization to continue.',
        details: { organizations: organization.organizations },
      });
    }
    if (organization.outcome === 'NO_ELIGIBLE_ORGANIZATION') {
      throw unauthorized();
    }
    if (organization.outcome !== 'RESOLVED') {
      logGoogleOAuthStage({
        requestId: correlationId,
        stage: 'organization_resolution',
        status: 'failed',
        errorCode: 'ORGANIZATION_RESOLUTION_FAILED',
      });
      throw unauthorized();
    }
    logGoogleOAuthStage({
      requestId: correlationId,
      stage: 'organization_resolution',
      status: 'succeeded',
    });

    const user: AuthenticatedIdentity = {
      id: account.userId,
      email: account.email,
      name: account.name,
      organizationId: organization.context.orgId,
      roles: organization.context.roles,
    };
    const credentials = await this.issueSession(
      account.userId,
      'ORGANIZATION',
      {
        sub: user.id,
        email: user.email,
        orgId: user.organizationId,
        roles: user.roles,
      },
      correlationId,
    );
    return { ...credentials, user };
  }

  async loginPlatform(input: LoginInput): Promise<PlatformLoginResult> {
    const { account, needsRehash } = await this.authenticateCredentials(input);
    if (
      !(await this.hasActivePlatformAssignment(account.userId, account.status))
    )
      throw unauthorized();

    await this.rehashPasswordIfNeeded(account, input.password, needsRehash);
    const identity: AuthenticatedPlatformSubject = {
      id: account.userId,
      email: account.email,
      name: account.name,
    };
    const credentials = await this.issueSession(account.userId, 'PLATFORM', {
      sub: identity.id,
      email: identity.email,
      context: 'PLATFORM',
    });
    return { ...credentials, user: identity };
  }

  private async authenticateCredentials(
    input: LoginInput,
  ): Promise<{ account: AuthenticationAccount; needsRehash: boolean }> {
    const emailKey = createHash('sha256')
      .update(input.email.trim().toLowerCase())
      .digest('hex');
    const sourceKey = createHash('sha256')
      .update(input.sourceIp ?? 'unknown')
      .digest('hex');
    if (
      !(await this.securityStore.consumeRateLimit(
        `auth:login:source:${sourceKey}`,
        300,
        900,
      ))
    ) {
      throw new HttpException(
        { code: 'LOGIN_RATE_LIMITED', message: 'Too many login attempts.' },
        429,
      );
    }
    // Check per-account lockout BEFORE fetching user credentials or verifying
    // password so locked-out accounts reject even valid password guesses and
    // cannot be abused for CPU amplification or credential oracles (SEC-AUTH-003).
    if (
      this.securityStore.isRateLimited &&
      (await this.securityStore.isRateLimited(
        `auth:login:account:${emailKey}`,
        5,
      ))
    ) {
      throw new HttpException(
        { code: 'LOGIN_RATE_LIMITED', message: 'Too many login attempts.' },
        429,
      );
    }
    const account = await this.repository.findAccountByEmail(input.email);
    if (!account) {
      await this.credentials
        .verifyPassword(DUMMY_BCRYPT_HASH, input.password)
        .catch(() => undefined);
      return this.rejectInvalidPassword(emailKey);
    }

    let verification: { verified: boolean; needsRehash: boolean };
    try {
      verification = await this.credentials.verifyPassword(
        account.passwordHash,
        input.password,
      );
    } catch (error) {
      if (error instanceof PasswordHashFormatError)
        return this.rejectInvalidPassword(emailKey);
      throw error;
    }
    if (!verification.verified) return this.rejectInvalidPassword(emailKey);
    await this.securityStore.clearRateLimit(`auth:login:account:${emailKey}`);

    const eligibility = this.eligibilityPolicy.evaluate({
      userStatus: account.status,
    });
    if (eligibility.outcome !== 'ELIGIBLE' || account.twoFactorEnabled) {
      // MFA is intentionally not implemented in this slice. Do not let a
      // password-only flow bypass an account's existing MFA flag.
      throw unauthorized();
    }

    return { account, needsRehash: verification.needsRehash };
  }

  private async resolveGoogleAccount(
    identity: GoogleIdentityInput,
    requestId: string,
  ): Promise<AuthenticationAccount> {
    const googleSubject = identity.subject.trim();
    const email = identity.email.trim().toLowerCase();
    const linkedAccount =
      await this.repository.findAccountByGoogleSubject(googleSubject);
    if (linkedAccount) return linkedAccount;

    const emailAccount = await this.repository.findAccountByEmail(email);
    if (emailAccount) {
      const eligibility = this.eligibilityPolicy.evaluate({
        userStatus: emailAccount.status,
      });
      if (eligibility.outcome !== 'ELIGIBLE' || emailAccount.twoFactorEnabled)
        return emailAccount;
      return this.linkGoogleIdentity(emailAccount, googleSubject, requestId);
    }

    logGoogleOAuthStage({
      requestId,
      stage: 'user_persistence',
      status: 'started',
    });
    try {
      const account = await this.repository.createGoogleAccount({
        email,
        name: identity.name?.trim().slice(0, 120) || email.split('@')[0],
        googleSubject,
      });
      logGoogleOAuthStage({
        requestId,
        stage: 'user_persistence',
        status: 'succeeded',
      });
      return account;
    } catch (error) {
      logGoogleOAuthStage({
        requestId,
        stage: 'user_persistence',
        status: 'failed',
        errorCode: classifyGoogleOAuthError(
          error,
          'GOOGLE_USER_PERSISTENCE_FAILED',
        ),
      });

      // Concurrent first sign-ins may race on the unique email or subject index.
      const accountBySubject =
        await this.repository.findAccountByGoogleSubject(googleSubject);
      if (accountBySubject) return accountBySubject;
      const accountByEmail = await this.repository.findAccountByEmail(email);
      if (accountByEmail) {
        const eligibility = this.eligibilityPolicy.evaluate({
          userStatus: accountByEmail.status,
        });
        if (
          eligibility.outcome !== 'ELIGIBLE' ||
          accountByEmail.twoFactorEnabled
        )
          return accountByEmail;
        return this.linkGoogleIdentity(
          accountByEmail,
          googleSubject,
          requestId,
        );
      }
      throw error;
    }
  }

  private async linkGoogleIdentity(
    account: AuthenticationAccount,
    googleSubject: string,
    requestId: string,
  ): Promise<AuthenticationAccount> {
    logGoogleOAuthStage({
      requestId,
      stage: 'account_linking',
      status: 'started',
    });
    try {
      if (account.googleSubject && account.googleSubject !== googleSubject)
        throw unauthorized();
      if (account.googleSubject === googleSubject) {
        logGoogleOAuthStage({
          requestId,
          stage: 'account_linking',
          status: 'succeeded',
        });
        return account;
      }

      const linked = await this.repository.linkGoogleSubjectIfMissing(
        account.userId,
        googleSubject,
      );
      if (linked) {
        logGoogleOAuthStage({
          requestId,
          stage: 'account_linking',
          status: 'succeeded',
        });
        return { ...account, googleSubject };
      }

      const racedAccount =
        await this.repository.findAccountByGoogleSubject(googleSubject);
      if (racedAccount) {
        logGoogleOAuthStage({
          requestId,
          stage: 'account_linking',
          status: 'succeeded',
        });
        return racedAccount;
      }
      throw unauthorized();
    } catch (error) {
      logGoogleOAuthStage({
        requestId,
        stage: 'account_linking',
        status: 'failed',
        errorCode: classifyGoogleOAuthError(
          error,
          'GOOGLE_ACCOUNT_LINK_FAILED',
        ),
      });
      throw error;
    }
  }

  private async rehashPasswordIfNeeded(
    account: AuthenticationAccount,
    password: string,
    needsRehash: boolean,
  ): Promise<void> {
    if (!needsRehash) return;
    const replacementHash = await this.credentials.hashPassword(password);
    await this.repository.replacePasswordHashIfCurrent(
      account.userId,
      account.passwordHash,
      replacementHash,
    );
  }

  private async issueSession(
    userId: string,
    context: RefreshSessionContext,
    claims:
      | { sub: string; email: string; orgId: string; roles: string[] }
      | { sub: string; email: string; context: 'PLATFORM' | 'ACCOUNT' },
    googleOAuthRequestId?: string,
  ): Promise<{ accessToken: string; refreshToken: string; csrfToken: string }> {
    const refreshToken = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(32).toString('base64url');
    const sessionId = randomUUID();
    const profile = await this.repository.findProfileById(userId);
    if (!profile || profile.status !== 'ACTIVE') throw unauthorized();
    const userFence = profile.mutationFence ?? 0;
    const tokenClaims = { ...claims, sid: sessionId, userFence };
    const sessionTokenHash = createHash('sha256')
      .update(refreshToken)
      .digest('hex');
    const expiresAt = new Date(Date.now() + REFRESH_LIFETIME_MS);
    let session: NewRefreshSession;
    if (context === 'ORGANIZATION') {
      if (!('orgId' in claims))
        throw new Error('Organization login has no Organization claims');
      session = {
        userId,
        context,
        organizationId: claims.orgId,
        sessionId,
        userFence,
        tokenHash: sessionTokenHash,
        expiresAt,
      };
    } else {
      if (!('context' in claims) || claims.context !== context)
        throw new Error('Session token context mismatch');
      session = {
        userId,
        context,
        sessionId,
        userFence,
        tokenHash: sessionTokenHash,
        expiresAt,
      };
    }

    if (googleOAuthRequestId) {
      logGoogleOAuthStage({
        requestId: googleOAuthRequestId,
        stage: 'session_persistence',
        status: 'started',
      });
    }
    try {
      await this.repository.createRefreshSession(session);
      if (googleOAuthRequestId) {
        logGoogleOAuthStage({
          requestId: googleOAuthRequestId,
          stage: 'session_persistence',
          status: 'succeeded',
        });
      }
    } catch (error) {
      if (googleOAuthRequestId) {
        logGoogleOAuthStage({
          requestId: googleOAuthRequestId,
          stage: 'session_persistence',
          status: 'failed',
          errorCode: classifyGoogleOAuthError(
            error,
            'GOOGLE_SESSION_PERSISTENCE_FAILED',
          ),
        });
      }
      throw error;
    }

    let accessToken: string;
    try {
      accessToken = this.accessTokens.signAccessToken(tokenClaims);
    } catch (error) {
      if (googleOAuthRequestId) {
        logGoogleOAuthStage({
          requestId: googleOAuthRequestId,
          stage: 'access_token_signing',
          status: 'failed',
          errorCode: classifyGoogleOAuthError(
            error,
            'GOOGLE_ACCESS_TOKEN_SIGNING_FAILED',
          ),
        });
      }
      throw error;
    }
    if (googleOAuthRequestId) {
      logGoogleOAuthStage({
        requestId: googleOAuthRequestId,
        stage: 'access_token_signing',
        status: 'succeeded',
      });
    }
    return { accessToken, refreshToken, csrfToken };
  }

  private async hasActivePlatformAssignment(
    userId: string,
    status: string,
  ): Promise<boolean> {
    const now = new Date();
    if (this.authorizationEvidence.loadAllPlatformPermissions) {
      const evidence =
        await this.authorizationEvidence.loadAllPlatformPermissions(userId);
      if (!evidence) return false;
      const byPermission = new Map<
        string,
        (typeof evidence.assignments)[number][]
      >();
      for (const assignment of evidence.assignments) {
        const list = byPermission.get(assignment.permission);
        if (list) list.push(assignment);
        else byPermission.set(assignment.permission, [assignment]);
      }
      for (const permission of PLATFORM_PERMISSIONS) {
        const assignments = byPermission.get(permission);
        if (
          assignments &&
          this.authorizationPolicy.evaluatePlatformPermission({
            permission,
            subject: { userId, status },
            assignments,
            now,
          }).allowed
        ) {
          return true;
        }
      }
      return false;
    }
    for (const permission of PLATFORM_PERMISSIONS) {
      const evidence = await this.authorizationEvidence.loadPlatformPermission(
        userId,
        permission,
      );
      if (
        evidence &&
        this.authorizationPolicy.evaluatePlatformPermission({
          permission,
          subject: { userId, status },
          assignments: evidence.assignments,
          now,
        }).allowed
      )
        return true;
    }
    return false;
  }

  private async rejectInvalidPassword(emailKey: string): Promise<never> {
    const allowed = await this.securityStore.consumeRateLimit(
      `auth:login:account:${emailKey}`,
      5,
      900,
    );
    if (!allowed) {
      throw new HttpException(
        { code: 'LOGIN_RATE_LIMITED', message: 'Too many login attempts.' },
        429,
      );
    }
    throw unauthorized();
  }

  async getCurrentIdentity(
    authorization: string | undefined,
    cookieHeader: string | undefined,
  ): Promise<AuthenticatedIdentity> {
    if (
      typeof authorization === 'string' &&
      /^Bearer\s+ctm_mcp_/i.test(authorization.trim())
    ) {
      return this.authenticateMcpApiKey(authorization);
    }
    const identity = await this.getCurrentSessionIdentity(
      authorization,
      cookieHeader,
    );
    if (!('organizationId' in identity)) throw unauthorized();
    return identity;
  }

  private async authenticateMcpApiKey(
    authorization: string,
  ): Promise<AuthenticatedIdentity> {
    const trimmedAuth = authorization.trim();
    return memoizeInRequest('auth:mcp-key', trimmedAuth, async () => {
      if (!this.mcpApiKeys) {
        throw unauthorized();
      }
      const match = /^Bearer\s+(ctm_mcp_[A-Za-z0-9_-]{43})$/i.exec(trimmedAuth);
      const rawKey = match?.[1];
      if (!rawKey || !rawKey.startsWith('ctm_mcp_')) {
        throw unauthorized();
      }
      const secretPart = rawKey.slice('ctm_mcp_'.length);
      const decodedBytes = Buffer.from(secretPart, 'base64url');
      if (
        decodedBytes.length !== 32 ||
        decodedBytes.toString('base64url') !== secretPart
      ) {
        throw unauthorized();
      }

      const keyHash = createHash('sha256').update(rawKey).digest('hex');
      const record = await this.mcpApiKeys.findByKeyHash(keyHash);
      if (!record || record.revokedAt !== null) {
        throw unauthorized();
      }
      const now = new Date();
      if (record.expiresAt && record.expiresAt.getTime() <= now.getTime()) {
        throw unauthorized();
      }

      const [account, profile, activeMembershipIds] = await Promise.all([
        this.repository.findAccountById(record.userId),
        this.repository.findProfileById(record.userId),
        this.repository.findActiveOrganizationMembershipIds(record.userId),
      ]);

      if (
        !account ||
        account.status !== 'ACTIVE' ||
        !profile ||
        profile.status !== 'ACTIVE'
      ) {
        throw unauthorized();
      }
      if (!activeMembershipIds.includes(record.organizationId)) {
        throw unauthorized();
      }

      const organization = await this.organizationResolver.resolveForUser(
        record.userId,
        record.organizationId,
      );
      if (
        organization.outcome !== 'RESOLVED' ||
        organization.context.orgId !== record.organizationId
      ) {
        throw unauthorized();
      }

      await this.mcpApiKeys.touchLastUsedAt(record.id, now).catch((error) => {
        this.logger.warn(
          `Failed to touch lastUsedAt for MCP API key ${record.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });

      return {
        id: record.userId,
        email: account.email,
        name: profile.name,
        organizationId: record.organizationId,
        roles: organization.context.roles,
        mcpGrant: {
          keyId: record.id,
          scope: record.scope,
          allowedProjectIds: record.allowedProjectIds
            ? [...record.allowedProjectIds]
            : null,
        },
      };
    });
  }

  /**
   * Authenticates the recipient for the narrowly scoped account-events inbox.
   * Organization membership is intentionally not required here: a removed
   * member must still be able to read the removal event addressed to them.
   * The caller must restrict the returned identity to lifecycle event types.
   */
  async getCurrentAccountEventsIdentity(
    authorization: string | undefined,
    cookieHeader: string | undefined,
  ): Promise<{ id: string }> {
    const { claims } = await this.getVerifiedActiveSubject(
      authorization,
      cookieHeader,
    );
    if (claims.context === 'PLATFORM') throw unauthorized();
    return { id: claims.sub };
  }

  async getCurrentSessionIdentity(
    authorization: string | undefined,
    cookieHeader: string | undefined,
  ): Promise<AuthenticatedIdentity | AuthenticatedAccountIdentity> {
    const requestMemoKey = `${authorization ?? ''}\0${cookieHeader ?? ''}`;
    return memoizeInRequest('auth:session', requestMemoKey, async () => {
      // The signature-verified token already names the user and Organization, so
      // the current membership and roles are read while the subject checks run.
      // Nothing is cached: every request still re-reads its evidence, and the
      // result is used only after the subject has been accepted (SEC-AUTH-007).
      const evidence: {
        organization?: Promise<OrganizationContextResolution | null>;
      } = {};
      const { claims, profile } = await this.getVerifiedActiveSubject(
        authorization,
        cookieHeader,
        (verified) => {
          if (verified.context === 'PLATFORM' || verified.context === 'ACCOUNT')
            return;
          evidence.organization = this.loadCurrentOrganizationEvidence(
            verified.sub,
            verified.orgId,
          );
          // A rejected subject wins; do not leave this failure unhandled.
          evidence.organization.catch(() => undefined);
        },
      );
      if (claims.context === 'PLATFORM') throw unauthorized();
      if (claims.context === 'ACCOUNT') {
        return {
          id: claims.sub,
          email: claims.email,
          name: profile.name,
          context: 'ACCOUNT' as const,
        };
      }

      const organization = await evidence.organization;
      if (!organization) throw unauthorized();

      // Token roles describe issuance time. Consumers of /auth/me (including
      // Task and Capture authorization) need the current Organization roles so
      // revocation takes effect while the access token is still valid.
      if (
        organization.outcome !== 'RESOLVED' ||
        organization.context.orgId !== claims.orgId
      )
        throw unauthorized();

      return {
        id: claims.sub,
        email: claims.email,
        name: profile.name,
        organizationId: claims.orgId,
        roles: organization.context.roles,
      };
    });
  }

  async selectOrganization(
    authorization: string | undefined,
    cookieHeader: string | undefined,
    organizationId: string,
  ): Promise<LoginResult> {
    const identity = await this.getCurrentSessionIdentity(
      authorization,
      cookieHeader,
    );
    const organization = await this.organizationResolver.resolveForUser(
      identity.id,
      organizationId,
    );
    if (organization.outcome !== 'RESOLVED') throw unauthorized();
    const user: AuthenticatedIdentity = {
      id: identity.id,
      email: identity.email,
      name: identity.name,
      organizationId: organization.context.orgId,
      roles: organization.context.roles,
    };
    const issued = await this.issueSession(user.id, 'ORGANIZATION', {
      sub: user.id,
      email: user.email,
      orgId: user.organizationId,
      roles: user.roles,
    });
    // Revoke prior session family & access token after issuing the new
    // organization session so old org sessions cannot linger for 7 days
    // (SEC-BE-004 / E2E-INT-007).
    const priorToken = extractAccessToken(authorization, cookieHeader);
    if (priorToken) {
      try {
        const priorClaims = this.accessTokens.verifyAccessToken(priorToken);
        const remainingSeconds =
          priorClaims.exp - Math.floor(Date.now() / 1000);
        const tasks: Promise<unknown>[] = [];
        if (remainingSeconds > 0) {
          tasks.push(
            this.securityStore.revokeToken(
              createHash('sha256').update(priorToken).digest('hex'),
              remainingSeconds,
            ),
          );
        }
        if (
          priorClaims.sid &&
          this.repository.revokeRefreshSessionBySessionId
        ) {
          tasks.push(
            this.repository.revokeRefreshSessionBySessionId(
              priorClaims.sub,
              priorClaims.sid,
            ),
          );
        }
        if (
          priorClaims.orgId &&
          priorClaims.orgId.toLowerCase() !==
            user.organizationId.toLowerCase() &&
          this.principalRevocation
        ) {
          tasks.push(
            this.principalRevocation.bumpOrgUser(
              priorClaims.orgId,
              priorClaims.sub,
            ),
          );
        }
        if (tasks.length > 0) {
          await Promise.all(tasks);
        }
      } catch {
        // Prior token already validated above; ignore cleanup errors.
      }
    }
    clearRequestMemo('auth');
    return {
      ...issued,
      user,
    };
  }

  async listOrganizationOptions(
    authorization: string | undefined,
    cookieHeader: string | undefined,
  ): Promise<LoginOrganizationOption[]> {
    const identity = await this.getCurrentSessionIdentity(
      authorization,
      cookieHeader,
    );
    const ids = await this.repository.findActiveOrganizationMembershipIds(
      identity.id,
    );
    return this.repository.findOrganizationOptions(ids);
  }

  private async issueAccountSession(
    account: AuthenticationAccount,
    googleOAuthRequestId?: string,
  ): Promise<LoginResult> {
    const user: AuthenticatedAccountIdentity = {
      id: account.userId,
      email: account.email,
      name: account.name,
      context: 'ACCOUNT',
    };
    return {
      ...(await this.issueSession(
        account.userId,
        'ACCOUNT',
        {
          sub: user.id,
          email: user.email,
          context: 'ACCOUNT',
        },
        googleOAuthRequestId,
      )),
      user,
    };
  }

  /**
   * Authenticates the Human User for PLATFORM-scoped APIs without treating an
   * Organization membership or role claim as part of platform authority.
   * Permission and lifecycle evidence is evaluated separately by the platform
   * authorization guard on every request.
   */
  async getCurrentPlatformSubject(
    authorization: string | undefined,
    cookieHeader: string | undefined,
  ): Promise<AuthenticatedPlatformSubject> {
    const { claims, profile } = await this.getVerifiedActiveSubject(
      authorization,
      cookieHeader,
    );
    if (claims.context !== 'PLATFORM') throw unauthorized();
    return { id: claims.sub, email: claims.email, name: profile.name };
  }

  async getCurrentPlatformSessionIdentity(
    authorization: string | undefined,
    cookieHeader: string | undefined,
  ): Promise<AuthenticatedPlatformSession> {
    const { claims, profile } = await this.getVerifiedActiveSubject(
      authorization,
      cookieHeader,
    );
    if (claims.context !== 'PLATFORM') throw unauthorized();

    const now = new Date();
    const permissions: PlatformPermission[] = [];
    if (this.authorizationEvidence.loadAllPlatformPermissions) {
      try {
        const evidence =
          await this.authorizationEvidence.loadAllPlatformPermissions(
            claims.sub,
          );
        if (evidence) {
          const byPermission = new Map<
            string,
            (typeof evidence.assignments)[number][]
          >();
          for (const assignment of evidence.assignments) {
            const list = byPermission.get(assignment.permission);
            if (list) list.push(assignment);
            else byPermission.set(assignment.permission, [assignment]);
          }
          for (const permission of PLATFORM_PERMISSIONS) {
            const assignments = byPermission.get(permission);
            if (
              assignments &&
              this.authorizationPolicy.evaluatePlatformPermission({
                permission,
                subject: { userId: claims.sub, status: profile.status },
                assignments,
                now,
              }).allowed
            ) {
              permissions.push(permission);
            }
          }
        }
      } catch {
        // A partial or unavailable evidence store must never advertise rights.
      }
    } else {
      for (const permission of PLATFORM_PERMISSIONS) {
        try {
          const evidence =
            await this.authorizationEvidence.loadPlatformPermission(
              claims.sub,
              permission,
            );
          if (
            evidence &&
            this.authorizationPolicy.evaluatePlatformPermission({
              permission,
              subject: { userId: claims.sub, status: profile.status },
              assignments: evidence.assignments,
              now,
            }).allowed
          )
            permissions.push(permission);
        } catch {
          // A partial or unavailable evidence store must never advertise rights.
        }
      }
    }
    if (permissions.length === 0) throw unauthorized();

    return {
      id: claims.sub,
      email: claims.email,
      name: profile.name,
      context: 'PLATFORM',
      permissions,
    };
  }

  /** Returns null when the User has no active membership in the Organization. */
  private async loadCurrentOrganizationEvidence(
    userId: string,
    organizationId: string,
  ): Promise<OrganizationContextResolution | null> {
    const activeMembershipIds =
      await this.repository.findActiveOrganizationMembershipIds(userId);
    if (!activeMembershipIds.includes(organizationId)) return null;
    return this.organizationResolver.resolveForUser(userId, organizationId);
  }

  private async getVerifiedActiveSubject(
    authorization: string | undefined,
    cookieHeader: string | undefined,
    onTokenVerified?: (claims: AccessTokenClaims) => void,
  ): Promise<{
    claims: AccessTokenClaims;
    profile: NonNullable<
      Awaited<ReturnType<AuthenticationRepositoryPort['findProfileById']>>
    >;
  }> {
    const token = extractAccessToken(authorization, cookieHeader);
    if (!token) throw unauthorized();

    let claims: AccessTokenClaims;
    try {
      claims = this.accessTokens.verifyAccessToken(token);
    } catch (error) {
      if (error instanceof AccessTokenError) throw unauthorized();
      throw error;
    }
    // Legacy access JWTs without a refresh-session family cannot be revoked
    // individually. They must refresh once to receive the family-bound claim.
    if (!claims.sid) throw unauthorized();

    onTokenVerified?.(claims);

    const tokenDigest = createHash('sha256').update(token).digest('hex');
    const [revoked, profile, hasActiveSession] = await Promise.all([
      this.securityStore.isTokenRevoked(tokenDigest),
      this.repository.findProfileById(claims.sub),
      this.repository.hasActiveRefreshSession(
        claims.sub,
        claims.sid,
        new Date(),
      ),
    ]);
    if (revoked) {
      throw unauthorized();
    }
    if (!profile || profile.status !== 'ACTIVE') throw unauthorized();
    if ((claims.userFence ?? 0) !== (profile.mutationFence ?? 0))
      throw unauthorized();
    if (!hasActiveSession) throw unauthorized();
    return { claims, profile };
  }

  async logout(
    authorization: string | undefined,
    cookieHeader: string | undefined,
  ): Promise<void> {
    clearRequestMemo('auth');
    const bumpedUserIds = new Set<string>();
    const accessToken = extractAccessToken(authorization, cookieHeader);
    if (accessToken) {
      try {
        const claims = this.accessTokens.verifyAccessToken(accessToken);
        const remainingSeconds = claims.exp - Math.floor(Date.now() / 1000);
        if (remainingSeconds > 0) {
          await this.securityStore.revokeToken(
            createHash('sha256').update(accessToken).digest('hex'),
            remainingSeconds,
          );
        }
        // Revoke the session family in MongoDB even on Bearer-only logout
        // without refresh cookies (SEC-BE-004 / E2E-INT-007).
        if (claims.sid && this.repository.revokeRefreshSessionBySessionId) {
          await this.repository.revokeRefreshSessionBySessionId(
            claims.sub,
            claims.sid,
          );
        }
        if (this.principalRevocation) {
          await this.principalRevocation.bumpUser(claims.sub);
          bumpedUserIds.add(claims.sub.toLowerCase());
        }
      } catch (error) {
        if (!(error instanceof AccessTokenError)) throw error;
      }
    }
    for (const refreshToken of extractRefreshTokens(cookieHeader)) {
      const tokenHash = createHash('sha256').update(refreshToken).digest('hex');
      let refreshUserId: string | undefined;
      if (
        this.principalRevocation &&
        typeof this.repository.findRefreshSessionForRotation === 'function'
      ) {
        const lookup =
          await this.repository.findRefreshSessionForRotation(tokenHash);
        if (lookup && lookup.outcome !== 'INVALID') {
          refreshUserId = lookup.userId;
        }
      }
      const revoked =
        await this.repository.revokeRefreshSessionByHash(tokenHash);
      if (
        revoked &&
        refreshUserId &&
        this.principalRevocation &&
        !bumpedUserIds.has(refreshUserId.toLowerCase())
      ) {
        await this.principalRevocation.bumpUser(refreshUserId);
        bumpedUserIds.add(refreshUserId.toLowerCase());
      }
    }
  }

  async refresh(
    refreshToken: string | undefined,
    csrfCookie: string | undefined,
    csrfHeader: string | undefined,
  ): Promise<RefreshResult> {
    // The HTTP response for a CSRF failure remains an A-01 TBD.
    if (!validCsrfPair(csrfCookie, csrfHeader)) throw new RefreshCsrfError();
    if (!validRefreshCredential(refreshToken)) {
      throw unauthorized();
    }
    const currentHash = createHash('sha256').update(refreshToken).digest('hex');
    const current =
      await this.repository.findRefreshSessionForRotation(currentHash);
    if (current.outcome === 'INVALID') throw unauthorized();

    const now = new Date();
    const replacement = randomBytes(32).toString('base64url');
    if (current.outcome === 'REVOKED') {
      // Delegate to transactional repository rotation check:
      // - Within the 10s same-session concurrent grace window -> returns
      //   CONCURRENT_ROTATION without revoking all sessions or mutationFence++.
      // - Outside the grace window or after logout -> revokes all sessions,
      //   increments mutationFence++, and returns REPLAYED.
      const replayOutcome = await this.repository.rotateRefreshSession(
        currentHash,
        createHash('sha256').update(replacement).digest('hex'),
        new Date(now.getTime() + REFRESH_LIFETIME_MS),
        now,
        current.sessionId,
      );
      if (replayOutcome.outcome === 'CONCURRENT_ROTATION') {
        throw new RefreshConcurrentConflictError();
      }
      if (replayOutcome.outcome === 'REPLAYED' && this.principalRevocation) {
        await this.principalRevocation.bumpUser(current.userId);
      }
      throw unauthorized();
    }
    if (current.expiresAt.getTime() <= now.getTime()) throw unauthorized();

    const [account, profile] = await Promise.all([
      this.repository.findAccountById(current.userId),
      this.repository.findProfileById(current.userId),
    ]);
    if (!account || account.status !== 'ACTIVE' || account.twoFactorEnabled) {
      throw unauthorized();
    }
    if (!profile || profile.status !== 'ACTIVE') throw unauthorized();
    clearRequestMemo('auth');
    const userFence = profile.mutationFence ?? 0;
    if (current.userFence !== userFence) throw unauthorized();
    let accessToken: string;
    if (current.context === 'ACCOUNT') {
      accessToken = this.accessTokens.signAccessToken({
        sub: current.userId,
        email: account.email,
        context: 'ACCOUNT',
        sid: current.sessionId,
        userFence,
      });
    } else if (current.context === 'PLATFORM') {
      if (
        !(await this.hasActivePlatformAssignment(
          current.userId,
          account.status,
        ))
      )
        throw unauthorized();
      accessToken = this.accessTokens.signAccessToken({
        sub: current.userId,
        email: account.email,
        context: 'PLATFORM',
        sid: current.sessionId,
        userFence,
      });
    } else {
      const organization = await this.organizationResolver.resolveForUser(
        current.userId,
        current.organizationId,
      );
      if (organization.outcome !== 'RESOLVED') throw unauthorized();
      // Finish all fallible eligibility/context work and signing before token
      // state changes. A later failure therefore cannot strand an unissued hash.
      accessToken = this.accessTokens.signAccessToken({
        sub: current.userId,
        email: account.email,
        orgId: current.organizationId,
        roles: organization.context.roles,
        sid: current.sessionId,
        userFence,
      });
    }
    const rotation = await this.repository.rotateRefreshSession(
      currentHash,
      createHash('sha256').update(replacement).digest('hex'),
      new Date(now.getTime() + REFRESH_LIFETIME_MS),
      now,
      current.sessionId,
    );
    if (rotation.outcome === 'CONCURRENT_ROTATION') {
      throw new RefreshConcurrentConflictError();
    }
    if (rotation.outcome === 'REPLAYED' && this.principalRevocation) {
      await this.principalRevocation.bumpUser(current.userId);
    }
    if (rotation.outcome !== 'ROTATED') throw unauthorized();
    return { accessToken, refreshToken: replacement };
  }
}
