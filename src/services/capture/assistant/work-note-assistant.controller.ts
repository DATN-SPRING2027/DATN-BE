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
  WORK_NOTE_ASSISTANT_ACTIONS,
  WORK_NOTE_EDITOR_SCHEMAS,
  WORK_NOTE_SECTION_IDS,
  assertAllowlistedRecord,
  assertNonNegativeInt,
  assertObjectId,
  assertSha256,
  assertUuid,
  validationError,
  type CaptureAssistantLanguage,
  type WorkNoteApplyInput,
  type WorkNoteAssistantAction,
  type WorkNoteDraftPayload,
  type WorkNoteEditorSchema,
  type WorkNoteProposeInput,
  type WorkNoteSectionId,
} from './capture-assistant.types';
import { WorkNoteAssistantService } from './work-note-assistant.service';

function parseLanguage(raw: unknown): CaptureAssistantLanguage | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (raw === 'en' || raw === 'vi') return raw;
  throw validationError('language must be "en" or "vi".');
}

function parseDraftPayload(raw: unknown): WorkNoteDraftPayload {
  const rec = assertAllowlistedRecord(
    raw,
    ['title', 'contentMarkdown', 'accomplishments', 'approach', 'reason'],
    'draft',
  );
  if (typeof rec.title !== 'string' || rec.title.length > 300) {
    throw validationError('draft.title must be a string up to 300 characters.');
  }
  const optionalText = (key: string, maxLen: number): string | undefined => {
    const val = rec[key];
    if (val === undefined) return undefined;
    if (typeof val !== 'string' || val.length > maxLen) {
      throw validationError(
        `draft.${key} must be a string up to ${maxLen} characters.`,
      );
    }
    return val;
  };
  return {
    title: rec.title,
    contentMarkdown: optionalText('contentMarkdown', 30_000),
    accomplishments: optionalText('accomplishments', 10_000),
    approach: optionalText('approach', 10_000),
    reason: optionalText('reason', 10_000),
  };
}

function parseProposeInput(body: unknown): WorkNoteProposeInput {
  const rec = assertAllowlistedRecord(body, [
    'operationId',
    'taskId',
    'noteId',
    'draftId',
    'baseDraftRevision',
    'baseContentHash',
    'action',
    'editorSchema',
    'draft',
    'instruction',
    'language',
    'includeReferenceSuggestions',
  ]);

  if (
    typeof rec.action !== 'string' ||
    !WORK_NOTE_ASSISTANT_ACTIONS.includes(rec.action as WorkNoteAssistantAction)
  ) {
    throw validationError(
      `action must be one of: ${WORK_NOTE_ASSISTANT_ACTIONS.join(', ')}.`,
    );
  }
  if (
    typeof rec.editorSchema !== 'string' ||
    !WORK_NOTE_EDITOR_SCHEMAS.includes(rec.editorSchema as WorkNoteEditorSchema)
  ) {
    throw validationError(
      `editorSchema must be one of: ${WORK_NOTE_EDITOR_SCHEMAS.join(', ')}.`,
    );
  }
  if (
    rec.instruction !== undefined &&
    (typeof rec.instruction !== 'string' || rec.instruction.length > 1_000)
  ) {
    throw validationError('instruction must be a string up to 1000 chars.');
  }
  if (
    rec.includeReferenceSuggestions !== undefined &&
    typeof rec.includeReferenceSuggestions !== 'boolean'
  ) {
    throw validationError('includeReferenceSuggestions must be a boolean.');
  }

  return {
    operationId: assertUuid(rec.operationId, 'operationId'),
    taskId: assertObjectId(rec.taskId, 'taskId'),
    ...(rec.noteId !== undefined && rec.noteId !== null && rec.noteId !== ''
      ? { noteId: assertObjectId(rec.noteId, 'noteId') }
      : {}),
    ...(rec.draftId !== undefined && rec.draftId !== null && rec.draftId !== ''
      ? { draftId: assertUuid(rec.draftId, 'draftId') }
      : {}),
    baseDraftRevision: assertNonNegativeInt(
      rec.baseDraftRevision,
      'baseDraftRevision',
    ),
    baseContentHash: assertSha256(rec.baseContentHash, 'baseContentHash'),
    action: rec.action as WorkNoteAssistantAction,
    editorSchema: rec.editorSchema as WorkNoteEditorSchema,
    draft: parseDraftPayload(rec.draft),
    ...(rec.instruction !== undefined ? { instruction: rec.instruction } : {}),
    language: parseLanguage(rec.language),
    ...(rec.includeReferenceSuggestions !== undefined
      ? { includeReferenceSuggestions: rec.includeReferenceSuggestions }
      : {}),
  };
}

