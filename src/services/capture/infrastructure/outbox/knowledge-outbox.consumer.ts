import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectConnection } from '@nestjs/mongoose';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import type { Connection } from 'mongoose';
import {
  buildTaskNoteMarkdownArtifact,
  buildWorkReportMarkdownArtifact,
} from '../../application/markdown-artifact.builder';
import { CAPTURE_PERSISTENCE } from '../persistence';
import {
  KNOWLEDGE_INGESTION_INITIAL_RETRY_MS,
  KNOWLEDGE_INGESTION_MAX_ATTEMPTS,
  KNOWLEDGE_INGESTION_MAX_RETRY_MS,
} from '../queues/queue.policy';
import {
  isDocumentStorageKeyInScope,
  ProjectDocumentStorage,
} from '../storage/project-document.storage';

export const SAG_KNOWLEDGE_SYNC_TRANSPORT = Symbol(
  'SAG_KNOWLEDGE_SYNC_TRANSPORT',
);

export const KNOWLEDGE_AGGREGATE_TYPES = [
  'PROJECT_DOCUMENT',
  'WORK_REPORT',
  'WORK_NOTE',
] as const;

export type KnowledgeAggregateType = (typeof KNOWLEDGE_AGGREGATE_TYPES)[number];

export const KNOWLEDGE_EVENT_NAMES = [
  'KNOWLEDGE_SOURCE_APPROVED',
  'KNOWLEDGE_SOURCE_REPLACED',
  'KNOWLEDGE_SOURCE_REVOKED',
] as const;

export type KnowledgeEventName = (typeof KNOWLEDGE_EVENT_NAMES)[number];

export type KnowledgeOutboxRunResult =
  'IDLE' | 'PUBLISHED' | 'SKIPPED' | 'RETRY' | 'FAILED';

export type SagTypedEntityTargetKind =
  'LOGICAL_SOURCE' | 'TASK' | 'KNOWLEDGE_UNIT' | 'DOCUMENT_VERSION';

export type SagTypedEntityEdgeType =
  | 'REFERENCES_DOC'
  | 'ATTACHED_TO_TASK'
  | 'REPORTED_IN'
  | 'SUPERSEDES'
  | 'MODIFIES_DOC';

export interface SagTypedEntityLinkInput {
  targetKind: SagTypedEntityTargetKind;
  targetRefId: string;
  edgeType: SagTypedEntityEdgeType;
  weight?: number;
  occurredAt?: string;
}

export interface SagKnowledgeUploadMetadata {
  authorityTier: number;
  knowledgeEligible: boolean;
  effectiveFrom?: string;
  scopeTags: string[];
  typedLinks?: SagTypedEntityLinkInput[];
}

export interface SagProjectDocumentUploadInput {
  organizationId: string;
  projectId: string;
  documentId: string;
  version: number;
  logicalSourceId: string;
  idempotencyKey: string;
  actorUserId: string;
  fileName: string;
  contentType: string;
  bytes: Buffer;
  authorityTier?: number;
  knowledgeEligible?: boolean;
  effectiveFrom?: string;
  scopeTags?: string[];
  typedLinks?: SagTypedEntityLinkInput[];
}

export interface AuthoritativeKnowledgeEligibilityInput {
  kind: unknown;
  documentStatus?: unknown;
  versionStatus?: unknown;
  reportStatus?: unknown;
  noteStatus?: unknown;
  reviewStatus?: unknown;
  isRevoked?: boolean;
  isArchived?: boolean;
  deletedAt?: unknown;
  knowledgeSync?: unknown;
  versionKnowledgeSync?: unknown;
}

const INELIGIBLE_DOCUMENT_STATUSES = new Set<string>([
  'ARCHIVED',
  'REVOKED',
  'DELETED',
  'REJECTED',
]);

const INELIGIBLE_SCOPE_TAGS = new Set<string>([
  'task_note',
  'work_note',
  'draft',
  'pending_review',
  'changes_requested',
  'rejected',
  'archived',
  'revoked',
  'unapproved',
  'ineligible',
]);

function normalizeEligibilityStatus(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

/**
 * W35-01: Server-authoritative knowledge eligibility derivation from live MongoDB state.
 * NEVER trusts any client-supplied eligibility flag.
 *
 * Returns `true` ONLY for approved, active, non-revoked, non-archived
 * `PROJECT_DOCUMENT` and approved `WORK_REPORT`.
 * Returns `false` for `WORK_NOTE` / `TASK_NOTE`, drafts, pending review,
 * changes requested, rejected, archived, revoked, deleted, or unknown kinds.
 */
export function deriveAuthoritativeKnowledgeEligible(
  input: AuthoritativeKnowledgeEligibilityInput,
): boolean {
  const kind = normalizeEligibilityStatus(input.kind);
  if (kind !== 'PROJECT_DOCUMENT' && kind !== 'WORK_REPORT') {
    return false;
  }
  if (input.isRevoked === true || input.isArchived === true) {
    return false;
  }
  if (
    input.deletedAt !== undefined &&
    input.deletedAt !== null &&
    input.deletedAt !== false &&
    input.deletedAt !== ''
  ) {
    return false;
  }
  if (
    isSyncRecordRevoked(input.knowledgeSync) ||
    isSyncRecordRevoked(input.versionKnowledgeSync)
  ) {
    return false;
  }

  const reviewStatus = normalizeEligibilityStatus(input.reviewStatus);
  if (reviewStatus && reviewStatus !== 'APPROVED') {
    return false;
  }

  const versionStatus = normalizeEligibilityStatus(input.versionStatus);
  if (kind === 'PROJECT_DOCUMENT') {
    const docStatus = normalizeEligibilityStatus(input.documentStatus);
    if (INELIGIBLE_DOCUMENT_STATUSES.has(docStatus)) {
      return false;
    }
    if (versionStatus) {
      return versionStatus === 'APPROVED';
    }
    return docStatus === 'APPROVED';
  }

  // WORK_REPORT
  const reportStatus = normalizeEligibilityStatus(
    input.reportStatus ?? input.documentStatus,
  );
  if (reportStatus !== 'APPROVED') {
    return false;
  }
  if (versionStatus && versionStatus !== 'APPROVED') {
    return false;
  }
  return true;
}

function normalizeSagScopeTag(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_.:/-]+/gu, '')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return normalized.length > 0 ? normalized : undefined;
}

function toSagIsoTimestamp(raw: unknown): string | undefined {
  if (raw instanceof Date) {
    if (!Number.isFinite(raw.getTime()) || raw.getUTCFullYear() >= 9999) {
      return undefined;
    }
    return raw.toISOString();
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const parsed = new Date(trimmed);
    if (!Number.isFinite(parsed.getTime()) || parsed.getUTCFullYear() >= 9999) {
      return undefined;
    }
    return parsed.toISOString();
  }
  return undefined;
}

function toNonEmptyRefString(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (
    typeof raw === 'object' &&
    'toHexString' in raw &&
    typeof (raw as { toHexString?: unknown }).toHexString === 'function'
  ) {
    const hex = (raw as { toHexString: () => string }).toHexString().trim();
    return hex.length > 0 ? hex : undefined;
  }
  return undefined;
}

export const WORK_REPORT_VERIFIED_TASK_LINKS_REASON =
  'AI_VERIFICATION_TASK_LINKS_ENRICHED';

export function normalizeVerifiedTaskIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const taskId = toNonEmptyRefString(item)?.toLowerCase();
    if (!taskId || !/^[0-9a-f]{24}$/.test(taskId)) continue;
    if (seen.has(taskId)) continue;
    seen.add(taskId);
    out.push(taskId);
    if (out.length >= 64) break;
  }
  out.sort();
  return out;
}

export function computeVerifiedTaskIdsHash(
  verifiedTaskIds: readonly string[],
): string {
  const normalized = normalizeVerifiedTaskIds(verifiedTaskIds);
  if (normalized.length === 0) return '';
  return createHash('sha256')
    .update(normalized.join(','))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Extracts verified Task IDs from work_reports.provenance.aiVerification ONLY when
 * the verification is COMPLETED and bound to the exact approved report version.
 */
export function extractVerifiedTaskIdsForVersion(
  rawProv: Record<string, unknown> | undefined,
  version: number,
): string[] | undefined {
  const aiVerProv =
    rawProv?.aiVerification &&
    typeof rawProv.aiVerification === 'object' &&
    !Array.isArray(rawProv.aiVerification)
      ? (rawProv.aiVerification as Record<string, unknown>)
      : undefined;
  if (!aiVerProv) return undefined;
  if (aiVerProv.status !== 'COMPLETED') return undefined;
  if (Number(aiVerProv.reportVersion) !== version) return undefined;
  const normalized = normalizeVerifiedTaskIds(aiVerProv.verifiedTaskIds);
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Maps real Continuum MongoDB artifact attributes onto SAG upload metadata & typed links.
 * Authority direction in SAG: 1 = highest (Chính thức), 4 = lowest (Nháp).
 */
export function buildSagKnowledgeUploadMetadata(
  input:
    | {
        kind: 'PROJECT_DOCUMENT';
        documentType?: unknown;
        reviewedAt?: unknown;
        updatedAt?: unknown;
        documentStatus?: unknown;
        versionStatus?: unknown;
        reviewStatus?: unknown;
        isRevoked?: boolean;
        isArchived?: boolean;
        deletedAt?: unknown;
        knowledgeSync?: unknown;
        versionKnowledgeSync?: unknown;
      }
    | {
        kind: 'WORK_REPORT';
        reportScope?: unknown;
        frequency?: unknown;
        periodEnd?: unknown;
        reviewedAt?: unknown;
        updatedAt?: unknown;
        documentIds?: unknown;
        verifiedTaskIds?: unknown;
        reportStatus?: unknown;
        versionStatus?: unknown;
        reviewStatus?: unknown;
        isRevoked?: boolean;
        isArchived?: boolean;
        deletedAt?: unknown;
        knowledgeSync?: unknown;
      }
    | {
        kind: 'WORK_NOTE';
        taskId?: unknown;
        jiraIssueKey?: unknown;
        approvedAt?: unknown;
        updatedAt?: unknown;
        noteStatus?: unknown;
        reviewStatus?: unknown;
        isRevoked?: boolean;
        isArchived?: boolean;
        deletedAt?: unknown;
        knowledgeSync?: unknown;
      },
): SagKnowledgeUploadMetadata {
  const uniqueTags = (candidates: Array<string | undefined>): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate)) continue;
      seen.add(candidate);
      out.push(candidate);
      if (out.length >= 16) break;
    }
    return out;
  };

  const hasExplicitLiveState = (raw: Record<string, unknown>): boolean =>
    raw.documentStatus !== undefined ||
    raw.versionStatus !== undefined ||
    raw.reportStatus !== undefined ||
    raw.noteStatus !== undefined ||
    raw.reviewStatus !== undefined ||
    raw.isRevoked !== undefined ||
    raw.isArchived !== undefined ||
    raw.deletedAt !== undefined ||
    raw.knowledgeSync !== undefined ||
    raw.versionKnowledgeSync !== undefined;

  if (input.kind === 'PROJECT_DOCUMENT') {
    const effectiveFrom =
      toSagIsoTimestamp(input.reviewedAt) ?? toSagIsoTimestamp(input.updatedAt);
    const knowledgeEligible = hasExplicitLiveState(input)
      ? deriveAuthoritativeKnowledgeEligible(input)
      : true;
    return {
      authorityTier: 2,
      knowledgeEligible,
      ...(effectiveFrom ? { effectiveFrom } : {}),
      scopeTags: uniqueTags([
        'project_document',
        normalizeSagScopeTag(input.documentType),
      ]),
    };
  }

  if (input.kind === 'WORK_REPORT') {
    const periodEndIso = toSagIsoTimestamp(input.periodEnd);
    const approvalAnchorIso =
      toSagIsoTimestamp(input.reviewedAt) ?? toSagIsoTimestamp(input.updatedAt);
    const effectiveFrom =
      periodEndIso && approvalAnchorIso
        ? Date.parse(periodEndIso) <= Date.parse(approvalAnchorIso)
          ? periodEndIso
          : approvalAnchorIso
        : (periodEndIso ?? approvalAnchorIso);
    let typedLinks: SagTypedEntityLinkInput[] | undefined;
    const links: SagTypedEntityLinkInput[] = [];
    if (Array.isArray(input.documentIds)) {
      const seenDocIds = new Set<string>();
      for (const rawDocId of input.documentIds) {
        const docId = toNonEmptyRefString(rawDocId);
        if (!docId || seenDocIds.has(docId)) continue;
        const targetRefId = `continuum:project_document:${docId}`;
        if (targetRefId.length > 128) continue;
        seenDocIds.add(docId);
        links.push({
          targetKind: 'LOGICAL_SOURCE',
          targetRefId,
          edgeType: 'REFERENCES_DOC',
          weight: 1.0,
          ...(effectiveFrom ? { occurredAt: effectiveFrom } : {}),
        });
        if (links.length >= 64) break;
      }
    }
    if (Array.isArray(input.verifiedTaskIds) && links.length < 64) {
      const seenTaskIds = new Set<string>();
      for (const rawTaskId of input.verifiedTaskIds) {
        const taskId = toNonEmptyRefString(rawTaskId)?.toLowerCase();
        if (!taskId || !/^[0-9a-f]{24}$/.test(taskId)) continue;
        if (seenTaskIds.has(taskId)) continue;
        seenTaskIds.add(taskId);
        links.push({
          targetKind: 'TASK',
          targetRefId: taskId,
          edgeType: 'ATTACHED_TO_TASK',
          weight: 0.85,
          ...(effectiveFrom ? { occurredAt: effectiveFrom } : {}),
        });
        if (links.length >= 64) break;
      }
    }
    if (
      Array.isArray(input.documentIds) ||
      (Array.isArray(input.verifiedTaskIds) && links.length > 0)
    ) {
      typedLinks = links;
    }
    const knowledgeEligible = hasExplicitLiveState(input)
      ? deriveAuthoritativeKnowledgeEligible(input)
      : true;
    return {
      authorityTier: 3,
      knowledgeEligible,
      ...(effectiveFrom ? { effectiveFrom } : {}),
      scopeTags: uniqueTags([
        'work_report',
        normalizeSagScopeTag(input.reportScope),
        normalizeSagScopeTag(input.frequency),
      ]),
      ...(typedLinks !== undefined ? { typedLinks } : {}),
    };
  }

  if (input.kind === 'WORK_NOTE') {
    const effectiveFrom =
      toSagIsoTimestamp(input.approvedAt) ?? toSagIsoTimestamp(input.updatedAt);
    const taskRef = toNonEmptyRefString(input.taskId);
    const typedLinks: SagTypedEntityLinkInput[] | undefined =
      taskRef && taskRef.length <= 128
        ? [
            {
              targetKind: 'TASK',
              targetRefId: taskRef,
              edgeType: 'ATTACHED_TO_TASK',
              weight: 0.9,
              ...(effectiveFrom ? { occurredAt: effectiveFrom } : {}),
            },
          ]
        : undefined;
    return {
      authorityTier: 4,
      knowledgeEligible: false,
      ...(effectiveFrom ? { effectiveFrom } : {}),
      scopeTags: uniqueTags([
        'task_note',
        normalizeSagScopeTag(input.jiraIssueKey),
      ]),
      ...(typedLinks !== undefined ? { typedLinks } : {}),
    };
  }

  // Fail closed on any unknown/unrecognized artifact kind at runtime.
  return {
    authorityTier: 4,
    knowledgeEligible: false,
    scopeTags: ['ineligible'],
  };
}

