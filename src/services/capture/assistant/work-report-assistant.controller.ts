import {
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
import { readAiMutationHeaders } from '../../../integrations/ai-engine/shared-ai';
import {
  WORK_REPORT_ASSISTANT_ACTIONS,
  WORK_REPORT_SECTION_IDS,
  assertAllowlistedRecord,
  assertNonNegativeInt,
  assertObjectId,
  assertSha256,
  assertUuid,
  validationError,
  type CaptureAssistantLanguage,
  type WorkReportApplyInput,
  type WorkReportAssistantAction,
  type WorkReportProposeInput,
  type WorkReportSectionId,
} from './capture-assistant.types';
import { WorkReportAssistantService } from './work-report-assistant.service';

function parseLanguage(raw: unknown): CaptureAssistantLanguage | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (raw === 'en' || raw === 'vi') return raw;
  throw validationError('language must be "en" or "vi".');
}

function parseOptionalString(
  raw: unknown,
  field: string,
  maxLen: number,
): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length > maxLen) {
    throw validationError(`${field} must be a string up to ${maxLen} chars.`);
  }
  return raw;
}

function parseProposeInput(body: unknown): WorkReportProposeInput {
  const rec = assertAllowlistedRecord(body, [
    'operationId',
    'action',
    'baseReportVersion',
    'baseContentHash',
    'language',
    'periodStart',
    'periodEnd',
    'timezone',
    'currentDraft',
  ]);

  if (
    typeof rec.action !== 'string' ||
    !WORK_REPORT_ASSISTANT_ACTIONS.includes(
      rec.action as WorkReportAssistantAction,
    )
  ) {
    throw validationError(
      `action must be one of: ${WORK_REPORT_ASSISTANT_ACTIONS.join(', ')}.`,
    );
  }

  let currentDraft: WorkReportProposeInput['currentDraft'];
  if (rec.currentDraft !== undefined) {
    const draftRec = assertAllowlistedRecord(
      rec.currentDraft,
      ['title', 'contentMarkdown'],
      'currentDraft',
    );
    currentDraft = {
      ...(draftRec.title !== undefined
        ? {
            title:
              typeof draftRec.title === 'string' && draftRec.title.length <= 300
                ? draftRec.title
                : (() => {
                    throw validationError(
                      'currentDraft.title must be a string up to 300 chars.',
                    );
                  })(),
          }
        : {}),
      ...(draftRec.contentMarkdown !== undefined
        ? {
            contentMarkdown:
              typeof draftRec.contentMarkdown === 'string' &&
              draftRec.contentMarkdown.length <= 30_000
                ? draftRec.contentMarkdown
                : (() => {
                    throw validationError(
                      'currentDraft.contentMarkdown must be a string up to 30000 chars.',
                    );
                  })(),
          }
        : {}),
    };
  }

  return {
    operationId: assertUuid(rec.operationId, 'operationId'),
    action: rec.action as WorkReportAssistantAction,
    baseReportVersion: assertNonNegativeInt(
      rec.baseReportVersion,
      'baseReportVersion',
    ),
    baseContentHash: assertSha256(rec.baseContentHash, 'baseContentHash'),
    language: parseLanguage(rec.language),
    periodStart: parseOptionalString(rec.periodStart, 'periodStart', 64),
    periodEnd: parseOptionalString(rec.periodEnd, 'periodEnd', 64),
    timezone: parseOptionalString(rec.timezone, 'timezone', 80),
    ...(currentDraft ? { currentDraft } : {}),
  };
}

function parseApplyInput(body: unknown): WorkReportApplyInput {
  const rec = assertAllowlistedRecord(body, [
    'operationId',
    'expectedBaseReportVersion',
    'currentReportVersion',
    'currentContentHash',
    'selectedSectionIds',
    'mode',
    'applyTitle',
    'currentDraft',
  ]);

  if (
    !Array.isArray(rec.selectedSectionIds) ||
    rec.selectedSectionIds.length > WORK_REPORT_SECTION_IDS.length ||
    rec.selectedSectionIds.some(
      (id) =>
        typeof id !== 'string' ||
        !WORK_REPORT_SECTION_IDS.includes(id as WorkReportSectionId),
    )
  ) {
    throw validationError('selectedSectionIds must be valid section IDs.');
  }

  if (rec.mode !== 'replace_selected' && rec.mode !== 'append_selected') {
    throw validationError(
      'mode must be "replace_selected" or "append_selected".',
    );
  }

  if (rec.applyTitle !== undefined && typeof rec.applyTitle !== 'boolean') {
    throw validationError('applyTitle must be a boolean.');
  }

  const draftRec = assertAllowlistedRecord(
    rec.currentDraft,
    ['title', 'contentMarkdown'],
    'currentDraft',
  );
  if (typeof draftRec.title !== 'string' || draftRec.title.length > 300) {
    throw validationError(
      'currentDraft.title must be a string up to 300 chars.',
    );
  }
  if (
    typeof draftRec.contentMarkdown !== 'string' ||
    draftRec.contentMarkdown.length > 30_000
  ) {
    throw validationError(
      'currentDraft.contentMarkdown must be a string up to 30000 chars.',
    );
  }

  return {
    operationId: assertUuid(rec.operationId, 'operationId'),
    expectedBaseReportVersion: assertNonNegativeInt(
      rec.expectedBaseReportVersion,
      'expectedBaseReportVersion',
    ),
    currentReportVersion: assertNonNegativeInt(
      rec.currentReportVersion,
      'currentReportVersion',
    ),
    currentContentHash: assertSha256(
      rec.currentContentHash,
      'currentContentHash',
    ),
    selectedSectionIds: Array.from(
      new Set(rec.selectedSectionIds as WorkReportSectionId[]),
    ),
    mode: rec.mode,
    applyTitle: Boolean(rec.applyTitle),
    currentDraft: {
      title: draftRec.title,
      contentMarkdown: draftRec.contentMarkdown,
    },
  };
}

@Controller('capture/projects/:projectId/assistant/work-reports')
export class WorkReportAssistantController {
  constructor(private readonly service: WorkReportAssistantService) {}

  @Post(':reportId/propose')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  propose(
    @Req() request: Request & { requestId?: string },
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Body() body: unknown,
  ) {
    const headers = readAiMutationHeaders(request);
    return this.service.propose(
      headers,
      projectId,
      assertObjectId(reportId, 'reportId'),
      parseProposeInput(body),
    );
  }

  @Post(':reportId/proposals/:proposalId/apply')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  apply(
    @Req() request: Request & { requestId?: string },
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Param('proposalId') proposalId: string,
    @Body() body: unknown,
  ) {
    const headers = readAiMutationHeaders(request);
    return this.service.apply(
      headers,
      projectId,
      assertObjectId(reportId, 'reportId'),
      assertUuid(proposalId, 'proposalId'),
      parseApplyInput(body),
    );
  }

  @Post(':reportId/proposals/:proposalId/discard')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  discard(
    @Req() request: Request & { requestId?: string },
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Param('proposalId') proposalId: string,
  ) {
    const headers = readAiMutationHeaders(request);
    return this.service.discard(
      headers,
      projectId,
      assertObjectId(reportId, 'reportId'),
      assertUuid(proposalId, 'proposalId'),
    );
  }
}
