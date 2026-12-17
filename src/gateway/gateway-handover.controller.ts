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

@Controller('handover')
export class GatewayHandoverController {
  constructor(private readonly config: ConfigService) {}

  @Get('organizations/:organizationId/members/:userId/offboarding-summary')
  getMemberOffboardingSummary(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Get('projects/:projectId/handovers')
  listHandovers(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers')
  createHandover(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('projects/:projectId/handovers/departing-preview')
  previewDepartingMember(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/departing-preview/preflight')
  preflightDepartingMemberPreview(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Get('projects/:projectId/handovers/:handoverId')
  getHandover(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Patch('projects/:projectId/handovers/:handoverId')
  updateHandoverMetadata(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Put('projects/:projectId/handovers/:handoverId/successor')
  setHandoverSuccessor(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Put('projects/:projectId/handovers/:handoverId/coordinator')
  setHandoverCoordinator(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('projects/:projectId/handovers/:handoverId/draft')
  getHandoverDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Put('projects/:projectId/handovers/:handoverId/draft')
  replaceHandoverDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/source-proposals')
  proposeHandoverSources(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/generations')
  generateHandoverDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('projects/:projectId/handovers/:handoverId/jobs/:jobId')
  getHandoverJob(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('projects/:projectId/handovers/:handoverId/jobs/:jobId/candidates')
  getHandoverCandidates(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/jobs/:jobId/retry')
  retryHandoverJob(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/revisions')
  publishHandoverRevision(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('projects/:projectId/handovers/:handoverId/revisions/:revisionId')
  getHandoverRevision(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/acceptance')
  acceptHandoverPackage(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/questions')
  askHandoverQuestion(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(
    'projects/:projectId/handovers/:handoverId/items/:itemId/acknowledgements',
  )
  acknowledgeHandoverItem(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('projects/:projectId/handovers/:handoverId/items/:itemId/evidence')
  listItemEvidence(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/items/:itemId/evidence')
  submitHandoverEvidence(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(
    'projects/:projectId/handovers/:handoverId/items/:itemId/evidence/:evidenceId/reviews',
  )
  reviewHandoverEvidence(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/items/:itemId/exceptions')
  acceptOptionalHandoverGap(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Get('projects/:projectId/handovers/:handoverId/task-transfers')
  listHandoverTaskTransfers(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/task-transfers')
  startHandoverTaskTransfer(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Get('projects/:projectId/handovers/:handoverId/task-transfers/:transferId')
  getHandoverTaskTransfer(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(
    'projects/:projectId/handovers/:handoverId/task-transfers/:transferId/reconciliation',
  )
  reconcileHandoverTaskTransfer(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/completion')
  completeHandover(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/cancellation')
  cancelHandover(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('projects/:projectId/handovers/:handoverId/follow-ups')
  listHandoverFollowUps(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post(
    'projects/:projectId/handovers/:handoverId/follow-ups/:followupId/resolution',
  )
  resolveHandoverFollowUp(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/auto-bundle/preflight')
  preflightAutoBundleHandover(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/auto-bundle')
  autoBundleHandover(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/quick-accept')
  quickAcceptHandover(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/quick-transfer')
  quickTransferHandoverTasks(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Get('projects/:projectId/handovers/:handoverId/copilot')
  getHandoverCopilotWorkspace(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/copilot/plans')
  generateHandoverCopilotPlan(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post(
    'projects/:projectId/handovers/:handoverId/copilot/plans/:planId/review',
  )
  reviewHandoverCopilotPlan(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Put(
    'projects/:projectId/handovers/:handoverId/copilot/plans/:planId/reading-progress',
  )
  updateHandoverCopilotReadingProgress(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/copilot/clarifications')
  submitHandoverCopilotClarification(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('projects/:projectId/handovers/:handoverId/copilot/ask')
  askHandoverCopilot(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  private async forward(request: Request, response: Response): Promise<void> {
    response.setHeader('cache-control', 'no-store');
    const baseUrl = this.config.getOrThrow<string>('HANDOVER_SERVICE_URL');
    const targetUrl = buildSafeInternalProxyUrl(request.originalUrl, baseUrl);
    const headers = collectForwardedRequestHeaders(request, requestHeaders);
    const isLlmAssisted =
      /\/(?:generations|questions|source-proposals|auto-bundle|copilot\/(?:plans|ask))(?:\?|$)|\/jobs\/[^/]+\/retry(?:\?|$)/.test(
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
