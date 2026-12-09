import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { REQUEST_ID_HEADER } from '../../common/http/request-id.middleware';
import {
  AuthenticationApplicationService,
  type AuthenticatedIdentity,
} from '../../services/iam/application/authentication/authentication.application.service';
import {
  PLATFORM_ADMINISTRATION_REPOSITORY,
  type PlatformAdministrationRepository,
} from '../../services/iam/application/platform/platform-administration.repository';
import { HandoverIamScopeService } from '../../services/iam/application/projects/handover-iam-scope.service';
import {
  IamActorContextService,
  type IamProjectSummary,
} from '../../services/iam/application/projects/iam-actor-context.service';
import { ProjectService } from '../../services/iam/application/projects/project.service';
import { WorkNotesService } from '../../services/capture/application/work-notes.service';
import { AI_ENGINE_CLIENT } from './ai-engine.port';
import type { AiEngineClient } from './ai-engine.port';
import { transformSagSseStream } from './ai-chat-sse.parser';
import { AiTokenUsageService } from './ai-token-usage.service';
import {
  PlatformRagTraceService,
  type TraceCaptureContext,
} from './platform-rag-trace.service';
import {
  RUN_CAPABILITY_HEADER,
  RunCapabilityStore,
} from './run-capability.store';
import {
  type AiChatFeedbackDto,
  type AiChatFeedbackInputDto,
  type AiChatMessagePageDto,
  type AiChatMindMapInputDto,
  type AiChatMindMapResponseDto,
  type AiChatOwnFeedbackDto,
  type AiChatRequestHeaders,
  type AiChatShareDto,
  type AiChatSharedAnswerDto,
  type AiChatSseFrame,
  type AiChatThreadDto,
  type PlatformAiFeedbackPageDto,
  type PlatformAiFeedbackQueryDto,
  mapSagAdminFeedbackPage,
  mapSagFeedback,
  mapSagMessage,
  mapSagMindMapResponse,
  mapSagOwnFeedback,
  mapSagShare,
  mapSagSharedAnswer,
  mapSagThread,
  sanitizeContinuumActorDisplayName,
  sanitizeContinuumActorHeaderName,
} from './ai-chat.types';

const OBJECT_ID_PATTERN = /^[a-f0-9]{24}$/i;
export const AI_CHAT_ALL_PROJECTS_ID = 'all';
const MAX_ALL_PROJECTS_COUNT = 256;

type SagLoginResponse = Readonly<{ access_token?: unknown }>;
type SagAgentResponse = Readonly<{ id?: unknown }>;
type SagMessagePageResponse = Readonly<{
  items?: unknown;
  next_cursor?: unknown;
  has_more?: unknown;
}>;

type CachedSagSession = Readonly<{
  agentId: string;
  bearerHeaders: Record<string, string>;
  expiresAt: number;
}>;

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// SEC-AUTH-001: Keep in-memory SAG JWT cache short (60s) and evict on auth revocation.
const SAG_SESSION_CACHE_TTL_MS = 60 * 1000;
const MAX_SAG_SESSION_CACHE_ENTRIES = 500;

@Injectable()
export class AiChatService {
  private readonly logger = new Logger(AiChatService.name);
  private readonly sessionCache = new Map<string, CachedSagSession>();
  private readonly inflightSessions = new Map<
    string,
    Promise<CachedSagSession>
  >();
  private readonly inflightActorScopes = new Map<
    string,
    Promise<{
      actor: AuthenticatedIdentity;
      project: {
        id: string;
        organizationId: string;
        status: 'ACTIVE' | 'ARCHIVED';
        isLeader: boolean;
        isManager: boolean;
      };
    }>
  >();

  constructor(
    private readonly auth: AuthenticationApplicationService,
    private readonly projects: ProjectService,
    @Inject(AI_ENGINE_CLIENT) private readonly aiEngine: AiEngineClient,
    @Optional() private readonly iamScope?: HandoverIamScopeService,
    @Optional()
    @Inject(PLATFORM_ADMINISTRATION_REPOSITORY)
    private readonly platformAdmin?: PlatformAdministrationRepository,
    @Optional() private readonly tokenUsage?: AiTokenUsageService,
    @Optional() private readonly actorContext?: IamActorContextService,
    @Optional() private readonly ragTraces?: PlatformRagTraceService,
    @Optional() private readonly runCapabilities?: RunCapabilityStore,
    @Optional() private readonly workNotes?: WorkNotesService,
  ) {}

  invalidateActorSessions(userId: string): void {
    const prefix = `${userId.toLowerCase()}:`;
    for (const key of this.sessionCache.keys()) {
      if (key.toLowerCase().startsWith(prefix)) {
        this.sessionCache.delete(key);
      }
    }
  }

  /**
   * BE-PERF-006: Evict cached SAG JWT only on authentication/upstream transport
   * errors — never on client-level 400/404/409/429 responses.
   */
  private evictSessionIfAuthOrTransportError(
    cacheKey: string,
    error: unknown,
  ): void {
    if (error instanceof HttpException) {
      const status = error.getStatus();
      if (
        status === 400 ||
        status === 404 ||
        status === 409 ||
        status === 429
      ) {
        return;
      }
    }
    this.sessionCache.delete(cacheKey);
  }

  private async resolveActiveMemberProject(
    actor: AuthenticatedIdentity,
    headers: AiChatRequestHeaders,
    projectId: string,
    notFoundCode = 'PROJECT_NOT_FOUND',
    notFoundMessage = 'Project not found.',
  ): Promise<{
    id: string;
    organizationId: string;
    status: 'ACTIVE';
    isLeader: boolean;
    isManager: boolean;
  }> {
    if (!OBJECT_ID_PATTERN.test(projectId)) {
      throw new NotFoundException({
        code: notFoundCode,
        message: notFoundMessage,
      });
    }
    const requestedOrgId = headers.organizationId?.trim();
    if (
      requestedOrgId &&
      requestedOrgId.toLowerCase() !== actor.organizationId.toLowerCase()
    ) {
      throw new NotFoundException({
        code: notFoundCode,
        message: notFoundMessage,
      });
    }

    if (this.actorContext) {
      const ctx = await this.actorContext.resolveProjectActorContext({
        actor,
        projectId,
        organizationHeader: requestedOrgId,
        requireActiveProject: true,
      });
      if (!ctx.isProjectMember || ctx.project.status !== 'ACTIVE') {
        throw new NotFoundException({
          code: notFoundCode,
          message: notFoundMessage,
        });
      }
      return {
        id: ctx.project.id,
        organizationId: ctx.project.organizationId,
        status: 'ACTIVE',
        isLeader: Boolean(ctx.isLeader),
        isManager: Boolean(ctx.isManager),
      };
    }

    if (this.iamScope) {
      const scope = await this.iamScope.resolveProjectActorContext({
        actor,
        projectId,
        organizationHeader: requestedOrgId,
      });
      if (!scope.isProjectMember) {
        throw new NotFoundException({
          code: notFoundCode,
          message: notFoundMessage,
        });
      }
      return {
        id: scope.projectId,
        organizationId: scope.organizationId,
        status: 'ACTIVE',
        isLeader: Boolean(scope.isProjectLeader),
        isManager: Array.isArray(actor.roles) && actor.roles.includes('ADMIN'),
      };
    }

    throw new ServiceUnavailableException({
      code: 'IAM_SCOPE_UNAVAILABLE',
      message: 'Project membership verification is temporarily unavailable.',
    });
  }

  private setSessionCacheEntry(key: string, entry: CachedSagSession): void {
    const now = Date.now();
    if (this.sessionCache.size >= MAX_SAG_SESSION_CACHE_ENTRIES) {
      for (const [k, existing] of this.sessionCache) {
        if (existing.expiresAt <= now) {
          this.sessionCache.delete(k);
        }
      }
      if (this.sessionCache.size >= MAX_SAG_SESSION_CACHE_ENTRIES) {
        for (const firstKey of this.sessionCache.keys()) {
          this.sessionCache.delete(firstKey);
          break;
        }
      }
    }
    this.sessionCache.set(key, entry);
  }

  private isAllProjectsScope(projectId: string): boolean {
    return projectId.trim().toLowerCase() === AI_CHAT_ALL_PROJECTS_ID;
  }

  private assertOrganizationManagerForAllProjects(
    actor: AuthenticatedIdentity,
    headers: AiChatRequestHeaders,
  ): void {
    const requestedOrgId = headers.organizationId?.trim();
    if (requestedOrgId && requestedOrgId !== actor.organizationId) {
      throw new ForbiddenException({
        code: 'AI_CHAT_ALL_PROJECTS_FORBIDDEN',
        message: 'Organization scope does not match the authenticated user.',
      });
    }
    if (!Array.isArray(actor.roles) || !actor.roles.includes('ADMIN')) {
      throw new ForbiddenException({
        code: 'AI_CHAT_ALL_PROJECTS_FORBIDDEN',
        message:
          'Only Organization Managers can access AI Chat across all projects.',
      });
    }
  }

  private async listAllActiveMemberProjects(
    actor: AuthenticatedIdentity,
  ): Promise<IamProjectSummary[]> {
    if (!this.actorContext) {
      throw new ServiceUnavailableException({
        code: 'IAM_SCOPE_UNAVAILABLE',
        message: 'Project membership verification is temporarily unavailable.',
      });
    }
    // SEC-AUTH-001: Restrict "all" scope strictly to ACTIVE projects where
    // the caller holds an explicit ACTIVE project membership. Never include
    // unjoined PRIVATE/PUBLIC projects or ARCHIVED projects.
    const activeMemberProjects =
      await this.actorContext.listActiveMemberProjects(
        actor,
        MAX_ALL_PROJECTS_COUNT,
      );
    const dedupedById = new Map<string, IamProjectSummary>();
    for (const proj of activeMemberProjects) {
      if (proj.status === 'ACTIVE' && OBJECT_ID_PATTERN.test(proj.id)) {
        dedupedById.set(proj.id.toLowerCase(), proj);
      }
    }
    if (dedupedById.size > MAX_ALL_PROJECTS_COUNT) {
      throw new BadRequestException({
        code: 'AI_CHAT_ALL_PROJECTS_LIMIT_EXCEEDED',
        message: `All-projects scope supports at most ${MAX_ALL_PROJECTS_COUNT} active projects. Please select a specific project.`,
      });
    }
    return [...dedupedById.values()];
  }

