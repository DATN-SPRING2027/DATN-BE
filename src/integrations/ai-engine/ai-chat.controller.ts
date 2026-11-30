import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { resolveExpectedOrganizationHeader } from '../../common/http/organization-header';
import { assertCookieAuthCsrf } from '../../common/security/csrf';
import { WorkNotesService } from '../../services/capture/application/work-notes.service';
import {
  AUTH_SECURITY_STORE,
  type AuthSecurityStore,
} from '../../services/iam/application/authentication/auth-security.store';
import { AI_CHAT_ALL_PROJECTS_ID, AiChatService } from './ai-chat.service';
import {
  AI_CHAT_FEEDBACK_REASON_CATEGORIES,
  type AiChatFeedbackInputDto,
  type AiChatFeedbackReasonCategory,
  type AiChatMindMapInputDto,
  type AiChatRequestHeaders,
  type AiChatSseFrame,
} from './ai-chat.types';

const SAFE_PATH_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_UNIVERSE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

function validateUniverseIdentifier(value: unknown, fieldName: string): string {
  if (
    typeof value !== 'string' ||
    value !== value.trim() ||
    !SAFE_UNIVERSE_ID_PATTERN.test(value)
  ) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: `${fieldName} is invalid.`,
    });
  }
  return value;
}

function validateKnowledgeUniverseClusterQuery(
  query: Record<string, unknown> | undefined,
): {
  treeVersion: string;
  nodeId: string;
  limit: number;
  cursor?: string;
  relatedTo?: string;
} {
  if (!query) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'tree_version and node_id are required.',
    });
  }
  const allowedKeys = new Set([
    'tree_version',
    'treeVersion',
    'node_id',
    'nodeId',
    'limit',
    'cursor',
    'related_to',
    'relatedTo',
    'project_id',
    'projectId',
  ]);
  if (Object.keys(query).some((key) => !allowedKeys.has(key))) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Unexpected query parameters.',
    });
  }
  const treeVersion = validateUniverseIdentifier(
    query.tree_version ?? query.treeVersion,
    'tree_version',
  );
  const nodeId = validateUniverseIdentifier(
    query.node_id ?? query.nodeId,
    'node_id',
  );
  const rawLimit =
    typeof query.limit === 'string'
      ? query.limit
      : typeof query.limit === 'number'
        ? String(query.limit)
        : query.limit === undefined
          ? undefined
          : 'invalid';
  const limit = parseBoundedInt(rawLimit, {
    field: 'limit',
    min: 1,
    max: 50,
    fallback: 24,
  });
  let cursor: string | undefined;
  if (query.cursor !== undefined && query.cursor !== '') {
    if (
      typeof query.cursor !== 'string' ||
      query.cursor.length > 2048 ||
      query.cursor !== query.cursor.trim()
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'cursor is invalid.',
      });
    }
    cursor = query.cursor;
  }
  const rawRelatedTo = query.related_to ?? query.relatedTo;
  const relatedTo =
    rawRelatedTo === undefined || rawRelatedTo === ''
      ? undefined
      : validateUniverseIdentifier(rawRelatedTo, 'related_to');

  return {
    treeVersion,
    nodeId,
    limit,
    ...(cursor ? { cursor } : {}),
    ...(relatedTo ? { relatedTo } : {}),
  };
}

function validateKnowledgeUniverseResolveBody(body: unknown): ReadonlyArray<{
  source_id: string;
  document_version_id?: string | null;
  search_unit_id?: string | null;
  block_id?: string | null;
}> {
  if (!isPlainRecord(body) || !Array.isArray(body.references)) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'references must be an array.',
    });
  }
  if (body.references.length > 100) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'references must contain at most 100 items.',
    });
  }
  return body.references.map((item, idx) => {
    if (!isPlainRecord(item)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: `references[${idx}] must be an object.`,
      });
    }
    const sourceId = validateUniverseIdentifier(
      item.source_id,
      `references[${idx}].source_id`,
    );
    const optionalString = (
      val: unknown,
      field: string,
    ): string | null | undefined => {
      if (val === undefined || val === null || val === '') return undefined;
      return validateUniverseIdentifier(val, field);
    };
    const docVersionId = optionalString(
      item.document_version_id,
      `references[${idx}].document_version_id`,
    );
    const searchUnitId = optionalString(
      item.search_unit_id,
      `references[${idx}].search_unit_id`,
    );
    const blockId = optionalString(
      item.block_id,
      `references[${idx}].block_id`,
    );
    return {
      source_id: sourceId,
      ...(docVersionId ? { document_version_id: docVersionId } : {}),
      ...(searchUnitId ? { search_unit_id: searchUnitId } : {}),
      ...(blockId ? { block_id: blockId } : {}),
    };
  });
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function validatePathIdentifier(value: string, fieldName: string): string {
  if (
    typeof value !== 'string' ||
    value !== value.trim() ||
    !SAFE_PATH_ID_PATTERN.test(value)
  ) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: `${fieldName} is invalid.`,
    });
  }
  return value;
}

