import {
  Controller,
  Delete,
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
  sendOrStreamUpstreamResponse,
} from './gateway-proxy.util';

// BE-LOGIC-001: Strip untrusted client `x-auto-sync-sag` header at the Gateway boundary.
const requestHeaders = [
  'accept',
  'authorization',
  'content-type',
  'cookie',
  'x-content-sha256',
  'x-csrf-token',
  'x-expected-organization-id',
  'x-file-name',
  'x-organization-id',
  'x-request-id',
  'traceparent',
] as const;

const responseHeaders = [
  'cache-control',
  'content-length',
  'content-security-policy',
  'content-type',
  'content-disposition',
  'location',
  'retry-after',
  'www-authenticate',
  'x-content-type-options',
  'x-request-id',
] as const;

@Controller('capture/projects/:projectId')
export class GatewayCaptureController {
  constructor(private readonly config: ConfigService) {}
  @Put('editor-drafts/sources/WORK_REPORT/:resourceId/document-links')
  editorReportLinks(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('editor-drafts')
  resumeEditor(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('editor-drafts')
  createEditor(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('editor-drafts/:draftId')
  getEditor(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Patch('editor-drafts/:draftId')
  updateEditor(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Delete('editor-drafts/:draftId')
  discardEditor(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('editor-drafts/:draftId/reset-chat')
  resetEditorChat(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('editor-drafts/:draftId/agent/messages')
  messageEditor(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('editor-drafts/:draftId/agent/suggestions/:suggestionId/apply')
  applyEditor(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('editor-drafts/:draftId/save')
  saveEditor(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('editor-drafts/sources/:workflow/:resourceId/versions')
  versionsEditor(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('editor-drafts/sources/:workflow/:resourceId/restore')
  restoreEditor(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('work-note-drafts')
  resumeAgentDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Post('work-note-drafts')
  createAgentDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Get('work-note-drafts/:draftId')
  getAgentDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Get('work-note-drafts/:draftId/history')
  getAgentDraftHistory(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Patch('work-note-drafts/:draftId')
  updateAgentDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Delete('work-note-drafts/:draftId')
  discardAgentDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Post('work-note-drafts/:draftId/reset-chat')
  resetAgentChat(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Post('work-note-drafts/:draftId/agent/messages')
  agentMessage(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Post('work-note-drafts/:draftId/agent/assessments')
  assessTaskNote(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Post('work-note-drafts/:draftId/agent/assessments/:assessmentId/replies')
  replyTaskAssessment(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Post('work-note-drafts/:draftId/agent/assessments/:assessmentId/rewrite')
  rewriteTaskAssessment(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Post('work-note-drafts/:draftId/agent/assessments/:assessmentId/corrections')
  correctTaskAssessment(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Post('work-note-drafts/:draftId/agent/assessments/:assessmentId/reset')
  resetTaskAssessment(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Post(
    'work-note-drafts/:draftId/agent/assessments/:assessmentId/validate-author',
  )
  validateTaskAssessmentAuthor(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }
  @Post('work-note-drafts/:draftId/agent/assessments/:assessmentId/feedback')
  feedbackTaskAssessment(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Post('work-note-drafts/:draftId/agent/suggestions/:suggestionId/apply')
  applyAgentSuggestion(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Post('work-note-drafts/:draftId/save')
  saveAgentDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Get('tasks/:taskId/notes/:noteId/versions')
  taskNoteVersions(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }
  @Post('tasks/:taskId/notes/:noteId/restore')
  restoreTaskNote(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('tasks/:taskId/notes')
  listTaskNotes(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('tasks/:taskId/notes')
  createTaskNote(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Patch('tasks/:taskId/notes/:noteId')
  updateTaskNote(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Delete('tasks/:taskId/notes/:noteId')
  deleteTaskNote(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('tasks/:taskId/notes/:noteId')
  getTaskNote(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('work-notes')
  listProjectTaskNotes(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('work-notes/bulk-action')
  bulkTaskNoteAction(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('work-notes/:noteId')
  getProjectTaskNote(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Delete('work-notes/:noteId')
  deleteProjectTaskNote(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Delete('work-notes/:noteId/file')
  purgeTaskNoteFile(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('work-notes/:noteId/approve')
  approveTaskNote(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('work-notes/:noteId/request-changes')
  requestTaskNoteChanges(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('work-notes/:noteId/reject')
  rejectTaskNote(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('work-notes/:noteId/file')
  downloadTaskNoteFile(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('work-notes/:noteId/knowledge-status')
  getTaskNoteKnowledgeStatus(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Get('work-notes/:noteId/knowledge-chunks')
  getTaskNoteKnowledgeChunks(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('work-notes/:noteId/knowledge-sync')
  syncTaskNoteToSag(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('work-notes/:noteId/knowledge-control')
  controlTaskNoteKnowledge(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('documents')
  listDocuments(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('documents')
  createDocument(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('documents/:documentId')
  getDocument(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Patch('documents/:documentId')
  updateDocumentDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Delete('documents/:documentId')
  deleteDocument(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Put('documents/:documentId/file')
  uploadDocumentFile(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('documents/:documentId/file/upload-intent')
  createDocumentUploadIntent(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('documents/:documentId/file/confirm-upload')
  confirmDocumentUpload(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('documents/:documentId/file')
  downloadDocumentFile(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('documents/:documentId/submit')
  submitDocument(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('documents/:documentId/comment')
  commentDocument(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('documents/:documentId/approve')
  approveDocument(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('documents/:documentId/request-changes')
  requestDocumentChanges(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('documents/:documentId/reject')
  rejectDocument(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('documents/:documentId/archive')
  archiveDocument(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('documents/:documentId/knowledge-status')
  getDocumentKnowledgeStatus(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Get('documents/:documentId/knowledge-chunks')
  getDocumentKnowledgeChunks(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('documents/:documentId/knowledge-sync')
  syncDocumentToSag(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('documents/:documentId/knowledge-control')
  controlDocumentKnowledge(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('work-report-settings')
  getWorkReportSettings(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Patch('work-report-settings')
  updateWorkReportSettings(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('work-reports')
  listWorkReports(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('work-reports')
  saveCurrentWorkReportDraft(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('work-reports/bulk-action')
  bulkWorkReportAction(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('work-reports/ai/period-pulse')
  getWorkReportPeriodPulse(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('work-reports/ai/period-pulse/refresh')
  refreshWorkReportPeriodPulse(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('work-reports/:reportId/ai/auto-draft')
  generateWorkReportAutoDraft(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Get('work-reports/:reportId/ai/verification')
  getWorkReportVerification(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('work-reports/:reportId/ai/verification/run')
  runWorkReportVerification(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Get('work-reports/:reportId')
  getWorkReport(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Put('work-reports/:reportId/file')
  uploadWorkReportFile(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Delete('work-reports/:reportId/file')
  purgeWorkReportFile(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('work-reports/:reportId/file')
  downloadWorkReportFile(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Patch('work-reports/:reportId')
  updateWorkReportDraft(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('work-reports/:reportId/submit')
  submitWorkReport(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('work-reports/:reportId/approve')
  approveWorkReport(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('work-reports/:reportId/request-changes')
  requestWorkReportChanges(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('work-reports/:reportId/reject')
  rejectWorkReport(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Get('work-reports/:reportId/knowledge-status')
  getWorkReportKnowledgeStatus(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Get('work-reports/:reportId/knowledge-chunks')
  getWorkReportKnowledgeChunks(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  @Post('work-reports/:reportId/knowledge-sync')
  syncWorkReportToSag(@Req() request: Request, @Res() response: Response) {
    return this.forward(request, response);
  }

  @Post('work-reports/:reportId/knowledge-control')
  controlWorkReportKnowledge(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.forward(request, response);
  }

  private async forward(request: Request, response: Response): Promise<void> {
    response.setHeader('cache-control', 'no-store');
    const baseUrl = this.config.getOrThrow<string>('CAPTURE_SERVICE_URL');
    const targetUrl = buildSafeInternalProxyUrl(request.originalUrl, baseUrl);
    const headers = collectForwardedRequestHeaders(request, requestHeaders);

    const fileTransfer =
      /^\/api\/v1\/capture\/projects\/[^/]+\/(?:documents|work-reports|work-notes)\/[^/]+\/file(?:\?|$)/.test(
        request.originalUrl,
      );
    const streamUpload = request.method === 'PUT' && fileTransfer;
    const body =
      request.method === 'GET' || request.method === 'HEAD'
        ? undefined
        : streamUpload
          ? (request as unknown as BodyInit)
          : request.body === undefined
            ? undefined
            : JSON.stringify(request.body);

    let upstream: globalThis.Response;
    try {
      upstream = await fetch(targetUrl, {
        method: request.method,
        headers,
        ...(body === undefined ? {} : { body }),
        ...(streamUpload ? { duplex: 'half' } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(
          /\/(?:work-note-drafts|editor-drafts)\/[^/]+\/agent\/(?:messages(?:\?|$)|assessments(?:\/|\?|$))|\/work-reports\/(?:ai\/period-pulse|[^/]+\/ai\/(?:auto-draft|verification))/.test(
            request.originalUrl,
          )
            ? Math.max(
                185_000,
                this.config.getOrThrow<number>('BACKEND_TIMEOUT_MS'),
              )
            : this.config.getOrThrow<number>(
                fileTransfer ? 'CAPTURE_FILE_TIMEOUT_MS' : 'BACKEND_TIMEOUT_MS',
              ),
        ),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new GatewayTimeoutException('Capture service timed out');
      }
      throw new ServiceUnavailableException('Capture service unavailable');
    }

    for (const name of responseHeaders) {
      const value = upstream.headers.get(name);
      if (value) response.setHeader(name, value);
    }
    await sendOrStreamUpstreamResponse(upstream, response, {
      preferStream: fileTransfer && request.method === 'GET',
    });
  }
}
