import {
  Body,
  Controller,
  BadRequestException,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  Put,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { resolveExpectedOrganizationHeader } from '../../../common/http/organization-header';
import { assertCookieAuthCsrf } from '../../../common/security/csrf';
import type {
  BulkTaskNoteGovernanceAction,
  BulkWorkReportGovernanceAction,
  DocumentKnowledgeControlAction,
  DocumentStatus,
  TaskNoteReviewStatus,
  WorkReportStatus,
} from '../application/work-notes.types';
import { WorkNotesService } from '../application/work-notes.service';
import {
  positiveInteger,
  validateDocumentConfirmUploadInput,
  validateDocumentUploadIntentInput,
  validateProjectDocumentInput,
  validateReportFrequency,
  validateReportScope,
  validateReviewInput,
  validateTaskNoteInput,
  validateWorkReportInput,
  validateWorkReportsListFilters,
} from '../application/work-notes.validation';

const documentStatuses: readonly DocumentStatus[] = [
  'DRAFT',
  'PENDING_REVIEW',
  'APPROVED',
  'CHANGES_REQUESTED',
  'REJECTED',
  'ARCHIVED',
];
const workReportStatuses: readonly WorkReportStatus[] = [
  'DRAFT',
  'PENDING_REVIEW',
  'APPROVED',
  'CHANGES_REQUESTED',
  'REJECTED',
  'OVERDUE',
];
const taskNoteReviewStatuses: readonly TaskNoteReviewStatus[] = [
  'PENDING_REVIEW',
  'APPROVED',
  'CHANGES_REQUESTED',
  'REJECTED',
];
const bulkTaskNoteActions: readonly BulkTaskNoteGovernanceAction[] = [
  'APPROVE',
  'REQUEST_CHANGES',
  'REJECT',
  'SYNC',
  'PAUSE',
  'RESUME',
  'REPROCESS',
  'REVOKE',
  'PURGE_ARTIFACT',
  'DELETE',
];
const bulkWorkReportActions: readonly BulkWorkReportGovernanceAction[] = [
  'APPROVE',
  'REQUEST_CHANGES',
  'REJECT',
  'SYNC',
  'PAUSE',
  'RESUME',
  'REPROCESS',
  'REVOKE',
  'PURGE_ARTIFACT',
  'REOPEN',
];

function validateBulkGovernancePayload<TAction extends string>(
  body: unknown,
  acceptedActions: readonly TAction[],
): {
  ids: string[];
  action: TAction;
  comment?: string;
  reopen?: boolean;
} {
  const payload = record(body);
  if (
    Object.keys(payload).some(
      (key) => !['ids', 'action', 'comment', 'reopen'].includes(key),
    )
  ) {
    invalid();
  }
  const action = optionalStatus<TAction>(payload.action, acceptedActions);
  if (!action) invalid();
  if (
    !Array.isArray(payload.ids) ||
    payload.ids.length === 0 ||
    payload.ids.length > 50 ||
    payload.ids.some((id) => typeof id !== 'string' || !id.trim())
  ) {
    invalid();
  }
  if (payload.reopen !== undefined && typeof payload.reopen !== 'boolean') {
    invalid();
  }
  let comment: string | undefined;
  if (payload.comment !== undefined) {
    if (typeof payload.comment !== 'string' || payload.comment.length > 2000) {
      invalid();
    }
    comment = payload.comment.trim() || undefined;
  }
  if ((action === 'REQUEST_CHANGES' || action === 'REJECT') && !comment) {
    invalid();
  }
  return {
    ids: (payload.ids as string[]).map((id) => id.trim()),
    action,
    ...(comment ? { comment } : {}),
    ...(payload.reopen !== undefined ? { reopen: payload.reopen } : {}),
  };
}

function invalid(): never {
  throw new UnprocessableEntityException({
    code: 'VALIDATION_FAILED',
    message: 'Request validation failed.',
  });
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return invalid();
  return value as Record<string, unknown>;
}

function assertQueryKeys(
  query: Record<string, unknown>,
  keys: readonly string[],
): void {
  if (Object.keys(query).some((key) => !keys.includes(key))) invalid();
}

function optionalStatus<T extends string>(
  value: unknown,
  accepted: readonly T[],
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !accepted.includes(value as T))
    return invalid();
  return value as T;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

const MAX_PAGINATION_PAGE = 1000;

@Controller('capture/projects/:projectId')
export class WorkNotesController {
  constructor(private readonly service: WorkNotesService) {}

  @Put('documents/:documentId/file')
  async uploadDocumentFile(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
  ) {
    const headers = this.mutationHeaders(request);
    // SEC-BE-007: Authorize caller BEFORE reading up to 20 MB from request stream.
    if (typeof this.service.assertUploadAuthorized === 'function') {
      await this.service.assertUploadAuthorized(headers, projectId);
    }
    const limit = 20 * 1024 * 1024;
    const declaredLength = Number(request.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > limit)
      throw new BadRequestException({ code: 'DOCUMENT_FILE_TOO_LARGE' });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const bytes = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > limit)
        throw new BadRequestException({ code: 'DOCUMENT_FILE_TOO_LARGE' });
      chunks.push(bytes);
    }
    let name: string;
    try {
      name = decodeURIComponent(
        headerValue(request.headers['x-file-name']) ?? '',
      );
    } catch {
      throw new BadRequestException({ code: 'DOCUMENT_FILE_INVALID' });
    }
    const expectedSha256 = headerValue(request.headers['x-content-sha256']);
    // BE-LOGIC-001: Strip X-Auto-Sync-Sag header shortcut (no upload-time auto-approval).
    const options = expectedSha256 ? { expectedSha256 } : undefined;
    return options
      ? this.service.uploadDocumentFile(
          headers,
          projectId,
          documentId,
          name,
          request.headers['content-type'] ?? '',
          Buffer.concat(chunks),
          options,
        )
      : this.service.uploadDocumentFile(
          headers,
          projectId,
          documentId,
          name,
          request.headers['content-type'] ?? '',
          Buffer.concat(chunks),
        );
  }

  @Post('documents/:documentId/file/upload-intent')
  @HttpCode(HttpStatus.OK)
  createDocumentUploadIntent(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
  ) {
    return this.service.createDocumentUploadIntent(
      this.mutationHeaders(request),
      projectId,
      documentId,
      validateDocumentUploadIntentInput(body),
    );
  }

  @Post('documents/:documentId/file/confirm-upload')
  @HttpCode(HttpStatus.OK)
  confirmDocumentUpload(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
  ) {
    return this.service.confirmDocumentUpload(
      this.mutationHeaders(request),
      projectId,
      documentId,
      validateDocumentConfirmUploadInput(body),
    );
  }

  @Get('documents/:documentId/file')
  async downloadDocumentFile(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
    @Query() rawQuery: Record<string, unknown> = {},
  ) {
    assertQueryKeys(rawQuery, ['version', 'proxy', 'format']);
    const version =
      rawQuery.version === undefined
        ? undefined
        : positiveInteger(rawQuery.version, 1, 100000);
    if (
      rawQuery.proxy !== undefined &&
      rawQuery.proxy !== 'true' &&
      rawQuery.proxy !== 'false'
    ) {
      invalid();
    }
    if (rawQuery.format !== undefined && rawQuery.format !== 'url') {
      invalid();
    }
    const headers = this.requestHeaders(request);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');

    if (rawQuery.format === 'url') {
      return this.service.resolveDocumentFileDownloadUrl(
        headers,
        projectId,
        documentId,
        version,
      );
    }

    if (
      rawQuery.proxy !== 'true' &&
      typeof this.service.resolveDocumentFileDownloadUrl === 'function'
    ) {
      const direct = await this.service.resolveDocumentFileDownloadUrl(
        headers,
        projectId,
        documentId,
        version,
      );
      if (direct.mode === 'DIRECT_GET' && direct.downloadUrl) {
        response.setHeader('Location', direct.downloadUrl);
        response.status(HttpStatus.FOUND);
        return;
      }
    }

    const file = await this.service.downloadDocumentFile(
      headers,
      projectId,
      documentId,
      version,
    );
    response.setHeader('Content-Type', file.contentType);
    response.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );
    return file.stream
      ? new StreamableFile(file.stream)
      : new StreamableFile(file.bytes!);
  }

  @Get('tasks/:taskId/notes')
  listTaskNotes(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('taskId') taskId: string,
    @Query() rawQuery: Record<string, unknown>,
  ) {
    assertQueryKeys(rawQuery, ['page', 'pageSize']);
    return this.service.listTaskNotes(
      this.requestHeaders(request),
      projectId,
      taskId,
      positiveInteger(rawQuery.page, 1, MAX_PAGINATION_PAGE),
      positiveInteger(rawQuery.pageSize, 20, 100),
    );
  }

  @Post('tasks/:taskId/notes')
  createTaskNote(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('taskId') taskId: string,
    @Body() body: unknown,
  ) {
    return this.service.createTaskNote(
      this.mutationHeaders(request),
      projectId,
      taskId,
      validateTaskNoteInput(body),
    );
  }

  @Get('tasks/:taskId/notes/:noteId')
  async getTaskNote(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('taskId') taskId: string,
    @Param('noteId') noteId: string,
    @Res({ passthrough: true }) response?: Response,
  ) {
    const result = await this.service.getTaskNote(
      this.requestHeaders(request),
      projectId,
      taskId,
      noteId,
    );
    this.setEntityEtagHeader(response, result?.updatedAt);
    return result;
  }

  @Patch('tasks/:taskId/notes/:noteId')
  updateTaskNote(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('taskId') taskId: string,
    @Param('noteId') noteId: string,
    @Body() body: unknown,
  ) {
    return this.service.updateTaskNote(
      this.mutationHeaders(request),
      projectId,
      taskId,
      noteId,
      validateTaskNoteInput(body),
    );
  }

  @Delete('tasks/:taskId/notes/:noteId')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteTaskNote(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('taskId') taskId: string,
    @Param('noteId') noteId: string,
  ) {
    return this.service.deleteTaskNote(
      this.mutationHeaders(request),
      projectId,
      taskId,
      noteId,
    );
  }

  @Get('work-notes')
  listProjectTaskNotes(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Query() rawQuery: Record<string, unknown>,
  ) {
    assertQueryKeys(rawQuery, [
      'page',
      'pageSize',
      'taskId',
      'authorId',
      'reviewStatus',
      'search',
      'sort',
    ]);
    if (rawQuery.taskId !== undefined && typeof rawQuery.taskId !== 'string')
      invalid();
    if (
      rawQuery.authorId !== undefined &&
      (typeof rawQuery.authorId !== 'string' ||
        !/^[a-f\d]{24}$/i.test(rawQuery.authorId))
    )
      invalid();
    const reviewStatus = optionalStatus(
      rawQuery.reviewStatus,
      taskNoteReviewStatuses,
    );
    if (
      rawQuery.search !== undefined &&
      (typeof rawQuery.search !== 'string' || rawQuery.search.length > 200)
    )
      invalid();
    if (
      rawQuery.sort !== undefined &&
      rawQuery.sort !== 'recent' &&
      rawQuery.sort !== 'oldest'
    )
      invalid();
    const hasExtendedFilters =
      rawQuery.authorId !== undefined ||
      reviewStatus !== undefined ||
      rawQuery.search !== undefined ||
      rawQuery.sort !== undefined;
    return this.service.listProjectTaskNotes(
      this.requestHeaders(request),
      projectId,
      positiveInteger(rawQuery.page, 1, MAX_PAGINATION_PAGE),
      positiveInteger(rawQuery.pageSize, 20, 100),
      hasExtendedFilters
        ? {
            ...(rawQuery.taskId !== undefined
              ? { taskId: rawQuery.taskId }
              : {}),
            ...(rawQuery.authorId !== undefined
              ? { authorId: rawQuery.authorId }
              : {}),
            ...(reviewStatus !== undefined ? { reviewStatus } : {}),
            ...(rawQuery.search !== undefined
              ? { search: rawQuery.search }
              : {}),
            ...(rawQuery.sort !== undefined ? { sort: rawQuery.sort } : {}),
          }
        : rawQuery.taskId,
    );
  }

  @Post('work-notes/bulk-action')
  @HttpCode(HttpStatus.OK)
  bulkTaskNoteAction(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ) {
    return this.service.bulkTaskNoteAction(
      this.mutationHeaders(request),
      projectId,
      validateBulkGovernancePayload(body, bulkTaskNoteActions),
    );
  }

  @Get('work-notes/:noteId')
  async getProjectTaskNote(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
    @Res({ passthrough: true }) response?: Response,
  ) {
    const result = await this.service.getProjectTaskNote(
      this.requestHeaders(request),
      projectId,
      noteId,
    );
    this.setEntityEtagHeader(response, result?.updatedAt);
    return result;
  }

  @Delete('work-notes/:noteId')
  @HttpCode(HttpStatus.OK)
  deleteProjectTaskNote(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
  ) {
    return this.service.deleteProjectTaskNote(
      this.mutationHeaders(request),
      projectId,
      noteId,
    );
  }

  @Delete('work-notes/:noteId/file')
  @HttpCode(HttpStatus.OK)
  purgeTaskNoteFile(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
    @Query() rawQuery: Record<string, unknown> = {},
    @Body() body?: unknown,
  ) {
    assertQueryKeys(rawQuery, ['reopen']);
    if (
      rawQuery.reopen !== undefined &&
      rawQuery.reopen !== 'true' &&
      rawQuery.reopen !== 'false'
    ) {
      invalid();
    }
    const payload =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const reopen = rawQuery.reopen === 'true' || payload.reopen === true;
    const comment =
      typeof payload.comment === 'string' && payload.comment.trim()
        ? payload.comment.trim().slice(0, 2000)
        : undefined;
    return this.service.purgeTaskNoteArtifact(
      this.mutationHeaders(request),
      projectId,
      noteId,
      {
        ...(reopen ? { reopen: true } : {}),
        ...(comment ? { comment } : {}),
      },
    );
  }

  @Post('work-notes/:noteId/approve')
  @HttpCode(HttpStatus.OK)
  approveTaskNote(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
    @Body() body: unknown,
  ) {
    return this.service.reviewTaskNote(
      this.mutationHeaders(request),
      projectId,
      noteId,
      'APPROVED',
      validateReviewInput(body, false),
    );
  }

  @Post('work-notes/:noteId/request-changes')
  @HttpCode(HttpStatus.OK)
  requestTaskNoteChanges(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
    @Body() body: unknown,
  ) {
    return this.service.reviewTaskNote(
      this.mutationHeaders(request),
      projectId,
      noteId,
      'CHANGES_REQUESTED',
      validateReviewInput(body, true),
    );
  }

  @Post('work-notes/:noteId/reject')
  @HttpCode(HttpStatus.OK)
  rejectTaskNote(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
    @Body() body: unknown,
  ) {
    return this.service.reviewTaskNote(
      this.mutationHeaders(request),
      projectId,
      noteId,
      'REJECTED',
      validateReviewInput(body, true),
    );
  }

  @Get('work-notes/:noteId/file')
  async downloadTaskNoteFile(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
    @Query() rawQuery: Record<string, unknown> = {},
  ) {
    assertQueryKeys(rawQuery, ['proxy', 'format']);
    if (
      rawQuery.proxy !== undefined &&
      rawQuery.proxy !== 'true' &&
      rawQuery.proxy !== 'false'
    ) {
      invalid();
    }
    if (rawQuery.format !== undefined && rawQuery.format !== 'url') {
      invalid();
    }
    const headers = this.requestHeaders(request);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');

    if (rawQuery.format === 'url') {
      return this.service.resolveTaskNoteFileDownloadUrl(
        headers,
        projectId,
        noteId,
      );
    }

    if (
      rawQuery.proxy !== 'true' &&
      typeof this.service.resolveTaskNoteFileDownloadUrl === 'function'
    ) {
      const direct = await this.service.resolveTaskNoteFileDownloadUrl(
        headers,
        projectId,
        noteId,
      );
      if (direct.mode === 'DIRECT_GET' && direct.downloadUrl) {
        response.setHeader('Location', direct.downloadUrl);
        response.status(HttpStatus.FOUND);
        return;
      }
    }

    const file = await this.service.downloadTaskNoteFile(
      headers,
      projectId,
      noteId,
    );
    response.setHeader('Content-Type', file.contentType);
    response.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );
    return new StreamableFile(file.bytes);
  }

  @Get('work-notes/:noteId/knowledge-status')
  getTaskNoteKnowledgeStatus(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
  ) {
    return this.service.getTaskNoteKnowledgeStatus(
      this.requestHeaders(request),
      projectId,
      noteId,
    );
  }

  @Get('work-notes/:noteId/knowledge-chunks')
  getTaskNoteKnowledgeChunks(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
    @Query() rawQuery: Record<string, unknown> = {},
  ) {
    assertQueryKeys(rawQuery, ['limit', 'offset']);
    const limit =
      rawQuery.limit === undefined
        ? 50
        : positiveInteger(rawQuery.limit, 50, 200);
    const offset =
      rawQuery.offset === undefined
        ? 0
        : rawQuery.offset === '0' || rawQuery.offset === 0
          ? 0
          : positiveInteger(rawQuery.offset, 0, 100000);
    return this.service.getTaskNoteKnowledgeChunks(
      this.requestHeaders(request),
      projectId,
      noteId,
      { limit, offset },
    );
  }

  @Post('work-notes/:noteId/knowledge-sync')
  @HttpCode(HttpStatus.OK)
  syncTaskNoteToSag(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
  ) {
    return this.service.syncTaskNoteToSag(
      this.mutationHeaders(request),
      projectId,
      noteId,
    );
  }

  @Post('work-notes/:noteId/knowledge-control')
  @HttpCode(HttpStatus.OK)
  controlTaskNoteKnowledge(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
    @Body() body: unknown,
  ) {
    const payload = record(body);
    const action = optionalStatus<DocumentKnowledgeControlAction>(
      payload.action,
      ['PAUSE', 'RESUME', 'REPROCESS', 'REVOKE'],
    );
    if (!action) invalid();
    return this.service.controlTaskNoteKnowledge(
      this.mutationHeaders(request),
      projectId,
      noteId,
      action,
    );
  }

  @Get('documents')
  listDocuments(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Query() rawQuery: Record<string, unknown>,
  ) {
    assertQueryKeys(rawQuery, ['page', 'pageSize', 'status']);
    return this.service.listDocuments(
      this.requestHeaders(request),
      projectId,
      positiveInteger(rawQuery.page, 1, MAX_PAGINATION_PAGE),
      positiveInteger(rawQuery.pageSize, 20, 100),
      optionalStatus(rawQuery.status, documentStatuses),
    );
  }

  @Post('documents')
  createDocument(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ) {
    return this.service.createDocument(
      this.mutationHeaders(request),
      projectId,
      validateProjectDocumentInput(body),
    );
  }

  @Get('documents/:documentId')
  async getDocument(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
    @Res({ passthrough: true }) response?: Response,
  ) {
    const result = await this.service.getDocument(
      this.requestHeaders(request),
      projectId,
      documentId,
    );
    this.setEntityEtagHeader(response, result?.updatedAt);
    return result;
  }

  @Patch('documents/:documentId')
  updateDocumentDraft(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
  ) {
    return this.service.updateDocumentDraft(
      this.mutationHeaders(request),
      projectId,
      documentId,
      validateProjectDocumentInput(body),
    );
  }

  @Delete('documents/:documentId')
  @HttpCode(HttpStatus.OK)
  deleteDocument(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
  ) {
    return this.service.deleteDocument(
      this.mutationHeaders(request),
      projectId,
      documentId,
    );
  }

  @Post('documents/:documentId/submit')
  @HttpCode(HttpStatus.OK)
  submitDocument(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
  ) {
    return this.service.submitDocument(
      this.mutationHeaders(request),
      projectId,
      documentId,
    );
  }

  @Post('documents/:documentId/comment')
  @HttpCode(HttpStatus.OK)
  commentDocument(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
  ) {
    return this.service.commentDocument(
      this.mutationHeaders(request),
      projectId,
      documentId,
      validateReviewInput(body, true),
    );
  }

  @Post('documents/:documentId/approve')
  @HttpCode(HttpStatus.OK)
  approveDocument(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
  ) {
    return this.service.reviewDocument(
      this.mutationHeaders(request),
      projectId,
      documentId,
      'APPROVED',
      validateReviewInput(body, false),
    );
  }

  @Post('documents/:documentId/request-changes')
  @HttpCode(HttpStatus.OK)
  requestDocumentChanges(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
  ) {
    return this.service.reviewDocument(
      this.mutationHeaders(request),
      projectId,
      documentId,
      'CHANGES_REQUESTED',
      validateReviewInput(body, true),
    );
  }

  @Post('documents/:documentId/reject')
  @HttpCode(HttpStatus.OK)
  rejectDocument(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
  ) {
    return this.service.reviewDocument(
      this.mutationHeaders(request),
      projectId,
      documentId,
      'REJECTED',
      validateReviewInput(body, true),
    );
  }

  @Post('documents/:documentId/archive')
  @HttpCode(HttpStatus.OK)
  archiveDocument(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
  ) {
    return this.service.archiveDocument(
      this.mutationHeaders(request),
      projectId,
      documentId,
    );
  }

  @Get('documents/:documentId/knowledge-status')
  getDocumentKnowledgeStatus(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
  ) {
    return this.service.getDocumentKnowledgeStatus(
      this.requestHeaders(request),
      projectId,
      documentId,
    );
  }

  @Get('documents/:documentId/knowledge-chunks')
  getDocumentKnowledgeChunks(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
    @Query() rawQuery: Record<string, unknown> = {},
  ) {
    assertQueryKeys(rawQuery, ['limit', 'offset']);
    const limit =
      rawQuery.limit === undefined
        ? 50
        : positiveInteger(rawQuery.limit, 50, 200);
    const offset =
      rawQuery.offset === undefined
        ? 0
        : rawQuery.offset === '0' || rawQuery.offset === 0
          ? 0
          : positiveInteger(rawQuery.offset, 0, 100000);
    return this.service.getDocumentKnowledgeChunks(
      this.requestHeaders(request),
      projectId,
      documentId,
      { limit, offset },
    );
  }

  @Post('documents/:documentId/knowledge-sync')
  @HttpCode(HttpStatus.OK)
  syncDocumentToSag(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
  ) {
    return this.service.syncDocumentToSag(
      this.mutationHeaders(request),
      projectId,
      documentId,
    );
  }

  @Post('documents/:documentId/knowledge-control')
  @HttpCode(HttpStatus.OK)
  controlDocumentKnowledge(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
  ) {
    const payload = record(body);
    const action = optionalStatus<DocumentKnowledgeControlAction>(
      payload.action,
      ['PAUSE', 'RESUME', 'REPROCESS', 'REVOKE'],
    );
    if (!action) invalid();
    return this.service.controlDocumentKnowledge(
      this.mutationHeaders(request),
      projectId,
      documentId,
      action,
    );
  }

  @Get('work-report-settings')
  getWorkReportSettings(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Query() rawQuery: Record<string, unknown> = {},
  ) {
    assertQueryKeys(rawQuery, ['scope']);
    const scope = validateReportScope(rawQuery.scope);
    return scope
      ? this.service.getWorkReportSettings(
          this.requestHeaders(request),
          projectId,
          scope,
        )
      : this.service.getWorkReportSettings(
          this.requestHeaders(request),
          projectId,
        );
  }

  @Patch('work-report-settings')
  updateWorkReportSettings(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
    @Query() rawQuery: Record<string, unknown> = {},
  ) {
    const headers = this.mutationHeaders(request);
    assertQueryKeys(rawQuery, ['scope']);
    const value = record(body);
    if (
      Object.keys(value).some(
        (key) => !['frequency', 'scope', 'reminderLeadMinutes'].includes(key),
      )
    )
      invalid();
    const scope = validateReportScope(value.scope ?? rawQuery.scope);
    if ('reminderLeadMinutes' in value) {
      if (
        'frequency' in value ||
        ![null, 60, 120, 1440, 2880].includes(
          value.reminderLeadMinutes as number | null,
        )
      )
        invalid();
      return this.service.updateWorkReportReminder(
        headers,
        projectId,
        value.reminderLeadMinutes as number | null,
        scope ?? 'MEMBER',
      );
    }
    return scope
      ? this.service.updateWorkReportSettings(
          headers,
          projectId,
          validateReportFrequency(value.frequency),
          scope,
        )
      : this.service.updateWorkReportSettings(
          headers,
          projectId,
          validateReportFrequency(value.frequency),
        );
  }

  @Get('work-reports')
  listWorkReports(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Query() rawQuery: Record<string, unknown> = {},
  ) {
    assertQueryKeys(rawQuery, [
      'page',
      'pageSize',
      'status',
      'scope',
      'memberId',
      'period',
      'search',
      'documentId',
      'taskId',
    ]);
    const scope = validateReportScope(rawQuery.scope);
    const filters = validateWorkReportsListFilters(rawQuery);
    const page = positiveInteger(rawQuery.page, 1, MAX_PAGINATION_PAGE);
    const pageSize = positiveInteger(rawQuery.pageSize, 20, 100);
    const status = optionalStatus(rawQuery.status, workReportStatuses);
    if (filters) {
      return this.service.listWorkReports(
        this.requestHeaders(request),
        projectId,
        page,
        pageSize,
        status,
        scope ?? 'MEMBER',
        filters,
      );
    }
    return scope
      ? this.service.listWorkReports(
          this.requestHeaders(request),
          projectId,
          page,
          pageSize,
          status,
          scope,
        )
      : this.service.listWorkReports(
          this.requestHeaders(request),
          projectId,
          page,
          pageSize,
          status,
        );
  }

  @Post('work-reports')
  @HttpCode(HttpStatus.OK)
  saveCurrentWorkReportDraft(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
    @Query() rawQuery: Record<string, unknown> = {},
  ) {
    assertQueryKeys(rawQuery, ['scope']);
    const scope = validateReportScope(rawQuery.scope);
    return scope
      ? this.service.saveCurrentWorkReportDraft(
          this.mutationHeaders(request),
          projectId,
          validateWorkReportInput(body),
          scope,
        )
      : this.service.saveCurrentWorkReportDraft(
          this.mutationHeaders(request),
          projectId,
          validateWorkReportInput(body),
        );
  }

  @Post('work-reports/bulk-action')
  @HttpCode(HttpStatus.OK)
  bulkWorkReportAction(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ) {
    return this.service.bulkWorkReportAction(
      this.mutationHeaders(request),
      projectId,
      validateBulkGovernancePayload(body, bulkWorkReportActions),
    );
  }

  @Delete('work-reports/:reportId/file')
  @HttpCode(HttpStatus.OK)
  purgeWorkReportFile(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Query() rawQuery: Record<string, unknown> = {},
    @Body() body?: unknown,
  ) {
    assertQueryKeys(rawQuery, ['reopen']);
    if (
      rawQuery.reopen !== undefined &&
      rawQuery.reopen !== 'true' &&
      rawQuery.reopen !== 'false'
    ) {
      invalid();
    }
    const payload =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const reopen = rawQuery.reopen === 'true' || payload.reopen === true;
    const comment =
      typeof payload.comment === 'string' && payload.comment.trim()
        ? payload.comment.trim().slice(0, 2000)
        : undefined;
    return this.service.purgeWorkReportArtifact(
      this.mutationHeaders(request),
      projectId,
      reportId,
      {
        ...(reopen ? { reopen: true } : {}),
        ...(comment ? { comment } : {}),
      },
    );
  }

  @Put('work-reports/:reportId/file')
  async uploadWorkReportFile(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
  ) {
    const headers = this.mutationHeaders(request);
    // SEC-BE-007: Authorize caller BEFORE reading up to 20 MB from request stream.
    if (typeof this.service.assertUploadAuthorized === 'function') {
      await this.service.assertUploadAuthorized(headers, projectId);
    }
    const limit = 20 * 1024 * 1024;
    const declaredLength = Number(request.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > limit)
      throw new BadRequestException({ code: 'DOCUMENT_FILE_TOO_LARGE' });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const bytes = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > limit)
        throw new BadRequestException({ code: 'DOCUMENT_FILE_TOO_LARGE' });
      chunks.push(bytes);
    }
    let name: string;
    try {
      name = decodeURIComponent(
        headerValue(request.headers['x-file-name']) ?? '',
      );
    } catch {
      throw new BadRequestException({ code: 'DOCUMENT_FILE_INVALID' });
    }
    return this.service.uploadWorkReportFile(
      headers,
      projectId,
      reportId,
      name,
      request.headers['content-type'] ?? '',
      Buffer.concat(chunks),
    );
  }

  @Get('work-reports/:reportId/file')
  async downloadWorkReportFile(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Query() rawQuery: Record<string, unknown> = {},
  ) {
    assertQueryKeys(rawQuery, ['proxy', 'format']);
    if (
      rawQuery.proxy !== undefined &&
      rawQuery.proxy !== 'true' &&
      rawQuery.proxy !== 'false'
    ) {
      invalid();
    }
    if (rawQuery.format !== undefined && rawQuery.format !== 'url') {
      invalid();
    }
    const headers = this.requestHeaders(request);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');

    if (rawQuery.format === 'url') {
      return this.service.resolveWorkReportFileDownloadUrl(
        headers,
        projectId,
        reportId,
      );
    }

    if (
      rawQuery.proxy !== 'true' &&
      typeof this.service.resolveWorkReportFileDownloadUrl === 'function'
    ) {
      const direct = await this.service.resolveWorkReportFileDownloadUrl(
        headers,
        projectId,
        reportId,
      );
      if (direct.mode === 'DIRECT_GET' && direct.downloadUrl) {
        response.setHeader('Location', direct.downloadUrl);
        response.status(HttpStatus.FOUND);
        return;
      }
    }

    const file = await this.service.downloadWorkReportFile(
      headers,
      projectId,
      reportId,
    );
    response.setHeader('Content-Type', file.contentType);
    response.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );
    return new StreamableFile(file.bytes);
  }

  @Get('work-reports/:reportId/knowledge-status')
  getWorkReportKnowledgeStatus(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
  ) {
    return this.service.getWorkReportKnowledgeStatus(
      this.requestHeaders(request),
      projectId,
      reportId,
    );
  }

  @Get('work-reports/:reportId/knowledge-chunks')
  getWorkReportKnowledgeChunks(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Query() rawQuery: Record<string, unknown> = {},
  ) {
    assertQueryKeys(rawQuery, ['limit', 'offset']);
    const limit =
      rawQuery.limit === undefined
        ? 50
        : positiveInteger(rawQuery.limit, 50, 200);
    const offset =
      rawQuery.offset === undefined
        ? 0
        : rawQuery.offset === '0' || rawQuery.offset === 0
          ? 0
          : positiveInteger(rawQuery.offset, 0, 100000);
    return this.service.getWorkReportKnowledgeChunks(
      this.requestHeaders(request),
      projectId,
      reportId,
      { limit, offset },
    );
  }

  @Post('work-reports/:reportId/knowledge-sync')
  @HttpCode(HttpStatus.OK)
  syncWorkReportToSag(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
  ) {
    return this.service.syncWorkReportToSag(
      this.mutationHeaders(request),
      projectId,
      reportId,
    );
  }

  @Post('work-reports/:reportId/knowledge-control')
  @HttpCode(HttpStatus.OK)
  controlWorkReportKnowledge(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Body() body: unknown,
  ) {
    const payload = record(body);
    const action = optionalStatus<DocumentKnowledgeControlAction>(
      payload.action,
      ['PAUSE', 'RESUME', 'REPROCESS', 'REVOKE'],
    );
    if (!action) invalid();
    return this.service.controlWorkReportKnowledge(
      this.mutationHeaders(request),
      projectId,
      reportId,
      action,
    );
  }

  @Get('work-reports/:reportId')
  async getWorkReport(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Res({ passthrough: true }) response?: Response,
  ) {
    const result = await this.service.getWorkReport(
      this.requestHeaders(request),
      projectId,
      reportId,
    );
    this.setEntityEtagHeader(response, result?.updatedAt);
    return result;
  }

  @Patch('work-reports/:reportId')
  updateWorkReportDraft(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Body() body: unknown,
  ) {
    return this.service.updateWorkReportDraft(
      this.mutationHeaders(request),
      projectId,
      reportId,
      validateWorkReportInput(body),
    );
  }

  @Post('work-reports/:reportId/submit')
  @HttpCode(HttpStatus.OK)
  submitWorkReport(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Body() body?: unknown,
  ) {
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const payload = body as Record<string, unknown>;
      if (Object.keys(payload).some((key) => key !== 'autoApprove')) {
        invalid();
      }
      if (
        payload.autoApprove !== undefined &&
        typeof payload.autoApprove !== 'boolean'
      ) {
        invalid();
      }
    }
    // BE-LOGIC-001: Never forward autoApprove shortcut; always submit for independent review.
    return this.service.submitWorkReport(
      this.mutationHeaders(request),
      projectId,
      reportId,
    );
  }

  @Post('work-reports/:reportId/approve')
  @HttpCode(HttpStatus.OK)
  approveWorkReport(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Body() body: unknown,
  ) {
    return this.service.reviewWorkReport(
      this.mutationHeaders(request),
      projectId,
      reportId,
      'APPROVED',
      validateReviewInput(body, false),
    );
  }

  @Post('work-reports/:reportId/request-changes')
  @HttpCode(HttpStatus.OK)
  requestWorkReportChanges(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Body() body: unknown,
  ) {
    return this.service.reviewWorkReport(
      this.mutationHeaders(request),
      projectId,
      reportId,
      'CHANGES_REQUESTED',
      validateReviewInput(body, true),
    );
  }

  @Post('work-reports/:reportId/reject')
  @HttpCode(HttpStatus.OK)
  rejectWorkReport(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Body() body: unknown,
  ) {
    return this.service.reviewWorkReport(
      this.mutationHeaders(request),
      projectId,
      reportId,
      'REJECTED',
      validateReviewInput(body, true),
    );
  }

  private setEntityEtagHeader(
    response: Response | undefined,
    updatedAt: string | undefined,
  ): void {
    if (!response || !updatedAt) return;
    const ms = Date.parse(updatedAt);
    if (Number.isFinite(ms)) {
      response.setHeader('ETag', `W/"${ms}"`);
    }
  }

  private requestHeaders(request: Request) {
    return {
      authorization: headerValue(request.headers.authorization),
      cookie: headerValue(request.headers.cookie),
      csrfToken: headerValue(request.headers['x-csrf-token']),
      organizationId: resolveExpectedOrganizationHeader(request.headers),
      requestId: headerValue(request.headers['x-request-id']),
      ifMatch: headerValue(request.headers['if-match']),
    };
  }

  private mutationHeaders(request: Request) {
    const headers = this.requestHeaders(request);
    assertCookieAuthCsrf(
      headers.authorization,
      headers.cookie,
      headers.csrfToken,
      'CSRF_INVALID',
    );
    return headers;
  }
}
