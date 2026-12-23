import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  getCurrentRequestId,
  getCurrentTraceparent,
} from '../../common/http/request-context';
import type {
  AiEngineClient,
  AiEngineHttpMethod,
  AiEngineRequest,
  AiEngineResponse,
  AiEngineStreamRequest,
  AiEngineStreamResponse,
} from './ai-engine.port';

const AGENT_ID_SEGMENT = '[A-Za-z0-9_-]{1,64}';
const THREAD_ID_SEGMENT = '[A-Za-z0-9_-]{1,64}';
const MESSAGE_ID_SEGMENT = '[A-Za-z0-9_-]{1,64}';
const PROJECT_ID_SEGMENT = '[A-Za-z0-9_-]{1,64}';
const RESOLUTION_ID_SEGMENT = '[A-Za-z0-9_-]{1,64}';
const SHARE_ID_SEGMENT = '[A-Za-z0-9_-]{1,64}';

const AGENT_THREADS_COLLECTION_PATTERN = new RegExp(
  `^/api/v1/agents/${AGENT_ID_SEGMENT}/threads$`,
);
const AGENT_THREAD_ITEM_PATTERN = new RegExp(
  `^/api/v1/agents/${AGENT_ID_SEGMENT}/threads/${THREAD_ID_SEGMENT}$`,
);
const AGENT_THREAD_MESSAGES_PATTERN = new RegExp(
  `^/api/v1/agents/${AGENT_ID_SEGMENT}/threads/${THREAD_ID_SEGMENT}/messages$`,
);
const AGENT_THREAD_ASK_PATTERN = new RegExp(
  `^/api/v1/agents/${AGENT_ID_SEGMENT}/threads/${THREAD_ID_SEGMENT}/ask$`,
);
const AGENT_MESSAGE_FEEDBACK_PATTERN = new RegExp(
  `^/api/v1/agents/${AGENT_ID_SEGMENT}/threads/${THREAD_ID_SEGMENT}/messages/${MESSAGE_ID_SEGMENT}/feedback$`,
);
const AGENT_MESSAGE_SHARES_PATTERN = new RegExp(
  `^/api/v1/agents/${AGENT_ID_SEGMENT}/threads/${THREAD_ID_SEGMENT}/messages/${MESSAGE_ID_SEGMENT}/shares$`,
);
const AGENT_MESSAGE_BRANCH_PATTERN = new RegExp(
  `^/api/v1/agents/${AGENT_ID_SEGMENT}/threads/${THREAD_ID_SEGMENT}/messages/${MESSAGE_ID_SEGMENT}/branch$`,
);
const AGENT_MESSAGE_REGENERATE_PATTERN = new RegExp(
  `^/api/v1/agents/${AGENT_ID_SEGMENT}/threads/${THREAD_ID_SEGMENT}/messages/${MESSAGE_ID_SEGMENT}/regenerate$`,
);
const PROJECT_SHARE_ITEM_PATTERN = new RegExp(
  `^/api/v1/projects/${PROJECT_ID_SEGMENT}/shares/${SHARE_ID_SEGMENT}$`,
);
const PROJECT_MIND_MAP_PATTERN = new RegExp(
  `^/api/v1/projects/${PROJECT_ID_SEGMENT}/mind-map$`,
);
const PROJECT_CONFLICTS_COLLECTION_PATTERN = new RegExp(
  `^/api/v1/projects/${PROJECT_ID_SEGMENT}/conflicts$`,
);
const PROJECT_CONFLICT_ACTION_PATTERN = new RegExp(
  `^/api/v1/projects/${PROJECT_ID_SEGMENT}/conflicts/${RESOLUTION_ID_SEGMENT}/(?:resolve|reopen)$`,
);
const PLATFORM_AI_FEEDBACK_PATH = '/api/v1/platform/ai/feedback';
const UNIVERSE_KNOWLEDGE_OVERVIEW_PATH = '/api/v1/universe/knowledge/overview';
const UNIVERSE_KNOWLEDGE_CLUSTER_PATH = '/api/v1/universe/knowledge/cluster';
const UNIVERSE_KNOWLEDGE_UNIT_PATTERN =
  /^\/api\/v1\/universe\/knowledge\/units\/[A-Za-z0-9_.:%-]{1,128}$/;
