import type { DocumentKnowledgeStatusRecord } from './work-notes.types';

export type KnowledgeIndexState =
  | 'NOT_ELIGIBLE'
  | 'QUEUED'
  | 'INDEXING'
  | 'INDEXED'
  | 'PAUSED'
  | 'FAILED'
  | 'REVOKED'
  | 'UNVERIFIED';

export type SanitizedKnowledgeErrorCode =
  | 'SAG_UNAVAILABLE'
  | 'SAG_PARSE_FAILED'
  | 'SAG_EXTRACT_FAILED'
  | 'SAG_INDEX_FAILED'
  | 'SAG_TIMEOUT'
  | 'SAG_STORAGE_ERROR'
  | 'SAG_UNKNOWN_ERROR';

export type KnowledgeOutboxDeliveryState = 'PENDING' | 'PUBLISHED' | 'FAILED';

export interface KnowledgeAvailabilityDto {
  reviewVerdict: string;
  indexState: KnowledgeIndexState;
  currentVersion: number;
  approvedVersion: number | null;
  activeIndexedVersion: number | null;
  pendingVersion: number | null;
  progress: number;
  lastAttemptAt: string | null;
  attemptCount: number;
  nextAttemptAt: string | null;
  outboxStatus: KnowledgeOutboxDeliveryState | null;
  sanitizedErrorCode: SanitizedKnowledgeErrorCode | null;
  canRetry: boolean;
  canRevoke: boolean;
}

export interface KnowledgeAvailabilityOutboxInput {
  status?: KnowledgeOutboxDeliveryState | null;
  attemptCount?: number;
  lastAttemptAt?: Date | string | null;
  nextAttemptAt?: Date | string | null;
  lastError?: unknown;
}

export interface ProjectKnowledgeAvailabilityInput {
  entityKind: 'PROJECT_DOCUMENT' | 'WORK_NOTE' | 'WORK_REPORT';
  reviewVerdict: string;
  lifecycleStatus?: string;
  currentVersion: number;
  approvedVersion: number | null;
  approvedKnowledgeSync?: Partial<DocumentKnowledgeStatusRecord> | null;
  currentKnowledgeSync?: Partial<DocumentKnowledgeStatusRecord> | null;
  previousIndexedVersion?: number | null;
  outbox?: KnowledgeAvailabilityOutboxInput | null;
  canControlKnowledge?: boolean;
}

export const SANITIZED_KNOWLEDGE_ERROR_MESSAGES: Readonly<
  Record<SanitizedKnowledgeErrorCode, string>
> = {
  SAG_UNAVAILABLE: 'Knowledge processing service is temporarily unavailable.',
  SAG_PARSE_FAILED: 'The source file could not be parsed for indexing.',
  SAG_EXTRACT_FAILED: 'Knowledge extraction failed for this source.',
  SAG_INDEX_FAILED: 'Search indexing failed for this source.',
  SAG_TIMEOUT: 'Knowledge processing timed out before completion.',
  SAG_STORAGE_ERROR: 'The source artifact could not be read from storage.',
  SAG_UNKNOWN_ERROR: 'Knowledge processing failed with an unexpected error.',
};

const CANONICAL_ERROR_CODES = new Set<string>(
  Object.keys(SANITIZED_KNOWLEDGE_ERROR_MESSAGES),
);

function upperToken(value: unknown): string {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function toIsoStringOrNull(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

function positiveVersionOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const int = Math.trunc(value);
  return int >= 1 ? int : null;
}

function extractRawErrorTokens(rawError: unknown): string[] {
  if (rawError === null || rawError === undefined) return [];
  if (typeof rawError === 'string') {
    const trimmed = rawError.trim();
    return trimmed ? [trimmed] : [];
  }
  if (rawError instanceof Error) {
    const out: string[] = [];
    if (rawError.name) out.push(rawError.name);
    if (rawError.message) out.push(rawError.message);
    return out;
  }
  if (typeof rawError === 'object' && !Array.isArray(rawError)) {
    const rec = rawError as Record<string, unknown>;
    const out: string[] = [];
    for (const key of [
      'code',
      'errorCode',
      'error_code',
      'stage',
      'type',
      'reason',
      'message',
      'detail',
      'error',
    ]) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim()) {
        out.push(val.trim());
      } else if (val && typeof val === 'object' && !Array.isArray(val)) {
        out.push(...extractRawErrorTokens(val));
      }
    }
    return out;
  }
  return [];
}

