import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  readAiMutationHeaders,
  readAiRequestHeaders,
} from '../../integrations/ai-engine/shared-ai';
import { KnowledgeGapService } from './knowledge-gap.service';

@Controller('projects/:projectId/knowledge-gaps')
export class KnowledgeGapController {
  constructor(private readonly service: KnowledgeGapService) {}

  @Get('findings')
  async listFindings(
    @Param('projectId') projectId: string,
    @Query() query: Record<string, unknown>,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const headers = readAiRequestHeaders(request);
    return this.service.listFindings(headers, projectId, query ?? {});
  }

  @Post('detect')
  @HttpCode(HttpStatus.OK)
  async runDetection(
    @Param('projectId') projectId: string,
    @Body() body: unknown,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const headers = readAiMutationHeaders(request);
    return this.service.runDetection(headers, projectId, body);
  }

  @Get('findings/:findingId')
  async getFindingDetail(
    @Param('projectId') projectId: string,
    @Param('findingId') findingId: string,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const headers = readAiRequestHeaders(request);
    return this.service.getFindingDetail(headers, projectId, findingId);
  }

  @Post('findings/:findingId/recheck')
  @HttpCode(HttpStatus.OK)
  async recheckFinding(
    @Param('projectId') projectId: string,
    @Param('findingId') findingId: string,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const headers = readAiMutationHeaders(request);
    return this.service.recheckFinding(headers, projectId, findingId);
  }

  @Post('findings/:findingId/explain')
  @HttpCode(HttpStatus.OK)
  async explainFinding(
    @Param('projectId') projectId: string,
    @Param('findingId') findingId: string,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const headers = readAiMutationHeaders(request);
    return this.service.explainFinding(headers, projectId, findingId);
  }

  @Post('findings/:findingId/remediate')
  async remediateFinding(
    @Param('projectId') projectId: string,
    @Param('findingId') findingId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const headers = readAiMutationHeaders(request);
    const result = await this.service.remediateFinding(
      headers,
      projectId,
      findingId,
      body,
      idempotencyKey,
    );
    response.status(
      result.outcome === 'CREATED' ? HttpStatus.CREATED : HttpStatus.OK,
    );
    return result;
  }

  @Get('records')
  async listGapRecords(
    @Param('projectId') projectId: string,
    @Query() query: Record<string, unknown>,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const headers = readAiRequestHeaders(request);
    return this.service.listGapRecords(headers, projectId, query ?? {});
  }

  @Post('records')
  async createGapRecord(
    @Param('projectId') projectId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const headers = readAiMutationHeaders(request);
    const result = await this.service.createGapRecord(
      headers,
      projectId,
      body,
      idempotencyKey,
    );
    response.status(result.replayed ? HttpStatus.OK : HttpStatus.CREATED);
    return result;
  }

  @Patch('records/:recordId')
  async updateGapRecord(
    @Param('projectId') projectId: string,
    @Param('recordId') recordId: string,
    @Body() body: unknown,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const headers = readAiMutationHeaders(request);
    return this.service.updateGapRecord(headers, projectId, recordId, body);
  }

  @Post('records/:recordId/resolve')
  @HttpCode(HttpStatus.OK)
  async resolveGapRecord(
    @Param('projectId') projectId: string,
    @Param('recordId') recordId: string,
    @Body() body: unknown,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const headers = readAiMutationHeaders(request);
    return this.service.resolveGapRecord(headers, projectId, recordId, body);
  }
}