const UNIVERSE_KNOWLEDGE_RESOLVE_PATH = '/api/v1/universe/knowledge/resolve';
const DM_ASSISTANT_ANSWER_PATH = '/api/v1/internal/dm-assistant/answer';

function isAnswerActionClientValidatedRoute(pathname: string): boolean {
  return (
    AGENT_MESSAGE_FEEDBACK_PATTERN.test(pathname) ||
    AGENT_MESSAGE_SHARES_PATTERN.test(pathname) ||
    AGENT_MESSAGE_BRANCH_PATTERN.test(pathname) ||
    AGENT_MESSAGE_REGENERATE_PATTERN.test(pathname) ||
    PROJECT_SHARE_ITEM_PATTERN.test(pathname) ||
    PROJECT_MIND_MAP_PATTERN.test(pathname) ||
    pathname === PLATFORM_AI_FEEDBACK_PATH
  );
}

function isProjectConflictRoute(pathname: string): boolean {
  return (
    PROJECT_CONFLICTS_COLLECTION_PATTERN.test(pathname) ||
    PROJECT_CONFLICT_ACTION_PATTERN.test(pathname)
  );
}

function hasRawTraversal(rawPath: string): boolean {
  const pathPart = rawPath.split('?')[0] ?? '';
  return (
    !rawPath.startsWith('/') ||
    rawPath.startsWith('//') ||
    pathPart.split('/').some((seg) => seg === '.' || seg === '..') ||
    /%2e/i.test(pathPart) ||
    /%2f/i.test(pathPart) ||
    /\\/.test(pathPart)
  );
}

function isAllowedJsonRoute(
  method: AiEngineHttpMethod,
  pathname: string,
): boolean {
  if (method === 'POST' && pathname === '/api/v1/auth/continuum-login') {
    return true;
  }
  if (method === 'GET' && pathname.startsWith('/api/v1/projects/')) {
    return true;
  }
  if (
    method === 'POST' &&
    /^\/api\/v1\/projects\/[^/]+\/handover\/assist$/.test(pathname)
  ) {
    return true;
  }
  if (method === 'GET' && pathname === '/api/v1/agents/default') {
    return true;
  }
  if (
    (method === 'GET' || method === 'POST') &&
    AGENT_THREADS_COLLECTION_PATTERN.test(pathname)
  ) {
    return true;
  }
  if (
    (method === 'PATCH' || method === 'DELETE') &&
    AGENT_THREAD_ITEM_PATTERN.test(pathname)
  ) {
    return true;
  }
  if (method === 'GET' && AGENT_THREAD_MESSAGES_PATTERN.test(pathname)) {
    return true;
  }
  if (
    (method === 'GET' || method === 'PUT' || method === 'DELETE') &&
    AGENT_MESSAGE_FEEDBACK_PATTERN.test(pathname)
  ) {
    return true;
  }
  if (method === 'POST' && AGENT_MESSAGE_SHARES_PATTERN.test(pathname)) {
    return true;
  }
  if (method === 'POST' && AGENT_MESSAGE_BRANCH_PATTERN.test(pathname)) {
    return true;
  }
  if (method === 'DELETE' && PROJECT_SHARE_ITEM_PATTERN.test(pathname)) {
    return true;
  }
  if (method === 'POST' && PROJECT_MIND_MAP_PATTERN.test(pathname)) {
    return true;
  }
  if (method === 'POST' && PROJECT_CONFLICT_ACTION_PATTERN.test(pathname)) {
    return true;
  }
  if (method === 'GET' && pathname === PLATFORM_AI_FEEDBACK_PATH) {
    return true;
  }
  if (
    method === 'GET' &&
    (pathname === UNIVERSE_KNOWLEDGE_OVERVIEW_PATH ||
      pathname === UNIVERSE_KNOWLEDGE_CLUSTER_PATH ||
      UNIVERSE_KNOWLEDGE_UNIT_PATTERN.test(pathname))
  ) {
    return true;
  }
  if (method === 'POST' && pathname === UNIVERSE_KNOWLEDGE_RESOLVE_PATH) {
    return true;
  }
  if (method === 'POST' && pathname === '/api/v1/search') {
    return true;
  }
  if (method === 'POST' && pathname === DM_ASSISTANT_ANSWER_PATH) {
    return true;
  }
  return false;
}

