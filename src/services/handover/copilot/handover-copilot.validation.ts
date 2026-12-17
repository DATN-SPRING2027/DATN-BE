import { BadRequestException } from '@nestjs/common';
import type { HandoverQuestionTurnDto } from '../application/handover.types';
import type {
  CopilotAskRequestDto,
  CopilotPlanReviewOutcome,
  CopilotReadingState,
  GenerateCopilotPlanRequestDto,
  ReviewCopilotPlanRequestDto,
  SubmitCopilotClarificationRequestDto,
  UpdateReadingProgressRequestDto,
} from './handover-copilot.types';

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const STEP_ID_RE = /^[a-f0-9]{16,64}$/i;
const REVIEW_OUTCOMES = new Set<CopilotPlanReviewOutcome>([
  'APPROVED',
  'CHANGES_REQUESTED',
  'REJECTED',
]);
const READING_STATES = new Set<CopilotReadingState>([
  'UNREAD',
  'OPENED',
  'READ',
]);

function validationError(message: string, field?: string): BadRequestException {
  return new BadRequestException({
    code: 'VALIDATION_FAILED',
    message,
    details: field ? { field } : {},
  });
}

function assertPlainObject(
  raw: unknown,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw validationError('Request body must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw validationError(
        `Unknown or disallowed request field '${key}'.`,
        key,
      );
    }
  }
  return obj;
}

export function assertHexObjectId(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !OBJECT_ID_RE.test(raw.trim())) {
    throw validationError(`${field} must be a valid 24-hex ObjectId.`, field);
  }
  return raw.trim().toLowerCase();
}

function assertPositiveInt(raw: unknown, field: string): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw validationError(`${field} must be a positive integer.`, field);
  }
  return raw;
}

function assertNonEmptyString(
  raw: unknown,
  field: string,
  maxLength: number,
): string {
  if (typeof raw !== 'string') {
    throw validationError(`${field} must be a string.`, field);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw validationError(
      `${field} must be between 1 and ${maxLength} characters.`,
      field,
    );
  }
  return trimmed;
}

export function validateGenerateCopilotPlanRequest(
  raw: unknown,
): GenerateCopilotPlanRequestDto {
  const obj = assertPlainObject(
    raw,
    new Set([
      'expectedRevisionId',
      'expectedAssignmentVersion',
      'includeProjectSearchEnrichment',
    ]),
  );

  const expectedRevisionId = assertHexObjectId(
    obj.expectedRevisionId,
    'expectedRevisionId',
  );
  const expectedAssignmentVersion = assertPositiveInt(
    obj.expectedAssignmentVersion,
    'expectedAssignmentVersion',
  );

  let includeProjectSearchEnrichment = true;
  if (obj.includeProjectSearchEnrichment !== undefined) {
    if (typeof obj.includeProjectSearchEnrichment !== 'boolean') {
      throw validationError(
        'includeProjectSearchEnrichment must be a boolean.',
        'includeProjectSearchEnrichment',
      );
    }
    includeProjectSearchEnrichment = obj.includeProjectSearchEnrichment;
  }

  return {
    expectedRevisionId,
    expectedAssignmentVersion,
    includeProjectSearchEnrichment,
  };
}

export function validateReviewCopilotPlanRequest(
  raw: unknown,
): ReviewCopilotPlanRequestDto {
  const obj = assertPlainObject(
    raw,
    new Set([
      'expectedPlanVersion',
      'expectedRevisionId',
      'expectedAssignmentVersion',
      'outcome',
      'note',
    ]),
  );

  const expectedPlanVersion = assertPositiveInt(
    obj.expectedPlanVersion,
    'expectedPlanVersion',
  );
  const expectedRevisionId = assertHexObjectId(
    obj.expectedRevisionId,
    'expectedRevisionId',
  );
  const expectedAssignmentVersion = assertPositiveInt(
    obj.expectedAssignmentVersion,
    'expectedAssignmentVersion',
  );

  if (
    typeof obj.outcome !== 'string' ||
    !REVIEW_OUTCOMES.has(obj.outcome as CopilotPlanReviewOutcome)
  ) {
    throw validationError(
      'outcome must be APPROVED, CHANGES_REQUESTED, or REJECTED.',
      'outcome',
    );
  }

  const note = assertNonEmptyString(obj.note, 'note', 2000);

  return {
    expectedPlanVersion,
    expectedRevisionId,
    expectedAssignmentVersion,
    outcome: obj.outcome as CopilotPlanReviewOutcome,
    note,
  };
}