function parseApplyInput(body: unknown): WorkNoteApplyInput {
  const rec = assertAllowlistedRecord(body, [
    'operationId',
    'expectedBaseDraftRevision',
    'currentDraftRevision',
    'currentContentHash',
    'selectedSectionIds',
    'selectedReferenceIds',
    'applyTitle',
    'currentDraft',
  ]);

  if (
    !Array.isArray(rec.selectedSectionIds) ||
    rec.selectedSectionIds.length > WORK_NOTE_SECTION_IDS.length ||
    rec.selectedSectionIds.some(
      (id) =>
        typeof id !== 'string' ||
        !WORK_NOTE_SECTION_IDS.includes(id as WorkNoteSectionId),
    )
  ) {
    throw validationError('selectedSectionIds must be valid section IDs.');
  }

  if (
    rec.selectedReferenceIds !== undefined &&
    (!Array.isArray(rec.selectedReferenceIds) ||
      rec.selectedReferenceIds.length > 10 ||
      rec.selectedReferenceIds.some(
        (id) => typeof id !== 'string' || !id.trim() || id.length > 100,
      ))
  ) {
    throw validationError(
      'selectedReferenceIds must be an array of valid reference IDs.',
    );
  }

  if (rec.applyTitle !== undefined && typeof rec.applyTitle !== 'boolean') {
    throw validationError('applyTitle must be a boolean.');
  }

  return {
    operationId: assertUuid(rec.operationId, 'operationId'),
    expectedBaseDraftRevision: assertNonNegativeInt(
      rec.expectedBaseDraftRevision,
      'expectedBaseDraftRevision',
    ),
    currentDraftRevision: assertNonNegativeInt(
      rec.currentDraftRevision,
      'currentDraftRevision',
    ),
    currentContentHash: assertSha256(
      rec.currentContentHash,
      'currentContentHash',
    ),
    selectedSectionIds: Array.from(
      new Set(rec.selectedSectionIds as WorkNoteSectionId[]),
    ),
    ...(rec.selectedReferenceIds !== undefined
      ? {
          selectedReferenceIds: Array.from(
            new Set(rec.selectedReferenceIds as string[]),
          ),
        }
      : {}),
    applyTitle: Boolean(rec.applyTitle),
    currentDraft: parseDraftPayload(rec.currentDraft),
  };
}

@Controller('capture/projects/:projectId/assistant/work-notes')
export class WorkNoteAssistantController {
  constructor(private readonly service: WorkNoteAssistantService) {}

  @Post('propose')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  propose(
    @Req() request: Request & { requestId?: string },
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ) {
    const headers = readAiMutationHeaders(request);
    return this.service.propose(headers, projectId, parseProposeInput(body));
  }

  @Post('proposals/:proposalId/apply')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  apply(
    @Req() request: Request & { requestId?: string },
    @Param('projectId') projectId: string,
    @Param('proposalId') proposalId: string,
    @Body() body: unknown,
  ) {
    const headers = readAiMutationHeaders(request);
    return this.service.apply(
      headers,
      projectId,
      assertUuid(proposalId, 'proposalId'),
      parseApplyInput(body),
    );
  }

  @Post('proposals/:proposalId/discard')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  discard(
    @Req() request: Request & { requestId?: string },
    @Param('projectId') projectId: string,
    @Param('proposalId') proposalId: string,
  ) {
    const headers = readAiMutationHeaders(request);
    return this.service.discard(
      headers,
      projectId,
      assertUuid(proposalId, 'proposalId'),
    );
  }
}