export interface SagProjectDocumentUploadReceipt {
  documentId: string;
  versionId: string;
  versionNo: number;
  runId?: string;
  fileHash?: string;
  status: string;
  searchStatus?: string;
  knowledgeStatus?: string;
  isDuplicate?: boolean;
  searchReady?: boolean;
}

export interface SagProjectDocumentVersionStatusInput {
  organizationId: string;
  projectId: string;
  sagDocumentId: string;
  versionNo: number;
  actorUserId: string;
}

export interface SagProjectDocumentVersionStatusReceipt {
  documentId: string;
  versionNo: number;
  status: string;
  searchStatus: string;
  knowledgeStatus: string;
  searchReady: boolean;
  knowledgeReady: boolean;
  currentStage?: string | null;
  stageProgress?: Record<
    string,
    { status: string; duration_ms?: number }
  > | null;
  error?: Record<string, unknown> | null;
  progress?: number;
  documentStatus?: string | null;
  parserProvider?: string | null;
  parserStatus?: string | null;
  chunkCount?: number;
  eventCount?: number;
  tokenUsage?: number;
}

export interface SagProjectDocumentReadinessBatchInput {
  organizationId: string;
  projectId: string;
  actorUserId: string;
  documents: readonly { documentId: string; versionNo: number }[];
}

export interface SagProjectDocumentReadinessBatchReceipt {
  verifiedAt: string;
  items: Array<{
    documentId: string;
    versionNo: number;
    found: boolean;
    status: string;
    searchStatus: string;
    searchReady: boolean;
    documentStatus: string | null;
    chunkCount: number;
  }>;
}

export interface SagProjectDocumentVersionChunksInput {
  organizationId: string;
  projectId: string;
  sagDocumentId: string;
  versionNo: number;
  actorUserId: string;
  limit?: number;
  offset?: number;
}

export interface SagProjectDocumentChunkItemReceipt {
  chunkId: string;
  ordinal: number;
  sectionPath: string;
  blockType: string;
  pageFrom: number;
  pageTo: number;
  tokenCount: number;
  content: string;
}

export interface SagProjectDocumentVersionChunksReceipt {
  documentId: string;
  versionNo: number;
  sourceStage: 'SEARCH_UNITS' | 'CANONICAL_BLOCKS' | 'EMPTY';
  totalChunks: number;
  totalTokens: number;
  items: SagProjectDocumentChunkItemReceipt[];
}

export interface SagProjectDocumentControlInput {
  organizationId: string;
  projectId: string;
  sagDocumentId: string;
  actorUserId: string;
  action: 'pause' | 'resume' | 'reprocess';
  sourceUrl?: string;
  fileName?: string;
  contentType?: string;
  expectedSha256?: string;
  expectedSizeBytes?: number;
}

export interface SagProjectDocumentControlReceipt {
  jobId: string;
  status: string;
  type: string;
}

export interface SagProjectDocumentRevokeInput {
  organizationId: string;
  projectId: string;
  documentId: string;
  version: number;
  logicalSourceId: string;
  actorUserId: string;
  reason: string;
}

export interface SagProjectDocumentRevokeReceipt {
  status: 'REVOKED' | 'ALREADY_REVOKED' | 'NOT_FOUND';
  documentId: string | null;
}

export interface SagProjectDocumentObjectIngestInput {
  organizationId: string;
  projectId: string;
  documentId: string;
  version: number;
  logicalSourceId: string;
  idempotencyKey: string;
  actorUserId: string;
  sourceUrl: string;
  fileName: string;
  contentType: string;
  expectedSha256: string;
  expectedSizeBytes: number;
}

export interface SagKnowledgeSyncTransport {
  uploadProjectDocument(
    input: SagProjectDocumentUploadInput,
  ): Promise<SagProjectDocumentUploadReceipt>;
  ingestProjectDocumentObject?(
    input: SagProjectDocumentObjectIngestInput,
  ): Promise<SagProjectDocumentUploadReceipt>;
  getProjectDocumentVersionStatus?(
    input: SagProjectDocumentVersionStatusInput,
  ): Promise<SagProjectDocumentVersionStatusReceipt>;
  getProjectDocumentReadinessBatch?(
    input: SagProjectDocumentReadinessBatchInput,
  ): Promise<SagProjectDocumentReadinessBatchReceipt>;
  getProjectDocumentVersionChunks?(
    input: SagProjectDocumentVersionChunksInput,
  ): Promise<SagProjectDocumentVersionChunksReceipt>;
  controlProjectDocument?(
    input: SagProjectDocumentControlInput,
  ): Promise<SagProjectDocumentControlReceipt>;
  revokeProjectDocument(
    input: SagProjectDocumentRevokeInput,
  ): Promise<SagProjectDocumentRevokeReceipt>;
}

export interface KnowledgeOutboxCandidateSummary {
  eventId: string;
  eventName: KnowledgeEventName;
  documentId: string;
  projectId: string;
  version: number;
  occurredAt: string;
  attemptCount: number;
}

export interface KnowledgeOutboxScopedBatchResult {
  candidateEvents: KnowledgeOutboxCandidateSummary[];
  outcomesByDocument: Record<string, KnowledgeOutboxRunResult[]>;
}

const POLL_INTERVAL_MS = 2_000;
const LEASE_MS = 150_000;
const LEASE_HEARTBEAT_MS = 20_000;
const MAX_ATTEMPTS = KNOWLEDGE_INGESTION_MAX_ATTEMPTS;
const INITIAL_RETRY_MS = KNOWLEDGE_INGESTION_INITIAL_RETRY_MS;
const MAX_RETRY_MS = KNOWLEDGE_INGESTION_MAX_RETRY_MS;
const DEFAULT_SEARCH_READY_POLL_MS = 1_000;
const DEFAULT_SEARCH_READY_TIMEOUT_MS = 90_000;

function isSyncRecordRevoked(rawSync: unknown): boolean {
  if (!rawSync || typeof rawSync !== 'object' || Array.isArray(rawSync)) {
    return false;
  }
  const sync = rawSync as Record<string, unknown>;
  return [
    sync.status,
    sync.searchStatus,
    sync.knowledgeStatus,
    sync.documentStatus,
    sync.currentStage,
  ].some(
    (token) =>
      typeof token === 'string' && token.trim().toUpperCase() === 'REVOKED',
  );
}

interface KnowledgeOutboxPayload {
  sourceType?: string;
  sourceId?: string;
  organizationId?: string;
  projectId?: string;
  version?: number;
  previousVersion?: number;
  approvedAt?: string;
  reason?: string;
  delivery?: {
    attemptCount?: number;
    leaseId?: string;
    leaseUntil?: Date;
    nextAttemptAt?: Date;
    skippedReason?: string;
    delegatedToApprovedVersion?: number;
    receipt?: unknown;
  };
}

interface KnowledgeOutboxEventDoc {
  _id: Types.ObjectId;
  eventName: KnowledgeEventName;
  aggregateType: string;
  aggregateId: string;
  payload: KnowledgeOutboxPayload;
  status: 'PENDING' | 'PUBLISHED' | 'FAILED';
  occurredAt: Date;
  publishedAt?: Date;
  lastError?: string | null;
}

interface LiveProjectDocument {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  projectId: Types.ObjectId;
  title?: string;
  documentType?: string;
  status?: string;
  currentVersionNumber?: number;
  latestApprovedVersionNumber?: number | null;
  createdByUserId?: Types.ObjectId;
  updatedByUserId?: Types.ObjectId;
  updatedAt?: Date | string;
  deletedAt?: Date | string | null;
  knowledgeSync?: Record<string, unknown>;
}

interface LiveProjectDocumentVersion {
  _id: Types.ObjectId;
  documentId: Types.ObjectId;
  versionNumber: number;
  title?: string;
  content?: string;
  status?: string;
  reviewedByUserId?: Types.ObjectId;
  reviewedAt?: Date | string;
  editedByUserId?: Types.ObjectId;
  updatedAt?: Date | string;
  file?: {
    key?: string;
    name?: string;
    contentType?: string;
    size?: number;
    sha256?: string;
  };
  knowledgeSync?: Record<string, unknown>;
}

@Injectable()
export class HttpSagKnowledgeSyncTransport implements SagKnowledgeSyncTransport {
  constructor(private readonly config: ConfigService) {}

  async uploadProjectDocument(
    input: SagProjectDocumentUploadInput,
  ): Promise<SagProjectDocumentUploadReceipt> {
    const { baseUrl, serviceToken, timeoutMs } = this.resolveConfig();
    const target = new URL(
      `/api/v1/projects/${encodeURIComponent(input.projectId)}/documents/upload`,
      `${baseUrl.origin}/`,
    );

    const form = new FormData();
    const blob = new Blob([new Uint8Array(input.bytes)], {
      type: input.contentType,
    });
    form.append('file', blob, input.fileName);
    form.append('logical_source_id', input.logicalSourceId);
    if (
      typeof input.authorityTier === 'number' &&
      Number.isInteger(input.authorityTier) &&
      input.authorityTier >= 1 &&
      input.authorityTier <= 4
    ) {
      form.append('authority_tier', String(input.authorityTier));
    }
    if (typeof input.knowledgeEligible === 'boolean') {
      const normalizedLogicalSource = input.logicalSourceId
        .trim()
        .toLowerCase();
      const isIneligibleLogicalSource =
        normalizedLogicalSource.startsWith('continuum:work_note:') ||
        normalizedLogicalSource.startsWith('continuum:task_note:');
      const hasIneligibleScopeTag =
        Array.isArray(input.scopeTags) &&
        input.scopeTags.some(
          (tag) =>
            typeof tag === 'string' &&
            INELIGIBLE_SCOPE_TAGS.has(tag.trim().toLowerCase()),
        );
      const effectiveKnowledgeEligible =
        input.knowledgeEligible &&
        !isIneligibleLogicalSource &&
        !hasIneligibleScopeTag &&
        (input.authorityTier === undefined || input.authorityTier < 4);
      form.append('knowledge_eligible', String(effectiveKnowledgeEligible));
    }
    if (input.effectiveFrom && input.effectiveFrom.trim()) {
      form.append('effective_from', input.effectiveFrom.trim());
    }
    if (Array.isArray(input.scopeTags) && input.scopeTags.length > 0) {
      form.append('scope_tags', JSON.stringify(input.scopeTags.slice(0, 16)));
    }
    if (Array.isArray(input.typedLinks)) {
      const wireLinks = input.typedLinks.slice(0, 64).map((link) => ({
        target_kind: link.targetKind,
        target_ref_id: link.targetRefId,
        edge_type: link.edgeType,
        ...(typeof link.weight === 'number' ? { weight: link.weight } : {}),
        ...(link.occurredAt ? { occurred_at: link.occurredAt } : {}),
      }));
      form.append('typed_links', JSON.stringify(wireLinks));
    }

    const headers = this.scopeHeaders(
      serviceToken,
      input.actorUserId,
      input.organizationId,
      input.projectId,
    );
    headers.set('Idempotency-Key', input.idempotencyKey);

    const response = await fetch(target, {
      method: 'POST',
      headers,
      body: form,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });

    const body = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!response.ok || !body) {
      throw new Error(
        `SAG_UPLOAD_FAILED_${response.status}:${extractErrorDetail(body)}`,
      );
    }