function parseBoundedInt(
  raw: string | undefined,
  options: { field: string; min: number; max: number; fallback: number },
): number {
  if (raw === undefined || raw === '') return options.fallback;
  if (!/^\d+$/.test(raw)) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: `${options.field} must be an integer between ${options.min} and ${options.max}.`,
    });
  }
  const parsed = Number(raw);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < options.min ||
    parsed > options.max
  ) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: `${options.field} must be an integer between ${options.min} and ${options.max}.`,
    });
  }
  return parsed;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateCreateThreadBody(body: unknown): { title?: string } {
  if (body === undefined || body === null) return {};
  if (!isPlainRecord(body)) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Request body must be a JSON object.',
    });
  }
  const unknownKeys = Object.keys(body).filter((key) => key !== 'title');
  if (unknownKeys.length > 0) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Unexpected properties in request body.',
    });
  }
  if (body.title === undefined || body.title === null) return {};
  if (typeof body.title !== 'string') {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'title must be a string between 1 and 200 characters.',
    });
  }
  const trimmed = body.title.trim();
  if (trimmed.length < 1 || trimmed.length > 200) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'title must be between 1 and 200 characters.',
    });
  }
  return { title: trimmed };
}

function validateUpdateThreadBody(body: unknown): { title: string } {
  if (!isPlainRecord(body)) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Request body must be a JSON object.',
    });
  }
  const unknownKeys = Object.keys(body).filter((key) => key !== 'title');
  if (unknownKeys.length > 0 || typeof body.title !== 'string') {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'title is required and must be a string.',
    });
  }
  const trimmed = body.title.trim();
  if (trimmed.length < 1 || trimmed.length > 200) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'title must be between 1 and 200 characters.',
    });
  }
  return { title: trimmed };
}

function validateAskBody(body: unknown): { query: string } {
  if (!isPlainRecord(body)) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Request body must be a JSON object.',
    });
  }
  const unknownKeys = Object.keys(body).filter((key) => key !== 'query');
  if (unknownKeys.length > 0 || typeof body.query !== 'string') {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'query is required and must be a string.',
    });
  }
  const trimmed = body.query.trim();
  if (trimmed.length < 1 || trimmed.length > 4000) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'query must be between 1 and 4000 characters.',
    });
  }
  return { query: trimmed };
}

function validateEmptyBody(body: unknown): void {
  if (!isPlainRecord(body) || Object.keys(body).length > 0) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Request body must be an empty JSON object.',
    });
  }
}

function validateMindMapTopicString(value: unknown): string {
  if (typeof value !== 'string') {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'topic must be a string between 1 and 200 characters.',
    });
  }
  const normalized = value.trim().replace(/\s+/g, ' ');
  if (
    normalized.length < 1 ||
    normalized.length > 200 ||
    normalized.toUpperCase().length > 200
  ) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'topic must be between 1 and 200 characters.',
    });
  }
  return normalized;
}

function validateGetMindMapQuery(
  query: Record<string, unknown> | undefined,
): string | undefined {
  if (!query) return undefined;
  const unknownKeys = Object.keys(query).filter((key) => key !== 'topic');
  if (unknownKeys.length > 0) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Unexpected query parameters.',
    });
  }
  if (query.topic === undefined) return undefined;
  return validateMindMapTopicString(query.topic);
}