function requiresBffServiceToken(
  pathname: string,
  method: AiEngineHttpMethod,
  captureRequested: boolean,
): boolean {
  return (
    pathname === '/api/v1/auth/continuum-login' ||
    pathname.startsWith('/api/v1/projects/') ||
    pathname === PLATFORM_AI_FEEDBACK_PATH ||
    (method === 'POST' && pathname === DM_ASSISTANT_ANSWER_PATH) ||
    (captureRequested &&
      method === 'POST' &&
      AGENT_THREAD_ASK_PATTERN.test(pathname)) ||
    ((method === 'PUT' || method === 'DELETE') &&
      AGENT_MESSAGE_FEEDBACK_PATTERN.test(pathname)) ||
    (method === 'POST' &&
      (AGENT_MESSAGE_SHARES_PATTERN.test(pathname) ||
        AGENT_MESSAGE_BRANCH_PATTERN.test(pathname) ||
        AGENT_MESSAGE_REGENERATE_PATTERN.test(pathname)))
  );
}

@Injectable()
export class HttpAiEngineClient implements AiEngineClient {
  constructor(private readonly config: ConfigService) {}

  private resolveTarget(rawPath: string): {
    target: URL;
    routePathname: string;
    serviceToken: string;
  } {
    const baseUrl = this.config.get<string>('SAG_API_BASE_URL')?.trim();
    const serviceToken = this.config.get<string>('SAG_BFF_SERVICE_TOKEN');
    if (!baseUrl || !serviceToken) {
      throw new ServiceUnavailableException({
        code: 'AI_ENGINE_NOT_CONFIGURED',
        message: 'AI Engine is not configured.',
      });
    }

    if (hasRawTraversal(rawPath)) {
      throw new BadGatewayException('AI Engine path is not allowed.');
    }

    const base = new URL(baseUrl);
    if (base.username || base.password || base.search || base.hash) {
      throw new BadGatewayException('AI Engine base URL is invalid.');
    }
    const basePrefix = base.pathname.replace(/\/+$/, '');
    const routeProbe = new URL(rawPath, 'http://sag.internal');
    const routePathname = routeProbe.pathname;
    const target = new URL(
      `${basePrefix}${routePathname}${routeProbe.search}`,
      `${base.origin}/`,
    );
    if (target.origin !== base.origin) {
      throw new BadGatewayException('AI Engine path is not allowed.');
    }
    return { target, routePathname, serviceToken };
  }