    return this.parseUploadReceipt(body);
  }

  private parseUploadReceipt(
    body: Record<string, unknown>,
  ): SagProjectDocumentUploadReceipt {
    const documentId = asText(body.document_id).trim();
    const versionId = asText(
      body.version_id ?? body.document_version_id,
    ).trim();
    const versionNo = Number(body.version_no);
    if (
      !documentId ||
      !versionId ||
      !Number.isInteger(versionNo) ||
      versionNo < 1
    ) {
      throw new Error('SAG_UPLOAD_RESPONSE_INVALID');
    }

    const searchStatus = asText(body.search_status, 'PENDING');
    return {
      documentId,
      versionId,
      versionNo,
      runId: asText(body.run_id) || undefined,
      fileHash: asText(body.file_hash) || undefined,
      status: asText(body.status, 'RECEIVED'),
      searchStatus,
      knowledgeStatus: asText(body.knowledge_status, 'NOT_STARTED'),
      isDuplicate: Boolean(body.is_duplicate),
      searchReady: searchStatus === 'SEARCH_READY',
    };
  }

  async getProjectDocumentVersionStatus(
    input: SagProjectDocumentVersionStatusInput,
  ): Promise<SagProjectDocumentVersionStatusReceipt> {
    const { baseUrl, serviceToken, timeoutMs } = this.resolveConfig();
    const target = new URL(
      `/api/v1/projects/${encodeURIComponent(input.projectId)}/documents/${encodeURIComponent(input.sagDocumentId)}/versions/${encodeURIComponent(String(input.versionNo))}/status`,
      `${baseUrl.origin}/`,
    );

    const headers = this.scopeHeaders(
      serviceToken,
      input.actorUserId,
      input.organizationId,
      input.projectId,
    );

    const response = await fetch(target, {
      method: 'GET',
      headers,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });

    const body = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!response.ok || !body) {
      throw new Error(
        `SAG_STATUS_FAILED_${response.status}:${extractErrorDetail(body)}`,
      );
    }

    const documentId = asText(body.document_id).trim();
    const versionNo = Number(body.version_no);
    if (!documentId || !Number.isInteger(versionNo) || versionNo < 1) {
      throw new Error('SAG_STATUS_RESPONSE_INVALID');
    }

    const knowledgeStatus = asText(body.knowledge_status, 'NOT_STARTED');
    return {
      documentId,
      versionNo,
      status: asText(body.status, 'RECEIVED'),
      searchStatus: asText(body.search_status, 'PENDING'),
      knowledgeStatus,
      searchReady: Boolean(body.search_ready),
      knowledgeReady: Boolean(
        body.knowledge_ready || isSettledKnowledgeStatus(knowledgeStatus),
      ),
      currentStage:
        typeof body.current_stage === 'string' ? body.current_stage : null,
      ...(body.stage_progress && typeof body.stage_progress === 'object'
        ? {
            stageProgress: body.stage_progress as Record<
              string,
              { status: string; duration_ms?: number }
            >,
          }
        : {}),
      error:
        body.error && typeof body.error === 'object'
          ? (body.error as Record<string, unknown>)
          : null,
      ...(typeof body.progress === 'number' ? { progress: body.progress } : {}),
      ...(typeof body.document_status === 'string'
        ? { documentStatus: body.document_status }
        : {}),
      ...(typeof body.parser_provider === 'string'
        ? { parserProvider: body.parser_provider }
        : {}),
      ...(typeof body.parser_status === 'string'
        ? { parserStatus: body.parser_status }
        : {}),
      ...(typeof body.chunk_count === 'number'
        ? { chunkCount: body.chunk_count }
        : {}),
      ...(typeof body.event_count === 'number'
        ? { eventCount: body.event_count }
        : {}),
      ...(typeof body.token_usage === 'number'
        ? { tokenUsage: body.token_usage }
        : {}),
    };
  }

  async getProjectDocumentReadinessBatch(
    input: SagProjectDocumentReadinessBatchInput,
  ): Promise<SagProjectDocumentReadinessBatchReceipt> {
    if (
      input.documents.length < 1 ||
      input.documents.length > 100 ||
      new Set(
        input.documents.map((item) => `${item.documentId}:${item.versionNo}`),
      ).size !== input.documents.length
    ) {
      throw new Error('SAG_READINESS_REQUEST_INVALID');
    }

    const { baseUrl, serviceToken, timeoutMs } = this.resolveConfig();
    const target = new URL(
      `/api/v1/projects/${encodeURIComponent(input.projectId)}/documents/readiness`,
      `${baseUrl.origin}/`,
    );
    const headers = this.scopeHeaders(
      serviceToken,
      input.actorUserId,
      input.organizationId,
      input.projectId,
    );
    headers.set('Content-Type', 'application/json');

    const response = await fetch(target, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        documents: input.documents.map((item) => ({
          document_id: item.documentId,
          version_no: item.versionNo,
        })),
      }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!response.ok || !body) {
      throw new Error(
        `SAG_READINESS_FAILED_${response.status}:${extractErrorDetail(body)}`,
      );
    }

    const verifiedAt =
      typeof body.verified_at === 'string' ? body.verified_at.trim() : '';
    if (
      !verifiedAt ||
      !Number.isFinite(Date.parse(verifiedAt)) ||
      !Array.isArray(body.items)
    ) {
      throw new Error('SAG_READINESS_RESPONSE_INVALID');
    }

    const requestedKeys = new Set(
      input.documents.map((item) => `${item.documentId}:${item.versionNo}`),
    );
    const seenKeys = new Set<string>();
    const items: SagProjectDocumentReadinessBatchReceipt['items'] = [];
    for (const rawItem of body.items) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        throw new Error('SAG_READINESS_RESPONSE_INVALID');
      }
      const item = rawItem as Record<string, unknown>;
      const documentId =
        typeof item.document_id === 'string' ? item.document_id.trim() : '';
      const versionNo = item.version_no;
      const key = `${documentId}:${String(versionNo)}`;
      const found = item.found;
      const status = item.status;
      const searchStatus = item.search_status;
      const searchReady = item.search_ready;
      const documentStatus = item.document_status;
      const chunkCount = item.chunk_count;
      if (
        !documentId ||
        typeof versionNo !== 'number' ||
        !Number.isSafeInteger(versionNo) ||
        versionNo < 1 ||
        !requestedKeys.has(key) ||
        seenKeys.has(key) ||
        typeof found !== 'boolean' ||
        typeof status !== 'string' ||
        typeof searchStatus !== 'string' ||
        typeof searchReady !== 'boolean' ||
        (documentStatus !== null && typeof documentStatus !== 'string') ||
        typeof chunkCount !== 'number' ||
        !Number.isSafeInteger(chunkCount) ||
        chunkCount < 0
      ) {
        throw new Error('SAG_READINESS_RESPONSE_INVALID');
      }
      seenKeys.add(key);
      items.push({
        documentId,
        versionNo,
        found,
        status,
        searchStatus,
        searchReady: found && searchReady && chunkCount > 0,
        documentStatus,
        chunkCount,
      });
    }
    if (seenKeys.size !== requestedKeys.size) {
      throw new Error('SAG_READINESS_RESPONSE_INCOMPLETE');
    }

    return { verifiedAt, items };
  }

  async getProjectDocumentVersionChunks(
    input: SagProjectDocumentVersionChunksInput,
  ): Promise<SagProjectDocumentVersionChunksReceipt> {
    const { baseUrl, serviceToken, timeoutMs } = this.resolveConfig();
    const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
    const offset = Math.max(0, Math.trunc(input.offset ?? 0));
    const target = new URL(
      `/api/v1/projects/${encodeURIComponent(input.projectId)}/documents/${encodeURIComponent(input.sagDocumentId)}/versions/${encodeURIComponent(String(input.versionNo))}/chunks?limit=${limit}&offset=${offset}`,
      `${baseUrl.origin}/`,
    );

    const headers = this.scopeHeaders(
      serviceToken,
      input.actorUserId,
      input.organizationId,
      input.projectId,
    );

    const response = await fetch(target, {
      method: 'GET',
      headers,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });

    const body = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!response.ok || !body) {
      throw new Error(
        `SAG_CHUNKS_FAILED_${response.status}:${extractErrorDetail(body)}`,
      );
    }

    const documentId = asText(body.document_id).trim();
    const versionNo = Number(body.version_no);
    if (!documentId || !Number.isInteger(versionNo) || versionNo < 1) {
      throw new Error('SAG_CHUNKS_RESPONSE_INVALID');
    }

    const rawStage = asText(body.source_stage, 'EMPTY');
    const sourceStage =
      rawStage === 'SEARCH_UNITS' || rawStage === 'CANONICAL_BLOCKS'
        ? rawStage
        : 'EMPTY';
    const rawItems = Array.isArray(body.items) ? body.items : [];
    const items: SagProjectDocumentChunkItemReceipt[] = rawItems
      .filter((entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === 'object'),
      )
      .map((entry, idx) => ({
        chunkId: asText(entry.chunk_id, `chunk-${idx + 1}`),
        ordinal:
          typeof entry.ordinal === 'number' && Number.isFinite(entry.ordinal)
            ? Math.max(1, Math.trunc(entry.ordinal))
            : idx + 1,
        sectionPath: asText(entry.section_path),
        blockType: asText(entry.block_type, 'paragraph'),
        pageFrom:
          typeof entry.page_from === 'number' &&
          Number.isFinite(entry.page_from)
            ? Math.max(1, Math.trunc(entry.page_from))
            : 1,
        pageTo:
          typeof entry.page_to === 'number' && Number.isFinite(entry.page_to)
            ? Math.max(1, Math.trunc(entry.page_to))
            : 1,
        tokenCount:
          typeof entry.token_count === 'number' &&
          Number.isFinite(entry.token_count)
            ? Math.max(0, Math.trunc(entry.token_count))
            : 0,
        content: asText(entry.content),
      }))
      .filter((entry) => entry.content.trim().length > 0);

    return {
      documentId,
      versionNo,
      sourceStage,
      totalChunks:
        typeof body.total_chunks === 'number' &&
        Number.isFinite(body.total_chunks)
          ? Math.max(0, Math.trunc(body.total_chunks))
          : items.length,
      totalTokens:
        typeof body.total_tokens === 'number' &&
        Number.isFinite(body.total_tokens)
          ? Math.max(0, Math.trunc(body.total_tokens))
          : items.reduce((sum, item) => sum + item.tokenCount, 0),
      items,
    };
  }

  async controlProjectDocument(
    input: SagProjectDocumentControlInput,
  ): Promise<SagProjectDocumentControlReceipt> {
    const { baseUrl, serviceToken, timeoutMs } = this.resolveConfig();
    const target = new URL(
      `/api/v1/projects/${encodeURIComponent(input.projectId)}/documents/${encodeURIComponent(input.sagDocumentId)}/${input.action}`,
      `${baseUrl.origin}/`,
    );

    const headers = this.scopeHeaders(
      serviceToken,
      input.actorUserId,
      input.organizationId,
      input.projectId,
    );

    // E2E-INT-001: SAG POST /reprocess ignores JSON request bodies; send empty POST.
    const response = await fetch(target, {
      method: 'POST',
      headers,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });

    const body = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!response.ok || !body) {
      throw new Error(
        `SAG_CONTROL_FAILED_${response.status}:${extractErrorDetail(body)}`,
      );
    }

    return {
      jobId: asText(body.id),
      status: asText(body.status, 'queued'),
      type: asText(body.type, 'process_document'),
    };
  }

  async revokeProjectDocument(
    input: SagProjectDocumentRevokeInput,
  ): Promise<SagProjectDocumentRevokeReceipt> {
    const { baseUrl, serviceToken, timeoutMs } = this.resolveConfig();
    const target = new URL(
      `/api/v1/projects/${encodeURIComponent(input.projectId)}/documents/revoke`,
      `${baseUrl.origin}/`,
    );

    const headers = this.scopeHeaders(
      serviceToken,
      input.actorUserId,
      input.organizationId,
      input.projectId,
    );
    headers.set('Content-Type', 'application/json');

    const response = await fetch(target, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        logical_source_id: input.logicalSourceId,
        reason: input.reason,
      }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });

    const body = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!response.ok || !body) {
      throw new Error(
        `SAG_REVOKE_FAILED_${response.status}:${extractErrorDetail(body)}`,
      );
    }
    const rawStatus = asText(body.status, 'REVOKED');
    const status: SagProjectDocumentRevokeReceipt['status'] =
      rawStatus === 'NOT_FOUND'
        ? 'NOT_FOUND'
        : rawStatus === 'ALREADY_REVOKED'
          ? 'ALREADY_REVOKED'
          : 'REVOKED';
    return {
      status,
      documentId:
        typeof body.document_id === 'string' ? body.document_id : null,
    };
  }

  private resolveConfig(): {
    baseUrl: URL;
    serviceToken: string;
    timeoutMs: number;
  } {
    const rawBaseUrl =
      this.config.get<string>('SAG_API_BASE_URL')?.trim() ||
      this.config.get<string>('SAG_SERVICE_URL')?.trim();
    const serviceToken = this.config
      .get<string>('SAG_BFF_SERVICE_TOKEN')
      ?.trim();
    if (!rawBaseUrl || !serviceToken) {
      throw new Error('SAG_SYNC_NOT_CONFIGURED');
    }
    const timeoutMs =
      this.config.get<number>('CAPTURE_FILE_TIMEOUT_MS') ?? 120_000;
    return {
      baseUrl: new URL(rawBaseUrl),
      serviceToken,
      timeoutMs,
    };
  }

  private scopeHeaders(
    serviceToken: string,
    actorUserId: string,
    organizationId: string,
    projectId: string,
  ): Headers {
    const headers = new Headers();
    headers.set('X-SAG-BFF-Service-Token', serviceToken);
    headers.set('Accept', 'application/json');
    headers.set('X-Continuum-User-Id', actorUserId);
    headers.set('X-Continuum-Organization-Id', organizationId);
    headers.set('X-Continuum-Tenant-Id', organizationId);
    headers.set('X-Continuum-Project-Id', projectId);
    headers.set('X-Continuum-Security-Partition', projectId);
    return headers;
  }
}