  async resolveAllProjectsManagerContext(
    headers: AiChatRequestHeaders,
  ): Promise<{
    actorId: string;
    organizationId: string;
    projects: ReadonlyArray<{ id: string; code: string; name: string }>;
  }> {
    const actor = await this.auth.getCurrentIdentity(
      headers.authorization,
      headers.cookie,
    );
    this.assertOrganizationManagerForAllProjects(actor, headers);
    const activeProjects = await this.listAllActiveMemberProjects(actor);
    return {
      actorId: actor.id,
      organizationId: actor.organizationId,
      projects: activeProjects.map((project) => ({
        id: project.id,
        code: project.code,
        name: project.name,
      })),
    };
  }

  private async resolveSagSession(
    headers: AiChatRequestHeaders,
    projectId: string,
    options?: { requireActiveProject?: boolean },
  ): Promise<{
    agentId: string;
    bearerHeaders: Record<string, string>;
    cacheKey: string;
    actorId: string;
    organizationId: string;
    resolvedProjectId: string;
    allowedProjectIds: string[];
    isLeader: boolean;
    isManager: boolean;
  }> {
    void options;
    const isAllProjects = this.isAllProjectsScope(projectId);
    let actor: Awaited<
      ReturnType<AuthenticationApplicationService['getCurrentIdentity']>
    >;
    let resolvedOrganizationId: string;
    let resolvedProjectId: string;
    let allowedProjectIds: string[] | undefined;
    let isLeader = false;
    let isManager = false;

    if (isAllProjects) {
      actor = await this.auth.getCurrentIdentity(
        headers.authorization,
        headers.cookie,
      );
      this.assertOrganizationManagerForAllProjects(actor, headers);
      const activeProjects = await this.listAllActiveMemberProjects(actor);
      if (activeProjects.length === 0) {
        throw new NotFoundException({
          code: 'PROJECT_NOT_FOUND',
          message: 'Project not found.',
        });
      }
      resolvedOrganizationId = actor.organizationId;
      resolvedProjectId = AI_CHAT_ALL_PROJECTS_ID;
      allowedProjectIds = activeProjects.map((project) => project.id).sort();
      isManager = Array.isArray(actor.roles) && actor.roles.includes('ADMIN');
    } else {
      const scopeInflightKey = `${headers.authorization ?? ''}|${headers.cookie ?? ''}|${headers.organizationId ?? ''}|${projectId}`;
      let pendingScope = this.inflightActorScopes.get(scopeInflightKey);
      if (!pendingScope) {
        pendingScope = (async () => {
          const resolvedActor = await this.auth.getCurrentIdentity(
            headers.authorization,
            headers.cookie,
          );
          const resolvedProject = await this.resolveActiveMemberProject(
            resolvedActor,
            headers,
            projectId,
          );
          return { actor: resolvedActor, project: resolvedProject };
        })().finally(() => {
          this.inflightActorScopes.delete(scopeInflightKey);
        });
        this.inflightActorScopes.set(scopeInflightKey, pendingScope);
      }
      const resolvedScope = await pendingScope;
      actor = resolvedScope.actor;
      const project = resolvedScope.project;
      if (project.status !== 'ACTIVE') {
        throw new NotFoundException({
          code: 'PROJECT_NOT_FOUND',
          message: 'Project not found.',
        });
      }
      resolvedOrganizationId = project.organizationId;
      resolvedProjectId = project.id;
      isLeader = Boolean(project.isLeader);
      isManager = Boolean(project.isManager);
    }

    const sanitizedName = sanitizeContinuumActorHeaderName(actor.name);
    const displayName = sanitizeContinuumActorDisplayName(actor.name);
    const cacheScopePart = allowedProjectIds
      ? `${AI_CHAT_ALL_PROJECTS_ID}:${allowedProjectIds.join(',')}`
      : resolvedProjectId;
    const cacheKey = `${actor.id}:${resolvedOrganizationId}:${cacheScopePart}:${displayName}`;

    const scopedAllowedProjects = allowedProjectIds
      ? [...allowedProjectIds]
      : [resolvedProjectId];

    const cached = this.sessionCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return {
        agentId: cached.agentId,
        bearerHeaders: cached.bearerHeaders,
        cacheKey,
        actorId: actor.id,
        organizationId: resolvedOrganizationId,
        resolvedProjectId,
        allowedProjectIds: scopedAllowedProjects,
        isLeader,
        isManager,
      };
    }
    this.sessionCache.delete(cacheKey);

    let pending = this.inflightSessions.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const loginResult = await this.aiEngine.request<SagLoginResponse>({
          path: '/api/v1/auth/continuum-login',
          method: 'POST',
          headers: {
            'X-Continuum-User-Id': actor.id,
            'X-Continuum-Name': sanitizedName,
            'X-Continuum-Organization-Id': resolvedOrganizationId,
            'X-Continuum-Project-Id': resolvedProjectId,
          },
          body: allowedProjectIds
            ? { displayName, allowed_project_ids: allowedProjectIds }
            : { displayName },
        });

        const token = loginResult.body?.access_token;
        if (
          typeof token !== 'string' ||
          token.length > 8192 ||
          token.split('.').length !== 3
        ) {
          throw new BadGatewayException(
            'AI Engine returned an invalid login response.',
          );
        }

        const bearerHeaders = { Authorization: `Bearer ${token}` };
        const agentResult = await this.aiEngine.request<SagAgentResponse>({
          path: '/api/v1/agents/default',
          method: 'GET',
          headers: bearerHeaders,
        });

        const agentId =
          typeof agentResult.body?.id === 'string'
            ? agentResult.body.id.trim()
            : '';
        if (!SAFE_ID_PATTERN.test(agentId)) {
          throw new BadGatewayException(
            'AI Engine returned an invalid default agent identifier.',
          );
        }