function validateGenerateMindMapBody(body: unknown): AiChatMindMapInputDto {
  if (body === undefined || body === null) return {};
  if (!isPlainRecord(body)) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Request body must be a JSON object.',
    });
  }
  const unknownKeys = Object.keys(body).filter(
    (key) => key !== 'topic' && key !== 'refresh',
  );
  if (unknownKeys.length > 0) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Unexpected properties in request body.',
    });
  }
  const topic =
    body.topic === undefined || body.topic === null
      ? undefined
      : validateMindMapTopicString(body.topic);
  if (body.refresh !== undefined && typeof body.refresh !== 'boolean') {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'refresh must be a boolean.',
    });
  }
  return {
    ...(topic ? { topic } : {}),
    ...(body.refresh !== undefined ? { refresh: body.refresh } : {}),
  };
}

function validateFeedbackBody(body: unknown): AiChatFeedbackInputDto {
  if (!isPlainRecord(body)) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Request body must be a JSON object.',
    });
  }
  const allowedKeys = new Set(['rating', 'reasonCategory', 'reasonText']);
  if (Object.keys(body).some((key) => !allowedKeys.has(key))) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Unexpected properties in feedback body.',
    });
  }
  if (body.rating !== 'LIKE' && body.rating !== 'DISLIKE') {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'rating must be LIKE or DISLIKE.',
    });
  }

  if (body.rating === 'LIKE') {
    if (body.reasonCategory !== undefined || body.reasonText !== undefined) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'LIKE feedback cannot include reasonCategory or reasonText.',
      });
    }
    return { rating: 'LIKE' };
  }

  if (
    typeof body.reasonCategory !== 'string' ||
    !(AI_CHAT_FEEDBACK_REASON_CATEGORIES as readonly string[]).includes(
      body.reasonCategory,
    )
  ) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'DISLIKE feedback requires a valid reasonCategory.',
    });
  }
  const reasonCategory = body.reasonCategory as AiChatFeedbackReasonCategory;

  let reasonText: string | undefined;
  if (body.reasonText !== undefined) {
    if (
      typeof body.reasonText !== 'string' ||
      body.reasonText.length > 1000 ||
      !/\S/.test(body.reasonText)
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message:
          'reasonText must contain between 1 and 1000 non-whitespace characters.',
      });
    }
    reasonText = body.reasonText.trim();
  } else if (reasonCategory === 'OTHER') {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'reasonText is required when reasonCategory is OTHER.',
    });
  }

  return {
    rating: 'DISLIKE',
    reasonCategory,
    ...(reasonText ? { reasonText } : {}),
  };
}

@Controller('ai-chat/projects/:projectId')
export class AiChatController {
  constructor(
    private readonly aiChat: AiChatService,
    private readonly workNotes: WorkNotesService,
    @Optional()
    @Inject(AUTH_SECURITY_STORE)
    private readonly securityStore?: AuthSecurityStore,
  ) {}