@Injectable()
export class KnowledgeOutboxConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KnowledgeOutboxConsumer.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly documentLocks = new Map<string, Promise<unknown>>();

  constructor(
    @InjectConnection(CAPTURE_PERSISTENCE.databaseName)
    private readonly connection: Connection,
    private readonly config: ConfigService,
    private readonly documentStorage: ProjectDocumentStorage,
    @Inject(SAG_KNOWLEDGE_SYNC_TRANSPORT)
    private readonly transport: SagKnowledgeSyncTransport,
  ) {}

  onModuleInit(): void {
    // Only auto-poll in the background when explicitly enabled via configuration
    if (
      this.config.get<string>('KNOWLEDGE_OUTBOX_CONSUMER_ENABLED') !== 'true'
    ) {
      return;
    }
    this.timer = setInterval(() => void this.poll(), POLL_INTERVAL_MS);
    this.timer.unref();
    void this.poll();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Read-only inspection of PENDING knowledge outbox events for Pilot / batch verification.
   */
  async inspectPendingEvents(options?: {
    documentIds?: string[];
    projectId?: string;
  }): Promise<KnowledgeOutboxCandidateSummary[]> {
    const outbox =
      this.connection.collection<KnowledgeOutboxEventDoc>('outbox_events');
    const cleanedDocIds = (options?.documentIds ?? [])
      .map((id) => id.trim())
      .filter(Boolean);
    const filter: Record<string, unknown> = {
      aggregateType: { $in: [...KNOWLEDGE_AGGREGATE_TYPES] },
      eventName: { $in: [...KNOWLEDGE_EVENT_NAMES] },
      status: 'PENDING',
      ...(cleanedDocIds.length > 0
        ? { aggregateId: { $in: cleanedDocIds } }
        : {}),
      ...(options?.projectId ? { 'payload.projectId': options.projectId } : {}),
    };

    const cursor = outbox.find(filter).sort({ occurredAt: 1, _id: 1 });
    const rows = await cursor.toArray();
    return rows.map((row) => ({
      eventId: String(row._id),
      eventName: row.eventName,
      documentId: row.aggregateId,
      projectId: String(row.payload?.projectId ?? ''),
      version: Number(row.payload?.version ?? 0),
      occurredAt:
        row.occurredAt instanceof Date
          ? row.occurredAt.toISOString()
          : String(row.occurredAt),
      attemptCount: Number(row.payload?.delivery?.attemptCount ?? 0),
    }));
  }

  /**
   * Executes a scoped Pilot / per-Project batch strictly restricted to the provided `documentIds` allowlist.
   * Never scans the full backlog when `documentIds` is empty.
   */
  async runScopedBatch(options: {
    documentIds: string[];
    dryRun?: boolean;
  }): Promise<KnowledgeOutboxScopedBatchResult> {
    const uniqueDocIds = Array.from(
      new Set(
        (options.documentIds ?? []).map((id) => id.trim()).filter(Boolean),
      ),
    );
    if (uniqueDocIds.length === 0) {
      throw new Error('SCOPED_BATCH_DOCUMENT_IDS_REQUIRED');
    }

    const candidateEvents = await this.inspectPendingEvents({
      documentIds: uniqueDocIds,
    });
    if (options.dryRun) {
      return {
        candidateEvents,
        outcomesByDocument: {},
      };
    }

    const outcomesByDocument: Record<string, KnowledgeOutboxRunResult[]> = {};
    for (const docId of uniqueDocIds) {
      outcomesByDocument[docId] = await this.processDocumentEvents(docId);
    }

    return {
      candidateEvents,
      outcomesByDocument,
    };
  }

  /**
   * Sequentially drains all ready PENDING knowledge outbox events for a specific documentId.
   */
  async processDocumentEvents(
    documentId: string,
  ): Promise<KnowledgeOutboxRunResult[]> {
    const results: KnowledgeOutboxRunResult[] = [];
    for (let step = 0; step < 50; step += 1) {
      const outcome = await this.runOnce(documentId);
      if (outcome === 'IDLE') break;
      results.push(outcome);
      if (outcome === 'RETRY' || outcome === 'FAILED') break;
    }
    return results;
  }

  /**
   * Returns the earliest scheduled retry metadata for a PENDING knowledge outbox event
   * belonging to `documentId`, allowing BullMQ workers to schedule a delayed attempt-scoped job.
   */
  async getPendingRetrySchedule(documentId: string): Promise<{
    outboxId: string;
    nextAttemptAt: Date;
    attemptCount: number;
    eventName?: KnowledgeEventName;
    version?: number;
  } | null> {
    const cleaned = documentId.trim();
    if (!cleaned) return null;
    const outbox =
      this.connection.collection<KnowledgeOutboxEventDoc>('outbox_events');
    if (typeof outbox?.find !== 'function') return null;
    const cursor = outbox.find({
      aggregateType: { $in: [...KNOWLEDGE_AGGREGATE_TYPES] },
      eventName: { $in: [...KNOWLEDGE_EVENT_NAMES] },
      aggregateId: cleaned,
      status: 'PENDING',
    });
    const rows =
      cursor && typeof cursor.toArray === 'function'
        ? await cursor.toArray()
        : [];
    let best: {
      outboxId: string;
      nextAttemptAt: Date;
      attemptCount: number;
      eventName?: KnowledgeEventName;
      version?: number;
    } | null = null;
    for (const row of rows) {
      const rawNext: unknown = row.payload?.delivery?.nextAttemptAt;
      const parsedDate =
        rawNext instanceof Date
          ? rawNext
          : typeof rawNext === 'object' &&
              rawNext !== null &&
              typeof (rawNext as { getTime?: unknown }).getTime === 'function'
            ? new Date((rawNext as Date).getTime())
            : typeof rawNext === 'string' &&
                Number.isFinite(Date.parse(rawNext))
              ? new Date(rawNext)
              : null;
      if (!parsedDate || !Number.isFinite(parsedDate.getTime())) continue;
      if (!best || parsedDate.getTime() < best.nextAttemptAt.getTime()) {
        best = {
          outboxId: String(row._id ?? ''),
          nextAttemptAt: parsedDate,
          attemptCount: Math.max(
            1,
            Number(row.payload?.delivery?.attemptCount ?? 1),
          ),
          eventName: row.eventName,
          version: Number(row.payload?.version ?? 0),
        };
      }
    }
    return best;
  }

  /**
   * Claims and processes the oldest ready PENDING knowledge outbox event in FIFO order.
   * Enforces per-documentId (`aggregateId`) FIFO & single-active-lease across both in-process
   * and multi-process workers, and re-reads authoritative live state from `project_documents` /
   * `project_document_versions` immediately before calling SAG.
   */
  async runOnce(filterDocumentId?: string): Promise<KnowledgeOutboxRunResult> {
    const outbox =
      this.connection.collection<KnowledgeOutboxEventDoc>('outbox_events');
    const excludedAggregateIds: string[] = [];

    for (let probe = 0; probe < 25; probe += 1) {
      const now = new Date();
      const leaseId = randomBytes(24).toString('base64url');
      const aggregateFilter: Record<string, unknown> = filterDocumentId
        ? { aggregateId: filterDocumentId }
        : excludedAggregateIds.length > 0
          ? { aggregateId: { $nin: excludedAggregateIds } }
          : {};

      const event = await outbox.findOneAndUpdate(
        {
          aggregateType: { $in: [...KNOWLEDGE_AGGREGATE_TYPES] },
          eventName: { $in: [...KNOWLEDGE_EVENT_NAMES] },
          ...aggregateFilter,
          status: 'PENDING',
          occurredAt: { $lte: now },
          $or: [
            { 'payload.delivery.nextAttemptAt': { $exists: false } },
            { 'payload.delivery.nextAttemptAt': { $lte: now } },
          ],
          $and: [
            {
              $or: [
                { 'payload.delivery.leaseUntil': { $exists: false } },
                { 'payload.delivery.leaseUntil': { $lte: now } },
              ],
            },
          ],
        },
        {
          $set: {
            'payload.delivery.leaseId': leaseId,
            'payload.delivery.leaseUntil': new Date(now.getTime() + LEASE_MS),
            updatedAt: now,
          },
          $inc: { 'payload.delivery.attemptCount': 1 },
        },
        { returnDocument: 'after', sort: { occurredAt: 1, _id: 1 } },
      );

      if (!event) return 'IDLE';

      // Database-level Head-of-Line (HOL) & cross-process lease guard for this aggregateId:
      // Reject claiming `event` if another PENDING event for the same aggregate currently holds
      // an active lease OR precedes `event` in FIFO order (even if waiting in retry backoff).
      const blocker = await outbox.findOne({
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        eventName: { $in: [...KNOWLEDGE_EVENT_NAMES] },
        status: 'PENDING',
        _id: { $ne: event._id },
        $or: [
          { 'payload.delivery.leaseUntil': { $gt: now } },
          { occurredAt: { $lt: event.occurredAt } },
          {
            occurredAt: event.occurredAt,
            _id: { $lt: event._id },
          },
        ],
      });

      if (blocker) {
        await outbox.updateOne(
          {
            _id: event._id,
            status: 'PENDING',
            'payload.delivery.leaseId': leaseId,
          },
          {
            $unset: {
              'payload.delivery.leaseId': '',
              'payload.delivery.leaseUntil': '',
            },
            $inc: { 'payload.delivery.attemptCount': -1 },
          },
        );
        if (filterDocumentId) {
          return 'IDLE';
        }
        excludedAggregateIds.push(event.aggregateId);
        continue;
      }

      return this.withDocumentLock(
        `${event.aggregateType}:${event.aggregateId}`,
        () => this.executeLeasedEvent(event, leaseId),
      );
    }

    return 'IDLE';
  }

  private async executeLeasedEvent(
    event: KnowledgeOutboxEventDoc,
    leaseId: string,
  ): Promise<KnowledgeOutboxRunResult> {
    const payload = event.payload;
    const documentId = event.aggregateId;
    const organizationId = String(payload.organizationId ?? '');
    const projectId = String(payload.projectId ?? '');
    const version = Number(payload.version ?? 0);

    if (
      !isValidObjectIdHex(documentId) ||
      !isValidObjectIdHex(organizationId) ||
      !isValidObjectIdHex(projectId) ||
      !Number.isInteger(version) ||
      version < 1
    ) {
      await this.markFailed(event._id, leaseId, 'KNOWLEDGE_PAYLOAD_INVALID');
      return 'FAILED';
    }

    const leaseHeartbeat = setInterval(() => {
      void this.renewEventLease(event._id, leaseId);
    }, LEASE_HEARTBEAT_MS);
    leaseHeartbeat.unref();

    try {
      if (event.aggregateType === 'WORK_REPORT') {
        return await this.executeWorkReportEvent(
          event,
          leaseId,
          documentId,
          organizationId,
          projectId,
          version,
        );
      }
      if (event.aggregateType === 'WORK_NOTE') {
        return await this.executeWorkNoteEvent(
          event,
          leaseId,
          documentId,
          organizationId,
          projectId,
          version,
        );
      }
      if (event.aggregateType !== 'PROJECT_DOCUMENT') {
        await this.markFailed(event._id, leaseId, 'UNSUPPORTED_AGGREGATE_TYPE');
        return 'FAILED';
      }

      const documents =
        this.connection.collection<LiveProjectDocument>('project_documents');
      const versions = this.connection.collection<LiveProjectDocumentVersion>(
        'project_document_versions',
      );

      // Authoritative live-state recheck immediately before any SAG action
      const liveDoc = await documents.findOne({
        _id: new Types.ObjectId(documentId),
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
      });

      const latestApprovedVersion = this.resolveLatestApprovedVersion(liveDoc);

      if (
        event.eventName === 'KNOWLEDGE_SOURCE_APPROVED' ||
        event.eventName === 'KNOWLEDGE_SOURCE_REPLACED'
      ) {
        // Stale-event guard 1: If the document was archived/revoked or deleted, NEVER revive it in SAG
        if (!liveDoc || liveDoc.status === 'ARCHIVED' || liveDoc.deletedAt) {
          await this.markPublished(event._id, leaseId, {
            skippedReason: 'DOCUMENT_REVOKED_OR_ARCHIVED',
          });
          return 'SKIPPED';
        }

        // Stale-event guard 2: If a newer version is already approved, skip uploading the older version
        if (latestApprovedVersion !== null && version < latestApprovedVersion) {
          await this.markPublished(event._id, leaseId, {
            skippedReason: 'SUPERSEDED_BY_NEWER_VERSION',
          });
          return 'SKIPPED';
        }

        const targetVersionDoc = await versions.findOne({
          documentId: new Types.ObjectId(documentId),
          versionNumber: version,
        });

        if (
          !targetVersionDoc ||
          targetVersionDoc.status !== 'APPROVED' ||
          latestApprovedVersion === null
        ) {
          await this.markPublished(event._id, leaseId, {
            skippedReason: 'VERSION_NOT_APPROVED',
          });
          return 'SKIPPED';
        }

        // Stale-event guard 3 (G04): Never re-index or overwrite a version already REVOKED
        // or superseded by a KNOWLEDGE_SOURCE_REVOKED event.
        const preUploadSync =
          targetVersionDoc.knowledgeSync ??
          (liveDoc.knowledgeSync &&
          Number(liveDoc.knowledgeSync.version) === version
            ? liveDoc.knowledgeSync
            : undefined);
        const parentSyncVersion =
          liveDoc.knowledgeSync?.version === undefined ||
          liveDoc.knowledgeSync?.version === null
            ? null
            : Number(liveDoc.knowledgeSync.version);
        const parentRevokedAtOrAfterVersion =
          isSyncRecordRevoked(liveDoc.knowledgeSync) &&
          (parentSyncVersion === null ||
            !Number.isFinite(parentSyncVersion) ||
            parentSyncVersion >= version);
        if (
          isSyncRecordRevoked(preUploadSync) ||
          parentRevokedAtOrAfterVersion ||
          (await this.hasSupersedingRevokeOutboxEvent(
            'PROJECT_DOCUMENT',
            documentId,
            version,
            event,
          ))
        ) {
          await this.markPublished(event._id, leaseId, {
            skippedReason: 'DOCUMENT_REVOKED_OR_ARCHIVED',
          });
          return 'SKIPPED';
        }

        // When KNOWLEDGE_SOURCE_REPLACED is paired with KNOWLEDGE_SOURCE_APPROVED for the same version,
        // SAG supersedes the previous version atomically on upload of the new version.
        if (event.eventName === 'KNOWLEDGE_SOURCE_REPLACED') {
          const companionApproved = await this.connection
            .collection<KnowledgeOutboxEventDoc>('outbox_events')
            .findOne({
              aggregateType: 'PROJECT_DOCUMENT',
              aggregateId: documentId,
              eventName: 'KNOWLEDGE_SOURCE_APPROVED',
              'payload.version': version,
              status: { $in: ['PENDING', 'PUBLISHED'] },
            });
          if (companionApproved) {
            await this.markPublished(event._id, leaseId, {
              delegatedToApprovedVersion: version,
            });
            return 'PUBLISHED';
          }
        }

        if (
          targetVersionDoc.file?.key &&
          !isDocumentStorageKeyInScope(
            targetVersionDoc.file.key,
            organizationId,
            projectId,
          )
        ) {
          throw new Error('DOCUMENT_STORAGE_SCOPE_MISMATCH');
        }

        const actorUserId = String(
          targetVersionDoc.reviewedByUserId ??
            liveDoc.updatedByUserId ??
            liveDoc.createdByUserId,
        );
        const logicalSourceId = `continuum:project_document:${documentId}`;
        const idempotencyKey = `continuum:project_document:${documentId}:v${version}`;

        // E2E-INT-001: Always stream/upload document bytes via SAG's active
        // POST /api/v1/projects/{projectId}/documents/upload endpoint (never the removed /ingest-object).
        const { bytes, fileName, contentType } = await this.loadVersionContent(
          documentId,
          liveDoc,
          targetVersionDoc,
        );
        const sagMeta = buildSagKnowledgeUploadMetadata({
          kind: 'PROJECT_DOCUMENT',
          documentType: liveDoc.documentType,
          reviewedAt: targetVersionDoc.reviewedAt,
          updatedAt: targetVersionDoc.updatedAt ?? liveDoc.updatedAt,
          documentStatus: liveDoc.status,
          versionStatus: targetVersionDoc.status,
          deletedAt: liveDoc.deletedAt,
          knowledgeSync:
            liveDoc.knowledgeSync &&
            (liveDoc.knowledgeSync.version === undefined ||
              Number(liveDoc.knowledgeSync.version) >= version)
              ? liveDoc.knowledgeSync
              : undefined,
          versionKnowledgeSync: targetVersionDoc.knowledgeSync,
        });
        if (!sagMeta.knowledgeEligible) {
          await this.markPublished(event._id, leaseId, {
            skippedReason: 'DOCUMENT_NOT_KNOWLEDGE_ELIGIBLE',
          });
          return 'SKIPPED';
        }
        const receipt = await this.transport.uploadProjectDocument({
          organizationId,
          projectId,
          documentId,
          version,
          logicalSourceId,
          idempotencyKey,
          actorUserId,
          fileName,
          contentType,
          bytes,
          ...sagMeta,
        });

        if (
          !receipt.documentId ||
          !receipt.versionId ||
          !Number.isInteger(receipt.versionNo) ||
          receipt.versionNo < 1
        ) {
          throw new Error('SAG_UPLOAD_RECEIPT_INVALID');
        }

        const existingSync =
          targetVersionDoc.knowledgeSync ??
          (liveDoc.knowledgeSync &&
          Number(liveDoc.knowledgeSync.version) === version
            ? liveDoc.knowledgeSync
            : undefined);

        const persistedSync = await this.persistKnowledgeSyncReceiptIfSupported(
          documents,
          versions,
          liveDoc._id,
          targetVersionDoc._id,
          documentId,
          version,
          receipt,
          targetVersionDoc.file?.sha256,
          existingSync,
          liveDoc.currentVersionNumber,
        );

        const verifiedReceipt = await this.verifySearchReadyIfSupported({
          organizationId,
          projectId,
          actorUserId,
          receipt,
        });

        if (verifiedReceipt.searchReady && !receipt.searchReady) {
          await this.persistKnowledgeSyncReceiptIfSupported(
            documents,
            versions,
            liveDoc._id,
            targetVersionDoc._id,
            documentId,
            version,
            verifiedReceipt,
            targetVersionDoc.file?.sha256,
            persistedSync ?? existingSync,
            liveDoc.currentVersionNumber,
          );
        }

        await this.markPublished(event._id, leaseId, {
          receipt: verifiedReceipt,
        });
        return 'PUBLISHED';
      }

      if (event.eventName === 'KNOWLEDGE_SOURCE_REVOKED') {
        // Guard against a stale REVOKED event if the document is currently active at a higher approved version
        if (
          liveDoc &&
          liveDoc.status !== 'ARCHIVED' &&
          latestApprovedVersion !== null &&
          latestApprovedVersion > version
        ) {
          await this.markPublished(event._id, leaseId, {
            skippedReason: 'REAPPROVED_AT_NEWER_VERSION',
          });
          return 'SKIPPED';
        }

        const actorUserId = String(
          liveDoc?.updatedByUserId ??
            liveDoc?.createdByUserId ??
            '000000000000000000000000',
        );

        const receipt = await this.transport.revokeProjectDocument({
          organizationId,
          projectId,
          documentId,
          version,
          logicalSourceId: `continuum:project_document:${documentId}`,
          actorUserId,
          reason: String(payload.reason ?? 'ARCHIVED'),
        });

        // G04: Persist REVOKED back to Mongo knowledgeSync once SAG revoke succeeds.
        if (liveDoc) {
          const targetVersionDoc = await versions.findOne({
            documentId: new Types.ObjectId(documentId),
            versionNumber: version,
          });
          const priorSync =
            targetVersionDoc?.knowledgeSync ??
            (liveDoc.knowledgeSync &&
            Number(liveDoc.knowledgeSync.version) === version
              ? liveDoc.knowledgeSync
              : undefined);
          const revokedSync: Record<string, unknown> = {
            ...(priorSync ?? {}),
            documentId,
            version,
            ...(receipt.documentId
              ? { sagDocumentId: receipt.documentId }
              : {}),
            status: 'REVOKED',
            searchStatus: 'REVOKED',
            knowledgeStatus: 'REVOKED',
            searchReady: false,
            knowledgeReady: false,
            currentStage: 'REVOKED',
            progress: 0,
            error: null,
            syncedAt: new Date().toISOString(),
          };
          if (
            targetVersionDoc &&
            typeof (versions as { updateOne?: unknown }).updateOne ===
              'function'
          ) {
            await versions.updateOne(
              { _id: targetVersionDoc._id },
              { $set: { knowledgeSync: revokedSync } },
            );
          }
          if (
            typeof (documents as { updateOne?: unknown }).updateOne ===
            'function'
          ) {
            await documents.updateOne(
              {
                _id: liveDoc._id,
                $and: [
                  {
                    $or: [
                      { latestApprovedVersionNumber: { $exists: false } },
                      { latestApprovedVersionNumber: null },
                      { latestApprovedVersionNumber: { $lte: version } },
                    ],
                  },
                  {
                    $or: [
                      { 'knowledgeSync.version': { $exists: false } },
                      { 'knowledgeSync.version': null },
                      { 'knowledgeSync.version': { $lte: version } },
                    ],
                  },
                  {
                    $or: [
                      { status: 'ARCHIVED' },
                      { currentVersionNumber: { $exists: false } },
                      { currentVersionNumber: { $lte: version } },
                      { 'knowledgeSync.version': version },
                    ],
                  },
                ],
              },
              { $set: { knowledgeSync: revokedSync } },
            );
          }
        }

        await this.markPublished(event._id, leaseId, { receipt });
        return 'PUBLISHED';
      }

      await this.markFailed(event._id, leaseId, 'UNSUPPORTED_EVENT');
      return 'FAILED';
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'UNKNOWN_SYNC_ERROR';
      const attemptCount = payload.delivery?.attemptCount ?? 1;
      return this.scheduleRetryOrFail(
        event._id,
        leaseId,
        attemptCount,
        errorMessage,
      );
    } finally {
      clearInterval(leaseHeartbeat);
    }
  }

  private async renewEventLease(
    eventId: Types.ObjectId,
    leaseId: string,
  ): Promise<void> {
    try {
      const now = new Date();
      await this.connection
        .collection<KnowledgeOutboxEventDoc>('outbox_events')
        .updateOne(
          {
            _id: eventId,
            status: 'PENDING',
            'payload.delivery.leaseId': leaseId,
          },
          {
            $set: {
              'payload.delivery.leaseUntil': new Date(now.getTime() + LEASE_MS),
              updatedAt: now,
            },
          },
        );
    } catch {
      // Best-effort heartbeat; main operation error path handles lease expiry.
    }
  }

  private buildSyncRecordFromReceipt(
    documentId: string,
    version: number,
    receipt: SagProjectDocumentUploadReceipt,
    fallbackFileHash?: string,
    existingSync?: Record<string, unknown>,
  ): Record<string, unknown> {
    const searchStatus = receipt.searchStatus ?? 'PENDING';
    const knowledgeStatus = receipt.knowledgeStatus ?? 'NOT_STARTED';
    const sameActiveSagVersion = Boolean(
      existingSync &&
      (existingSync.version === undefined ||
        Number(existingSync.version) === version) &&
      existingSync.sagDocumentId === receipt.documentId &&
      Number(existingSync.sagVersionNo) === receipt.versionNo,
    );
    const existingProgress = sameActiveSagVersion
      ? Number(existingSync?.progress ?? 0)
      : 0;
    const searchReady = Boolean(
      receipt.searchReady ||
      searchStatus === 'SEARCH_READY' ||
      (sameActiveSagVersion && existingSync?.searchReady === true),
    );
    const knowledgeReady = Boolean(
      isSettledKnowledgeStatus(knowledgeStatus) ||
      (sameActiveSagVersion && existingSync?.knowledgeReady === true),
    );
    const currentStage = searchReady
      ? 'COMPLETE'
      : sameActiveSagVersion &&
          existingProgress > 10 &&
          typeof existingSync?.currentStage === 'string' &&
          existingSync.currentStage
        ? existingSync.currentStage
        : receipt.isDuplicate
          ? 'DUPLICATE'
          : 'RECEIVE';
    const progress = searchReady ? 100 : Math.max(10, existingProgress);
    return {
      documentId,
      version,
      sagDocumentId: receipt.documentId,
      sagVersionId: receipt.versionId,
      sagVersionNo: receipt.versionNo,
      ...(receipt.runId ? { runId: receipt.runId } : {}),
      ...(receipt.fileHash || fallbackFileHash
        ? { fileHash: receipt.fileHash ?? fallbackFileHash }
        : {}),
      status: searchReady ? 'SEARCH_READY' : receipt.status,
      searchStatus: searchReady ? 'SEARCH_READY' : searchStatus,
      knowledgeStatus,
      searchReady,
      knowledgeReady,
      isDuplicate: Boolean(receipt.isDuplicate),
      ...(sameActiveSagVersion &&
      !searchReady &&
      typeof existingSync?.documentStatus === 'string'
        ? { documentStatus: existingSync.documentStatus }
        : {}),
      currentStage,
      progress,
      syncedAt: new Date().toISOString(),
    };
  }

  private async findExistingStorageKeyBySha256(
    organizationId: string,
    projectId: string,
    sha256: string,
  ): Promise<string | undefined> {
    const orgObjId = new Types.ObjectId(organizationId);
    const projObjId = new Types.ObjectId(projectId);
    const candidates: Array<{
      collectionName: string;
      filter: Record<string, unknown>;
      extractKey: (doc: Record<string, unknown>) => string | undefined;
    }> = [
      {
        collectionName: 'project_document_versions',
        filter: {
          organizationId: orgObjId,
          projectId: projObjId,
          'file.sha256': sha256,
          'file.key': { $type: 'string', $ne: '' },
        },
        extractKey: (doc) =>
          typeof (doc.file as { key?: unknown } | undefined)?.key === 'string'
            ? (doc.file as { key: string }).key
            : undefined,
      },
      {
        collectionName: 'work_reports',
        filter: {
          organizationId: orgObjId,
          projectId: projObjId,
          'provenance.fileSha256': sha256,
          'file.key': { $type: 'string', $ne: '' },
        },
        extractKey: (doc) =>
          typeof (doc.file as { key?: unknown } | undefined)?.key === 'string'
            ? (doc.file as { key: string }).key
            : undefined,
      },
      {
        collectionName: 'work_notes',
        filter: {
          organizationId: orgObjId,
          projectId: projObjId,
          'provenance.mdFile.sha256': sha256,
          'provenance.mdFile.key': { $type: 'string', $ne: '' },
        },
        extractKey: (doc) => {
          const prov = doc.provenance as
            { mdFile?: { key?: unknown } } | undefined;
          return typeof prov?.mdFile?.key === 'string'
            ? prov.mdFile.key
            : undefined;
        },
      },
    ];

    for (const candidate of candidates) {
      try {
        const col = this.connection.collection(candidate.collectionName);
        if (col && typeof col.findOne === 'function') {
          const found = (await col.findOne(candidate.filter)) as Record<
            string,
            unknown
          > | null;
          const key = found ? candidate.extractKey(found) : undefined;
          if (key && key.trim()) {
            return key.trim();
          }
        }
      } catch {
        // Ignore uninitialized mock collections in isolated unit tests
      }
    }
    return undefined;
  }

  private async ingestArtifactToSag(params: {
    organizationId: string;
    projectId: string;
    documentId: string;
    version: number;
    logicalSourceId: string;
    idempotencyKey: string;
    actorUserId: string;
    fileKey?: string;
    fileName: string;
    contentType: string;
    sha256: string;
    sizeBytes: number;
    inlineBytes?: Buffer;
    authorityTier?: number;
    knowledgeEligible?: boolean;
    effectiveFrom?: string;
    scopeTags?: string[];
    typedLinks?: SagTypedEntityLinkInput[];
  }): Promise<SagProjectDocumentUploadReceipt> {
    // E2E-INT-001: Always upload bytes via POST /api/v1/projects/{projectId}/documents/upload
    // (never call SAG's deleted /documents/ingest-object endpoint).
    const bytes =
      params.inlineBytes ??
      (params.fileKey ? await this.documentStorage.get(params.fileKey) : null);
    if (!bytes) {
      throw new Error('ARTIFACT_BYTES_UNAVAILABLE');
    }
    return this.transport.uploadProjectDocument({
      organizationId: params.organizationId,
      projectId: params.projectId,
      documentId: params.documentId,
      version: params.version,
      logicalSourceId: params.logicalSourceId,
      idempotencyKey: params.idempotencyKey,
      actorUserId: params.actorUserId,
      fileName: params.fileName,
      contentType: params.contentType,
      bytes,
      ...(params.authorityTier !== undefined
        ? { authorityTier: params.authorityTier }
        : {}),
      ...(params.knowledgeEligible !== undefined
        ? { knowledgeEligible: params.knowledgeEligible }
        : {}),
      ...(params.effectiveFrom !== undefined
        ? { effectiveFrom: params.effectiveFrom }
        : {}),
      ...(params.scopeTags !== undefined
        ? { scopeTags: params.scopeTags }
        : {}),
      ...(params.typedLinks !== undefined
        ? { typedLinks: params.typedLinks }
        : {}),
    });
  }

  private async executeWorkReportEvent(
    event: KnowledgeOutboxEventDoc,
    leaseId: string,
    reportId: string,
    organizationId: string,
    projectId: string,
    version: number,
  ): Promise<KnowledgeOutboxRunResult> {
    const reports = this.connection.collection('work_reports');
    const liveReport = (await reports.findOne({
      _id: new Types.ObjectId(reportId),
      organizationId: new Types.ObjectId(organizationId),
      projectId: new Types.ObjectId(projectId),
    })) as Record<string, unknown> | null;

    const liveVersion = Math.max(
      1,
      Number(liveReport?.currentVersionNumber ?? 1),
    );
    const logicalSourceId = `continuum:work_report:${reportId}`;

    if (
      event.eventName === 'KNOWLEDGE_SOURCE_APPROVED' ||
      event.eventName === 'KNOWLEDGE_SOURCE_REPLACED'
    ) {
      if (
        !liveReport ||
        liveReport.status !== 'APPROVED' ||
        liveReport.deletedAt
      ) {
        await this.markPublished(event._id, leaseId, {
          skippedReason: 'WORK_REPORT_NOT_APPROVED',
        });
        return 'SKIPPED';
      }

      if (version < liveVersion) {
        await this.markPublished(event._id, leaseId, {
          skippedReason: 'SUPERSEDED_BY_NEWER_VERSION',
        });
        return 'SKIPPED';
      }

      const isLateTaskLinksEnrichment =
        event.eventName === 'KNOWLEDGE_SOURCE_REPLACED' &&
        event.payload.reason === WORK_REPORT_VERIFIED_TASK_LINKS_REASON;

      if (event.eventName === 'KNOWLEDGE_SOURCE_REPLACED') {
        const companionApproved = await this.connection
          .collection<KnowledgeOutboxEventDoc>('outbox_events')
          .findOne({
            aggregateType: 'WORK_REPORT',
            aggregateId: reportId,
            eventName: 'KNOWLEDGE_SOURCE_APPROVED',
            'payload.version': version,
            status: isLateTaskLinksEnrichment
              ? 'PENDING'
              : { $in: ['PENDING', 'PUBLISHED'] },
          });
        if (companionApproved) {
          await this.markPublished(event._id, leaseId, {
            delegatedToApprovedVersion: version,
          });
          return 'PUBLISHED';
        }
      }

      const rawProv =
        liveReport.provenance &&
        typeof liveReport.provenance === 'object' &&
        !Array.isArray(liveReport.provenance)
          ? (liveReport.provenance as Record<string, unknown>)
          : {};
      if (
        isSyncRecordRevoked(rawProv.knowledgeSync) ||
        (await this.hasSupersedingRevokeOutboxEvent(
          'WORK_REPORT',
          reportId,
          version,
          event,
        ))
      ) {
        await this.markPublished(event._id, leaseId, {
          skippedReason: 'WORK_REPORT_REVOKED',
        });
        return 'SKIPPED';
      }
      const existingFile =
        liveReport.file && typeof liveReport.file === 'object'
          ? (liveReport.file as {
              key?: string;
              name?: string;
              contentType?: string;
              size?: number;
            })
          : undefined;

      let fileKey = existingFile?.key;
      let fileName = existingFile?.name ?? '';
      let contentType = existingFile?.contentType ?? 'text/markdown';
      let sizeBytes = Number(existingFile?.size ?? 0);
      let sha256 =
        typeof rawProv.fileSha256 === 'string' ? rawProv.fileSha256 : '';
      let inlineBytes: Buffer | undefined;

      const hasMaterializedMdForVersion = Boolean(
        fileKey &&
        fileName &&
        sizeBytes > 0 &&
        (Number(rawProv.mdFileVersion) === version ||
          contentType !== 'text/markdown'),
      );

      if (!hasMaterializedMdForVersion) {
        const artifact = buildWorkReportMarkdownArtifact({
          reportId,
          title:
            typeof liveReport.title === 'string' ? liveReport.title : undefined,
          reportScope:
            typeof liveReport.reportScope === 'string'
              ? liveReport.reportScope
              : 'MEMBER',
          frequency:
            typeof liveReport.frequency === 'string'
              ? liveReport.frequency
              : 'WEEKLY',
          periodStart: liveReport.periodStart as Date | string | undefined,
          periodEnd: liveReport.periodEnd as Date | string | undefined,
          memberId: this.toSafeIdString(liveReport.memberUserId),
          version,
          approvedAt:
            liveReport.reviewedAt instanceof Date
              ? liveReport.reviewedAt.toISOString()
              : typeof event.payload.approvedAt === 'string'
                ? event.payload.approvedAt
                : undefined,
          contentMarkdown:
            typeof liveReport.contentMarkdown === 'string'
              ? liveReport.contentMarkdown
              : undefined,
          accomplishments:
            typeof liveReport.accomplishments === 'string'
              ? liveReport.accomplishments
              : undefined,
          approach:
            typeof liveReport.approach === 'string'
              ? liveReport.approach
              : undefined,
          reason:
            typeof liveReport.reason === 'string'
              ? liveReport.reason
              : undefined,
          blockers:
            typeof liveReport.blockers === 'string'
              ? liveReport.blockers
              : undefined,
          nextSteps:
            typeof liveReport.nextSteps === 'string'
              ? liveReport.nextSteps
              : undefined,
        });

        fileName = artifact.fileName;
        contentType = artifact.contentType;
        sizeBytes = artifact.size;
        sha256 = artifact.sha256;
        inlineBytes = artifact.bytes;

        const existingKey = await this.findExistingStorageKeyBySha256(
          organizationId,
          projectId,
          sha256,
        );
        if (existingKey) {
          fileKey = existingKey;
        } else if (typeof this.documentStorage.put === 'function') {
          const generatedKey = `work-reports/${organizationId}/${projectId}/${reportId}/${randomUUID()}`;
          await this.documentStorage.put(
            generatedKey,
            artifact.bytes,
            artifact.contentType,
          );
          fileKey = generatedKey;
        }

        if (fileKey && typeof reports.updateOne === 'function') {
          await reports.updateOne(
            {
              _id: new Types.ObjectId(reportId),
              organizationId: new Types.ObjectId(organizationId),
              projectId: new Types.ObjectId(projectId),
            },
            {
              $set: {
                file: {
                  key: fileKey,
                  name: fileName,
                  contentType,
                  size: sizeBytes,
                },
                'provenance.fileSha256': sha256,
                'provenance.mdFileVersion': version,
              },
            },
          );
          rawProv.fileSha256 = sha256;
          rawProv.mdFileVersion = version;
        }
      } else if (!sha256 && fileKey) {
        const fetchedBytes = await this.documentStorage.get(fileKey);
        inlineBytes = fetchedBytes;
        sha256 = createHash('sha256').update(fetchedBytes).digest('hex');
      }

      const actorUserId = this.toSafeIdString(
        liveReport.reviewedByUserId ?? liveReport.memberUserId,
        '000000000000000000000000',
      );
      const existingSync =
        rawProv.knowledgeSync && typeof rawProv.knowledgeSync === 'object'
          ? (rawProv.knowledgeSync as Record<string, unknown>)
          : undefined;

      const verifiedTaskIds = extractVerifiedTaskIdsForVersion(
        rawProv,
        version,
      );
      const verifiedTaskLinksHash = computeVerifiedTaskIdsHash(
        verifiedTaskIds ?? [],
      );

      if (isLateTaskLinksEnrichment) {
        if (!verifiedTaskLinksHash) {
          await this.markPublished(event._id, leaseId, {
            skippedReason: 'NO_VERIFIED_TASK_LINKS_FOR_VERSION',
          });
          return 'SKIPPED';
        }
        if (
          Number(existingSync?.version) === version &&
          existingSync?.verifiedTaskLinksHash === verifiedTaskLinksHash
        ) {
          await this.markPublished(event._id, leaseId, {
            skippedReason: 'ALREADY_SYNCED_VERIFIED_TASK_LINKS',
          });
          return 'SKIPPED';
        }
      }

      const idempotencyKey =
        isLateTaskLinksEnrichment && verifiedTaskLinksHash
          ? `continuum:work_report:${reportId}:v${version}:links:${verifiedTaskLinksHash}`
          : `continuum:work_report:${reportId}:v${version}`;

      const sagMeta = buildSagKnowledgeUploadMetadata({
        kind: 'WORK_REPORT',
        reportScope: liveReport.reportScope,
        frequency: liveReport.frequency,
        periodEnd: liveReport.periodEnd,
        reviewedAt: liveReport.reviewedAt,
        updatedAt: liveReport.updatedAt,
        documentIds: liveReport.documentIds,
        ...(verifiedTaskIds ? { verifiedTaskIds } : {}),
        reportStatus: liveReport.status,
        deletedAt: liveReport.deletedAt,
        knowledgeSync: rawProv.knowledgeSync,
      });
      if (!sagMeta.knowledgeEligible) {
        await this.markPublished(event._id, leaseId, {
          skippedReason: 'WORK_REPORT_NOT_KNOWLEDGE_ELIGIBLE',
        });
        return 'SKIPPED';
      }

      const receipt = await this.ingestArtifactToSag({
        organizationId,
        projectId,
        documentId: reportId,
        version,
        logicalSourceId,
        idempotencyKey,
        actorUserId,
        fileKey,
        fileName,
        contentType,
        sha256,
        sizeBytes,
        inlineBytes,
        ...sagMeta,
      });

      if (
        !receipt.documentId ||
        !receipt.versionId ||
        !Number.isInteger(receipt.versionNo) ||
        receipt.versionNo < 1
      ) {
        throw new Error('SAG_UPLOAD_RECEIPT_INVALID');
      }

      const persistedSync = {
        ...this.buildSyncRecordFromReceipt(
          reportId,
          version,
          receipt,
          sha256,
          existingSync,
        ),
        verifiedTaskLinksHash,
      };

      await this.persistWorkReportKnowledgeSync(
        reports,
        reportId,
        version,
        rawProv,
        persistedSync,
      );

      const verifiedReceipt = await this.verifySearchReadyIfSupported({
        organizationId,
        projectId,
        actorUserId,
        receipt,
      });

      if (verifiedReceipt.searchReady && !receipt.searchReady) {
        const finalSync = {
          ...this.buildSyncRecordFromReceipt(
            reportId,
            version,
            verifiedReceipt,
            sha256,
            persistedSync,
          ),
          verifiedTaskLinksHash,
        };
        await this.persistWorkReportKnowledgeSync(
          reports,
          reportId,
          version,
          rawProv,
          finalSync,
        );
      }

      await this.markPublished(event._id, leaseId, {
        receipt: verifiedReceipt,
      });
      return 'PUBLISHED';
    }

    if (event.eventName === 'KNOWLEDGE_SOURCE_REVOKED') {
      if (
        liveReport &&
        liveReport.status === 'APPROVED' &&
        liveVersion > version
      ) {
        await this.markPublished(event._id, leaseId, {
          skippedReason: 'REAPPROVED_AT_NEWER_VERSION',
        });
        return 'SKIPPED';
      }
      const actorUserId = this.toSafeIdString(
        liveReport?.reviewedByUserId ?? liveReport?.memberUserId,
        '000000000000000000000000',
      );
      const receipt = await this.transport.revokeProjectDocument({
        organizationId,
        projectId,
        documentId: reportId,
        version,
        logicalSourceId,
        actorUserId,
        reason: String(event.payload.reason ?? 'REVOKED'),
      });
      if (liveReport) {
        const rawProv =
          liveReport.provenance &&
          typeof liveReport.provenance === 'object' &&
          !Array.isArray(liveReport.provenance)
            ? (liveReport.provenance as Record<string, unknown>)
            : {};
        const priorSync =
          rawProv.knowledgeSync && typeof rawProv.knowledgeSync === 'object'
            ? (rawProv.knowledgeSync as Record<string, unknown>)
            : undefined;
        const revokedSync: Record<string, unknown> = {
          ...(priorSync ?? {}),
          documentId: reportId,
          version,
          ...(receipt.documentId ? { sagDocumentId: receipt.documentId } : {}),
          status: 'REVOKED',
          searchStatus: 'REVOKED',
          knowledgeStatus: 'REVOKED',
          searchReady: false,
          knowledgeReady: false,
          currentStage: 'REVOKED',
          progress: 0,
          error: null,
          syncedAt: new Date().toISOString(),
        };
        await this.persistWorkReportKnowledgeSync(
          reports,
          reportId,
          version,
          rawProv,
          revokedSync,
          { allowOverwriteRevoked: true },
        );
      }
      await this.markPublished(event._id, leaseId, { receipt });
      return 'PUBLISHED';
    }

    await this.markFailed(event._id, leaseId, 'UNSUPPORTED_EVENT');
    return 'FAILED';
  }

  private async persistWorkReportKnowledgeSync(
    reports: {
      findOne?: (...args: unknown[]) => Promise<unknown>;
      updateOne?: (...args: unknown[]) => Promise<unknown>;
    },
    reportId: string,
    version: number,
    _baseProv: Record<string, unknown>,
    syncRecord: Record<string, unknown>,
    options?: { allowOverwriteRevoked?: boolean },
  ): Promise<void> {
    if (
      !options?.allowOverwriteRevoked &&
      typeof reports.findOne === 'function'
    ) {
      const latest = (await reports.findOne({
        _id: new Types.ObjectId(reportId),
      })) as Record<string, unknown> | null;
      const latestProv =
        latest?.provenance && typeof latest.provenance === 'object'
          ? (latest.provenance as Record<string, unknown>)
          : undefined;
      if (
        !latest ||
        latest.status !== 'APPROVED' ||
        isSyncRecordRevoked(latestProv?.knowledgeSync)
      ) {
        return;
      }
    }
    if (typeof reports.updateOne === 'function') {
      await reports.updateOne(
        {
          _id: new Types.ObjectId(reportId),
          ...(options?.allowOverwriteRevoked
            ? {
                $and: [
                  {
                    $or: [
                      {
                        'provenance.knowledgeSync.version': { $exists: false },
                      },
                      { 'provenance.knowledgeSync.version': null },
                      { 'provenance.knowledgeSync.version': { $lte: version } },
                    ],
                  },
                  {
                    $or: [
                      { currentVersionNumber: { $exists: false } },
                      { currentVersionNumber: { $lte: version } },
                      {
                        'provenance.knowledgeSync.version': version,
                        status: { $ne: 'APPROVED' },
                      },
                    ],
                  },
                ],
              }
            : {
                status: 'APPROVED',
                'provenance.knowledgeSync.status': { $ne: 'REVOKED' },
                'provenance.knowledgeSync.searchStatus': { $ne: 'REVOKED' },
                $and: [
                  {
                    $or: [
                      { currentVersionNumber: { $exists: false } },
                      { currentVersionNumber: { $lte: version } },
                    ],
                  },
                  {
                    $or: [
                      {
                        'provenance.knowledgeSync.version': { $exists: false },
                      },
                      { 'provenance.knowledgeSync.version': null },
                      { 'provenance.knowledgeSync.version': { $lte: version } },
                    ],
                  },
                ],
              }),
        },
        {
          $set: {
            'provenance.knowledgeSync': syncRecord,
          },
        },
      );
    }
    try {
      const reportVersions = this.connection.collection('work_report_versions');
      if (reportVersions && typeof reportVersions.updateOne === 'function') {
        await reportVersions.updateOne(
          {
            reportId: new Types.ObjectId(reportId),
            versionNumber: version,
            ...(options?.allowOverwriteRevoked
              ? {}
              : {
                  'provenance.knowledgeSync.status': { $ne: 'REVOKED' },
                  'provenance.knowledgeSync.searchStatus': { $ne: 'REVOKED' },
                }),
          },
          { $set: { 'provenance.knowledgeSync': syncRecord } },
        );
      }
    } catch {
      // Optional version collection in isolated tests
    }
  }

  private async executeWorkNoteEvent(
    event: KnowledgeOutboxEventDoc,
    leaseId: string,
    noteId: string,
    organizationId: string,
    projectId: string,
    version: number,
  ): Promise<KnowledgeOutboxRunResult> {
    const notes = this.connection.collection('work_notes');
    const liveNote = (await notes.findOne({
      _id: new Types.ObjectId(noteId),
      organizationId: new Types.ObjectId(organizationId),
      projectId: new Types.ObjectId(projectId),
    })) as Record<string, unknown> | null;

    const rawProv =
      liveNote?.provenance &&
      typeof liveNote.provenance === 'object' &&
      !Array.isArray(liveNote.provenance)
        ? (liveNote.provenance as Record<string, unknown>)
        : {};
    const reviewObj =
      rawProv.review && typeof rawProv.review === 'object'
        ? (rawProv.review as {
            status?: string;
            reviewedBy?: string;
            reviewedAt?: string;
          })
        : undefined;
    const liveVersion = Math.max(
      1,
      Number(liveNote?.currentVersionNumber ?? 1),
    );
    const logicalSourceId = `continuum:work_note:${noteId}`;

    if (
      event.eventName === 'KNOWLEDGE_SOURCE_APPROVED' ||
      event.eventName === 'KNOWLEDGE_SOURCE_REPLACED'
    ) {
      if (!liveNote || liveNote.status !== 'CONFIRMED' || liveNote.deletedAt) {
        await this.markPublished(event._id, leaseId, {
          skippedReason: 'WORK_NOTE_ARCHIVED_OR_DELETED',
        });
        return 'SKIPPED';
      }

      if (reviewObj?.status !== 'APPROVED') {
        await this.markPublished(event._id, leaseId, {
          skippedReason: 'WORK_NOTE_NOT_APPROVED',
        });
        return 'SKIPPED';
      }

      if (version < liveVersion) {
        await this.markPublished(event._id, leaseId, {
          skippedReason: 'SUPERSEDED_BY_NEWER_VERSION',
        });
        return 'SKIPPED';
      }

      if (
        isSyncRecordRevoked(rawProv.knowledgeSync) ||
        (await this.hasSupersedingRevokeOutboxEvent(
          'WORK_NOTE',
          noteId,
          version,
          event,
        ))
      ) {
        await this.markPublished(event._id, leaseId, {
          skippedReason: 'WORK_NOTE_REVOKED',
        });
        return 'SKIPPED';
      }

      if (event.eventName === 'KNOWLEDGE_SOURCE_REPLACED') {
        const companionApproved = await this.connection
          .collection<KnowledgeOutboxEventDoc>('outbox_events')
          .findOne({
            aggregateType: 'WORK_NOTE',
            aggregateId: noteId,
            eventName: 'KNOWLEDGE_SOURCE_APPROVED',
            'payload.version': version,
            status: { $in: ['PENDING', 'PUBLISHED'] },
          });
        if (companionApproved) {
          await this.markPublished(event._id, leaseId, {
            delegatedToApprovedVersion: version,
          });
          return 'PUBLISHED';
        }
      }

      const existingMdFile =
        rawProv.mdFile && typeof rawProv.mdFile === 'object'
          ? (rawProv.mdFile as {
              key?: string;
              name?: string;
              contentType?: string;
              size?: number;
              sha256?: string;
              version?: number;
            })
          : undefined;

      let fileKey = existingMdFile?.key;
      let fileName = existingMdFile?.name ?? '';
      let contentType = existingMdFile?.contentType ?? 'text/markdown';
      let sizeBytes = Number(existingMdFile?.size ?? 0);
      let sha256 = existingMdFile?.sha256 ?? '';
      let inlineBytes: Buffer | undefined;

      const hasMaterializedMdForVersion = Boolean(
        fileKey &&
        fileName &&
        sha256 &&
        sizeBytes > 0 &&
        Number(existingMdFile?.version) === version,
      );

      if (!hasMaterializedMdForVersion) {
        const artifact = buildTaskNoteMarkdownArtifact({
          noteId,
          title:
            typeof liveNote.title === 'string' ? liveNote.title : undefined,
          taskId: this.toSafeIdString(liveNote.taskId),
          taskKey:
            typeof liveNote.taskKey === 'string' && liveNote.taskKey.trim()
              ? liveNote.taskKey
              : typeof liveNote.jiraIssueKey === 'string'
                ? liveNote.jiraIssueKey
                : undefined,
          authorId: this.toSafeIdString(liveNote.authorUserId),
          authorName:
            typeof liveNote.authorName === 'string'
              ? liveNote.authorName
              : undefined,
          version,
          approvedAt:
            reviewObj?.reviewedAt ??
            (typeof event.payload.approvedAt === 'string'
              ? event.payload.approvedAt
              : undefined),
          contentMarkdown:
            typeof liveNote.contentMarkdown === 'string'
              ? liveNote.contentMarkdown
              : undefined,
          accomplishments:
            typeof liveNote.whatDone === 'string'
              ? liveNote.whatDone
              : undefined,
          approach:
            typeof liveNote.howSolved === 'string'
              ? liveNote.howSolved
              : undefined,
          reason:
            typeof liveNote.whyThisWay === 'string'
              ? liveNote.whyThisWay
              : undefined,
        });

        fileName = artifact.fileName;
        contentType = artifact.contentType;
        sizeBytes = artifact.size;
        sha256 = artifact.sha256;
        inlineBytes = artifact.bytes;

        const existingKey = await this.findExistingStorageKeyBySha256(
          organizationId,
          projectId,
          sha256,
        );
        if (existingKey) {
          fileKey = existingKey;
        } else if (typeof this.documentStorage.put === 'function') {
          const generatedKey = `work-notes/${organizationId}/${projectId}/${noteId}/${randomUUID()}`;
          await this.documentStorage.put(
            generatedKey,
            artifact.bytes,
            artifact.contentType,
          );
          fileKey = generatedKey;
        }

        if (fileKey) {
          const mdFileMeta = {
            key: fileKey,
            name: fileName,
            contentType,
            size: sizeBytes,
            sha256,
            version,
          };
          rawProv.mdFile = mdFileMeta;
          if (typeof notes.updateOne === 'function') {
            await notes.updateOne(
              { _id: new Types.ObjectId(noteId) },
              { $set: { provenance: { ...rawProv } } },
            );
          }
          try {
            const noteVersions =
              this.connection.collection('work_note_versions');
            if (noteVersions && typeof noteVersions.updateOne === 'function') {
              await noteVersions.updateOne(
                {
                  workNoteId: new Types.ObjectId(noteId),
                  versionNumber: version,
                },
                { $set: { 'provenance.mdFile': mdFileMeta } },
              );
            }
          } catch {
            // Optional version collection in isolated tests
          }
        }
      }

      const actorUserId = this.toSafeIdString(
        reviewObj?.reviewedBy ?? liveNote.authorUserId,
        '000000000000000000000000',
      );
      const idempotencyKey = `continuum:work_note:${noteId}:v${version}`;

      const sagMeta = buildSagKnowledgeUploadMetadata({
        kind: 'WORK_NOTE',
        taskId: liveNote.taskId,
        jiraIssueKey: liveNote.jiraIssueKey,
        approvedAt: reviewObj?.reviewedAt,
        updatedAt: liveNote.updatedAt,
        noteStatus: liveNote.status,
        reviewStatus: reviewObj?.status,
        deletedAt: liveNote.deletedAt,
        knowledgeSync: rawProv.knowledgeSync,
      });

      const receipt = await this.ingestArtifactToSag({
        organizationId,
        projectId,
        documentId: noteId,
        version,
        logicalSourceId,
        idempotencyKey,
        actorUserId,
        fileKey,
        fileName,
        contentType,
        sha256,
        sizeBytes,
        inlineBytes,
        ...sagMeta,
      });

      if (
        !receipt.documentId ||
        !receipt.versionId ||
        !Number.isInteger(receipt.versionNo) ||
        receipt.versionNo < 1
      ) {
        throw new Error('SAG_UPLOAD_RECEIPT_INVALID');
      }

      const existingSync =
        rawProv.knowledgeSync && typeof rawProv.knowledgeSync === 'object'
          ? (rawProv.knowledgeSync as Record<string, unknown>)
          : undefined;

      const persistedSync = this.buildSyncRecordFromReceipt(
        noteId,
        version,
        receipt,
        sha256,
        existingSync,
      );

      await this.persistWorkNoteKnowledgeSync(
        notes,
        noteId,
        version,
        rawProv,
        persistedSync,
      );

      const verifiedReceipt = await this.verifySearchReadyIfSupported({
        organizationId,
        projectId,
        actorUserId,
        receipt,
      });

      if (verifiedReceipt.searchReady && !receipt.searchReady) {
        const finalSync = this.buildSyncRecordFromReceipt(
          noteId,
          version,
          verifiedReceipt,
          sha256,
          persistedSync,
        );
        await this.persistWorkNoteKnowledgeSync(
          notes,
          noteId,
          version,
          rawProv,
          finalSync,
        );
      }

      await this.markPublished(event._id, leaseId, {
        receipt: verifiedReceipt,
      });
      return 'PUBLISHED';
    }

    if (event.eventName === 'KNOWLEDGE_SOURCE_REVOKED') {
      if (
        liveNote &&
        liveNote.status === 'CONFIRMED' &&
        !liveNote.deletedAt &&
        reviewObj?.status === 'APPROVED' &&
        liveVersion > version
      ) {
        await this.markPublished(event._id, leaseId, {
          skippedReason: 'REAPPROVED_AT_NEWER_VERSION',
        });
        return 'SKIPPED';
      }

      const actorUserId = this.toSafeIdString(
        reviewObj?.reviewedBy ?? liveNote?.authorUserId,
        '000000000000000000000000',
      );
      const receipt = await this.transport.revokeProjectDocument({
        organizationId,
        projectId,
        documentId: noteId,
        version,
        logicalSourceId,
        actorUserId,
        reason: String(event.payload.reason ?? 'ARCHIVED'),
      });
      if (liveNote) {
        const priorSync =
          rawProv.knowledgeSync && typeof rawProv.knowledgeSync === 'object'
            ? (rawProv.knowledgeSync as Record<string, unknown>)
            : undefined;
        const revokedSync: Record<string, unknown> = {
          ...(priorSync ?? {}),
          documentId: noteId,
          version,
          ...(receipt.documentId ? { sagDocumentId: receipt.documentId } : {}),
          status: 'REVOKED',
          searchStatus: 'REVOKED',
          knowledgeStatus: 'REVOKED',
          searchReady: false,
          knowledgeReady: false,
          currentStage: 'REVOKED',
          progress: 0,
          error: null,
          syncedAt: new Date().toISOString(),
        };
        await this.persistWorkNoteKnowledgeSync(
          notes,
          noteId,
          version,
          rawProv,
          revokedSync,
          { allowOverwriteRevoked: true },
        );
      }
      await this.markPublished(event._id, leaseId, { receipt });
      return 'PUBLISHED';
    }

    await this.markFailed(event._id, leaseId, 'UNSUPPORTED_EVENT');
    return 'FAILED';
  }

  private toSafeIdString(value: unknown, fallback = ''): string {
    if (typeof value === 'string') return value;
    if (value instanceof Types.ObjectId) return value.toHexString();
    if (
      value &&
      typeof value === 'object' &&
      typeof (value as { toHexString?: () => string }).toHexString ===
        'function'
    ) {
      return (value as { toHexString: () => string }).toHexString();
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
      return String(value);
    }
    return fallback;
  }

  private async persistWorkNoteKnowledgeSync(
    notes: {
      findOne?: (...args: unknown[]) => Promise<unknown>;
      updateOne?: (...args: unknown[]) => Promise<unknown>;
    },
    noteId: string,
    version: number,
    _baseProv: Record<string, unknown>,
    syncRecord: Record<string, unknown>,
    options?: { allowOverwriteRevoked?: boolean },
  ): Promise<void> {
    if (
      !options?.allowOverwriteRevoked &&
      typeof notes.findOne === 'function'
    ) {
      const latest = (await notes.findOne({
        _id: new Types.ObjectId(noteId),
      })) as Record<string, unknown> | null;
      const latestProv =
        latest?.provenance && typeof latest.provenance === 'object'
          ? (latest.provenance as Record<string, unknown>)
          : undefined;
      if (
        !latest ||
        Boolean(latest.deletedAt) ||
        isSyncRecordRevoked(latestProv?.knowledgeSync)
      ) {
        return;
      }
    }
    if (typeof notes.updateOne === 'function') {
      await notes.updateOne(
        {
          _id: new Types.ObjectId(noteId),
          ...(options?.allowOverwriteRevoked
            ? {
                $and: [
                  {
                    $or: [
                      {
                        'provenance.knowledgeSync.version': { $exists: false },
                      },
                      { 'provenance.knowledgeSync.version': null },
                      { 'provenance.knowledgeSync.version': { $lte: version } },
                    ],
                  },
                  {
                    $or: [
                      { deletedAt: { $ne: null } },
                      { currentVersionNumber: { $exists: false } },
                      { currentVersionNumber: { $lte: version } },
                      {
                        'provenance.knowledgeSync.version': version,
                        'provenance.review.status': { $ne: 'APPROVED' },
                      },
                    ],
                  },
                ],
              }
            : {
                status: 'CONFIRMED',
                'provenance.review.status': 'APPROVED',
                'provenance.knowledgeSync.status': { $ne: 'REVOKED' },
                'provenance.knowledgeSync.searchStatus': { $ne: 'REVOKED' },
                $and: [
                  {
                    $or: [
                      { deletedAt: { $exists: false } },
                      { deletedAt: null },
                    ],
                  },
                  {
                    $or: [
                      { currentVersionNumber: { $exists: false } },
                      { currentVersionNumber: { $lte: version } },
                    ],
                  },
                  {
                    $or: [
                      {
                        'provenance.knowledgeSync.version': { $exists: false },
                      },
                      { 'provenance.knowledgeSync.version': null },
                      { 'provenance.knowledgeSync.version': { $lte: version } },
                    ],
                  },
                ],
              }),
        },
        {
          $set: {
            'provenance.knowledgeSync': syncRecord,
          },
        },
      );
    }
    try {
      const noteVersions = this.connection.collection('work_note_versions');
      if (noteVersions && typeof noteVersions.updateOne === 'function') {
        await noteVersions.updateOne(
          {
            workNoteId: new Types.ObjectId(noteId),
            versionNumber: version,
            ...(options?.allowOverwriteRevoked
              ? {}
              : {
                  'provenance.knowledgeSync.status': { $ne: 'REVOKED' },
                  'provenance.knowledgeSync.searchStatus': { $ne: 'REVOKED' },
                }),
          },
          { $set: { 'provenance.knowledgeSync': syncRecord } },
        );
      }
    } catch {
      // Optional version collection in isolated tests
    }
  }

  private async hasSupersedingRevokeOutboxEvent(
    aggregateType: KnowledgeAggregateType,
    aggregateId: string,
    version: number,
    currentEvent: KnowledgeOutboxEventDoc,
  ): Promise<boolean> {
    try {
      const outbox =
        this.connection.collection<KnowledgeOutboxEventDoc>('outbox_events');
      if (typeof outbox?.find !== 'function') return false;
      const cursor = outbox.find({
        aggregateType,
        aggregateId,
        eventName: 'KNOWLEDGE_SOURCE_REVOKED',
        status: { $in: ['PENDING', 'PUBLISHED'] },
      });
      const rows =
        cursor && typeof cursor.toArray === 'function'
          ? await cursor.toArray()
          : [];
      const currentTime =
        currentEvent.occurredAt instanceof Date
          ? currentEvent.occurredAt.getTime()
          : 0;
      const currentIdHex = String(currentEvent._id);
      return rows.some((row) => {
        const revokeVer = Number(row.payload?.version ?? 0);
        if (revokeVer > 0 && revokeVer < version) return false;
        const revokeTime =
          row.occurredAt instanceof Date ? row.occurredAt.getTime() : 0;
        if (revokeTime > currentTime) return true;
        if (revokeTime === currentTime && String(row._id) > currentIdHex) {
          return true;
        }
        return false;
      });
    } catch {
      return false;
    }
  }

  private async persistKnowledgeSyncReceiptIfSupported(
    documents: {
      findOne?: (...args: unknown[]) => Promise<unknown>;
      updateOne?: (...args: unknown[]) => Promise<unknown>;
    },
    versions: {
      findOne?: (...args: unknown[]) => Promise<unknown>;
      updateOne?: (...args: unknown[]) => Promise<unknown>;
    },
    documentObjectId: Types.ObjectId,
    versionObjectId: Types.ObjectId,
    documentId: string,
    version: number,
    receipt: SagProjectDocumentUploadReceipt,
    fallbackFileHash?: string,
    existingSync?: Record<string, unknown>,
    liveCurrentVersionNumber?: number,
  ): Promise<Record<string, unknown> | undefined> {
    if (
      typeof documents.updateOne !== 'function' ||
      typeof versions.updateOne !== 'function'
    ) {
      return undefined;
    }
    // G04 Stale-Worker Guard: Re-read authoritative live state before persisting so an
    // in-flight indexing job NEVER overwrites a concurrent REVOKE or ARCHIVE back to INDEXED.
    if (typeof documents.findOne === 'function') {
      const latestDoc = (await documents.findOne({
        _id: documentObjectId,
      })) as LiveProjectDocument | null;
      if (
        !latestDoc ||
        latestDoc.status === 'ARCHIVED' ||
        (latestDoc.knowledgeSync &&
          Number(latestDoc.knowledgeSync.version ?? version) === version &&
          isSyncRecordRevoked(latestDoc.knowledgeSync))
      ) {
        return undefined;
      }
    }
    if (typeof versions.findOne === 'function') {
      const latestVer = (await versions.findOne({
        documentId: documentObjectId,
        versionNumber: version,
      })) as LiveProjectDocumentVersion | null;
      if (latestVer && isSyncRecordRevoked(latestVer.knowledgeSync)) {
        return undefined;
      }
    }
    const syncRecord = this.buildSyncRecordFromReceipt(
      documentId,
      version,
      receipt,
      fallbackFileHash,
      existingSync,
    );
    await versions.updateOne(
      {
        _id: versionObjectId,
        'knowledgeSync.status': { $ne: 'REVOKED' },
        'knowledgeSync.searchStatus': { $ne: 'REVOKED' },
      },
      { $set: { knowledgeSync: syncRecord } },
    );
    if (
      liveCurrentVersionNumber === undefined ||
      Number(liveCurrentVersionNumber) === version
    ) {
      await documents.updateOne(
        {
          _id: documentObjectId,
          status: { $ne: 'ARCHIVED' },
          'knowledgeSync.status': { $ne: 'REVOKED' },
          'knowledgeSync.searchStatus': { $ne: 'REVOKED' },
          $or: [
            { latestApprovedVersionNumber: { $exists: false } },
            { latestApprovedVersionNumber: null },
            { latestApprovedVersionNumber: { $lte: version } },
          ],
        },
        { $set: { knowledgeSync: syncRecord } },
      );
    }
    return syncRecord;
  }

  private async verifySearchReadyIfSupported(params: {
    organizationId: string;
    projectId: string;
    actorUserId: string;
    receipt: SagProjectDocumentUploadReceipt;
  }): Promise<SagProjectDocumentUploadReceipt> {
    const { organizationId, projectId, actorUserId, receipt } = params;
    const asyncHandoff =
      String(this.config.get<string>('KNOWLEDGE_OUTBOX_ASYNC_HANDOFF') ?? '')
        .trim()
        .toLowerCase() === 'true';
    if (
      asyncHandoff ||
      receipt.searchReady === true ||
      receipt.searchStatus === 'SEARCH_READY' ||
      typeof this.transport.getProjectDocumentVersionStatus !== 'function'
    ) {
      return {
        ...receipt,
        searchReady:
          receipt.searchReady ?? receipt.searchStatus === 'SEARCH_READY',
      };
    }

    const pollIntervalMs = Number(
      this.config.get<number>('KNOWLEDGE_OUTBOX_SEARCH_READY_POLL_MS') ??
        DEFAULT_SEARCH_READY_POLL_MS,
    );
    const timeoutMs = Number(
      this.config.get<number>('KNOWLEDGE_OUTBOX_SEARCH_READY_TIMEOUT_MS') ??
        DEFAULT_SEARCH_READY_TIMEOUT_MS,
    );
    const deadline = Date.now() + Math.max(pollIntervalMs, timeoutMs);
    let lastStatus = receipt.searchStatus ?? 'PENDING';

    while (Date.now() <= deadline) {
      const statusReceipt =
        await this.transport.getProjectDocumentVersionStatus({
          organizationId,
          projectId,
          sagDocumentId: receipt.documentId,
          versionNo: receipt.versionNo,
          actorUserId,
        });
      lastStatus = statusReceipt.searchStatus;

      if (
        typeof statusReceipt.tokenUsage === 'number' &&
        statusReceipt.tokenUsage > 0
      ) {
        void recordKnowledgeSyncTokenUsageLog(this.connection.db, {
          organizationId,
          projectId,
          userId: actorUserId,
          sagDocumentId: receipt.documentId,
          sagVersionNo: receipt.versionNo,
          tokenUsage: statusReceipt.tokenUsage,
        });
      }

      if (
        statusReceipt.searchReady ||
        statusReceipt.searchStatus === 'SEARCH_READY'
      ) {
        return {
          ...receipt,
          status: statusReceipt.status,
          searchStatus: statusReceipt.searchStatus,
          knowledgeStatus: statusReceipt.knowledgeStatus,
          searchReady: true,
        };
      }

      if (
        statusReceipt.status === 'FAILED' ||
        statusReceipt.status === 'REVOKED' ||
        statusReceipt.searchStatus === 'INDEX_FAILED' ||
        statusReceipt.searchStatus === 'FAILED' ||
        statusReceipt.searchStatus === 'REVOKED'
      ) {
        const errCode =
          typeof statusReceipt.error?.code === 'string'
            ? statusReceipt.error.code
            : statusReceipt.searchStatus;
        throw new Error(`SAG_INDEX_FAILED:${errCode}`);
      }

      if (Date.now() + pollIntervalMs > deadline) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    throw new Error(`SAG_SEARCH_READY_TIMEOUT:${lastStatus}`);
  }

  private resolveLatestApprovedVersion(
    liveDoc: LiveProjectDocument | null,
  ): number | null {
    if (!liveDoc || liveDoc.status === 'ARCHIVED') return null;
    if (
      typeof liveDoc.latestApprovedVersionNumber === 'number' &&
      liveDoc.latestApprovedVersionNumber >= 1
    ) {
      return liveDoc.latestApprovedVersionNumber;
    }
    if (
      liveDoc.status === 'APPROVED' &&
      typeof liveDoc.currentVersionNumber === 'number' &&
      liveDoc.currentVersionNumber >= 1
    ) {
      return liveDoc.currentVersionNumber;
    }
    return null;
  }

  private async loadVersionContent(
    documentId: string,
    liveDoc: LiveProjectDocument,
    versionDoc: LiveProjectDocumentVersion,
  ): Promise<{ bytes: Buffer; fileName: string; contentType: string }> {
    if (
      versionDoc.file?.key &&
      versionDoc.file.name &&
      versionDoc.file.contentType
    ) {
      const bytes = await this.documentStorage.get(versionDoc.file.key);
      return {
        bytes,
        fileName: versionDoc.file.name,
        contentType: versionDoc.file.contentType,
      };
    }

    const markdown = (versionDoc.content ?? '').trim();
    if (!markdown) {
      throw new Error('DOCUMENT_VERSION_CONTENT_EMPTY');
    }
    const baseTitle = (versionDoc.title || liveDoc.title || documentId)
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120);
    return {
      bytes: Buffer.from(markdown, 'utf-8'),
      fileName: `${baseTitle || documentId}.md`,
      contentType: 'text/markdown',
    };
  }

  private async markPublished(
    eventId: Types.ObjectId,
    leaseId: string,
    metadata: {
      skippedReason?: string;
      delegatedToApprovedVersion?: number;
      receipt?: unknown;
    },
  ): Promise<void> {
    const now = new Date();
    await this.connection.collection('outbox_events').updateOne(
      {
        _id: eventId,
        status: 'PENDING',
        'payload.delivery.leaseId': leaseId,
      },
      {
        $set: {
          status: 'PUBLISHED',
          publishedAt: now,
          updatedAt: now,
          lastError: null,
          ...(metadata.skippedReason
            ? { 'payload.delivery.skippedReason': metadata.skippedReason }
            : {}),
          ...(metadata.delegatedToApprovedVersion !== undefined
            ? {
                'payload.delivery.delegatedToApprovedVersion':
                  metadata.delegatedToApprovedVersion,
              }
            : {}),
          ...(metadata.receipt !== undefined
            ? { 'payload.delivery.receipt': metadata.receipt }
            : {}),
        },
        $unset: {
          'payload.delivery.leaseId': '',
          'payload.delivery.leaseUntil': '',
          'payload.delivery.nextAttemptAt': '',
        },
      },
    );
  }

  private async scheduleRetryOrFail(
    eventId: Types.ObjectId,
    leaseId: string,
    attemptCount: number,
    errorMessage: string,
  ): Promise<'RETRY' | 'FAILED'> {
    const terminal = attemptCount >= MAX_ATTEMPTS;
    const now = new Date();
    const delay = Math.min(
      INITIAL_RETRY_MS * 2 ** Math.max(0, attemptCount - 1),
      MAX_RETRY_MS,
    );
    await this.connection.collection('outbox_events').updateOne(
      {
        _id: eventId,
        status: 'PENDING',
        'payload.delivery.leaseId': leaseId,
      },
      {
        $set: {
          ...(terminal
            ? {
                status: 'FAILED',
                lastError: errorMessage,
                updatedAt: now,
                'payload.delivery.transientFailure':
                  isTransientKnowledgeOutboxError(errorMessage),
              }
            : {
                lastError: errorMessage,
                updatedAt: now,
                'payload.delivery.nextAttemptAt': new Date(
                  now.getTime() + delay,
                ),
              }),
        },
        $inc: {
          'payload.delivery.totalAttempts': 1,
        },
        $unset: {
          'payload.delivery.leaseId': '',
          'payload.delivery.leaseUntil': '',
        },
      },
    );
    this.logger.warn(
      terminal
        ? `knowledge_outbox_delivery_exhausted (${String(eventId)}): ${errorMessage}`
        : `knowledge_outbox_delivery_retry_scheduled (${String(eventId)}): ${errorMessage}`,
    );
    return terminal ? 'FAILED' : 'RETRY';
  }

  private async markFailed(
    eventId: Types.ObjectId,
    leaseId: string,
    errorCode: string,
  ): Promise<void> {
    await this.connection.collection('outbox_events').updateOne(
      {
        _id: eventId,
        status: 'PENDING',
        'payload.delivery.leaseId': leaseId,
      },
      {
        $set: {
          status: 'FAILED',
          lastError: errorCode,
          updatedAt: new Date(),
          'payload.delivery.transientFailure':
            isTransientKnowledgeOutboxError(errorCode),
        },
        $unset: {
          'payload.delivery.leaseId': '',
          'payload.delivery.leaseUntil': '',
          'payload.delivery.nextAttemptAt': '',
        },
      },
    );
  }

  private async withDocumentLock<T>(
    documentId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.documentLocks.get(documentId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.documentLocks.set(documentId, chained);

    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (this.documentLocks.get(documentId) === chained) {
        this.documentLocks.delete(documentId);
      }
    }
  }

  private lastTransientRecoveryAt = 0;

  private async recoverTransientFailedEvents(): Promise<void> {
    const nowMs = Date.now();
    if (nowMs - this.lastTransientRecoveryAt < 60_000) return;
    this.lastTransientRecoveryAt = nowMs;
    const now = new Date(nowMs);
    const cooldownCutoff = new Date(nowMs - 30_000);
    const nextAttemptAt = new Date(nowMs + 30_000);
    await this.connection.collection('outbox_events').updateMany(
      {
        aggregateType: { $in: [...KNOWLEDGE_AGGREGATE_TYPES] },
        eventName: { $in: [...KNOWLEDGE_EVENT_NAMES] },
        status: 'FAILED',
        updatedAt: { $lte: cooldownCutoff },
        $and: [
          {
            $or: [
              { 'payload.delivery.transientFailure': true },
              {
                'payload.delivery.transientFailure': { $exists: false },
                lastError: {
                  $regex:
                    /^(?!SAG_[A-Z0-9_]+_FAILED_4(?!29)\d\d)(?:SAG_[A-Z0-9_]+_FAILED_(?:5\d\d|429)\b|SAG_SEARCH_READY_TIMEOUT\b|.*\b(?:fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET|AbortError)\b)/i,
                },
              },
            ],
          },
          {
            $or: [
              { 'payload.delivery.recoveryCycles': { $exists: false } },
              { 'payload.delivery.recoveryCycles': { $lt: 20 } },
            ],
          },
        ],
      },
      {
        $set: {
          status: 'PENDING',
          'payload.delivery.attemptCount': 0,
          'payload.delivery.nextAttemptAt': nextAttemptAt,
          updatedAt: now,
        },
        $inc: {
          'payload.delivery.recoveryCycles': 1,
        },
        $unset: {
          'payload.delivery.leaseId': '',
          'payload.delivery.leaseUntil': '',
        },
      },
    );
  }

  private async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.recoverTransientFailedEvents();
      await this.runOnce();
    } catch {
      this.logger.warn('knowledge_outbox_poll_failed');
    } finally {
      this.running = false;
    }
  }
}

