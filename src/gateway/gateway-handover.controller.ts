import {
  Controller,
  GatewayTimeoutException,
  Get,
  Patch,
  Post,
  Put,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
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
  'idempotency-key',
  'if-match',
  'x-csrf-token',
  'x-expected-organization-id',
  'x-organization-id',
  'x-request-id',
  'traceparent',
] as const;

const responseHeaders = [
  'cache-control',
  'content-type',
  'etag',
  'idempotency-replayed',
  'location',
  'retry-after',
  'www-authenticate',
  'x-request-id',
] as const;

@Controller('handover/projects/:projectId/handovers')
export class GatewayHandoverController {
  constructor(private readonly config: ConfigService) {}

  @Get()
  listHandovers(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post()
  createHandover(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('departing-preview')
  previewDepartingMember(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get(':handoverId')
  getHandover(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Patch(':handoverId')
  updateHandoverMetadata(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Put(':handoverId/successor')
  setHandoverSuccessor(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Put(':handoverId/coordinator')
  setHandoverCoordinator(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get(':handoverId/draft')
  getHandoverDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Put(':handoverId/draft')
  replaceHandoverDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/source-proposals')
  proposeHandoverSources(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/generations')
  generateHandoverDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get(':handoverId/jobs/:jobId')
  getHandoverJob(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get(':handoverId/jobs/:jobId/candidates')
  getHandoverCandidates(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/jobs/:jobId/retry')
  retryHandoverJob(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/revisions')
  publishHandoverRevision(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get(':handoverId/revisions/:revisionId')
  getHandoverRevision(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/acceptance')
  acceptHandoverPackage(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/questions')
  askHandoverQuestion(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/items/:itemId/acknowledgements')
  acknowledgeHandoverItem(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get(':handoverId/items/:itemId/evidence')
  listItemEvidence(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/items/:itemId/evidence')
  submitHandoverEvidence(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/items/:itemId/evidence/:evidenceId/reviews')
  reviewHandoverEvidence(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/items/:itemId/exceptions')
  acceptOptionalHandoverGap(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Get(':handoverId/task-transfers')
  listHandoverTaskTransfers(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post(':handoverId/task-transfers')
  startHandoverTaskTransfer(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Get(':handoverId/task-transfers/:transferId')
  getHandoverTaskTransfer(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/task-transfers/:transferId/reconciliation')
  reconcileHandoverTaskTransfer(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post(':handoverId/completion')
  completeHandover(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/cancellation')
  cancelHandover(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get(':handoverId/follow-ups')
  listHandoverFollowUps(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/follow-ups/:followupId/resolution')
  resolveHandoverFollowUp(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/auto-bundle')
  autoBundleHandover(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/quick-accept')
  quickAcceptHandover(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(':handoverId/quick-transfer')
  quickTransferHandoverTasks(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  private async forward(request: Request, response: Response): Promise<void> {
    response.setHeader('cache-control', 'no-store');
    const baseUrl = this.config.getOrThrow<string>('HANDOVER_SERVICE_URL');
    const targetUrl = buildSafeInternalProxyUrl(request.originalUrl, baseUrl);
    const headers = collectForwardedRequestHeaders(request, requestHeaders);
    const isLlmAssisted =
      /\/(?:generations|questions|source-proposals|auto-bundle)(?:\?|$)|\/jobs\/[^/]+\/retry(?:\?|$)/.test(
        request.originalUrl,
      );
    const backendTimeoutMs =
      this.config.getOrThrow<number>('BACKEND_TIMEOUT_MS');
    const configuredLlmTimeout =
      typeof this.config.get === 'function'
        ? this.config.get<number>('SAG_LLM_TIMEOUT_MS')
        : undefined;
    const llmTimeoutMs =
      typeof configuredLlmTimeout === 'number' &&
      Number.isFinite(configuredLlmTimeout) &&
      configuredLlmTimeout > 0
        ? configuredLlmTimeout
        : 90_000;
    const timeoutMs = isLlmAssisted
      ? Math.min(180_000, Math.max(backendTimeoutMs, llmTimeoutMs + 15_000))
      : backendTimeoutMs;

    let upstream: globalThis.Response;
    try {
      upstream = await fetch(targetUrl, {
        method: request.method,
        headers,
        redirect: 'manual',
        ...(request.method === 'GET' ||
        request.method === 'HEAD' ||
        request.body === undefined
          ? {}
          : { body: JSON.stringify(request.body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new GatewayTimeoutException('Handover service timed out');
      }
      throw new ServiceUnavailableException('Handover service unavailable');
    }

    for (const name of responseHeaders) {
      const value = upstream.headers.get(name);
      if (value) {
        response.setHeader(name, value);
      }
    }
    response
      .status(upstream.status)
      .send(Buffer.from(await upstream.arrayBuffer()));
  }
}