export function sanitizeKnowledgeErrorCode(
  rawError: unknown,
): SanitizedKnowledgeErrorCode | null {
  if (rawError === null || rawError === undefined) return null;
  const tokens = extractRawErrorTokens(rawError);
  if (tokens.length === 0) {
    if (
      typeof rawError === 'object' &&
      !Array.isArray(rawError) &&
      Object.keys(rawError).length > 0
    ) {
      return 'SAG_UNKNOWN_ERROR';
    }
    return null;
  }

  // Fast path: preserve already-sanitized canonical code when present.
  for (const token of tokens) {
    const normalized = token.trim().toUpperCase();
    if (CANONICAL_ERROR_CODES.has(normalized)) {
      return normalized as SanitizedKnowledgeErrorCode;
    }
  }

  const combined = tokens.join(' ').toUpperCase();

  if (
    /\b(SAG_SEARCH_READY_TIMEOUT|TIMEOUT|TIMED_OUT|ETIMEDOUT|ABORTERROR|DEADLINE_EXCEEDED|GATEWAY_TIMEOUT)\b/.test(
      combined,
    ) ||
    /_FAILED_(?:408|504)\b/.test(combined)
  ) {
    return 'SAG_TIMEOUT';
  }

  if (
    /\b(SAG_STATUS_UNAVAILABLE|SAG_SYNC_UNAVAILABLE|SAG_SYNC_NOT_CONFIGURED|SAG_UNAVAILABLE|SERVICE_UNAVAILABLE|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET|FETCH FAILED|CONNECTION REFUSED|BAD_GATEWAY)\b/.test(
      combined,
    ) ||
    /_FAILED_(?:429|500|502|503)\b/.test(combined)
  ) {
    return 'SAG_UNAVAILABLE';
  }

  if (
    /\b(ARTIFACT_BYTES_UNAVAILABLE|DOCUMENT_STORAGE_SCOPE_MISMATCH|DOCUMENT_VERSION_CONTENT_EMPTY|STORAGE|CLOUDFLARE_R2|R2_|S3_|NO_SUCH_KEY|NOSUCHKEY|OBJECT_NOT_FOUND)\b/.test(
      combined,
    )
  ) {
    return 'SAG_STORAGE_ERROR';
  }

  if (
    /\b(PARSE|PARSING|MINERU|OCR|CORRUPT|UNSUPPORTED_FORMAT|INVALID_FILE|DECODE|PDF_ERROR|DOCX_ERROR)\b/.test(
      combined,
    )
  ) {
    return 'SAG_PARSE_FAILED';
  }

  if (
    /\b(EXTRACT|EXTRACTION|CHUNK|CHUNKING|ENTITY|GRAPH|SYNTHESIS|CANONICAL_BLOCK)\b/.test(
      combined,
    )
  ) {
    return 'SAG_EXTRACT_FAILED';
  }

  if (
    /\b(SAG_INDEX_FAILED|INDEX_FAILED|SAG_UPLOAD_RECEIPT_INVALID|QDRANT|EMBED|EMBEDDING|VECTOR|UPSERT|SEARCH_UNIT|INDEXING)\b/.test(
      combined,
    )
  ) {
    return 'SAG_INDEX_FAILED';
  }

  return 'SAG_UNKNOWN_ERROR';
}

export function sanitizeKnowledgeErrorObject(
  rawError: unknown,
): { code: SanitizedKnowledgeErrorCode; message: string } | null {
  const code = sanitizeKnowledgeErrorCode(rawError);
  if (!code) return null;
  return {
    code,
    message: SANITIZED_KNOWLEDGE_ERROR_MESSAGES[code],
  };
}

export function isKnowledgeSyncRevoked(rawSync: unknown): boolean {
  if (!rawSync || typeof rawSync !== 'object' || Array.isArray(rawSync)) {
    return false;
  }
  const sync = rawSync as Partial<DocumentKnowledgeStatusRecord>;
  return [
    sync.status,
    sync.searchStatus,
    sync.knowledgeStatus,
    sync.documentStatus,
    sync.currentStage,
  ].some((token) => upperToken(token) === 'REVOKED');
}

const PRESERVED_STATIC_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  SAG_DOCUMENT_NOT_FOUND:
    'This document version was not found in the configured SAG instance.',
  SAG_STATUS_UNAVAILABLE:
    'SAG document readiness could not be verified. Try again later.',
};

export function sanitizeKnowledgeSyncError<
  T extends Partial<DocumentKnowledgeStatusRecord>,
>(sync: T | undefined): T | undefined {
  if (!sync) return undefined;
  if (sync.error === undefined || sync.error === null) {
    return sync;
  }
  const rawCode =
    typeof sync.error === 'object' &&
    !Array.isArray(sync.error) &&
    typeof sync.error.code === 'string'
      ? String(sync.error.code).trim().toUpperCase()
      : '';
  if (rawCode && rawCode in PRESERVED_STATIC_ERROR_MESSAGES) {
    return {
      ...sync,
      error: {
        code: rawCode,
        message: PRESERVED_STATIC_ERROR_MESSAGES[rawCode],
      },
    };
  }
  const sanitized = sanitizeKnowledgeErrorObject(sync.error);
  return {
    ...sync,
    error: sanitized,
  };
}