export async function recordKnowledgeSyncTokenUsageLog(
  db: Connection['db'] | undefined,
  params: {
    organizationId: string;
    projectId: string;
    userId: string;
    sagDocumentId: string;
    sagVersionNo: number;
    tokenUsage: number;
  },
): Promise<void> {
  if (!db || typeof db.collection !== 'function') return;
  const safeTokens = Math.max(0, Math.round(Number(params.tokenUsage) || 0));
  if (safeTokens <= 0) return;
  if (
    !isValidObjectIdHex(params.organizationId) ||
    !isValidObjectIdHex(params.projectId) ||
    !isValidObjectIdHex(params.userId)
  ) {
    return;
  }
  const sagDocId = String(params.sagDocumentId ?? '').trim();
  const sagVer = Math.max(1, Math.trunc(Number(params.sagVersionNo) || 1));
  if (!sagDocId) return;

  const dedupeKey = `knowledge_sync:${sagDocId}:v${sagVer}`.slice(0, 180);
  const orgObjId = new Types.ObjectId(params.organizationId.toLowerCase());
  const projObjId = new Types.ObjectId(params.projectId.toLowerCase());
  const userObjId = new Types.ObjectId(params.userId.toLowerCase());

  try {
    const col = db.collection('ai_token_usage_logs');
    if (typeof col?.updateOne === 'function') {
      await col.updateOne(
        {
          organizationId: orgObjId,
          projectId: projObjId,
          dedupeKey,
        },
        {
          $max: { inputTokens: safeTokens },
          $setOnInsert: {
            organizationId: orgObjId,
            projectId: projObjId,
            userId: userObjId,
            taskKind: 'knowledge_sync',
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            calls: 1,
            dedupeKey,
            occurredAt: new Date(),
          },
        },
        { upsert: true },
      );
    }
  } catch {
    // Telemetry logging must never interrupt outbox or status flows.
  }
}

