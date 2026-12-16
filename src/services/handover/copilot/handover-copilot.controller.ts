import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Req,
  Res,
  UseFilters,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { StructuredExceptionFilter } from '../../../common/http/structured-exception.filter';
import {
  readAiMutationHeaders,
  readAiRequestHeaders,
} from '../../../integrations/ai-engine/shared-ai';
import type { HttpPayloadWithHeaders } from '../application/handover-workflow.service';
import { HandoverCopilotService } from './handover-copilot.service';

function headerValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

@Controller('handover/projects/:projectId/handovers')
@UseFilters(StructuredExceptionFilter)
export class HandoverCopilotController {
  constructor(private readonly copilotService: HandoverCopilotService) {}

  private async respond<T>(
    response: Response,
    run: () => Promise<HttpPayloadWithHeaders<T>>,
  ): Promise<T> {
    response.setHeader('Cache-Control', 'no-store');
    const result = await run();
    if (result.etag) {
      response.setHeader('ETag', result.etag);
    }
    if (result.replayed === true) {
      response.setHeader('Idempotency-Replayed', 'true');
    }
    return result.body;
  }

  @Get(':handoverId/copilot')
  getCopilotWorkspace(
    @Param('projectId') projectId: string,
    @Param('handoverId') handoverId: string,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    const aiHeaders = readAiRequestHeaders(request);
    return this.respond(response, () =>
      this.copilotService.getWorkspace(projectId, handoverId, aiHeaders),
    );
  }

  @Post(':handoverId/copilot/plans')
  @HttpCode(HttpStatus.CREATED)
  generateCopilotPlan(
    @Param('projectId') projectId: string,
    @Param('handoverId') handoverId: string,
    @Body() body: unknown,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    const aiHeaders = readAiMutationHeaders(request);
    const idempotencyKey = headerValue(request.headers['idempotency-key']);
    return this.respond(response, () =>
      this.copilotService.generatePlan(
        projectId,
        handoverId,
        body,
        aiHeaders,
        idempotencyKey,
      ),
    );
  }

  @Post(':handoverId/copilot/plans/:planId/review')
  @HttpCode(HttpStatus.OK)
  reviewCopilotPlan(
    @Param('projectId') projectId: string,
    @Param('handoverId') handoverId: string,
    @Param('planId') planId: string,
    @Body() body: unknown,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    const aiHeaders = readAiMutationHeaders(request);
    const idempotencyKey = headerValue(request.headers['idempotency-key']);
    return this.respond(response, () =>
      this.copilotService.reviewPlan(
        projectId,
        handoverId,
        planId,
        body,
        aiHeaders,
        idempotencyKey,
      ),
    );
  }

  @Put(':handoverId/copilot/plans/:planId/reading-progress')
  @HttpCode(HttpStatus.OK)
  updateCopilotReadingProgress(
    @Param('projectId') projectId: string,
    @Param('handoverId') handoverId: string,
    @Param('planId') planId: string,
    @Body() body: unknown,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    const aiHeaders = readAiMutationHeaders(request);
    return this.respond(response, () =>
      this.copilotService.updateReadingProgress(
        projectId,
        handoverId,
        planId,
        body,
        aiHeaders,
      ),
    );
  }

  @Post(':handoverId/copilot/clarifications')
  @HttpCode(HttpStatus.CREATED)
  submitCopilotClarification(
    @Param('projectId') projectId: string,
    @Param('handoverId') handoverId: string,
    @Body() body: unknown,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    const aiHeaders = readAiMutationHeaders(request);
    const idempotencyKey = headerValue(request.headers['idempotency-key']);
    const ifMatch = headerValue(request.headers['if-match']);
    return this.respond(response, () =>
      this.copilotService.submitClarification(
        projectId,
        handoverId,
        body,
        aiHeaders,
        { idempotencyKey, ifMatch },
      ),
    );
  }

  @Post(':handoverId/copilot/ask')
  @HttpCode(HttpStatus.OK)
  askCopilot(
    @Param('projectId') projectId: string,
    @Param('handoverId') handoverId: string,
    @Body() body: unknown,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    const aiHeaders = readAiMutationHeaders(request);
    return this.respond(response, () =>
      this.copilotService.ask(projectId, handoverId, body, aiHeaders),
    );
  }
}