  private async enforceRateLimit(
    request: Request,
    response: Response,
    bucket: 'llm' | 'standard',
  ): Promise<void> {
    if (!this.securityStore) return;
    const authBasis =
      headerValue(request.headers.authorization) ??
      headerValue(request.headers.cookie) ??
      request.ip ??
      request.socket?.remoteAddress ??
      'anonymous';
    const callerKey = createHash('sha256')
      .update(authBasis)
      .digest('hex')
      .slice(0, 24);
    const limit = bucket === 'llm' ? 15 : 120;
    const windowSeconds = 60;
    let allowed = true;
    try {
      allowed = await this.securityStore.consumeRateLimit(
        `ai-chat:${bucket}:${callerKey}`,
        limit,
        windowSeconds,
      );
    } catch {
      // Fail-open on transient Redis error only for standard reads; fail-closed on LLM bursts?
      // Keep bounded availability if Redis is transiently unreachable in dev/test.
      allowed = true;
    }
    if (!allowed) {
      response.setHeader('Retry-After', String(windowSeconds));
      throw new HttpException(
        {
          code: 'AI_CHAT_RATE_LIMITED',
          message: 'Too many AI requests. Please retry shortly.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  @Get('document-sources')
  async listDocumentSources(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Query() query?: Record<string, unknown>,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const unknownKeys = Object.keys(query ?? {}).filter(
      (key) => key !== 'page' && key !== 'pageSize',
    );
    if (unknownKeys.length > 0) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Unexpected query parameters.',
      });
    }
    if (
      (query?.page !== undefined && typeof query.page !== 'string') ||
      (query?.pageSize !== undefined && typeof query.pageSize !== 'string')
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Pagination query parameters must be single values.',
      });
    }
    const page = parseBoundedInt(
      typeof query?.page === 'string' ? query.page : undefined,
      { field: 'page', min: 1, max: 100_000, fallback: 1 },
    );
    const pageSize = parseBoundedInt(
      typeof query?.pageSize === 'string' ? query.pageSize : undefined,
      { field: 'pageSize', min: 1, max: 100, fallback: 25 },
    );
    const headers = this.readHeaders(request);
    if (validProjectId.toLowerCase() === AI_CHAT_ALL_PROJECTS_ID) {
      const managerScope =
        await this.aiChat.resolveAllProjectsManagerContext(headers);
      return this.workNotes.listAiChatAllProjectsSources(
        managerScope,
        page,
        pageSize,
      );
    }
    return this.workNotes.listAiChatProjectSources(
      headers,
      validProjectId,
      page,
      pageSize,
    );
  }

  @Get('threads')
  async listThreads(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Query('limit') limitRaw?: string,
    @Query('offset') offsetRaw?: string,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const limit = parseBoundedInt(limitRaw, {
      field: 'limit',
      min: 1,
      max: 100,
      fallback: 20,
    });
    const offset = parseBoundedInt(offsetRaw, {
      field: 'offset',
      min: 0,
      max: 10000,
      fallback: 0,
    });
    return this.aiChat.listThreads(this.readHeaders(request), validProjectId, {
      limit,
      offset,
    });
  }

  @Post('threads')
  @HttpCode(HttpStatus.CREATED)
  async createThread(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const dto = validateCreateThreadBody(body);
    return this.aiChat.createThread(
      this.mutationHeaders(request),
      validProjectId,
      dto,
    );
  }

  @Patch('threads/:threadId')
  async updateThread(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('threadId') threadId: string,
    @Body() body: unknown,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validThreadId = validatePathIdentifier(threadId, 'threadId');
    const dto = validateUpdateThreadBody(body);
    return this.aiChat.updateThread(
      this.mutationHeaders(request),
      validProjectId,
      validThreadId,
      dto,
    );
  }

  @Delete('threads/:threadId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteThread(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('threadId') threadId: string,
  ): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validThreadId = validatePathIdentifier(threadId, 'threadId');
    await this.aiChat.deleteThread(
      this.mutationHeaders(request),
      validProjectId,
      validThreadId,
    );
  }

  @Get('threads/:threadId/messages')
  async listMessages(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('threadId') threadId: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursorRaw?: string,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validThreadId = validatePathIdentifier(threadId, 'threadId');
    const limit = parseBoundedInt(limitRaw, {
      field: 'limit',
      min: 1,
      max: 100,
      fallback: 40,
    });
    if (cursorRaw !== undefined && cursorRaw.length > 2048) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'cursor exceeds maximum length.',
      });
    }
    const cursor =
      cursorRaw && cursorRaw.trim().length > 0 ? cursorRaw.trim() : undefined;
    return this.aiChat.listMessages(
      this.readHeaders(request),
      validProjectId,
      validThreadId,
      { limit, cursor },
    );
  }

  @Post('threads/:threadId/ask')
  async ask(
    @Req() request: Request,
    @Res() response: Response,
    @Param('projectId') projectId: string,
    @Param('threadId') threadId: string,
    @Body() body: unknown,
  ): Promise<void> {
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validThreadId = validatePathIdentifier(threadId, 'threadId');
    const dto = validateAskBody(body);
    const headers = this.mutationHeaders(request);
    await this.enforceRateLimit(request, response, 'llm');

    await this.pipeSseStream(response, (signal) =>
      this.aiChat.openAskStream(
        headers,
        validProjectId,
        validThreadId,
        dto,
        signal,
      ),
    );
  }

  @Get('threads/:threadId/messages/:messageId/feedback')
  async getOwnFeedback(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('threadId') threadId: string,
    @Param('messageId') messageId: string,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validThreadId = validatePathIdentifier(threadId, 'threadId');
    const validMessageId = validatePathIdentifier(messageId, 'messageId');
    return this.aiChat.getOwnFeedback(
      this.readHeaders(request),
      validProjectId,
      validThreadId,
      validMessageId,
    );
  }

  @Put('threads/:threadId/messages/:messageId/feedback')
  async putOwnFeedback(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('threadId') threadId: string,
    @Param('messageId') messageId: string,
    @Body() body: unknown,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validThreadId = validatePathIdentifier(threadId, 'threadId');
    const validMessageId = validatePathIdentifier(messageId, 'messageId');
    const dto = validateFeedbackBody(body);
    return this.aiChat.putOwnFeedback(
      this.mutationHeaders(request),
      validProjectId,
      validThreadId,
      validMessageId,
      dto,
    );
  }

  @Delete('threads/:threadId/messages/:messageId/feedback')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteOwnFeedback(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('threadId') threadId: string,
    @Param('messageId') messageId: string,
  ): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validThreadId = validatePathIdentifier(threadId, 'threadId');
    const validMessageId = validatePathIdentifier(messageId, 'messageId');
    await this.aiChat.deleteOwnFeedback(
      this.mutationHeaders(request),
      validProjectId,
      validThreadId,
      validMessageId,
    );
  }

  @Post('threads/:threadId/messages/:messageId/shares')
  async createShare(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('threadId') threadId: string,
    @Param('messageId') messageId: string,
    @Body() body: unknown,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validThreadId = validatePathIdentifier(threadId, 'threadId');
    const validMessageId = validatePathIdentifier(messageId, 'messageId');
    validateEmptyBody(body);
    const created = await this.aiChat.createShare(
      this.mutationHeaders(request),
      validProjectId,
      validThreadId,
      validMessageId,
    );
    response.status(created.status);
    return created.share;
  }

  @Get('shares/:shareId')
  async readSharedAnswer(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('shareId') shareId: string,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validShareId = validatePathIdentifier(shareId, 'shareId');
    return this.aiChat.readSharedAnswer(
      this.readHeaders(request),
      validProjectId,
      validShareId,
    );
  }

  @Delete('shares/:shareId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async revokeShare(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('shareId') shareId: string,
  ): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validShareId = validatePathIdentifier(shareId, 'shareId');
    await this.aiChat.revokeShare(
      this.mutationHeaders(request),
      validProjectId,
      validShareId,
    );
  }

  @Get('mind-map')
  async getMindMap(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Query() query?: Record<string, unknown>,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const topic = validateGetMindMapQuery(query);
    return this.aiChat.getMindMap(
      this.readHeaders(request),
      validProjectId,
      topic,
    );
  }

  @Post('mind-map')
  @HttpCode(HttpStatus.OK)
  async generateMindMap(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const input = validateGenerateMindMapBody(body);
    const headers = this.mutationHeaders(request);
    await this.enforceRateLimit(request, response, 'llm');
    return this.aiChat.generateMindMap(headers, validProjectId, input);
  }

  @Get('knowledge-universe/overview')
  async getKnowledgeUniverseOverview(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    return this.aiChat.getKnowledgeUniverseOverview(
      this.readHeaders(request),
      validProjectId,
    );
  }

  @Get('knowledge-universe/cluster')
  async getKnowledgeUniverseCluster(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Query() query?: Record<string, unknown>,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validQuery = validateKnowledgeUniverseClusterQuery(query);
    return this.aiChat.getKnowledgeUniverseCluster(
      this.readHeaders(request),
      validProjectId,
      validQuery,
    );
  }

  @Get('knowledge-universe/units/:unitId')
  async getKnowledgeUniverseUnit(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('unitId') unitId: string,
    @Query() query?: Record<string, unknown>,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validUnitId = validateUniverseIdentifier(unitId, 'unitId');
    const treeVersion = validateUniverseIdentifier(
      query?.tree_version ?? query?.treeVersion,
      'tree_version',
    );
    return this.aiChat.getKnowledgeUniverseUnit(
      this.readHeaders(request),
      validProjectId,
      validUnitId,
      treeVersion,
    );
  }

  @Post('knowledge-universe/resolve')
  @HttpCode(HttpStatus.OK)
  async resolveKnowledgeUniverseReferences(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const references = validateKnowledgeUniverseResolveBody(body);
    return this.aiChat.resolveKnowledgeUniverseReferences(
      this.mutationHeaders(request),
      validProjectId,
      references,
    );
  }

  @Post('threads/:threadId/messages/:messageId/branch')
  @HttpCode(HttpStatus.CREATED)
  async branchThread(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('threadId') threadId: string,
    @Param('messageId') messageId: string,
    @Body() body: unknown,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validThreadId = validatePathIdentifier(threadId, 'threadId');
    const validMessageId = validatePathIdentifier(messageId, 'messageId');
    const dto = validateCreateThreadBody(body);
    return this.aiChat.branchThread(
      this.mutationHeaders(request),
      validProjectId,
      validThreadId,
      validMessageId,
      dto,
    );
  }

  @Post('threads/:threadId/messages/:messageId/regenerate')
  async regenerate(
    @Req() request: Request,
    @Res() response: Response,
    @Param('projectId') projectId: string,
    @Param('threadId') threadId: string,
    @Param('messageId') messageId: string,
    @Body() body: unknown,
  ): Promise<void> {
    const validProjectId = validatePathIdentifier(projectId, 'projectId');
    const validThreadId = validatePathIdentifier(threadId, 'threadId');
    const validMessageId = validatePathIdentifier(messageId, 'messageId');
    validateEmptyBody(body);
    const headers = this.mutationHeaders(request);
    await this.enforceRateLimit(request, response, 'llm');

    await this.pipeSseStream(response, (signal) =>
      this.aiChat.openRegenerateStream(
        headers,
        validProjectId,
        validThreadId,
        validMessageId,
        signal,
      ),
    );
  }

  private async pipeSseStream(
    response: Response,
    openStream: (
      signal: AbortSignal,
    ) => Promise<AsyncGenerator<AiChatSseFrame>>,
  ): Promise<void> {
    const abortController = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) {
        abortController.abort();
      }
    };
    response.on('close', onClose);
    if (response.destroyed) {
      abortController.abort();
    }

    try {
      let eventStream: AsyncGenerator<AiChatSseFrame>;
      try {
        eventStream = await openStream(abortController.signal);
      } catch (error) {
        if (abortController.signal.aborted || response.destroyed) {
          return;
        }
        throw error;
      }

      if (
        abortController.signal.aborted ||
        response.destroyed ||
        response.writableEnded
      ) {
        await eventStream.return(undefined).catch(() => undefined);
        return;
      }

      response.status(HttpStatus.OK);
      response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      response.setHeader(
        'Cache-Control',
        'no-cache, no-store, must-revalidate',
      );
      response.setHeader('Connection', 'keep-alive');
      response.setHeader('X-Accel-Buffering', 'no');
      response.flushHeaders();

      try {
        for await (const frame of eventStream) {
          if (abortController.signal.aborted || response.writableEnded) {
            break;
          }
          response.write(
            `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`,
          );
        }
      } catch {
        if (!abortController.signal.aborted && !response.writableEnded) {
          response.write(
            `event: failed\ndata: ${JSON.stringify({
              code: 'STREAM_INTERRUPTED',
              message:
                'AI response stream ended unexpectedly. Please try again.',
              retryable: true,
            })}\n\n`,
          );
        }
      }
    } finally {
      response.off('close', onClose);
      if (response.headersSent && !response.writableEnded) {
        response.end();
      }
    }
  }

  private readHeaders(
    request: Request & { requestId?: string },
  ): AiChatRequestHeaders {
    return {
      authorization: headerValue(request.headers.authorization),
      cookie: headerValue(request.headers.cookie),
      csrfToken: headerValue(request.headers['x-csrf-token']),
      organizationId: resolveExpectedOrganizationHeader(request.headers),
      requestId:
        request.requestId ?? headerValue(request.headers['x-request-id']),
    };
  }

  private mutationHeaders(request: Request): AiChatRequestHeaders {
    const headers = this.readHeaders(request);
    assertCookieAuthCsrf(
      headers.authorization,
      headers.cookie,
      headers.csrfToken,
      'CSRF_INVALID',
    );
    return headers;
  }
}
