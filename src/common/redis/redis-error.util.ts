import { ServiceUnavailableException } from '@nestjs/common';

export const REDIS_UNAVAILABLE_CODE = 'REDIS_UNAVAILABLE';
export const REDIS_UNAVAILABLE_MESSAGE =
  'Service temporarily unavailable. Please retry shortly.';

const REDIS_ERROR_NAMES = new Set([
  'MaxRetriesPerRequestError',
  'ClusterAllFailedError',
]);

const REDIS_MESSAGE_PATTERNS: readonly RegExp[] = [
  /enableOfflineQueue/i,
  /Reached the max retries per request limit/i,
  /^Connection is closed\.?$/i,
  /^Command timed out\.?$/i,
  /^Connect timeout\.?$/i,
  /Failed to refresh slots cache/i,
  /All sentinels are unreachable/i,
  /^(?:LOADING|MASTERDOWN|CLUSTERDOWN|TRYAGAIN|READONLY)\b/,
];

const SOCKET_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

const REDIS_CONTEXT_PATTERN =
  /(?:ioredis|redis-connection|redis\.service|run-capability\.store|redis_unavailable|\bredis\b)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function collectContextString(error: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof error.name === 'string') parts.push(error.name);
  if (typeof error.message === 'string') parts.push(error.message);
  if (typeof error.stack === 'string') parts.push(error.stack);
  return parts.join('\n');
}

function inspectRedisError(
  error: unknown,
  inheritedRedisContext: boolean,
  seen: Set<unknown>,
  depth: number,
): boolean {
  if (!error || depth > 4 || seen.has(error)) {
    return false;
  }
  seen.add(error);

  if (typeof error === 'string') {
    return REDIS_MESSAGE_PATTERNS.some((pattern) => pattern.test(error.trim()));
  }

  if (!isRecord(error)) {
    return false;
  }

  const name = typeof error.name === 'string' ? error.name : '';
  const message = typeof error.message === 'string' ? error.message.trim() : '';
  const code = typeof error.code === 'string' ? error.code.toUpperCase() : '';
  const hasRedisContext =
    inheritedRedisContext ||
    REDIS_CONTEXT_PATTERN.test(collectContextString(error));

  if (REDIS_ERROR_NAMES.has(name)) {
    return true;
  }

  if (
    message &&
    REDIS_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
  ) {
    return true;
  }

  if (code && SOCKET_ERROR_CODES.has(code) && hasRedisContext) {
    return true;
  }

  const nested: unknown[] = [];
  if (error.cause !== undefined) nested.push(error.cause);
  if (error.lastError !== undefined) nested.push(error.lastError);
  if (Array.isArray(error.errors)) {
    for (const item of error.errors as unknown[]) nested.push(item);
  }
  if (Array.isArray(error.previousErrors)) {
    for (const item of error.previousErrors as unknown[]) nested.push(item);
  }

  for (const child of nested) {
    if (inspectRedisError(child, hasRedisContext, seen, depth + 1)) {
      return true;
    }
  }

  return false;
}

/**
 * Identifies transport, offline-queue, timeout, and cluster-outage errors raised
 * by ioredis so HTTP endpoints fail closed with HTTP 503 instead of HTTP 500
 * (H-05). Never swallows errors or permits fail-open auth bypass.
 */
export function isRedisUnavailableError(error: unknown): boolean {
  return inspectRedisError(error, false, new Set<unknown>(), 0);
}

export function createRedisUnavailableException(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    code: REDIS_UNAVAILABLE_CODE,
    message: REDIS_UNAVAILABLE_MESSAGE,
  });
}
