import {
  BadRequestException,
  Body,
  Controller,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { readAiMutationHeaders } from '../shared-ai';
import { KnowledgeSearchService } from './knowledge-search.service';
import type {
  KnowledgeSearchResolveSourceResponseDto,
  KnowledgeSearchResponseDto,
} from './knowledge-search.types';

const SAFE_PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function validateProjectIdParam(value: string): string {
  if (
    typeof value !== 'string' ||
    value !== value.trim() ||
    !SAFE_PROJECT_ID_PATTERN.test(value)
  ) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'projectId is invalid.',
    });
  }
  return value;
}

/**
 * G06 Semantic & Hybrid Knowledge Search BFF Controller.
 *
 * Exposes search-only retrieval (`answer_mode: "none"`, 0 generation LLM calls) and
 * live source revalidation under `/api/v1/ai-chat/projects/:projectId/knowledge-search*`.
 * Enforces CSRF on cookie-authenticated POSTs (C10).
 */
@Controller('ai-chat/projects/:projectId/knowledge-search')
export class KnowledgeSearchController {
  constructor(private readonly knowledgeSearch: KnowledgeSearchService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async search(
    @Req() request: Request & { requestId?: string },
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ): Promise<KnowledgeSearchResponseDto> {
    const validProjectId = validateProjectIdParam(projectId);
    const headers = readAiMutationHeaders(request);
    return this.knowledgeSearch.search(headers, validProjectId, body);
  }

  @Post('resolve-source')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async resolveSource(
    @Req() request: Request & { requestId?: string },
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ): Promise<KnowledgeSearchResolveSourceResponseDto> {
    const validProjectId = validateProjectIdParam(projectId);
    const headers = readAiMutationHeaders(request);
    return this.knowledgeSearch.resolveSource(headers, validProjectId, body);
  }
}