  async request<TResponse>(
    request: AiEngineRequest,
  ): Promise<AiEngineResponse<TResponse>> {
    const { target, routePathname, serviceToken } = this.resolveTarget(
      request.path,
    );
    if (!isAllowedJsonRoute(request.method, routePathname)) {
      throw new BadGatewayException('AI Engine path is not allowed.');
    }

    const headers = new Headers(request.headers);
    const activeRequestId = getCurrentRequestId();
    if (activeRequestId && !headers.has('X-Request-Id')) {
      headers.set('X-Request-Id', activeRequestId);
    }
    const activeTraceparent = getCurrentTraceparent();
    if (activeTraceparent && !headers.has('traceparent')) {
      headers.set('traceparent', activeTraceparent);
    }
    if (
      requiresBffServiceToken(
        routePathname,
        request.method,
        headers.get('X-Continuum-Rag-Trace') === '1',
      )
    ) {
      headers.set('X-SAG-BFF-Service-Token', serviceToken);
    } else {
      headers.delete('X-SAG-BFF-Service-Token');
    }
    headers.set('Accept', 'application/json');
    if (request.body !== undefined) {
      headers.set('Content-Type', 'application/json');
    }

    const backendTimeoutMs =
      this.config.getOrThrow<number>('BACKEND_TIMEOUT_MS');
    const isMindMapGenerate =
      request.method === 'POST' && PROJECT_MIND_MAP_PATTERN.test(routePathname);
    const isHandoverAssist =
      request.method === 'POST' &&
      /^\/api\/v1\/projects\/[^/]+\/handover\/assist$/.test(routePathname);
    const isSagSearch =
      request.method === 'POST' && routePathname === '/api/v1/search';
    const isKnowledgeUniverse = routePathname.startsWith(
      '/api/v1/universe/knowledge/',
    );
    const isDmAssistantAnswer =
      request.method === 'POST' && routePathname === DM_ASSISTANT_ANSWER_PATH;
    const configuredDmTimeout = Number(
      this.config.get<number | string>('CHAT_DM_ASSISTANT_SAG_TIMEOUT_MS'),
    );
    const dmAssistantTimeoutMs =
      Number.isFinite(configuredDmTimeout) && configuredDmTimeout >= 5_000
        ? Math.min(90_000, Math.floor(configuredDmTimeout))
        : 45_000;
    const requestTimeoutMs = isDmAssistantAnswer
      ? Math.max(backendTimeoutMs, dmAssistantTimeoutMs)
      : isMindMapGenerate
        ? Math.max(
            backendTimeoutMs,
            this.config.get<number>('SAG_CHAT_STREAM_TIMEOUT_MS') ?? 60_000,
          )
        : isHandoverAssist || isSagSearch
          ? Math.max(
              backendTimeoutMs,
              this.config.get<number>('SAG_LLM_TIMEOUT_MS') ?? 90_000,
            )
          : isKnowledgeUniverse
            ? Math.max(
                backendTimeoutMs,
                this.config.get<number>('SAG_UNIVERSE_TIMEOUT_MS') ?? 60_000,
              )
            : backendTimeoutMs;

    const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeoutSignal])
      : timeoutSignal;

    let response: Response;
    try {
      response = await fetch(target, {
        method: request.method,
        headers,
        ...(request.body === undefined
          ? {}
          : { body: JSON.stringify(request.body) }),
        cache: 'no-store',
        redirect: 'error',
        signal,
      });
    } catch (error) {
      if (request.signal?.aborted) {
        throw new ServiceUnavailableException({
          code: 'AI_ENGINE_REQUEST_ABORTED',
          message: 'AI Engine request was cancelled.',
        });
      }
      if (
        timeoutSignal.aborted ||
        (error instanceof Error && error.name === 'TimeoutError')
      ) {
        throw new GatewayTimeoutException({
          code: 'AI_ENGINE_TIMEOUT',
          message: 'AI Engine request timed out.',
        });
      }
      throw new ServiceUnavailableException({
        code: 'AI_ENGINE_UNAVAILABLE',
        message: 'AI Engine is unavailable.',
      });
    }

    if (response.status === 204) {
      return { status: 204, body: undefined as TResponse };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new BadGatewayException('AI Engine returned an invalid response.');
    }
    if (!response.ok) {
      this.throwSafeHttpError(response.status, routePathname);
    }
    return { status: response.status, body: body as TResponse };
  }

  async requestStream(
    request: AiEngineStreamRequest,
  ): Promise<AiEngineStreamResponse> {
    const { target, routePathname, serviceToken } = this.resolveTarget(
      request.path,
    );
    if (
      request.method !== 'POST' ||
      (!AGENT_THREAD_ASK_PATTERN.test(routePathname) &&
        !AGENT_MESSAGE_REGENERATE_PATTERN.test(routePathname))
    ) {
      throw new BadGatewayException('AI Engine stream path is not allowed.');
    }

    const headers = new Headers(request.headers);
    const activeRequestId = getCurrentRequestId();
    if (activeRequestId && !headers.has('X-Request-Id')) {
      headers.set('X-Request-Id', activeRequestId);
    }
    const activeTraceparent = getCurrentTraceparent();
    if (activeTraceparent && !headers.has('traceparent')) {
      headers.set('traceparent', activeTraceparent);
    }
    if (
      requiresBffServiceToken(
        routePathname,
        request.method,
        headers.get('X-Continuum-Rag-Trace') === '1',
      )
    ) {
      headers.set('X-SAG-BFF-Service-Token', serviceToken);
    } else {
      headers.delete('X-SAG-BFF-Service-Token');
    }
    headers.set('Accept', 'text/event-stream');
    if (request.body !== undefined) {
      headers.set('Content-Type', 'application/json');
    }

    const streamTimeoutMs =
      this.config.get<number>('SAG_CHAT_STREAM_TIMEOUT_MS') ?? 120000;
    const timeoutSignal = AbortSignal.timeout(streamTimeoutMs);
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeoutSignal])
      : timeoutSignal;

    let response: Response;
    try {
      response = await fetch(target, {
        method: request.method,
        headers,
        ...(request.body === undefined
          ? {}
          : { body: JSON.stringify(request.body) }),
        cache: 'no-store',
        redirect: 'error',
        signal,
      });
    } catch (error) {
      if (request.signal?.aborted) {
        throw error instanceof Error
          ? error
          : new Error('AI Engine stream aborted by caller.');
      }
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new GatewayTimeoutException({
          code: 'AI_ENGINE_TIMEOUT',
          message: 'AI Engine stream timed out.',
        });
      }
      throw new ServiceUnavailableException({
        code: 'AI_ENGINE_UNAVAILABLE',
        message: 'AI Engine is unavailable.',
      });
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      this.throwSafeHttpError(response.status, routePathname);
    }

    if (!response.body) {
      throw new BadGatewayException(
        'AI Engine returned an empty event stream.',
      );
    }

    return {
      status: response.status,
      contentType: response.headers.get('content-type'),
      stream: response.body,
    };
  }

  private throwSafeHttpError(status: number, routePathname: string): never {
    if (isProjectConflictRoute(routePathname)) {
      if (status === 404) {
        throw new HttpException(
          {
            code: 'CONFLICT_NOT_FOUND',
            message: 'Requested knowledge conflict was not found.',
          },
          404,
        );
      }
      if (status === 409) {
        throw new ConflictException({
          code: 'CONFLICT_STATE_ERROR',
          message: 'Knowledge conflict cannot be updated in its current state.',
        });
      }
      if (status === 400) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: 'Conflict request validation failed.',
        });
      }
      if (status === 422) {
        throw new UnprocessableEntityException({
          code: 'VALIDATION_FAILED',
          message: 'Conflict request validation failed.',
        });
      }
    }
    if (status === 404) {
      throw new HttpException(
        {
          code: 'AI_CHAT_RESOURCE_NOT_FOUND',
          message: 'Requested AI chat resource was not found.',
        },
        404,
      );
    }
    if (status === 409) {
      throw new HttpException(
        {
          code: 'AI_CHAT_CONFLICT',
          message:
            'Another AI generation is already active in this conversation.',
        },
        409,
      );
    }
    if (status === 400 && isAnswerActionClientValidatedRoute(routePathname)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Request could not be processed for the target AI answer.',
      });
    }
    if (status === 429) {
      throw new HttpException(
        {
          code: 'AI_ENGINE_RATE_LIMITED',
          message: 'AI Engine rate limit exceeded. Please retry shortly.',
        },
        429,
      );
    }
    if (status === 401 || status === 403) {
      throw new BadGatewayException({
        code: 'AI_ENGINE_AUTH_FAILED',
        message: 'AI Engine authentication failed.',
      });
    }
    if (status < 500) {
      throw new BadGatewayException({
        code: 'AI_ENGINE_REQUEST_FAILED',
        message: 'AI Engine rejected the upstream request.',
      });
    }
    if (
      status === 503 &&
      (PROJECT_MIND_MAP_PATTERN.test(routePathname) ||
        routePathname === DM_ASSISTANT_ANSWER_PATH ||
        routePathname === '/api/v1/search')
    ) {
      throw new ServiceUnavailableException({
        code: 'AI_ENGINE_UNAVAILABLE',
        message: 'AI Engine is temporarily unavailable.',
      });
    }
    throw new BadGatewayException({
      code: 'AI_ENGINE_UPSTREAM_ERROR',
      message: 'AI Engine request failed.',
    });
  }
}
