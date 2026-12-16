import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  isRedisUnavailableError,
  REDIS_UNAVAILABLE_CODE,
  REDIS_UNAVAILABLE_MESSAGE,
} from '../redis/redis-error.util';
import { REQUEST_ID_HEADER } from './request-id.middleware';

type RecordValue = Record<string, unknown>;
type RequestWithId = Request & { requestId?: string };

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null;
}

function redactSecrets(input: string): string {
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(
      /(password|secret|token|apikey|api_key|authorization|cookie)\s*[:=]\s*[^\s,;}"']+/gi,
      '$1=[REDACTED]',
    )
    .replace(/mongodb(?:\+srv)?:\/\/[^\s"'`]+/gi, 'mongodb://[REDACTED]');
}

function sanitizePath(rawPath: string | undefined): string {
  if (!rawPath) return 'unknown';
  const withoutQuery = rawPath.split('?')[0] ?? rawPath;
  return withoutQuery.slice(0, 256);
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function isMcpRequestPath(request: Request | undefined): boolean {
  const rawUrl = request?.originalUrl ?? request?.url ?? '';
  const pathname = trimTrailingSlashes(rawUrl.split('?')[0] ?? '');
  return pathname === '/api/v1/mcp' || pathname === '/internal/mcp';
}

function isBodyParseException(
  exception: unknown,
  status: number,
  body: RecordValue | undefined,
  message: string,
): boolean {
  if (exception instanceof SyntaxError) {
    return true;
  }
  if (
    isRecord(exception) &&
    (exception.type === 'entity.parse.failed' ||
      exception.cause instanceof SyntaxError)
  ) {
    return true;
  }
  return (
    status === 400 &&
    typeof body?.code !== 'string' &&
    /JSON|Unexpected token|Unexpected end|Expected\s+['",}\]]|position\s+\d+/i.test(
      message,
    )
  );
}

@Catch()
export class StructuredExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(StructuredExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<RequestWithId>();
    const response = http.getResponse<Response>();
    const redisUnavailable =
      !(exception instanceof HttpException) &&
      !(exception instanceof SyntaxError) &&
      isRedisUnavailableError(exception);
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : exception instanceof SyntaxError
          ? HttpStatus.BAD_REQUEST
          : redisUnavailable
            ? HttpStatus.SERVICE_UNAVAILABLE
            : HttpStatus.INTERNAL_SERVER_ERROR;
    const exceptionBody =
      exception instanceof HttpException ? exception.getResponse() : undefined;
    const body = isRecord(exceptionBody) ? exceptionBody : undefined;
    const rawMessage = body?.message;
    const message = redisUnavailable
      ? REDIS_UNAVAILABLE_MESSAGE
      : Array.isArray(rawMessage)
        ? 'Request validation failed'
        : typeof rawMessage === 'string'
          ? rawMessage
          : status >= 500
            ? 'Internal server error'
            : 'Request failed';

    if (isMcpRequestPath(request)) {
      if (status === 401) {
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('WWW-Authenticate', 'Bearer realm="continuum-mcp"');
        response.status(HttpStatus.UNAUTHORIZED).json({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32001,
            message: 'Authentication required.',
          },
        });
        return;
      }

      if (isBodyParseException(exception, status, body, message)) {
        response.setHeader('Cache-Control', 'no-store');
        response.status(HttpStatus.BAD_REQUEST).json({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32700,
            message: 'Parse error: Invalid JSON payload.',
          },
        });
        return;
      }
    }
    const requestId =
      request.requestId ??
      response.getHeader(REQUEST_ID_HEADER)?.toString() ??
      'unknown';
    const code = redisUnavailable
      ? REDIS_UNAVAILABLE_CODE
      : typeof body?.code === 'string'
        ? body.code
        : `HTTP_${status}`;

    if (status >= 500) {
      const errorObj = exception instanceof Error ? exception : undefined;
      const logPayload = {
        timestamp: new Date().toISOString(),
        level: 'error',
        event: 'http_unhandled_exception',
        requestId,
        method: request.method ?? 'UNKNOWN',
        path: sanitizePath(request.originalUrl ?? request.url),
        status,
        code,
        errorName: errorObj?.name ?? typeof exception,
        message: redactSecrets(
          errorObj?.message ??
            (typeof exception === 'string' ? exception : 'Unhandled exception'),
        ),
        ...(errorObj?.stack ? { stack: redactSecrets(errorObj.stack) } : {}),
      };
      this.logger.error(JSON.stringify(logPayload));
    }

    if (response.headersSent) {
      if (!response.writableEnded) {
        response.end();
      }
      return;
    }

    if (code === 'RETRY_LATER' || code === REDIS_UNAVAILABLE_CODE) {
      response.setHeader('Retry-After', '1');
    }
    if (code === REDIS_UNAVAILABLE_CODE) {
      response.setHeader('Cache-Control', 'no-store');
    }

    response.status(status).json({
      code,
      message,
      details:
        status >= 500
          ? {}
          : Array.isArray(rawMessage)
            ? { messages: rawMessage }
            : (body?.details ?? {}),
      requestId,
    });
  }
}