export function isTransientKnowledgeOutboxError(errorMessage: string): boolean {
  const trimmed = String(errorMessage ?? '').trim();
  if (!trimmed) return false;
  const sagStatusMatch = /^SAG_[A-Z0-9_]+_FAILED_(\d{3})\b/i.exec(trimmed);
  if (sagStatusMatch) {
    const statusCode = Number(sagStatusMatch[1]);
    return statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
  }
  if (/^SAG_SEARCH_READY_TIMEOUT\b/i.test(trimmed)) {
    return true;
  }
  return /\b(fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET|AbortError)\b/i.test(
    trimmed,
  );
}

function isValidObjectIdHex(value: string): boolean {
  return /^[a-f\d]{24}$/i.test(value);
}

function isSettledKnowledgeStatus(value: unknown): boolean {
  const normalized =
    typeof value === 'string' ? value.trim().toUpperCase() : '';
  return (
    normalized === 'DATA_READY' ||
    normalized === 'KNOWLEDGE_READY' ||
    normalized === 'READY'
  );
}

function asText(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return fallback;
}

function extractErrorDetail(body: Record<string, unknown> | null): string {
  if (!body) return 'unknown';
  if (typeof body.detail === 'string') return body.detail;
  if (body.error && typeof body.error === 'object') {
    const err = body.error as Record<string, unknown>;
    if (typeof err.code === 'string' && typeof err.message === 'string') {
      return `${err.code}:${err.message}`;
    }
    if (typeof err.message === 'string') return err.message;
    if (typeof err.code === 'string') return err.code;
  }
  return 'unknown';
}