function isSyncIndexed(
  sync: Partial<DocumentKnowledgeStatusRecord> | null | undefined,
): boolean {
  if (!sync || isKnowledgeSyncRevoked(sync)) return false;
  const status = upperToken(sync.status);
  const searchStatus = upperToken(sync.searchStatus);
  const docStatus = upperToken(sync.documentStatus);
  if (
    status === 'PAUSED' ||
    searchStatus === 'PAUSED' ||
    docStatus === 'PAUSED' ||
    status === 'FAILED' ||
    status === 'INDEX_FAILED' ||
    searchStatus === 'FAILED' ||
    searchStatus === 'INDEX_FAILED' ||
    status === 'UNVERIFIED' ||
    searchStatus === 'UNVERIFIED'
  ) {
    return false;
  }
  return (
    sync.searchReady === true ||
    status === 'SEARCH_READY' ||
    status === 'READY' ||
    searchStatus === 'SEARCH_READY' ||
    searchStatus === 'READY'
  );
}

function classifyApprovedSyncState(
  sync: Partial<DocumentKnowledgeStatusRecord> | null | undefined,
  outbox: KnowledgeAvailabilityOutboxInput | null | undefined,
): KnowledgeIndexState {
  if (isKnowledgeSyncRevoked(sync)) {
    return 'REVOKED';
  }
  const status = upperToken(sync?.status);
  const searchStatus = upperToken(sync?.searchStatus);
  const docStatus = upperToken(sync?.documentStatus);
  const stage = upperToken(sync?.currentStage);

  if (status === 'UNVERIFIED' || searchStatus === 'UNVERIFIED') {
    return 'UNVERIFIED';
  }
  if (
    status === 'PAUSED' ||
    searchStatus === 'PAUSED' ||
    docStatus === 'PAUSED' ||
    stage === 'PAUSED'
  ) {
    return 'PAUSED';
  }
  if (
    status === 'FAILED' ||
    status === 'INDEX_FAILED' ||
    searchStatus === 'FAILED' ||
    searchStatus === 'INDEX_FAILED' ||
    docStatus === 'FAILED'
  ) {
    return 'FAILED';
  }
  if (isSyncIndexed(sync)) {
    return 'INDEXED';
  }
  if (outbox?.status === 'FAILED') {
    return 'FAILED';
  }
  if (
    status === 'PROCESSING' ||
    status === 'INDEXING' ||
    status === 'RUNNING' ||
    status === 'EXTRACTING' ||
    status === 'PARSING' ||
    status === 'RECEIVED' ||
    searchStatus === 'PROCESSING' ||
    searchStatus === 'INDEXING' ||
    searchStatus === 'RUNNING' ||
    (Boolean(sync?.sagDocumentId) &&
      (status === 'PENDING' || searchStatus === 'PENDING'))
  ) {
    return 'INDEXING';
  }
  if (
    status === 'QUEUED_OUTBOX' ||
    status === 'QUEUED' ||
    status === 'PENDING' ||
    searchStatus === 'PENDING' ||
    outbox?.status === 'PENDING'
  ) {
    return 'QUEUED';
  }
  return 'UNVERIFIED';
}