export function validateUpdateReadingProgressRequest(
  raw: unknown,
): UpdateReadingProgressRequestDto {
  const obj = assertPlainObject(
    raw,
    new Set([
      'expectedRevisionId',
      'expectedAssignmentVersion',
      'stepId',
      'state',
    ]),
  );

  const expectedRevisionId = assertHexObjectId(
    obj.expectedRevisionId,
    'expectedRevisionId',
  );
  const expectedAssignmentVersion = assertPositiveInt(
    obj.expectedAssignmentVersion,
    'expectedAssignmentVersion',
  );

  if (typeof obj.stepId !== 'string' || !STEP_ID_RE.test(obj.stepId.trim())) {
    throw validationError('stepId is invalid.', 'stepId');
  }
  if (
    typeof obj.state !== 'string' ||
    !READING_STATES.has(obj.state as CopilotReadingState)
  ) {
    throw validationError('state must be UNREAD, OPENED, or READ.', 'state');
  }

  return {
    expectedRevisionId,
    expectedAssignmentVersion,
    stepId: obj.stepId.trim().toLowerCase(),
    state: obj.state as CopilotReadingState,
  };
}

export function validateSubmitClarificationRequest(
  raw: unknown,
): SubmitCopilotClarificationRequestDto {
  const obj = assertPlainObject(
    raw,
    new Set([
      'revisionId',
      'assignmentVersion',
      'itemId',
      'contentVersion',
      'question',
    ]),
  );

  return {
    revisionId: assertHexObjectId(obj.revisionId, 'revisionId'),
    assignmentVersion: assertPositiveInt(
      obj.assignmentVersion,
      'assignmentVersion',
    ),
    itemId: assertHexObjectId(obj.itemId, 'itemId'),
    contentVersion: assertPositiveInt(obj.contentVersion, 'contentVersion'),
    question: assertNonEmptyString(obj.question, 'question', 2000),
  };
}

export function validateCopilotAskRequest(raw: unknown): CopilotAskRequestDto {
  const obj = assertPlainObject(
    raw,
    new Set(['revisionId', 'assignmentVersion', 'question', 'history']),
  );

  const revisionId = assertHexObjectId(obj.revisionId, 'revisionId');
  const assignmentVersion = assertPositiveInt(
    obj.assignmentVersion,
    'assignmentVersion',
  );
  const question = assertNonEmptyString(obj.question, 'question', 4000);

  let history: HandoverQuestionTurnDto[] | undefined;
  if (obj.history !== undefined) {
    if (!Array.isArray(obj.history) || obj.history.length > 12) {
      throw validationError(
        'history must be an array with at most 12 turns.',
        'history',
      );
    }
    history = obj.history.map((turn, idx) => {
      const turnObj = assertPlainObject(turn, new Set(['role', 'content']));
      if (turnObj.role !== 'user' && turnObj.role !== 'assistant') {
        throw validationError(
          `history[${idx}].role must be 'user' or 'assistant'.`,
          'history',
        );
      }
      const content = assertNonEmptyString(
        turnObj.content,
        `history[${idx}].content`,
        2000,
      );
      return { role: turnObj.role, content };
    });
  }

  return {
    revisionId,
    assignmentVersion,
    question,
    ...(history && history.length > 0 ? { history } : {}),
  };
}

export function validateOptionalIdempotencyKey(
  raw: string | undefined,
): string | null {
  if (raw === undefined || raw.trim() === '') return null;
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 200) {
    throw validationError(
      'Idempotency-Key must be between 8 and 200 characters.',
      'Idempotency-Key',
    );
  }
  return trimmed;
}