        const entry: CachedSagSession = {
          agentId,
          bearerHeaders,
          expiresAt: Date.now() + SAG_SESSION_CACHE_TTL_MS,
        };
        this.setSessionCacheEntry(cacheKey, entry);
        return entry;
      })().finally(() => {
        this.inflightSessions.delete(cacheKey);
      });
      this.inflightSessions.set(cacheKey, pending);
    }

    const resolved = await pending;
    return {
      agentId: resolved.agentId,
      bearerHeaders: resolved.bearerHeaders,
      cacheKey,
      actorId: actor.id,
      organizationId: resolvedOrganizationId,
      resolvedProjectId,
      allowedProjectIds: scopedAllowedProjects,
      isLeader,
      isManager,
    };
  }

  async listThreads(
    headers: AiChatRequestHeaders,
    projectId: string,
    query: Readonly<{ limit: number; offset: number }>,
  ): Promise<AiChatThreadDto[]> {
    const { agentId, bearerHeaders, cacheKey } = await this.resolveSagSession(
      headers,
      projectId,
    );
    const params = new URLSearchParams({
      limit: String(query.limit),
      offset: String(query.offset),
    });
    let result: { status: number; body: unknown };
    try {
      result = await this.aiEngine.request<unknown>({
        path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads?${params.toString()}`,
        method: 'GET',
        headers: bearerHeaders,
      });
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }

    if (!Array.isArray(result.body)) {
      throw new BadGatewayException(
        'AI Engine returned an invalid thread list.',
      );
    }
    return result.body
      .map(mapSagThread)
      .filter((item): item is AiChatThreadDto => item !== null);
  }

  async createThread(
    headers: AiChatRequestHeaders,
    projectId: string,
    input: Readonly<{ title?: string }>,
  ): Promise<AiChatThreadDto> {
    const { agentId, bearerHeaders, cacheKey } = await this.resolveSagSession(
      headers,
      projectId,
    );
    let result: { status: number; body: unknown };
    try {
      result = await this.aiEngine.request<unknown>({
        path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads`,
        method: 'POST',
        headers: bearerHeaders,
        body: { title: input.title ?? 'New chat' },
      });
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }

    const mapped = mapSagThread(result.body);
    if (!mapped) {
      throw new BadGatewayException(
        'AI Engine returned an invalid thread payload.',
      );
    }
    return mapped;
  }

  async branchThread(
    headers: AiChatRequestHeaders,
    projectId: string,
    threadId: string,
    messageId: string,
    input: Readonly<{ title?: string }>,
  ): Promise<AiChatThreadDto> {
    const { agentId, bearerHeaders, cacheKey } = await this.resolveSagSession(
      headers,
      projectId,
      { requireActiveProject: true },
    );
    let result: { status: number; body: unknown };
    try {
      result = await this.aiEngine.request<unknown>({
        path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/branch`,
        method: 'POST',
        headers: bearerHeaders,
        body: input.title ? { title: input.title } : {},
      });
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }

    const mapped = mapSagThread(result.body);
    if (!mapped) {
      throw new BadGatewayException(
        'AI Engine returned an invalid branched thread payload.',
      );
    }
    return mapped;
  }

  async updateThread(
    headers: AiChatRequestHeaders,
    projectId: string,
    threadId: string,
    input: Readonly<{ title: string }>,
  ): Promise<AiChatThreadDto> {
    const { agentId, bearerHeaders, cacheKey } = await this.resolveSagSession(
      headers,
      projectId,
    );
    let result: { status: number; body: unknown };
    try {
      result = await this.aiEngine.request<unknown>({
        path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}`,
        method: 'PATCH',
        headers: bearerHeaders,
        body: { title: input.title },
      });
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }

    const mapped = mapSagThread(result.body);
    if (!mapped) {
      throw new BadGatewayException(
        'AI Engine returned an invalid thread payload.',
      );
    }
    return mapped;
  }

  async deleteThread(
    headers: AiChatRequestHeaders,
    projectId: string,
    threadId: string,
  ): Promise<void> {
    const { agentId, bearerHeaders, cacheKey } = await this.resolveSagSession(
      headers,
      projectId,
    );
    try {
      await this.aiEngine.request<unknown>({
        path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}`,
        method: 'DELETE',
        headers: bearerHeaders,
      });
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }
  }

  async listMessages(
    headers: AiChatRequestHeaders,
    projectId: string,
    threadId: string,
    query: Readonly<{ limit: number; cursor?: string }>,
  ): Promise<AiChatMessagePageDto> {
    const { agentId, bearerHeaders, cacheKey } = await this.resolveSagSession(
      headers,
      projectId,
    );
    const params = new URLSearchParams({
      limit: String(query.limit),
    });
    if (query.cursor) {
      params.set('cursor', query.cursor);
    }
    let result: { status: number; body: SagMessagePageResponse };
    try {
      result = await this.aiEngine.request<SagMessagePageResponse>({
        path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/messages?${params.toString()}`,
        method: 'GET',
        headers: bearerHeaders,
      });
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }

    const rawItems = result.body?.items;
    if (!Array.isArray(rawItems)) {
      throw new BadGatewayException(
        'AI Engine returned an invalid message page.',
      );
    }

    const nextCursor =
      typeof result.body?.next_cursor === 'string' &&
      result.body.next_cursor.trim()
        ? result.body.next_cursor.trim()
        : null;
    const hasMore = Boolean(result.body?.has_more);

    return {
      items: rawItems
        .map(mapSagMessage)
        .filter((item): item is NonNullable<typeof item> => item !== null),
      nextCursor,
      hasMore,
    };
  }

  async openAskStream(
    headers: AiChatRequestHeaders,
    projectId: string,
    threadId: string,
    input: Readonly<{ query: string; disableOperationalCapability?: boolean }>,
    signal?: AbortSignal,
  ): Promise<AsyncGenerator<AiChatSseFrame>> {
    const session = await this.resolveSagSession(headers, projectId);
    const { agentId, bearerHeaders, cacheKey } = session;
    const capabilityToken = input.disableOperationalCapability
      ? null
      : await this.mintRunCapabilityIfEnabled(session, headers, threadId);
    let upstream: Awaited<ReturnType<AiEngineClient['requestStream']>>;
    try {
      upstream = await this.aiEngine.requestStream({
        path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/ask`,
        method: 'POST',
        headers: {
          ...bearerHeaders,
          'X-Continuum-Rag-Trace': '1',
          ...(capabilityToken
            ? { [RUN_CAPABILITY_HEADER]: capabilityToken }
            : {}),
          ...(headers.requestId
            ? { [REQUEST_ID_HEADER]: headers.requestId }
            : {}),
        },
        body: {
          query: input.query,
          web_enabled: false,
          knowledge_only: true,
        },
        signal,
      });
    } catch (error) {
      if (capabilityToken) {
        await this.runCapabilities?.revoke(capabilityToken);
      }
      if (!signal?.aborted) {
        this.sessionCache.delete(cacheKey);
      }
      throw error;
    }

    const captureContext: TraceCaptureContext = {
      requestId: headers.requestId,
      cacheKey,
      projectId,
      threadId,
      question: input.query,
      history: () =>
        this.listMessages(headers, projectId, threadId, { limit: 100 }),
    };
    const enriched = this.enrichSagSseStream(
      upstream.stream,
      agentId,
      threadId,
      bearerHeaders,
      signal,
      { cacheKey, queryLength: input.query.length },
      captureContext,
    );
    const captured =
      this.ragTraces?.capture(enriched, captureContext) ?? enriched;
    return this.withCapabilityRevocation(captured, capabilityToken, signal);
  }

  private async mintRunCapabilityIfEnabled(
    session: {
      actorId: string;
      organizationId: string;
      resolvedProjectId: string;
      allowedProjectIds: string[];
    },
    headers: AiChatRequestHeaders,
    threadId: string,
  ): Promise<string | null> {
    if (!this.runCapabilities || !this.runCapabilities.isEnabled()) {
      return null;
    }
    try {
      const minted = await this.runCapabilities.mint({
        actorId: session.actorId,
        organizationId: session.organizationId,
        projectId: session.resolvedProjectId,
        allowedProjectIds: session.allowedProjectIds,
        threadId,
        authorizationHeader: headers.authorization,
        cookieHeader: headers.cookie,
      });
      return minted.capability;
    } catch (error) {
      // Do not silently swallow: log explicitly so operational degradation is observable
      // while allowing SAG to serve knowledge chat with explicit degraded=true notice.
      this.logger.warn(
        `Failed to mint operational run capability: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  private withCapabilityRevocation(
    source: AsyncGenerator<AiChatSseFrame>,
    capabilityToken: string | null,
    signal?: AbortSignal,
  ): AsyncGenerator<AiChatSseFrame> {
    if (!capabilityToken || !this.runCapabilities) {
      return source;
    }
    const store = this.runCapabilities;
    const token = capabilityToken;
    let revoked = false;
    const revokeOnce = async (): Promise<void> => {
      if (revoked) return;
      revoked = true;
      await store.revoke(token);
    };

    const onAbort = () => {
      void revokeOnce();
    };
    if (signal?.aborted) {
      void revokeOnce();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = async (): Promise<void> => {
      signal?.removeEventListener('abort', onAbort);
      await revokeOnce();
    };

    // Wrap the AsyncGenerator protocol directly so .return()/.throw() on an
    // unstarted (suspendedStart) generator STILL revokes the capability!
    const wrapped: AsyncGenerator<AiChatSseFrame> = {
      async next(...args) {
        try {
          const res = await source.next(...args);
          if (res.done) {
            await cleanup();
          }
          return res;
        } catch (err) {
          await cleanup();
          throw err;
        }
      },
      async return(value) {
        try {
          return await source.return(value);
        } finally {
          await cleanup();
        }
      },
      async throw(err) {
        try {
          return await source.throw(err);
        } finally {
          await cleanup();
        }
      },
      [Symbol.asyncIterator]() {
        return wrapped;
      },
      async [Symbol.asyncDispose]() {
        await cleanup();
      },
    };
    return wrapped;
  }

  private enrichSagSseStream(
    stream: ReadableStream<Uint8Array>,
    agentId: string,
    threadId: string,
    bearerHeaders: Record<string, string>,
    signal?: AbortSignal,
    usageContext?: { cacheKey: string; queryLength?: number },
    captureContext?: TraceCaptureContext,
  ): AsyncGenerator<AiChatSseFrame> {
    const aiEngine = this.aiEngine;
    const tokenUsage = this.tokenUsage;
    async function* enrichedStream(): AsyncGenerator<AiChatSseFrame> {
      let streamedChars = 0;
      for await (const frame of transformSagSseStream(stream, {
        threadId,
        signal,
        onDiagnostics: (value) => {
          if (captureContext) captureContext.providerContext = value;
        },
      })) {
        if (frame.event === 'delta' && typeof frame.data.text === 'string') {
          streamedChars += frame.data.text.length;
        }
        if (
          frame.event === 'completed' &&
          frame.data.messageId &&
          !signal?.aborted
        ) {
          if (tokenUsage && usageContext?.cacheKey) {
            const parts = usageContext.cacheKey.split(':');
            const actorId = parts[0] ?? '';
            const orgId = parts[1] ?? '';
            const rawScope = parts[2] ?? '';
            // BE-DATA-008: Keep cross-project ("all") usage at org-level (projectId: null)
            // rather than falsely billing 100% to allowedProjectIds[0].
            const targetProjectId = rawScope.startsWith('all:')
              ? null
              : rawScope;
            const providerUsage = frame.data.usage;
            if (providerUsage && providerUsage.totalTokens > 0) {
              const cacheReadTokens = Math.min(
                providerUsage.inputTokens,
                providerUsage.cachedTokens,
              );
              const uncachedInputTokens = Math.max(
                0,
                providerUsage.inputTokens - cacheReadTokens,
              );
              const outputTokens = Math.max(
                1,
                providerUsage.outputTokens + providerUsage.reasoningTokens,
              );
              void tokenUsage.recordUsageEvent({
                organizationId: orgId,
                projectId: targetProjectId,
                userId: actorId,
                taskKind: 'ai_chat',
                inputTokens: uncachedInputTokens,
                cacheReadTokens,
                outputTokens,
                calls: Math.max(1, providerUsage.requests),
                dedupeKey: `ai_chat:${frame.data.messageId}`,
              });
            } else {
              const queryTokens = Math.max(
                48,
                Math.ceil((usageContext.queryLength ?? 120) / 3.5),
              );
              const citationCount = Array.isArray(frame.data.citations)
                ? frame.data.citations.length
                : 0;
              const stepCount = Array.isArray(frame.data.retrievalSteps)
                ? frame.data.retrievalSteps.length
                : 1;
              const contextTokens = stepCount * 620 + citationCount * 340;
              const inputTokens =
                queryTokens + Math.round(contextTokens * 0.45);
              const cacheReadTokens = Math.round(contextTokens * 0.55);
              const answerChars =
                typeof frame.data.content === 'string' &&
                frame.data.content.length > 0
                  ? frame.data.content.length
                  : streamedChars;
              const outputTokens = Math.max(64, Math.ceil(answerChars / 3.6));
              void tokenUsage.recordUsageEvent({
                organizationId: orgId,
                projectId: targetProjectId,
                userId: actorId,
                taskKind: 'ai_chat',
                inputTokens,
                cacheReadTokens,
                outputTokens,
                calls: 1,
                dedupeKey: `ai_chat:${frame.data.messageId}`,
              });
            }
          }
          const alreadyHydrated =
            Boolean(frame.data.replyToMessageId) &&
            (frame.data.retrievalSteps.length > 0 ||
              frame.data.sessionCitations.length > 0);
          if (!alreadyHydrated) {
            try {
              const latestPage = await aiEngine.request<SagMessagePageResponse>(
                {
                  path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/messages?limit=5`,
                  method: 'GET',
                  headers: bearerHeaders,
                },
              );
              const rawItems = Array.isArray(latestPage.body?.items)
                ? latestPage.body.items
                : [];
              const persisted = rawItems
                .map(mapSagMessage)
                .find((msg) => msg?.id === frame.data.messageId);
              if (persisted) {
                yield {
                  event: 'completed',
                  data: {
                    ...frame.data,
                    ...(persisted.replyToMessageId
                      ? { replyToMessageId: persisted.replyToMessageId }
                      : {}),
                    ...(persisted.regeneratedFromMessageId
                      ? {
                          regeneratedFromMessageId:
                            persisted.regeneratedFromMessageId,
                        }
                      : {}),
                    sessionCitations: persisted.sessionCitations,
                    retrievalSteps:
                      persisted.retrievalSteps.length > 0
                        ? persisted.retrievalSteps
                        : frame.data.retrievalSteps,
                  },
                };
                continue;
              }
            } catch {
              // Best-effort ECCE hydration; preserve primary completed event if lookup fails.
            }
          }
        }
        yield frame;
      }
    }

    return enrichedStream();
  }

  async getOwnFeedback(
    headers: AiChatRequestHeaders,
    projectId: string,
    threadId: string,
    messageId: string,
  ): Promise<AiChatOwnFeedbackDto> {
    const { agentId, bearerHeaders, cacheKey } = await this.resolveSagSession(
      headers,
      projectId,
      { requireActiveProject: true },
    );
    let result: { status: number; body: unknown };
    try {
      result = await this.aiEngine.request<unknown>({
        path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/feedback`,
        method: 'GET',
        headers: bearerHeaders,
      });
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }

    const mapped = mapSagOwnFeedback(result.body);
    if (!mapped) {
      throw new BadGatewayException(
        'AI Engine returned an invalid feedback payload.',
      );
    }
    return mapped;
  }

  async putOwnFeedback(
    headers: AiChatRequestHeaders,
    projectId: string,
    threadId: string,
    messageId: string,
    input: AiChatFeedbackInputDto,
  ): Promise<AiChatFeedbackDto> {
    const { agentId, bearerHeaders, cacheKey } = await this.resolveSagSession(
      headers,
      projectId,
      { requireActiveProject: true },
    );
    let result: { status: number; body: unknown };
    try {
      result = await this.aiEngine.request<unknown>({
        path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/feedback`,
        method: 'PUT',
        headers: bearerHeaders,
        body: {
          rating: input.rating,
          ...(input.reasonCategory
            ? { reasonCategory: input.reasonCategory }
            : {}),
          ...(input.reasonText ? { reasonText: input.reasonText } : {}),
        },
      });
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }

    const mapped = mapSagFeedback(result.body);
    if (!mapped) {
      throw new BadGatewayException(
        'AI Engine returned an invalid feedback payload.',
      );
    }
    return mapped;
  }

  async deleteOwnFeedback(
    headers: AiChatRequestHeaders,
    projectId: string,
    threadId: string,
    messageId: string,
  ): Promise<void> {
    const { agentId, bearerHeaders, cacheKey } = await this.resolveSagSession(
      headers,
      projectId,
      { requireActiveProject: true },
    );
    try {
      await this.aiEngine.request<void>({
        path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/feedback`,
        method: 'DELETE',
        headers: bearerHeaders,
      });
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }
  }

  async createShare(
    headers: AiChatRequestHeaders,
    projectId: string,
    threadId: string,
    messageId: string,
  ): Promise<{ status: 200 | 201; share: AiChatShareDto }> {
    const { agentId, bearerHeaders, cacheKey } = await this.resolveSagSession(
      headers,
      projectId,
      { requireActiveProject: true },
    );
    let result: { status: number; body: unknown };
    try {
      result = await this.aiEngine.request<unknown>({
        path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/shares`,
        method: 'POST',
        headers: bearerHeaders,
        body: {},
      });
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }

    const mapped = mapSagShare(result.body);
    if (!mapped) {
      throw new BadGatewayException(
        'AI Engine returned an invalid share payload.',
      );
    }
    return {
      status: result.status === 201 ? 201 : 200,
      share: mapped,
    };
  }

  private async resolveActiveProjectMemberHeaders(
    headers: AiChatRequestHeaders,
    projectId: string,
  ): Promise<{
    normalizedProjectId: string;
    bffHeaders: Record<string, string>;
  }> {
    const actor = await this.auth.getCurrentIdentity(
      headers.authorization,
      headers.cookie,
    );
    if (this.isAllProjectsScope(projectId)) {
      this.assertOrganizationManagerForAllProjects(actor, headers);
      const activeProjects = await this.listAllActiveMemberProjects(actor);
      if (activeProjects.length === 0) {
        throw new NotFoundException({
          code: 'AI_CHAT_SHARE_NOT_FOUND',
          message: 'Shared answer was not found.',
        });
      }
      const allowedProjectIds = activeProjects.map((p) => p.id).sort();
      return {
        normalizedProjectId: AI_CHAT_ALL_PROJECTS_ID,
        bffHeaders: {
          'X-Continuum-User-Id': actor.id,
          'X-Continuum-Organization-Id': actor.organizationId,
          'X-Continuum-Tenant-Id': actor.organizationId,
          'X-Continuum-Project-Id': AI_CHAT_ALL_PROJECTS_ID,
          'X-Continuum-Security-Partition': AI_CHAT_ALL_PROJECTS_ID,
          'X-Continuum-Allowed-Project-Ids': allowedProjectIds.join(','),
        },
      };
    }
    const resolved = await this.resolveActiveMemberProject(
      actor,
      headers,
      projectId,
      'AI_CHAT_SHARE_NOT_FOUND',
      'Shared answer was not found.',
    );
    return {
      normalizedProjectId: resolved.id,
      bffHeaders: {
        'X-Continuum-User-Id': actor.id,
        'X-Continuum-Organization-Id': resolved.organizationId,
        'X-Continuum-Tenant-Id': resolved.organizationId,
        'X-Continuum-Project-Id': resolved.id,
        'X-Continuum-Security-Partition': resolved.id,
      },
    };
  }

  async readSharedAnswer(
    headers: AiChatRequestHeaders,
    projectId: string,
    shareId: string,
  ): Promise<AiChatSharedAnswerDto> {
    const { normalizedProjectId, bffHeaders } =
      await this.resolveActiveProjectMemberHeaders(headers, projectId);
    const result = await this.aiEngine.request<unknown>({
      path: `/api/v1/projects/${encodeURIComponent(normalizedProjectId)}/shares/${encodeURIComponent(shareId)}`,
      method: 'GET',
      headers: bffHeaders,
    });
    const mapped = mapSagSharedAnswer(result.body);
    if (!mapped) {
      throw new BadGatewayException(
        'AI Engine returned an invalid shared answer payload.',
      );
    }
    return mapped;
  }

  async revokeShare(
    headers: AiChatRequestHeaders,
    projectId: string,
    shareId: string,
  ): Promise<void> {
    const { normalizedProjectId, bffHeaders } =
      await this.resolveActiveProjectMemberHeaders(headers, projectId);
    await this.aiEngine.request<void>({
      path: `/api/v1/projects/${encodeURIComponent(normalizedProjectId)}/shares/${encodeURIComponent(shareId)}`,
      method: 'DELETE',
      headers: bffHeaders,
    });
  }

  async openRegenerateStream(
    headers: AiChatRequestHeaders,
    projectId: string,
    threadId: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<AsyncGenerator<AiChatSseFrame>> {
    const session = await this.resolveSagSession(headers, projectId, {
      requireActiveProject: true,
    });
    const { agentId, bearerHeaders, cacheKey } = session;
    const capabilityToken = await this.mintRunCapabilityIfEnabled(
      session,
      headers,
      threadId,
    );
    let upstream: Awaited<ReturnType<AiEngineClient['requestStream']>>;
    try {
      upstream = await this.aiEngine.requestStream({
        path: `/api/v1/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/regenerate`,
        method: 'POST',
        headers: {
          ...bearerHeaders,
          'X-Continuum-Rag-Trace': '1',
          ...(capabilityToken
            ? { [RUN_CAPABILITY_HEADER]: capabilityToken }
            : {}),
          ...(headers.requestId
            ? { [REQUEST_ID_HEADER]: headers.requestId }
            : {}),
        },
        body: {},
        signal,
      });
    } catch (error) {
      if (capabilityToken) {
        await this.runCapabilities?.revoke(capabilityToken);
      }
      if (!signal?.aborted) {
        this.sessionCache.delete(cacheKey);
      }
      throw error;
    }

    const captureContext: TraceCaptureContext = {
      requestId: headers.requestId,
      cacheKey,
      projectId,
      threadId,
      history: () =>
        this.listMessages(headers, projectId, threadId, { limit: 100 }),
    };
    const enriched = this.enrichSagSseStream(
      upstream.stream,
      agentId,
      threadId,
      bearerHeaders,
      signal,
      { cacheKey },
      captureContext,
    );
    const captured =
      this.ragTraces?.capture(enriched, captureContext) ?? enriched;
    return this.withCapabilityRevocation(captured, capabilityToken, signal);
  }

  async listPlatformFeedback(
    query: PlatformAiFeedbackQueryDto,
  ): Promise<PlatformAiFeedbackPageDto> {
    if (query.organizationId !== undefined || query.projectId !== undefined) {
      if (!this.platformAdmin) {
        throw new ServiceUnavailableException({
          code: 'PLATFORM_ADMINISTRATION_UNAVAILABLE',
          message:
            'Organization and Project verification is temporarily unavailable.',
        });
      }
      try {
        const [org, proj] = await Promise.all([
          query.organizationId
            ? this.platformAdmin.findOrganization(query.organizationId)
            : Promise.resolve(null),
          query.projectId
            ? this.platformAdmin.findProject(query.projectId)
            : Promise.resolve(null),
        ]);
        if (query.organizationId && !org) {
          throw new BadRequestException({
            code: 'VALIDATION_FAILED',
            message: 'organizationId is invalid or unknown.',
          });
        }
        if (query.projectId && !proj) {
          throw new BadRequestException({
            code: 'VALIDATION_FAILED',
            message: 'projectId is invalid or unknown.',
          });
        }
        if (
          query.organizationId &&
          proj &&
          proj.organization.id !== query.organizationId
        ) {
          throw new BadRequestException({
            code: 'VALIDATION_FAILED',
            message: 'projectId does not belong to organizationId.',
          });
        }
      } catch (error) {
        if (error instanceof HttpException) {
          throw error;
        }
        throw new ServiceUnavailableException({
          code: 'PLATFORM_ADMINISTRATION_UNAVAILABLE',
          message:
            'Organization and Project verification is temporarily unavailable.',
        });
      }
    }

    const params = new URLSearchParams({
      limit: String(query.limit),
    });
    if (query.organizationId)
      params.set('organizationId', query.organizationId);
    if (query.projectId) params.set('projectId', query.projectId);
    if (query.rating) params.set('rating', query.rating);
    if (query.from) params.set('from', query.from);
    if (query.to) params.set('to', query.to);
    if (query.cursor) params.set('cursor', query.cursor);

    const result = await this.aiEngine.request<unknown>({
      path: `/api/v1/platform/ai/feedback?${params.toString()}`,
      method: 'GET',
      headers: {},
    });

    const mapped = mapSagAdminFeedbackPage(result.body);
    if (!mapped) {
      throw new BadGatewayException(
        'AI Engine returned an invalid platform feedback payload.',
      );
    }
    return mapped;
  }

  private async resolveActiveMindMapScope(
    headers: AiChatRequestHeaders,
    projectId: string,
  ): Promise<{
    projectId: string;
    bffHeaders: Record<string, string>;
  }> {
    if (this.isAllProjectsScope(projectId)) {
      const actor = await this.auth.getCurrentIdentity(
        headers.authorization,
        headers.cookie,
      );
      this.assertOrganizationManagerForAllProjects(actor, headers);
      const activeProjects = await this.listAllActiveMemberProjects(actor);
      if (activeProjects.length === 0) {
        throw new NotFoundException({
          code: 'PROJECT_NOT_FOUND',
          message: 'Project not found.',
        });
      }
      const allowedProjectIds = activeProjects.map((p) => p.id).sort();
      return {
        projectId: AI_CHAT_ALL_PROJECTS_ID,
        bffHeaders: {
          'X-Continuum-User-Id': actor.id,
          'X-Continuum-Organization-Id': actor.organizationId,
          'X-Continuum-Tenant-Id': actor.organizationId,
          'X-Continuum-Project-Id': AI_CHAT_ALL_PROJECTS_ID,
          'X-Continuum-Security-Partition': AI_CHAT_ALL_PROJECTS_ID,
          'X-Continuum-Allowed-Project-Ids': allowedProjectIds.join(','),
        },
      };
    }
    const scopeInflightKey = `${headers.authorization ?? ''}|${headers.cookie ?? ''}|${headers.organizationId ?? ''}|${projectId}`;
    let pendingScope = this.inflightActorScopes.get(scopeInflightKey);
    if (!pendingScope) {
      pendingScope = (async () => {
        const resolvedActor = await this.auth.getCurrentIdentity(
          headers.authorization,
          headers.cookie,
        );
        const resolvedProject = await this.resolveActiveMemberProject(
          resolvedActor,
          headers,
          projectId,
        );
        return { actor: resolvedActor, project: resolvedProject };
      })().finally(() => {
        this.inflightActorScopes.delete(scopeInflightKey);
      });
      this.inflightActorScopes.set(scopeInflightKey, pendingScope);
    }
    const { actor, project } = await pendingScope;
    if (project.status !== 'ACTIVE') {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }
    return {
      projectId: project.id,
      bffHeaders: {
        'X-Continuum-User-Id': actor.id,
        'X-Continuum-Organization-Id': project.organizationId,
        'X-Continuum-Tenant-Id': project.organizationId,
        'X-Continuum-Project-Id': project.id,
        'X-Continuum-Security-Partition': project.id,
      },
    };
  }

  async getMindMap(
    headers: AiChatRequestHeaders,
    projectId: string,
    topic?: string,
  ): Promise<AiChatMindMapResponseDto> {
    const scope = await this.resolveActiveMindMapScope(headers, projectId);
    const querySuffix = topic ? `?topic=${encodeURIComponent(topic)}` : '';
    const result = await this.aiEngine.request<unknown>({
      path: `/api/v1/projects/${encodeURIComponent(scope.projectId)}/mind-map${querySuffix}`,
      method: 'GET',
      headers: scope.bffHeaders,
    });

    const mapped = mapSagMindMapResponse(result.body);
    if (!mapped) {
      throw new BadGatewayException(
        'AI Engine returned an invalid mind map payload.',
      );
    }
    return mapped;
  }

  async generateMindMap(
    headers: AiChatRequestHeaders,
    projectId: string,
    input: AiChatMindMapInputDto,
  ): Promise<AiChatMindMapResponseDto> {
    const scope = await this.resolveActiveMindMapScope(headers, projectId);

    const result = await this.aiEngine.request<unknown>({
      path: `/api/v1/projects/${encodeURIComponent(scope.projectId)}/mind-map`,
      method: 'POST',
      headers: scope.bffHeaders,
      body: {
        ...(input.topic ? { topic: input.topic } : {}),
        ...(input.refresh !== undefined ? { refresh: input.refresh } : {}),
      },
    });

    const mapped = mapSagMindMapResponse(result.body);
    if (!mapped) {
      throw new BadGatewayException(
        'AI Engine returned an invalid mind map payload.',
      );
    }
    if (this.tokenUsage && !mapped.cached && mapped.generationMode === 'llm') {
      const actorId = scope.bffHeaders['X-Continuum-User-Id'] ?? '';
      const orgId = scope.bffHeaders['X-Continuum-Organization-Id'] ?? '';
      const targetProjId =
        scope.projectId === AI_CHAT_ALL_PROJECTS_ID ? null : scope.projectId;
      const rawBody =
        result.body && typeof result.body === 'object'
          ? (result.body as Record<string, unknown>)
          : {};
      const rawUsage =
        rawBody.usage && typeof rawBody.usage === 'object'
          ? (rawBody.usage as Record<string, unknown>)
          : null;
      const reportedIn = Number(
        rawUsage?.inputTokens ?? rawUsage?.input_tokens ?? 0,
      );
      const reportedCached = Number(
        rawUsage?.cachedTokens ?? rawUsage?.cached_tokens ?? 0,
      );
      const reportedOut = Number(
        rawUsage?.outputTokens ?? rawUsage?.output_tokens ?? 0,
      );
      const reportedCalls = Number(rawUsage?.calls ?? 1);
      const hasReported =
        (Number.isFinite(reportedIn) && reportedIn > 0) ||
        (Number.isFinite(reportedCached) && reportedCached > 0) ||
        (Number.isFinite(reportedOut) && reportedOut > 0);
      void this.tokenUsage.recordUsageEvent({
        organizationId: orgId,
        projectId: targetProjId,
        userId: actorId,
        taskKind: 'mind_map',
        inputTokens: hasReported ? Math.max(0, Math.round(reportedIn)) : 1420,
        cacheReadTokens: hasReported
          ? Math.max(0, Math.round(reportedCached))
          : 860,
        outputTokens: hasReported ? Math.max(0, Math.round(reportedOut)) : 640,
        calls:
          Number.isFinite(reportedCalls) && reportedCalls > 0
            ? Math.round(reportedCalls)
            : 1,
      });
    }
    return mapped;
  }

  private async resolveContinuumSourcesBatchFailClosed(params: {
    session: {
      organizationId: string;
      actorId: string;
      isLeader: boolean;
      isManager: boolean;
    };
    projectIds: readonly string[];
    sagDocumentIds: readonly string[];
    sagVersionNosByDocumentId?: ReadonlyMap<string, number>;
  }): Promise<
    Map<
      string,
      Awaited<
        ReturnType<WorkNotesService['resolveContinuumSourceBySagDocumentId']>
      >
    >
  > {
    const uniqueDocIds = Array.from(
      new Set(
        params.sagDocumentIds
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean),
      ),
    );
    const out = new Map<
      string,
      Awaited<
        ReturnType<WorkNotesService['resolveContinuumSourceBySagDocumentId']>
      >
    >();
    if (uniqueDocIds.length === 0 || !this.workNotes) {
      return out;
    }
    const viewer = {
      userId: params.session.actorId,
      isLeader: params.session.isLeader,
      isManager: params.session.isManager,
      isProjectMember: true,
    };
    try {
      if (
        typeof this.workNotes.resolveContinuumSourcesBySagDocumentIds ===
        'function'
      ) {
        return await this.workNotes.resolveContinuumSourcesBySagDocumentIds({
          organizationId: params.session.organizationId,
          projectIds: params.projectIds,
          sagDocumentIds: uniqueDocIds,
          sagVersionNosByDocumentId: params.sagVersionNosByDocumentId,
          viewer,
        });
      }
      if (
        typeof this.workNotes.resolveContinuumSourceBySagDocumentId ===
          'function' &&
        params.projectIds.length === 1
      ) {
        const singleProjectId = params.projectIds[0];
        const entries = await Promise.all(
          uniqueDocIds.map(async (sagDocumentId) => {
            const res =
              await this.workNotes!.resolveContinuumSourceBySagDocumentId({
                organizationId: params.session.organizationId,
                projectId: singleProjectId,
                sagDocumentId,
                sagVersionNo:
                  params.sagVersionNosByDocumentId?.get(sagDocumentId),
                viewer,
              });
            return [sagDocumentId, res] as const;
          }),
        );
        for (const [id, res] of entries) {
          out.set(id, res);
        }
        return out;
      }
      throw new Error('Continuum source resolver unavailable.');
    } catch {
      throw new ServiceUnavailableException({
        code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
        message: 'Unable to verify knowledge source authorization.',
      });
    }
  }

  private resolveKnowledgeUniverseTargetProjectId(
    session: {
      resolvedProjectId: string;
      allowedProjectIds: readonly string[];
    },
    bodyRecord: Record<string, unknown>,
    resourceLabel: string,
  ): string {
    const bodyProjectId =
      typeof bodyRecord.project_id === 'string'
        ? bodyRecord.project_id.trim()
        : '';
    if (session.resolvedProjectId !== AI_CHAT_ALL_PROJECTS_ID) {
      if (
        bodyProjectId &&
        bodyProjectId.toLowerCase() !== session.resolvedProjectId.toLowerCase()
      ) {
        throw new ForbiddenException({
          code: 'KNOWLEDGE_SOURCE_FORBIDDEN',
          message: `You do not have permission to view this ${resourceLabel}.`,
        });
      }
      return session.resolvedProjectId;
    }
    if (!bodyProjectId) {
      throw new ServiceUnavailableException({
        code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
        message: `Unable to determine project scope for ${resourceLabel}.`,
      });
    }
    const allowedLower = new Set(
      session.allowedProjectIds.map((id) => id.trim().toLowerCase()),
    );
    if (!allowedLower.has(bodyProjectId.toLowerCase())) {
      throw new ForbiddenException({
        code: 'KNOWLEDGE_SOURCE_FORBIDDEN',
        message: `You do not have permission to view this ${resourceLabel}.`,
      });
    }
    return bodyProjectId;
  }

  private isContinuumResolutionHidden(
    resolution:
      | Awaited<
          ReturnType<WorkNotesService['resolveContinuumSourceBySagDocumentId']>
        >
      | undefined,
  ): boolean {
    if (!resolution) return true;
    if (resolution.outcome === 'DENIED') return true;
    if (resolution.outcome === 'AUTHORIZED' && resolution.source.isRevoked) {
      return true;
    }
    return false;
  }

  async getKnowledgeUniverseOverview(
    headers: AiChatRequestHeaders,
    projectId: string,
  ): Promise<unknown> {
    const session = await this.resolveSagSession(headers, projectId);
    const { bearerHeaders, cacheKey } = session;
    const params = new URLSearchParams({
      project_id: projectId,
    });
    let body: unknown;
    try {
      const result = await this.aiEngine.request<unknown>({
        path: `/api/v1/universe/knowledge/overview?${params.toString()}`,
        method: 'GET',
        headers: bearerHeaders,
      });
      body = result.body;
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }

    if (
      body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Array.isArray((body as Record<string, unknown>).trees)
    ) {
      const bodyRecord = body as Record<string, unknown>;
      const allowedSet = new Set(
        (session.resolvedProjectId === AI_CHAT_ALL_PROJECTS_ID
          ? session.allowedProjectIds
          : [session.resolvedProjectId]
        ).map((id) => id.toLowerCase()),
      );
      const filteredTrees = (bodyRecord.trees as unknown[]).filter((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          return false;
        }
        const treeProjectId =
          typeof (entry as Record<string, unknown>).project_id === 'string'
            ? ((entry as Record<string, unknown>).project_id as string)
                .trim()
                .toLowerCase()
            : '';
        if (!treeProjectId) return true;
        return allowedSet.has(treeProjectId);
      });
      if (filteredTrees.length !== (bodyRecord.trees as unknown[]).length) {
        return {
          ...bodyRecord,
          trees: filteredTrees,
        };
      }
    }
    return body;
  }

  async getKnowledgeUniverseCluster(
    headers: AiChatRequestHeaders,
    projectId: string,
    query: Readonly<{
      treeVersion: string;
      nodeId: string;
      limit: number;
      cursor?: string;
      relatedTo?: string;
    }>,
  ): Promise<unknown> {
    const session = await this.resolveSagSession(headers, projectId);
    const { bearerHeaders, cacheKey } = session;
    const params = new URLSearchParams({
      project_id: projectId,
      tree_version: query.treeVersion,
      node_id: query.nodeId,
      limit: String(query.limit),
    });
    if (query.cursor) {
      params.set('cursor', query.cursor);
    }
    if (query.relatedTo) {
      params.set('related_to', query.relatedTo);
    }
    let body: unknown;
    try {
      const result = await this.aiEngine.request<unknown>({
        path: `/api/v1/universe/knowledge/cluster?${params.toString()}`,
        method: 'GET',
        headers: bearerHeaders,
      });
      body = result.body;
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }

    if (
      !this.workNotes ||
      (typeof this.workNotes.resolveContinuumSourcesBySagDocumentIds !==
        'function' &&
        typeof this.workNotes.resolveContinuumSourceBySagDocumentId !==
          'function') ||
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body)
    ) {
      return body;
    }

    const bodyRecord = body as Record<string, unknown>;
    const targetProjectId = this.resolveKnowledgeUniverseTargetProjectId(
      session,
      bodyRecord,
      'knowledge cluster',
    );

    const rawUnits = Array.isArray(bodyRecord.units) ? bodyRecord.units : [];
    const rawEdges = Array.isArray(bodyRecord.edges) ? bodyRecord.edges : [];
    const sagDocIds: string[] = [];
    const sagVersionNosByDocId = new Map<string, number>();

    for (const rawUnit of rawUnits) {
      if (!rawUnit || typeof rawUnit !== 'object' || Array.isArray(rawUnit)) {
        continue;
      }
      const unitRec = rawUnit as Record<string, unknown>;
      const docId =
        typeof unitRec.document_id === 'string'
          ? unitRec.document_id.trim()
          : '';
      if (docId) {
        sagDocIds.push(docId);
        if (
          typeof unitRec.version_no === 'number' &&
          Number.isFinite(unitRec.version_no) &&
          unitRec.version_no >= 1
        ) {
          sagVersionNosByDocId.set(docId, unitRec.version_no);
        }
      }
    }
    for (const rawEdge of rawEdges) {
      if (!rawEdge || typeof rawEdge !== 'object' || Array.isArray(rawEdge)) {
        continue;
      }
      const edgeRec = rawEdge as Record<string, unknown>;
      if (
        typeof edgeRec.source_document_id === 'string' &&
        edgeRec.source_document_id.trim()
      ) {
        sagDocIds.push(edgeRec.source_document_id.trim());
      }
      if (
        typeof edgeRec.target_document_id === 'string' &&
        edgeRec.target_document_id.trim()
      ) {
        sagDocIds.push(edgeRec.target_document_id.trim());
      }
    }

    const resolutions =
      sagDocIds.length > 0
        ? await this.resolveContinuumSourcesBatchFailClosed({
            session,
            projectIds: [targetProjectId],
            sagDocumentIds: sagDocIds,
            sagVersionNosByDocumentId: sagVersionNosByDocId,
          })
        : new Map<
            string,
            Awaited<
              ReturnType<
                WorkNotesService['resolveContinuumSourceBySagDocumentId']
              >
            >
          >();

    const removedUnitIds = new Set<string>();
    const filteredUnits: unknown[] = [];
    for (const rawUnit of rawUnits) {
      if (!rawUnit || typeof rawUnit !== 'object' || Array.isArray(rawUnit)) {
        continue;
      }
      const unitRec = rawUnit as Record<string, unknown>;
      const unitId = typeof unitRec.id === 'string' ? unitRec.id.trim() : '';
      const unitProjectId =
        typeof unitRec.project_id === 'string' ? unitRec.project_id.trim() : '';
      if (
        unitProjectId &&
        unitProjectId.toLowerCase() !== targetProjectId.toLowerCase()
      ) {
        if (unitId) removedUnitIds.add(unitId);
        continue;
      }
      const docId =
        typeof unitRec.document_id === 'string'
          ? unitRec.document_id.trim()
          : '';
      if (docId && this.isContinuumResolutionHidden(resolutions.get(docId))) {
        if (unitId) removedUnitIds.add(unitId);
        continue;
      }
      filteredUnits.push(rawUnit);
    }

    const filteredEdges = rawEdges.filter((rawEdge) => {
      if (!rawEdge || typeof rawEdge !== 'object' || Array.isArray(rawEdge)) {
        return false;
      }
      const edgeRec = rawEdge as Record<string, unknown>;
      const srcUnit =
        typeof edgeRec.source === 'string'
          ? edgeRec.source.trim()
          : typeof edgeRec.source_unit_id === 'string'
            ? edgeRec.source_unit_id.trim()
            : typeof edgeRec.from_id === 'string'
              ? edgeRec.from_id.trim()
              : '';
      const tgtUnit =
        typeof edgeRec.target === 'string'
          ? edgeRec.target.trim()
          : typeof edgeRec.target_unit_id === 'string'
            ? edgeRec.target_unit_id.trim()
            : typeof edgeRec.to_id === 'string'
              ? edgeRec.to_id.trim()
              : '';
      if (
        (srcUnit && removedUnitIds.has(srcUnit)) ||
        (tgtUnit && removedUnitIds.has(tgtUnit))
      ) {
        return false;
      }
      const srcDocId =
        typeof edgeRec.source_document_id === 'string'
          ? edgeRec.source_document_id.trim()
          : '';
      const tgtDocId =
        typeof edgeRec.target_document_id === 'string'
          ? edgeRec.target_document_id.trim()
          : '';
      if (
        (srcDocId &&
          this.isContinuumResolutionHidden(resolutions.get(srcDocId))) ||
        (tgtDocId &&
          this.isContinuumResolutionHidden(resolutions.get(tgtDocId)))
      ) {
        return false;
      }
      return true;
    });

    const removedUnitsCount = rawUnits.length - filteredUnits.length;
    const adjustedTotals: Record<string, unknown> = {};
    if (
      typeof bodyRecord.total === 'number' &&
      Number.isFinite(bodyRecord.total) &&
      removedUnitsCount > 0
    ) {
      adjustedTotals.total = Math.max(
        filteredUnits.length,
        bodyRecord.total - removedUnitsCount,
      );
    }
    if (
      typeof bodyRecord.total_units === 'number' &&
      Number.isFinite(bodyRecord.total_units) &&
      removedUnitsCount > 0
    ) {
      adjustedTotals.total_units = Math.max(
        filteredUnits.length,
        bodyRecord.total_units - removedUnitsCount,
      );
    }

    return {
      ...bodyRecord,
      units: filteredUnits,
      edges: filteredEdges,
      ...adjustedTotals,
    };
  }

  async getKnowledgeUniverseUnit(
    headers: AiChatRequestHeaders,
    projectId: string,
    unitId: string,
    treeVersion: string,
  ): Promise<unknown> {
    const session = await this.resolveSagSession(headers, projectId);
    const { bearerHeaders, cacheKey } = session;
    const params = new URLSearchParams({
      project_id: projectId,
      tree_version: treeVersion,
    });
    let body: unknown;
    try {
      const result = await this.aiEngine.request<unknown>({
        path: `/api/v1/universe/knowledge/units/${encodeURIComponent(unitId)}?${params.toString()}`,
        method: 'GET',
        headers: bearerHeaders,
      });
      body = result.body;
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }

    if (
      !this.workNotes ||
      typeof this.workNotes.resolveContinuumSourceBySagDocumentId !==
        'function' ||
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body)
    ) {
      return body;
    }

    const bodyRecord = body as Record<string, unknown>;
    const targetProjectId = this.resolveKnowledgeUniverseTargetProjectId(
      session,
      bodyRecord,
      'knowledge source',
    );
    const sagDocumentId =
      typeof bodyRecord.document_id === 'string'
        ? bodyRecord.document_id.trim()
        : '';
    if (!sagDocumentId) {
      return body;
    }

    const sagVersionNo =
      typeof bodyRecord.version_no === 'number' &&
      Number.isFinite(bodyRecord.version_no)
        ? bodyRecord.version_no
        : undefined;

    let resolution: Awaited<
      ReturnType<WorkNotesService['resolveContinuumSourceBySagDocumentId']>
    >;
    try {
      resolution = await this.workNotes.resolveContinuumSourceBySagDocumentId({
        organizationId: session.organizationId,
        projectId: targetProjectId,
        sagDocumentId,
        sagVersionNo,
        viewer: {
          userId: session.actorId,
          isLeader: session.isLeader,
          isManager: session.isManager,
          isProjectMember: true,
        },
      });
    } catch {
      throw new ServiceUnavailableException({
        code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
        message: 'Unable to verify knowledge source authorization.',
      });
    }

    if (resolution.outcome === 'DENIED') {
      throw new ForbiddenException({
        code: 'KNOWLEDGE_SOURCE_FORBIDDEN',
        message: 'You do not have permission to view this knowledge source.',
      });
    }

    if (resolution.outcome === 'AUTHORIZED' && resolution.source.isRevoked) {
      const continuumSource = resolution.source;
      // Do not leak revoked content or metadata even if SAG's universe snapshot cache is briefly stale.
      return {
        ...bodyRecord,
        label: '',
        heading: '',
        document_name: '',
        source_name: '',
        content: '',
        preview: '',
        entities: [],
        evidence: [],
        evidence_count: 0,
        synapses: [],
        cross_doc_synapse_count: 0,
        continuumSource: {
          kind: continuumSource.kind,
          id: continuumSource.id,
          ...(continuumSource.version !== undefined
            ? { version: continuumSource.version }
            : {}),
          ...(continuumSource.taskId ? { taskId: continuumSource.taskId } : {}),
          ...(continuumSource.status ? { status: continuumSource.status } : {}),
          isRevoked: true,
        },
      };
    }

    let sanitizedBody: Record<string, unknown> = bodyRecord;
    if (
      Array.isArray(bodyRecord.synapses) &&
      bodyRecord.synapses.length > 0 &&
      typeof this.workNotes.resolveContinuumSourcesBySagDocumentIds ===
        'function'
    ) {
      const synapseDocIds: string[] = [];
      for (const rawSyn of bodyRecord.synapses) {
        if (!rawSyn || typeof rawSyn !== 'object' || Array.isArray(rawSyn)) {
          continue;
        }
        const tDocId =
          typeof (rawSyn as Record<string, unknown>).target_document_id ===
          'string'
            ? (
                (rawSyn as Record<string, unknown>).target_document_id as string
              ).trim()
            : '';
        if (tDocId) synapseDocIds.push(tDocId);
      }
      if (synapseDocIds.length > 0) {
        const synResolutions =
          await this.resolveContinuumSourcesBatchFailClosed({
            session,
            projectIds: [targetProjectId],
            sagDocumentIds: synapseDocIds,
          });
        let removedCrossDoc = 0;
        const filteredSynapses = bodyRecord.synapses.filter((rawSyn) => {
          if (!rawSyn || typeof rawSyn !== 'object' || Array.isArray(rawSyn)) {
            return false;
          }
          const synRec = rawSyn as Record<string, unknown>;
          const tDocId =
            typeof synRec.target_document_id === 'string'
              ? synRec.target_document_id.trim()
              : '';
          if (
            tDocId &&
            this.isContinuumResolutionHidden(synResolutions.get(tDocId))
          ) {
            if (synRec.cross_document === true) {
              removedCrossDoc += 1;
            }
            return false;
          }
          return true;
        });
        if (filteredSynapses.length !== bodyRecord.synapses.length) {
          sanitizedBody = {
            ...bodyRecord,
            synapses: filteredSynapses,
            ...(typeof bodyRecord.cross_doc_synapse_count === 'number' &&
            Number.isFinite(bodyRecord.cross_doc_synapse_count) &&
            removedCrossDoc > 0
              ? {
                  cross_doc_synapse_count: Math.max(
                    0,
                    bodyRecord.cross_doc_synapse_count - removedCrossDoc,
                  ),
                }
              : {}),
          };
        }
      }
    }

    if (resolution.outcome === 'NOT_CONTINUUM_SOURCE') {
      return sanitizedBody;
    }

    return {
      ...sanitizedBody,
      continuumSource: resolution.source,
    };
  }

  async resolveKnowledgeUniverseReferences(
    headers: AiChatRequestHeaders,
    projectId: string,
    references: ReadonlyArray<{
      source_id: string;
      document_version_id?: string | null;
      search_unit_id?: string | null;
      block_id?: string | null;
    }>,
  ): Promise<unknown> {
    const session = await this.resolveSagSession(headers, projectId);
    const { bearerHeaders, cacheKey } = session;
    let body: unknown;
    try {
      const result = await this.aiEngine.request<unknown>({
        path: '/api/v1/universe/knowledge/resolve',
        method: 'POST',
        headers: bearerHeaders,
        body: { references },
      });
      body = result.body;
    } catch (error) {
      this.evictSessionIfAuthOrTransportError(cacheKey, error);
      throw error;
    }

    if (
      body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Array.isArray((body as Record<string, unknown>).matches)
    ) {
      const bodyRecord = body as Record<string, unknown>;
      const allowedSet = new Set(
        (session.resolvedProjectId === AI_CHAT_ALL_PROJECTS_ID
          ? session.allowedProjectIds
          : [session.resolvedProjectId]
        ).map((id) => id.toLowerCase()),
      );
      const filteredMatches = (bodyRecord.matches as unknown[]).filter(
        (entry) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            return false;
          }
          const matchProjectId =
            typeof (entry as Record<string, unknown>).project_id === 'string'
              ? ((entry as Record<string, unknown>).project_id as string)
                  .trim()
                  .toLowerCase()
              : '';
          if (!matchProjectId) return true;
          return allowedSet.has(matchProjectId);
        },
      );
      if (filteredMatches.length !== (bodyRecord.matches as unknown[]).length) {
        return {
          ...bodyRecord,
          matches: filteredMatches,
        };
      }
    }
    return body;
  }

  async searchKnowledge(
    headers: AiChatRequestHeaders,
    input: Readonly<{
      projectId: string;
      query: string;
      topK?: number;
      retrievalMode?: string;
      sourceIds?: string[];
    }>,
  ): Promise<{
    query: string;
    summary: string;
    answerStatus: string;
    noAnswerReason: string | null;
    degraded: boolean;
    degradedReason: string | null;
    sections: Array<{
      chunkId: string | null;
      searchUnitId: string | null;
      documentId: string | null;
      documentVersionId: string | null;
      documentName: string | null;
      versionNo: number | null;
      sectionPath: string | null;
      pageFrom: number | null;
      pageTo: number | null;
      heading: string;
      content: string;
      score: number;
      rank: number;
      sourceId: string | null;
      sourceName: string | null;
    }>;
    citations: Array<{
      n: number;
      documentId: string;
      documentVersionId: string;
      documentName: string;
      versionNo: number | null;
      chunkId: string;
      sectionPath: string | null;
      pageFrom: number;
      pageTo: number;
      heading: string;
      snippet: string;
      score: number;
      sourceId: string;
      sourceName: string | null;
    }>;
  }> {
    const trimmedQuery =
      typeof input.query === 'string' ? input.query.trim() : '';
    if (!trimmedQuery || trimmedQuery.length > 4000) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'query must be between 1 and 4000 characters.',
      });
    }

    let topK: number | undefined;
    if (input.topK !== undefined) {
      if (
        typeof input.topK !== 'number' ||
        !Number.isSafeInteger(input.topK) ||
        input.topK < 1 ||
        input.topK > 50
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: 'topK must be an integer between 1 and 50.',
        });
      }
      topK = input.topK;
    }

    const allowedModes = new Set([
      'EXACT',
      'LOCAL_FACTUAL',
      'ENTITY_RELATIONAL',
      'TEMPORAL',
      'GLOBAL_TOPIC',
      'MULTI_HOP',
    ]);
    let retrievalMode: string | undefined;
    if (input.retrievalMode !== undefined) {
      if (
        typeof input.retrievalMode !== 'string' ||
        !allowedModes.has(input.retrievalMode)
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message:
            'retrievalMode must be one of EXACT, LOCAL_FACTUAL, ENTITY_RELATIONAL, TEMPORAL, GLOBAL_TOPIC, MULTI_HOP.',
        });
      }
      retrievalMode = input.retrievalMode;
    }

    let sourceIds: string[] | undefined;
    if (input.sourceIds !== undefined) {
      if (
        !Array.isArray(input.sourceIds) ||
        input.sourceIds.length > 100 ||
        input.sourceIds.some(
          (id) =>
            typeof id !== 'string' ||
            id.trim().length < 1 ||
            id.trim().length > 128,
        )
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message:
            'sourceIds must be an array of at most 100 source identifiers.',
        });
      }
      const cleaned = input.sourceIds.map((id) => id.trim());
      if (cleaned.length > 0) {
        sourceIds = [...new Set(cleaned)];
      }
    }

    const session = await this.resolveSagSession(headers, input.projectId);
    const { bearerHeaders, cacheKey } = session;

    let result: { status: number; body: Record<string, unknown> };
    try {
      result = await this.aiEngine.request<Record<string, unknown>>({
        path: '/api/v1/search',
        method: 'POST',
        headers: bearerHeaders,
        body: {
          query: trimmedQuery,
          ...(topK !== undefined ? { top_k: topK } : {}),
          ...(retrievalMode !== undefined
            ? { retrieval_mode: retrievalMode }
            : {}),
          ...(sourceIds !== undefined ? { source_ids: sourceIds } : {}),
          save_exploration: false,
        },
      });
    } catch (error) {
      this.sessionCache.delete(cacheKey);
      throw error;
    }

    const payload =
      result.body && typeof result.body === 'object' ? result.body : null;
    if (!payload || !Array.isArray(payload.sections)) {
      throw new BadGatewayException(
        'AI Engine returned an invalid search payload.',
      );
    }

    const sections = payload.sections.flatMap((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
      const row = raw as Record<string, unknown>;
      return [
        {
          chunkId: typeof row.chunk_id === 'string' ? row.chunk_id : null,
          searchUnitId:
            typeof row.search_unit_id === 'string' ? row.search_unit_id : null,
          documentId:
            typeof row.document_id === 'string' ? row.document_id : null,
          documentVersionId:
            typeof row.document_version_id === 'string'
              ? row.document_version_id
              : null,
          documentName:
            typeof row.document_name === 'string' ? row.document_name : null,
          versionNo:
            typeof row.version_no === 'number' &&
            Number.isFinite(row.version_no)
              ? row.version_no
              : null,
          sectionPath:
            typeof row.section_path === 'string' ? row.section_path : null,
          pageFrom:
            typeof row.page_from === 'number' && Number.isFinite(row.page_from)
              ? row.page_from
              : null,
          pageTo:
            typeof row.page_to === 'number' && Number.isFinite(row.page_to)
              ? row.page_to
              : null,
          heading: typeof row.heading === 'string' ? row.heading : '',
          content: typeof row.content === 'string' ? row.content : '',
          score:
            typeof row.score === 'number' && Number.isFinite(row.score)
              ? row.score
              : 0,
          rank:
            typeof row.rank === 'number' && Number.isFinite(row.rank)
              ? row.rank
              : 0,
          sourceId: typeof row.source_id === 'string' ? row.source_id : null,
          sourceName:
            typeof row.source_name === 'string' ? row.source_name : null,
        },
      ];
    });

    const rawCitations = Array.isArray(payload.citations)
      ? payload.citations
      : [];
    const citations = rawCitations.flatMap((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
      const row = raw as Record<string, unknown>;
      return [
        {
          n: typeof row.n === 'number' && Number.isFinite(row.n) ? row.n : 0,
          documentId:
            typeof row.document_id === 'string' ? row.document_id : '',
          documentVersionId:
            typeof row.document_version_id === 'string'
              ? row.document_version_id
              : '',
          documentName:
            typeof row.document_name === 'string' ? row.document_name : '',
          versionNo:
            typeof row.version_no === 'number' &&
            Number.isFinite(row.version_no)
              ? row.version_no
              : null,
          chunkId: typeof row.chunk_id === 'string' ? row.chunk_id : '',
          sectionPath:
            typeof row.section_path === 'string' ? row.section_path : null,
          pageFrom:
            typeof row.page_from === 'number' && Number.isFinite(row.page_from)
              ? row.page_from
              : 1,
          pageTo:
            typeof row.page_to === 'number' && Number.isFinite(row.page_to)
              ? row.page_to
              : 1,
          heading: typeof row.heading === 'string' ? row.heading : '',
          snippet: typeof row.snippet === 'string' ? row.snippet : '',
          score:
            typeof row.score === 'number' && Number.isFinite(row.score)
              ? row.score
              : 0,
          sourceId: typeof row.source_id === 'string' ? row.source_id : '',
          sourceName:
            typeof row.source_name === 'string' ? row.source_name : null,
        },
      ];
    });

    let filteredSections = sections;
    let filteredCitations = citations;
    let aclFilteredCount = 0;

    if (
      this.workNotes &&
      (typeof this.workNotes.resolveContinuumSourcesBySagDocumentIds ===
        'function' ||
        typeof this.workNotes.resolveContinuumSourceBySagDocumentId ===
          'function')
    ) {
      const searchDocIds: string[] = [];
      const versionHints = new Map<string, number>();
      for (const sec of sections) {
        const docId = sec.documentId?.trim();
        if (docId) {
          searchDocIds.push(docId);
          if (typeof sec.versionNo === 'number' && sec.versionNo >= 1) {
            versionHints.set(docId, sec.versionNo);
          }
        }
      }
      for (const cit of citations) {
        const docId = cit.documentId.trim();
        if (docId) {
          searchDocIds.push(docId);
          if (typeof cit.versionNo === 'number' && cit.versionNo >= 1) {
            versionHints.set(docId, cit.versionNo);
          }
        }
      }
      if (searchDocIds.length > 0) {
        const scopeProjectIds =
          session.resolvedProjectId === AI_CHAT_ALL_PROJECTS_ID
            ? session.allowedProjectIds
            : [session.resolvedProjectId];
        const resolutions = await this.resolveContinuumSourcesBatchFailClosed({
          session,
          projectIds: scopeProjectIds,
          sagDocumentIds: searchDocIds,
          sagVersionNosByDocumentId: versionHints,
        });
        filteredSections = sections.filter((sec) => {
          const docId = sec.documentId?.trim();
          if (!docId) return true;
          return !this.isContinuumResolutionHidden(resolutions.get(docId));
        });
        filteredCitations = citations.filter((cit) => {
          const docId = cit.documentId.trim();
          if (!docId) return true;
          return !this.isContinuumResolutionHidden(resolutions.get(docId));
        });
        aclFilteredCount =
          sections.length -
          filteredSections.length +
          (citations.length - filteredCitations.length);
      }
    }

    return {
      query: typeof payload.query === 'string' ? payload.query : trimmedQuery,
      summary:
        aclFilteredCount > 0
          ? ''
          : typeof payload.summary === 'string'
            ? payload.summary
            : '',
      answerStatus:
        aclFilteredCount > 0
          ? filteredSections.length === 0
            ? 'no_answer'
            : 'skipped'
          : typeof payload.answer_status === 'string'
            ? payload.answer_status
            : 'skipped',
      noAnswerReason:
        typeof payload.no_answer_reason === 'string'
          ? payload.no_answer_reason
          : null,
      degraded: Boolean(payload.degraded) || aclFilteredCount > 0,
      degradedReason:
        aclFilteredCount > 0
          ? 'ACL_FILTERED'
          : typeof payload.degraded_reason === 'string'
            ? payload.degraded_reason
            : null,
      sections: filteredSections,
      citations: filteredCitations,
    };
  }

  async askKnowledgeQuestion(
    headers: AiChatRequestHeaders,
    input: Readonly<{
      projectId: string;
      query: string;
      threadId?: string;
      persistThread?: boolean;
    }>,
    signal?: AbortSignal,
  ): Promise<{
    threadId: string;
    threadPersisted: boolean;
    messageId: string | null;
    answer: string;
    answerStatus: string | null;
    citations: unknown[];
    retrievalSteps: unknown[];
  }> {
    const trimmedQuery =
      typeof input.query === 'string' ? input.query.trim() : '';
    if (!trimmedQuery || trimmedQuery.length > 4000) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'query must be between 1 and 4000 characters.',
      });
    }

    const createdEphemeralThread = input.threadId === undefined;
    let resolvedThreadId: string | undefined;
    if (!createdEphemeralThread) {
      const candidate =
        typeof input.threadId === 'string' ? input.threadId.trim() : '';
      if (!SAFE_ID_PATTERN.test(candidate)) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: 'threadId is invalid.',
        });
      }
      resolvedThreadId = candidate;
    }

    let askSucceeded = false;

    try {
      if (createdEphemeralThread) {
        const created = await this.createThread(headers, input.projectId, {
          title: trimmedQuery.slice(0, 80),
        });
        resolvedThreadId = created.id;
      }
      const threadId = resolvedThreadId!;

      const stream = await this.openAskStream(
        headers,
        input.projectId,
        threadId,
        { query: trimmedQuery, disableOperationalCapability: true },
        signal,
      );

      let streamedText = '';
      let completedAnswer = '';
      let messageId: string | null = null;
      let answerStatus: string | null = null;
      let citations: unknown[] = [];
      let retrievalSteps: unknown[] = [];

      for await (const frame of stream) {
        if (frame.event === 'delta' && typeof frame.data.text === 'string') {
          streamedText += frame.data.text;
        } else if (frame.event === 'completed') {
          if (typeof frame.data.content === 'string') {
            completedAnswer = frame.data.content;
          }
          if (typeof frame.data.messageId === 'string') {
            messageId = frame.data.messageId;
          }
          if (typeof frame.data.answerStatus === 'string') {
            answerStatus = frame.data.answerStatus;
          }
          if (Array.isArray(frame.data.citations)) {
            citations = frame.data.citations;
          }
          if (Array.isArray(frame.data.retrievalSteps)) {
            retrievalSteps = frame.data.retrievalSteps;
          }
        } else if (frame.event === 'failed') {
          throw new BadGatewayException({
            code:
              typeof frame.data.code === 'string'
                ? frame.data.code
                : 'AI_ASK_FAILED',
            message:
              typeof frame.data.message === 'string'
                ? frame.data.message
                : 'AI knowledge question failed.',
          });
        }
      }

      askSucceeded = true;

      return {
        threadId,
        threadPersisted:
          !createdEphemeralThread || input.persistThread === true,
        messageId,
        answer: completedAnswer || streamedText,
        answerStatus,
        citations,
        retrievalSteps,
      };
    } finally {
      const shouldKeepNewThread = input.persistThread === true && askSucceeded;
      if (createdEphemeralThread && resolvedThreadId && !shouldKeepNewThread) {
        await this.deleteThread(
          headers,
          input.projectId,
          resolvedThreadId,
        ).catch(() => undefined);
      }
    }
  }
}