export function projectKnowledgeAvailability(
  input: ProjectKnowledgeAvailabilityInput,
): KnowledgeAvailabilityDto {
  const reviewVerdict = upperToken(input.reviewVerdict) || 'UNKNOWN';
  const lifecycleStatus = upperToken(input.lifecycleStatus);
  const currentVersion = positiveVersionOrNull(input.currentVersion) ?? 1;
  const isArchivedOrDeleted =
    reviewVerdict === 'ARCHIVED' ||
    lifecycleStatus === 'ARCHIVED' ||
    lifecycleStatus === 'DELETED';

  const outboxStatus: KnowledgeOutboxDeliveryState | null =
    input.outbox?.status === 'PENDING' ||
    input.outbox?.status === 'PUBLISHED' ||
    input.outbox?.status === 'FAILED'
      ? input.outbox.status
      : null;
  const attemptCount =
    typeof input.outbox?.attemptCount === 'number' &&
    Number.isFinite(input.outbox.attemptCount)
      ? Math.max(0, Math.trunc(input.outbox.attemptCount))
      : 0;
  const nextAttemptAt =
    outboxStatus === 'PENDING'
      ? toIsoStringOrNull(input.outbox?.nextAttemptAt)
      : null;

  const rawApprovedVersion = positiveVersionOrNull(input.approvedVersion);
  const approvedVersion = isArchivedOrDeleted ? null : rawApprovedVersion;
  const targetSync =
    input.approvedKnowledgeSync ??
    (approvedVersion !== null && approvedVersion === currentVersion
      ? input.currentKnowledgeSync
      : null);
  const lastAttemptAt =
    toIsoStringOrNull(input.outbox?.lastAttemptAt) ??
    toIsoStringOrNull(targetSync?.syncedAt) ??
    toIsoStringOrNull(input.currentKnowledgeSync?.syncedAt);

  if (isArchivedOrDeleted) {
    const hadRevokedOrApproved =
      isKnowledgeSyncRevoked(targetSync) ||
      isKnowledgeSyncRevoked(input.currentKnowledgeSync) ||
      rawApprovedVersion !== null ||
      Boolean(targetSync?.sagDocumentId) ||
      Boolean(input.currentKnowledgeSync?.sagDocumentId);
    return {
      reviewVerdict,
      indexState: hadRevokedOrApproved ? 'REVOKED' : 'NOT_ELIGIBLE',
      currentVersion,
      approvedVersion: null,
      activeIndexedVersion: null,
      pendingVersion: null,
      progress: 0,
      lastAttemptAt,
      attemptCount,
      nextAttemptAt: null,
      outboxStatus,
      sanitizedErrorCode: null,
      canRetry: false,
      canRevoke: false,
    };
  }

  // Policy: CONFIRMED Task Notes without reviewStatus === 'APPROVED' have approvedVersion === null -> NOT_ELIGIBLE.
  if (approvedVersion === null) {
    return {
      reviewVerdict,
      indexState: 'NOT_ELIGIBLE',
      currentVersion,
      approvedVersion: null,
      activeIndexedVersion: null,
      pendingVersion: null,
      progress: 0,
      lastAttemptAt: null,
      attemptCount: 0,
      nextAttemptAt: null,
      outboxStatus: null,
      sanitizedErrorCode: null,
      canRetry: false,
      canRevoke: false,
    };
  }

  const indexState = classifyApprovedSyncState(targetSync, input.outbox);
  const previousIndexedVersion = positiveVersionOrNull(
    input.previousIndexedVersion,
  );

  let activeIndexedVersion: number | null = null;
  if (indexState === 'INDEXED') {
    activeIndexedVersion = approvedVersion;
  } else if (
    indexState !== 'REVOKED' &&
    previousIndexedVersion !== null &&
    previousIndexedVersion < approvedVersion
  ) {
    activeIndexedVersion = previousIndexedVersion;
  }

  let pendingVersion: number | null = null;
  if (currentVersion > approvedVersion) {
    pendingVersion = currentVersion;
  } else if (indexState !== 'INDEXED' && indexState !== 'REVOKED') {
    pendingVersion = approvedVersion;
  }

  let sanitizedErrorCode: SanitizedKnowledgeErrorCode | null = null;
  if (
    indexState === 'FAILED' ||
    indexState === 'UNVERIFIED' ||
    (indexState === 'QUEUED' && Boolean(input.outbox?.lastError))
  ) {
    sanitizedErrorCode =
      sanitizeKnowledgeErrorCode(targetSync?.error) ??
      sanitizeKnowledgeErrorCode(input.outbox?.lastError) ??
      (indexState === 'FAILED' ? 'SAG_UNKNOWN_ERROR' : null);
  }

  const rawProgress =
    typeof targetSync?.progress === 'number' &&
    Number.isFinite(targetSync.progress)
      ? Math.max(0, Math.min(100, Math.round(targetSync.progress)))
      : 0;
  const progress =
    indexState === 'INDEXED'
      ? 100
      : indexState === 'REVOKED' || indexState === 'FAILED'
        ? 0
        : indexState === 'QUEUED'
          ? Math.max(5, rawProgress)
          : rawProgress;

  const canControl = Boolean(input.canControlKnowledge);
  const canRetry =
    canControl &&
    (indexState === 'FAILED' ||
      indexState === 'UNVERIFIED' ||
      (indexState === 'QUEUED' && sanitizedErrorCode !== null));
  const canRevoke = canControl && indexState !== 'REVOKED';

  return {
    reviewVerdict,
    indexState,
    currentVersion,
    approvedVersion,
    activeIndexedVersion,
    pendingVersion,
    progress,
    lastAttemptAt,
    attemptCount,
    nextAttemptAt,
    outboxStatus,
    sanitizedErrorCode,
    canRetry,
    canRevoke,
  };
}
