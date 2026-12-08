import {
  Controller,
  Delete,
  GatewayTimeoutException,
  Get,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import {
  buildSafeInternalProxyUrl,
  collectForwardedRequestHeaders,
} from './gateway-proxy.util';

const requestHeaders = [
  'accept',
  'authorization',
  'content-type',
  'cookie',
  'x-csrf-token',
  'x-expected-organization-id',
  'x-organization-id',
  'x-request-id',
  'traceparent',
] as const;

const responseHeaders = [
  'cache-control',
  'content-type',
  'location',
  'retry-after',
  'www-authenticate',
  'x-request-id',
] as const;

const MEETING_LOCK_OPERATION_MIN_TIMEOUT_MS = 15_000;

/**
 * G28-1: Expose the 8 public Meet API routes through GatewayModule while
 * intentionally excluding loopback-only `POST internal/meetings/:meetingId/javis/ask`.
 */
@Controller('meetings')
export class GatewayMeetingController {
  constructor(private readonly config: ConfigService) {}

  @Get('projects/:projectId')
  listMeetings(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId')
  createMeeting(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('webhook')
  receiveWebhook(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response, {
      rawWebhook: true,
      lockOperation: true,
    });
  }

  @Get(':meetingId')
  getMeeting(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response, { lockOperation: true });
  }

  @Post(':meetingId/join')
  joinMeeting(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response, { lockOperation: true });
  }

  @Post(':meetingId/end')
  endMeeting(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response, { lockOperation: true });
  }

  @Post(':meetingId/javis')
  inviteJavis(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response, { lockOperation: true });
  }

  @Delete(':meetingId/javis')
  removeJavis(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response, { lockOperation: true });
  }

  private resolveUpstreamBaseUrl(): string {
    if (typeof this.config.get === 'function') {
      const configuredMeeting = this.config
        .get<string>('MEETING_SERVICE_URL')
        ?.trim();
      if (configuredMeeting && configuredMeeting.length > 0) {
        return configuredMeeting;
      }
      const configuredAiEngine = this.config
        .get<string>('AI_ENGINE_SERVICE_URL')
        ?.trim();
      if (configuredAiEngine && configuredAiEngine.length > 0) {
        return configuredAiEngine;
      }
    }
    return this.config.getOrThrow<string>('IAM_SERVICE_URL');
  }

  private resolveWebhookBody(
    request: Request,
  ): Uint8Array<ArrayBuffer> | undefined {
    const rawRequest = request as RawBodyRequest<Request>;
    if (Buffer.isBuffer(rawRequest.rawBody)) {
      return Uint8Array.from(rawRequest.rawBody);
    }
    if (Buffer.isBuffer(request.body)) {
      return Uint8Array.from(request.body);
    }
    if (typeof request.body === 'string') {
      return Uint8Array.from(Buffer.from(request.body, 'utf8'));
    }
    if (request.body === undefined) {
      return undefined;
    }
    return Uint8Array.from(Buffer.from(JSON.stringify(request.body), 'utf8'));
  }

  private async forward(
    request: Request,
    response: Response,
    options: { rawWebhook?: boolean; lockOperation?: boolean } = {},
  ): Promise<void> {
    response.setHeader('cache-control', 'no-store');
    const baseUrl = this.resolveUpstreamBaseUrl();
    const targetUrl = buildSafeInternalProxyUrl(request.originalUrl, baseUrl);
    const headers = collectForwardedRequestHeaders(request, requestHeaders);
    const backendTimeoutMs =
      this.config.getOrThrow<number>('BACKEND_TIMEOUT_MS');
    const timeoutMs = options.lockOperation
      ? Math.max(MEETING_LOCK_OPERATION_MIN_TIMEOUT_MS, backendTimeoutMs)
      : backendTimeoutMs;

    const body: BodyInit | undefined = options.rawWebhook
      ? this.resolveWebhookBody(request)
      : request.method === 'GET' ||
          request.method === 'HEAD' ||
          request.body === undefined
        ? undefined
        : JSON.stringify(request.body);

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    let upstream: globalThis.Response;
    let payload: Buffer;
    try {
      upstream = await fetch(targetUrl, {
        method: request.method,
        headers,
        redirect: 'manual',
        ...(body === undefined ? {} : { body }),
        signal: timeoutSignal,
      });
      payload = Buffer.from(await upstream.arrayBuffer());
    } catch (error) {
      const isTimeout =
        (error instanceof Error && error.name === 'TimeoutError') ||
        (timeoutSignal.aborted &&
          timeoutSignal.reason instanceof Error &&
          timeoutSignal.reason.name === 'TimeoutError');
      if (isTimeout) {
        throw new GatewayTimeoutException('Meeting service timed out');
      }
      throw new ServiceUnavailableException('Meeting service unavailable');
    }

    for (const name of responseHeaders) {
      const value = upstream.headers.get(name);
      if (value) {
        response.setHeader(name, value);
      }
    }
    response.status(upstream.status).send(payload);
  }
}
