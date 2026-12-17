import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Types, type Connection } from 'mongoose';
import { AUDIT_CONNECTION_NAME } from '../../common/mongodb/database-names';
import { LIFECYCLE_PERSISTENCE } from '../lifecycle/infrastructure/persistence';
import type { EvaluatedGapCandidate } from './knowledge-gap.rules';
import type {
  Datn413GapReason,
  Datn413GapReference,
  Datn413GapSourceKind,
  Datn413GapStatus,
  KnowledgeGapEvaluationStatus,
  KnowledgeGapFilterParams,
  KnowledgeGapFindingLifecycleState,
  KnowledgeGapRuleFamily,
  KnowledgeGapRunRecord,
  KnowledgeGapSeverity,
  StoredDatn413GapRecord,
  StoredKnowledgeGapFinding,
} from './knowledge-gap.types';

export const KNOWLEDGE_GAP_REPOSITORY = Symbol('KNOWLEDGE_GAP_REPOSITORY');

export const KNOWLEDGE_GAP_FINDINGS_COLLECTION = 'knowledge_gap_findings';
export const KNOWLEDGE_GAP_RUNS_COLLECTION = 'knowledge_gap_runs';
export const KNOWLEDGE_GAPS_COLLECTION = 'knowledge_gaps';

const LEASE_DURATION_MS = 60_000;
const RETENTION_DAYS_POST_RESOLUTION = 90;

export interface FindingUpsertBatchStats {
  readonly created: number;
  readonly updated: number;
  readonly reopened: number;
  readonly cleared: number;
  readonly unchanged: number;
}

export interface CreateDatn413GapInput {
  readonly organizationId: string;
  readonly projectId: string;
  readonly teamId?: string | null;
  readonly title: string;
  readonly description: string;
  readonly severity: KnowledgeGapSeverity;
  readonly reason: Datn413GapReason;
  readonly sourceKind: Datn413GapSourceKind;
  readonly sourceFindingId?: string | null;
  readonly reportedByUserId: string;
  readonly assignedToUserId?: string | null;
  readonly references: readonly Datn413GapReference[];
  readonly idempotencyKey?: string | null;
}

export interface UpdateDatn413GapInput {
  readonly organizationId: string;
  readonly projectId: string;
  readonly recordId: string;
  readonly expectedVersion: number;
  readonly title?: string;
  readonly description?: string;
  readonly status?: 'OPEN' | 'IN_PROGRESS';
  readonly assignedToUserId?: string | null;
}

export interface ResolveDatn413GapInput {
  readonly organizationId: string;
  readonly projectId: string;
  readonly recordId: string;
  readonly expectedVersion: number;
  readonly resolvedByUserId: string;
  readonly resolutionNote: string;
  readonly resolutionReferences: readonly Datn413GapReference[];
  readonly resolvedAt: string;
}

export interface KnowledgeGapAuditInput {
  readonly organizationId: string;
  readonly projectId: string;
  readonly actorUserId: string;
  readonly action: string;
  readonly targetResource: string;
  readonly targetResourceId: string;
  readonly outcome: 'ALLOW' | 'DENY' | 'CONFLICT' | 'ERROR';
  readonly correlationId: string | null;
  readonly metadata?: Record<string, unknown>;
}

export interface KnowledgeGapRepositoryPort {
  acquireDetectionLease(input: {
    organizationId: string;
    projectId: string;
    handoverId: string | null;
    triggeredByUserId: string;
    startedAt: string;
  }): Promise<KnowledgeGapRunRecord>;

  completeDetectionRun(input: {
    runId: string;
    state: 'COMPLETED' | 'FAILED';
    evaluationStatus: KnowledgeGapEvaluationStatus;
    sourceAvailability: Record<
      KnowledgeGapRuleFamily,
      'AVAILABLE' | 'UNAVAILABLE'
    >;
    completedAt: string;
  }): Promise<void>;

  getLatestRun(
    organizationId: string,
    projectId: string,
    handoverId?: string | null,
  ): Promise<KnowledgeGapRunRecord | null>;

  syncEvaluatedFindings(input: {
    organizationId: string;
    projectId: string;
    scopedHandoverId: string | null;
    runId: string;
    evaluatedAt: string;
    candidates: readonly EvaluatedGapCandidate[];
    evaluatedRuleFamilies: readonly KnowledgeGapRuleFamily[];
  }): Promise<FindingUpsertBatchStats>;

  listFindings(
    organizationId: string,
    projectId: string,
    filters?: KnowledgeGapFilterParams,
  ): Promise<StoredKnowledgeGapFinding[]>;

  findFindingById(
    organizationId: string,
    projectId: string,
    findingId: string,
  ): Promise<StoredKnowledgeGapFinding | null>;

  updateFindingAfterRecheck(input: {
    organizationId: string;
    projectId: string;
    findingId: string;
    expectedVersion: number;
    candidate: EvaluatedGapCandidate | null;
    checkedAt: string;
  }): Promise<StoredKnowledgeGapFinding>;

  bumpFindingVersionCas(input: {
    organizationId: string;
    projectId: string;
    findingId: string;
    expectedVersion: number;
  }): Promise<StoredKnowledgeGapFinding>;

  createGapRecord(
    input: CreateDatn413GapInput,
  ): Promise<{ record: StoredDatn413GapRecord; replayed: boolean }>;

  listGapRecords(
    organizationId: string,
    projectId: string,
    filters?: { status?: Datn413GapStatus; sourceFindingId?: string },
  ): Promise<StoredDatn413GapRecord[]>;

  findGapRecordById(
    organizationId: string,
    projectId: string,
    recordId: string,
  ): Promise<StoredDatn413GapRecord | null>;

  updateGapRecord(
    input: UpdateDatn413GapInput,
  ): Promise<StoredDatn413GapRecord>;

  resolveGapRecord(
    input: ResolveDatn413GapInput,
  ): Promise<StoredDatn413GapRecord>;

  appendAudit(event: KnowledgeGapAuditInput): Promise<void>;
}

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

function toObjectId(value: string): Types.ObjectId {
  return new Types.ObjectId(value.toLowerCase());
}

function idToString(value: unknown): string {
  if (value instanceof Types.ObjectId) return value.toHexString().toLowerCase();
  if (typeof value === 'string') return value.trim().toLowerCase();
  return '';
}

function dateToIso(value: unknown): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date(0).toISOString();
}

function dateToIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return null;
}

/**
 * Strips any accidental displayLabel before persistence to guarantee Security C06
 * (no confidential source titles or excerpts stored in broadly visible records).
 */
function sanitizeEvidenceRefsForStorage(
  refs: readonly EvaluatedGapCandidate['evidenceRefs'][number][],
) {
  return refs.map((ref) => ({
    kind: ref.kind,
    id: ref.id.toLowerCase(),
    ...(ref.version !== undefined ? { version: ref.version } : {}),
    ...(ref.currentVersion !== undefined
      ? { currentVersion: ref.currentVersion }
      : {}),
    ...(ref.status !== undefined ? { status: ref.status } : {}),
    ...(ref.available !== undefined ? { available: ref.available } : {}),
  }));
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function normalizeFactsForDiff(
  facts: readonly StoredKnowledgeGapFinding['triggeringFacts'][number][],
): string {
  return JSON.stringify(
    facts.map((f) => ({
      code: f.code,
      field: f.field,
      value: f.value,
      expected: f.expected ?? null,
    })),
  );
}

function mapStoredFinding(
  doc: Record<string, unknown>,
): StoredKnowledgeGapFinding {
  return {
    id: idToString(doc._id),
    findingKey: asString(doc.findingKey),
    organizationId: idToString(doc.organizationId),
    projectId: idToString(doc.projectId),
    handoverId: doc.handoverId ? idToString(doc.handoverId) : null,
    ruleId: doc.ruleId as StoredKnowledgeGapFinding['ruleId'],
    ruleVersion: asString(doc.ruleVersion, '1.0.0'),
    ruleFamily: (doc.ruleFamily as KnowledgeGapRuleFamily) ?? 'HANDOVER',
    category: asString(doc.category),
    entityType: doc.entityType as StoredKnowledgeGapFinding['entityType'],
    entityId: idToString(doc.entityId) || asString(doc.entityId),
    discriminator: asString(doc.discriminator),
    statusClass: doc.statusClass as StoredKnowledgeGapFinding['statusClass'],
    severity: doc.severity as KnowledgeGapSeverity,
    severityReasonCode: asString(doc.severityReasonCode),
    lifecycleState:
      (doc.lifecycleState as KnowledgeGapFindingLifecycleState) ?? 'ACTIVE',
    triggeringFacts: Array.isArray(doc.triggeringFacts)
      ? (doc.triggeringFacts as StoredKnowledgeGapFinding['triggeringFacts'])
      : [],
    evidenceRefs: Array.isArray(doc.evidenceRefs)
      ? (doc.evidenceRefs as StoredKnowledgeGapFinding['evidenceRefs'])
      : [],
    explanationCode: asString(doc.explanationCode),
    explanationParams:
      doc.explanationParams && typeof doc.explanationParams === 'object'
        ? (doc.explanationParams as Record<
            string,
            string | number | boolean | null
          >)
        : {},
    explanation: asString(doc.explanation),
    recommendedRemediationCode: asString(doc.recommendedRemediationCode),
    recommendedRemediation: asString(doc.recommendedRemediation),
    firstDetectedAt: dateToIso(doc.firstDetectedAt),
    lastDetectedAt: dateToIso(doc.lastDetectedAt),
    clearedAt: dateToIsoOrNull(doc.clearedAt),
    reopenedAt: dateToIsoOrNull(doc.reopenedAt),
    occurrenceCount:
      typeof doc.occurrenceCount === 'number' &&
      Number.isFinite(doc.occurrenceCount)
        ? Math.max(1, Math.trunc(doc.occurrenceCount))
        : 1,
    lastEvaluationRunId: doc.lastEvaluationRunId
      ? idToString(doc.lastEvaluationRunId)
      : null,
    version:
      typeof doc.version === 'number' && Number.isFinite(doc.version)
        ? Math.max(1, Math.trunc(doc.version))
        : 1,
    createdAt: dateToIso(doc.createdAt),
    updatedAt: dateToIso(doc.updatedAt),
  };
}

function mapStoredGapRecord(
  doc: Record<string, unknown>,
): StoredDatn413GapRecord {
  const rawStatus = asString(doc.status, 'OPEN').toUpperCase();
  const status: Datn413GapStatus =
    rawStatus === 'IN_PROGRESS' || rawStatus === 'RESOLVED'
      ? rawStatus
      : 'OPEN';
  const rawReason = asString(
    doc.reason,
    'REQUIRED_KNOWLEDGE_MISSING',
  ).toUpperCase();
  const reason: Datn413GapReason =
    rawReason === 'INSUFFICIENT_EVIDENCE' ||
    rawReason === 'REQUIRED_KNOWLEDGE_OVERDUE'
      ? rawReason
      : 'REQUIRED_KNOWLEDGE_MISSING';
  const rawSourceKind = asString(doc.sourceKind, 'GAP_FINDING').toUpperCase();
  const sourceKind: Datn413GapSourceKind =
    rawSourceKind === 'ASSISTANT_INSUFFICIENT_EVIDENCE' ||
    rawSourceKind === 'REQUIRED_KNOWLEDGE_FOLLOW_UP'
      ? rawSourceKind
      : 'GAP_FINDING';
  const rawSeverity = asString(doc.severity, 'MEDIUM').toUpperCase();
  const severity: KnowledgeGapSeverity =
    rawSeverity === 'CRITICAL' ||
    rawSeverity === 'HIGH' ||
    rawSeverity === 'LOW'
      ? rawSeverity
      : 'MEDIUM';

  return {
    id: idToString(doc._id),
    organizationId: idToString(doc.organizationId),
    projectId: idToString(doc.projectId),
    teamId: doc.teamId ? idToString(doc.teamId) : null,
    title: asString(doc.title),
    description: asString(doc.description),
    severity,
    status,
    reason,
    sourceKind,
    sourceFindingId: doc.sourceFindingId
      ? idToString(doc.sourceFindingId)
      : null,
    reportedByUserId: asString(doc.reportedByUserId),
    assignedToUserId:
      typeof doc.assignedToUserId === 'string' && doc.assignedToUserId.trim()
        ? doc.assignedToUserId.trim()
        : null,
    references: Array.isArray(doc.references)
      ? (doc.references as Datn413GapReference[])
      : [],
    resolutionOutcome: doc.resolutionOutcome === 'RESOLVED' ? 'RESOLVED' : null,
    resolutionNote:
      typeof doc.resolutionNote === 'string' ? doc.resolutionNote : null,
    resolvedByUserId:
      typeof doc.resolvedByUserId === 'string' ? doc.resolvedByUserId : null,
    resolvedAt: dateToIsoOrNull(doc.resolvedAt),
    resolutionReferences: Array.isArray(doc.resolutionReferences)
      ? (doc.resolutionReferences as Datn413GapReference[])
      : [],
    retentionExpiresAt: dateToIsoOrNull(doc.retentionExpiresAt),
    idempotencyKey:
      typeof doc.idempotencyKey === 'string' ? doc.idempotencyKey : null,
    version:
      typeof doc.version === 'number' && Number.isFinite(doc.version)
        ? Math.max(1, Math.trunc(doc.version))
        : 1,
    createdAt: dateToIso(doc.createdAt),
    updatedAt: dateToIso(doc.updatedAt),
  };
}

function mapStoredRun(doc: Record<string, unknown>): KnowledgeGapRunRecord {
  const rawAvail = (doc.sourceAvailability ?? {}) as Record<string, unknown>;
  return {
    id: idToString(doc._id),
    organizationId: idToString(doc.organizationId),
    projectId: idToString(doc.projectId),
    handoverId: doc.handoverId ? idToString(doc.handoverId) : null,
    leaseKey: asString(doc.leaseKey, 'project'),
    triggeredByUserId: asString(doc.triggeredByUserId),
    state: (doc.state as KnowledgeGapRunRecord['state']) ?? 'COMPLETED',
    evaluationStatus:
      (doc.evaluationStatus as KnowledgeGapEvaluationStatus) ?? 'VERIFIED',
    sourceAvailability: {
      HANDOVER:
        rawAvail.HANDOVER === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'AVAILABLE',
      CAPTURE: rawAvail.CAPTURE === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'AVAILABLE',
      CONFLICTS:
        rawAvail.CONFLICTS === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'AVAILABLE',
    },
    startedAt: dateToIso(doc.startedAt),
    completedAt: dateToIsoOrNull(doc.completedAt),
    leaseExpiresAt: dateToIso(doc.leaseExpiresAt),
  };
}

@Injectable()
export class MongoKnowledgeGapRepository implements KnowledgeGapRepositoryPort {
  constructor(
    @Optional()
    @InjectConnection(LIFECYCLE_PERSISTENCE.databaseName)
    private readonly lifecycleConnection?: Connection,
    @Optional()
    @InjectConnection(AUDIT_CONNECTION_NAME)
    private readonly auditConnection?: Connection,
  ) {}

  private db() {
    if (!this.lifecycleConnection?.db) {
      throw new ServiceUnavailableException({
        code: 'KNOWLEDGE_GAP_STORAGE_UNAVAILABLE',
        message: 'Knowledge Gap persistence is temporarily unavailable.',
      });
    }
    return this.lifecycleConnection.db;
  }

  async acquireDetectionLease(input: {
    organizationId: string;
    projectId: string;
    handoverId: string | null;
    triggeredByUserId: string;
    startedAt: string;
  }): Promise<KnowledgeGapRunRecord> {
    const db = this.db();
    const runs = db.collection(KNOWLEDGE_GAP_RUNS_COLLECTION);
    const orgObj = toObjectId(input.organizationId);
    const projectObj = toObjectId(input.projectId);
    const leaseKey = input.handoverId
      ? `handover:${input.handoverId.toLowerCase()}`
      : 'project';
    const now = new Date(input.startedAt);
    const leaseExpiresAt = new Date(now.getTime() + LEASE_DURATION_MS);

    // Expire any abandoned lease before acquiring a fresh one.
    await runs.updateMany(
      {
        organizationId: orgObj,
        projectId: projectObj,
        leaseKey,
        state: 'RUNNING',
        leaseExpiresAt: { $lte: now },
      },
      {
        $set: {
          state: 'FAILED',
          completedAt: now,
          updatedAt: now,
        },
      },
    );

    const active = await runs.findOne({
      organizationId: orgObj,
      projectId: projectObj,
      leaseKey,
      state: 'RUNNING',
      leaseExpiresAt: { $gt: now },
    });
    if (active) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'A Knowledge Gap detection run is already in progress for this scope. Please retry shortly.',
      });
    }

    const doc: Record<string, unknown> = {
      _id: new Types.ObjectId(),
      organizationId: orgObj,
      projectId: projectObj,
      handoverId: input.handoverId ? toObjectId(input.handoverId) : null,
      leaseKey,
      triggeredByUserId: input.triggeredByUserId,
      state: 'RUNNING',
      evaluationStatus: 'UNAVAILABLE',
      sourceAvailability: {
        HANDOVER: 'UNAVAILABLE',
        CAPTURE: 'UNAVAILABLE',
        CONFLICTS: 'UNAVAILABLE',
      },
      startedAt: now,
      completedAt: null,
      leaseExpiresAt,
      createdAt: now,
      updatedAt: now,
    };

    try {
      await runs.insertOne(doc);
    } catch (err: unknown) {
      const code = (err as { code?: number } | null)?.code;
      if (code === 11000) {
        throw new ConflictException({
          code: 'STALE_CONTEXT',
          message:
            'A concurrent Knowledge Gap detection run is already active for this scope.',
        });
      }
      throw err;
    }

    return mapStoredRun(doc);
  }

  async completeDetectionRun(input: {
    runId: string;
    state: 'COMPLETED' | 'FAILED';
    evaluationStatus: KnowledgeGapEvaluationStatus;
    sourceAvailability: Record<
      KnowledgeGapRuleFamily,
      'AVAILABLE' | 'UNAVAILABLE'
    >;
    completedAt: string;
  }): Promise<void> {
    if (!OBJECT_ID_RE.test(input.runId)) return;
    const db = this.db();
    const now = new Date(input.completedAt);
    await db.collection(KNOWLEDGE_GAP_RUNS_COLLECTION).updateOne(
      { _id: toObjectId(input.runId) },
      {
        $set: {
          state: input.state,
          evaluationStatus: input.evaluationStatus,
          sourceAvailability: input.sourceAvailability,
          completedAt: now,
          updatedAt: now,
        },
      },
    );
  }

  async getLatestRun(
    organizationId: string,
    projectId: string,
    handoverId?: string | null,
  ): Promise<KnowledgeGapRunRecord | null> {
    const db = this.db();
    const filter: Record<string, unknown> = {
      organizationId: toObjectId(organizationId),
      projectId: toObjectId(projectId),
      state: 'COMPLETED',
    };
    if (handoverId) {
      filter.$or = [
        { handoverId: toObjectId(handoverId) },
        { handoverId: null },
      ];
    }
    const latest = await db
      .collection(KNOWLEDGE_GAP_RUNS_COLLECTION)
      .find(filter)
      .sort({ completedAt: -1, startedAt: -1 })
      .limit(1)
      .toArray();
    if (!latest[0]) return null;
    return mapStoredRun(latest[0]);
  }

  async syncEvaluatedFindings(input: {
    organizationId: string;
    projectId: string;
    scopedHandoverId: string | null;
    runId: string;
    evaluatedAt: string;
    candidates: readonly EvaluatedGapCandidate[];
    evaluatedRuleFamilies: readonly KnowledgeGapRuleFamily[];
  }): Promise<FindingUpsertBatchStats> {
    const db = this.db();
    const collection = db.collection(KNOWLEDGE_GAP_FINDINGS_COLLECTION);
    const orgObj = toObjectId(input.organizationId);
    const projectObj = toObjectId(input.projectId);
    const now = new Date(input.evaluatedAt);

    const existingFilter: Record<string, unknown> = {
      organizationId: orgObj,
      projectId: projectObj,
    };
    if (input.scopedHandoverId) {
      existingFilter.handoverId = toObjectId(input.scopedHandoverId);
    }
    const existingRows = (await collection
      .find(existingFilter)
      .toArray()) as unknown as Array<Record<string, unknown>>;
    const existingByKey = new Map<string, StoredKnowledgeGapFinding>();
    for (const row of existingRows) {
      const mapped = mapStoredFinding(row);
      existingByKey.set(mapped.findingKey, mapped);
    }

    let created = 0;
    let updated = 0;
    let reopened = 0;
    let cleared = 0;
    let unchanged = 0;

    const activeKeys = new Set<string>();

    for (const candidate of input.candidates) {
      activeKeys.add(candidate.findingKey);
      const safeRefs = sanitizeEvidenceRefsForStorage(candidate.evidenceRefs);
      const existing = existingByKey.get(candidate.findingKey);

      if (!existing) {
        // Atomic upsert keyed on (organizationId, projectId, findingKey) to remain idempotent under races.
        const result = await collection.findOneAndUpdate(
          {
            organizationId: orgObj,
            projectId: projectObj,
            findingKey: candidate.findingKey,
          },
          {
            $setOnInsert: {
              _id: new Types.ObjectId(),
              organizationId: orgObj,
              projectId: projectObj,
              handoverId: candidate.handoverId
                ? toObjectId(candidate.handoverId)
                : null,
              findingKey: candidate.findingKey,
              ruleId: candidate.ruleId,
              ruleVersion: candidate.ruleVersion,
              ruleFamily: candidate.ruleFamily,
              category: candidate.category,
              entityType: candidate.entityType,
              entityId: candidate.entityId.toLowerCase(),
              discriminator: candidate.discriminator,
              lifecycleState: 'ACTIVE',
              firstDetectedAt: now,
              clearedAt: null,
              reopenedAt: null,
              occurrenceCount: 1,
              version: 1,
              createdAt: now,
            },
            $set: {
              statusClass: candidate.statusClass,
              severity: candidate.severity,
              severityReasonCode: candidate.severityReasonCode,
              triggeringFacts: candidate.triggeringFacts,
              evidenceRefs: safeRefs,
              explanationCode: candidate.explanationCode,
              explanationParams: candidate.explanationParams,
              explanation: candidate.explanation,
              recommendedRemediationCode: candidate.recommendedRemediationCode,
              recommendedRemediation: candidate.recommendedRemediation,
              lastDetectedAt: now,
              lastEvaluationRunId: OBJECT_ID_RE.test(input.runId)
                ? toObjectId(input.runId)
                : null,
              updatedAt: now,
            },
          },
          { upsert: true, returnDocument: 'before' },
        );
        if (!result) {
          created += 1;
        } else {
          updated += 1;
        }
        continue;
      }

      if (existing.lifecycleState === 'CLEARED') {
        await collection.updateOne(
          { _id: toObjectId(existing.id), version: existing.version },
          {
            $set: {
              lifecycleState: 'REOPENED',
              statusClass: candidate.statusClass,
              severity: candidate.severity,
              severityReasonCode: candidate.severityReasonCode,
              triggeringFacts: candidate.triggeringFacts,
              evidenceRefs: safeRefs,
              explanationCode: candidate.explanationCode,
              explanationParams: candidate.explanationParams,
              explanation: candidate.explanation,
              recommendedRemediationCode: candidate.recommendedRemediationCode,
              recommendedRemediation: candidate.recommendedRemediation,
              lastDetectedAt: now,
              reopenedAt: now,
              clearedAt: null,
              lastEvaluationRunId: OBJECT_ID_RE.test(input.runId)
                ? toObjectId(input.runId)
                : null,
              updatedAt: now,
            },
            $inc: { occurrenceCount: 1, version: 1 },
          },
        );
        reopened += 1;
        continue;
      }

      const materialChange =
        existing.severity !== candidate.severity ||
        existing.statusClass !== candidate.statusClass ||
        existing.explanation !== candidate.explanation ||
        normalizeFactsForDiff(existing.triggeringFacts) !==
          normalizeFactsForDiff(candidate.triggeringFacts);

      await collection.updateOne(
        { _id: toObjectId(existing.id) },
        {
          $set: {
            statusClass: candidate.statusClass,
            severity: candidate.severity,
            severityReasonCode: candidate.severityReasonCode,
            triggeringFacts: candidate.triggeringFacts,
            evidenceRefs: safeRefs,
            explanationCode: candidate.explanationCode,
            explanationParams: candidate.explanationParams,
            explanation: candidate.explanation,
            recommendedRemediationCode: candidate.recommendedRemediationCode,
            recommendedRemediation: candidate.recommendedRemediation,
            lastDetectedAt: now,
            lastEvaluationRunId: OBJECT_ID_RE.test(input.runId)
              ? toObjectId(input.runId)
              : null,
            updatedAt: now,
          },
          ...(materialChange ? { $inc: { version: 1 } } : {}),
        },
      );
      if (materialChange) {
        updated += 1;
      } else {
        unchanged += 1;
      }
    }

    // Clear ONLY findings whose ruleFamily was actually evaluated (never clear during service outage!)
    const evaluatedFamilySet = new Set<KnowledgeGapRuleFamily>(
      input.evaluatedRuleFamilies,
    );
    for (const existing of existingByKey.values()) {
      if (existing.lifecycleState === 'CLEARED') continue;
      if (activeKeys.has(existing.findingKey)) continue;
      if (!evaluatedFamilySet.has(existing.ruleFamily)) {
        // Service for this family was unavailable — preserve finding, do NOT falsely clear!
        unchanged += 1;
        continue;
      }
      if (
        input.scopedHandoverId &&
        existing.handoverId !== input.scopedHandoverId.toLowerCase()
      ) {
        continue;
      }

      await collection.updateOne(
        { _id: toObjectId(existing.id), version: existing.version },
        {
          $set: {
            lifecycleState: 'CLEARED',
            clearedAt: now,
            lastEvaluationRunId: OBJECT_ID_RE.test(input.runId)
              ? toObjectId(input.runId)
              : null,
            updatedAt: now,
          },
          $inc: { version: 1 },
        },
      );
      cleared += 1;
    }

    return { created, updated, reopened, cleared, unchanged };
  }

  async listFindings(
    organizationId: string,
    projectId: string,
    filters?: KnowledgeGapFilterParams,
  ): Promise<StoredKnowledgeGapFinding[]> {
    const db = this.db();
    const mongoFilter: Record<string, unknown> = {
      organizationId: toObjectId(organizationId),
      projectId: toObjectId(projectId),
    };
    if (filters?.handoverId && OBJECT_ID_RE.test(filters.handoverId)) {
      mongoFilter.handoverId = toObjectId(filters.handoverId);
    }
    if (filters?.ruleId) {
      mongoFilter.ruleId = filters.ruleId;
    }
    if (filters?.severity) {
      mongoFilter.severity = filters.severity;
    }
    if (filters?.statusClass) {
      mongoFilter.statusClass = filters.statusClass;
    }
    if (filters?.entityType) {
      mongoFilter.entityType = filters.entityType;
    }
    if (filters?.lifecycleState && filters.lifecycleState !== 'ALL') {
      mongoFilter.lifecycleState = filters.lifecycleState;
    }

    const rows = (await db
      .collection(KNOWLEDGE_GAP_FINDINGS_COLLECTION)
      .find(mongoFilter)
      .sort({ lastDetectedAt: -1, _id: -1 })
      .limit(500)
      .toArray()) as unknown as Array<Record<string, unknown>>;

    return rows.map(mapStoredFinding);
  }

  async findFindingById(
    organizationId: string,
    projectId: string,
    findingId: string,
  ): Promise<StoredKnowledgeGapFinding | null> {
    if (!OBJECT_ID_RE.test(findingId)) return null;
    const db = this.db();
    const doc = (await db
      .collection(KNOWLEDGE_GAP_FINDINGS_COLLECTION)
      .findOne({
        _id: toObjectId(findingId),
        organizationId: toObjectId(organizationId),
        projectId: toObjectId(projectId),
      })) as Record<string, unknown> | null;
    return doc ? mapStoredFinding(doc) : null;
  }

  async updateFindingAfterRecheck(input: {
    organizationId: string;
    projectId: string;
    findingId: string;
    expectedVersion: number;
    candidate: EvaluatedGapCandidate | null;
    checkedAt: string;
  }): Promise<StoredKnowledgeGapFinding> {
    const db = this.db();
    const collection = db.collection(KNOWLEDGE_GAP_FINDINGS_COLLECTION);
    const now = new Date(input.checkedAt);
    const filter = {
      _id: toObjectId(input.findingId),
      organizationId: toObjectId(input.organizationId),
      projectId: toObjectId(input.projectId),
      version: input.expectedVersion,
    };

    const existing = await this.findFindingById(
      input.organizationId,
      input.projectId,
      input.findingId,
    );
    if (!existing) {
      throw new NotFoundException({
        code: 'KNOWLEDGE_GAP_FINDING_NOT_FOUND',
        message: 'Knowledge gap finding not found.',
      });
    }

    const setFields: Record<string, unknown> = { updatedAt: now };
    const incFields: Record<string, number> = { version: 1 };

    if (!input.candidate) {
      setFields.lifecycleState = 'CLEARED';
      setFields.clearedAt = now;
    } else {
      const nextState: KnowledgeGapFindingLifecycleState =
        existing.lifecycleState === 'CLEARED'
          ? 'REOPENED'
          : existing.lifecycleState;
      setFields.lifecycleState = nextState;
      setFields.statusClass = input.candidate.statusClass;
      setFields.severity = input.candidate.severity;
      setFields.severityReasonCode = input.candidate.severityReasonCode;
      setFields.triggeringFacts = input.candidate.triggeringFacts;
      setFields.evidenceRefs = sanitizeEvidenceRefsForStorage(
        input.candidate.evidenceRefs,
      );
      setFields.explanation = input.candidate.explanation;
      setFields.lastDetectedAt = now;
      if (nextState === 'REOPENED') {
        setFields.reopenedAt = now;
        setFields.clearedAt = null;
        incFields.occurrenceCount = 1;
      }
    }

    const updatedDoc = (await collection.findOneAndUpdate(
      filter,
      { $set: setFields, $inc: incFields },
      { returnDocument: 'after' },
    )) as Record<string, unknown> | null;

    if (!updatedDoc) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'This finding was modified concurrently. Refresh and try again.',
      });
    }
    return mapStoredFinding(updatedDoc);
  }

  async bumpFindingVersionCas(input: {
    organizationId: string;
    projectId: string;
    findingId: string;
    expectedVersion: number;
  }): Promise<StoredKnowledgeGapFinding> {
    const db = this.db();
    const updatedDoc = (await db
      .collection(KNOWLEDGE_GAP_FINDINGS_COLLECTION)
      .findOneAndUpdate(
        {
          _id: toObjectId(input.findingId),
          organizationId: toObjectId(input.organizationId),
          projectId: toObjectId(input.projectId),
          version: input.expectedVersion,
        },
        {
          $set: { updatedAt: new Date() },
          $inc: { version: 1 },
        },
        { returnDocument: 'after' },
      )) as Record<string, unknown> | null;

    if (!updatedDoc) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'Finding state changed concurrently before confirmation. Refresh and retry.',
      });
    }
    return mapStoredFinding(updatedDoc);
  }

  async createGapRecord(
    input: CreateDatn413GapInput,
  ): Promise<{ record: StoredDatn413GapRecord; replayed: boolean }> {
    const db = this.db();
    const collection = db.collection(KNOWLEDGE_GAPS_COLLECTION);
    const orgObj = toObjectId(input.organizationId);
    const projectObj = toObjectId(input.projectId);

    if (input.idempotencyKey) {
      const existing = (await collection.findOne({
        organizationId: orgObj,
        projectId: projectObj,
        reportedByUserId: input.reportedByUserId,
        idempotencyKey: input.idempotencyKey,
      })) as Record<string, unknown> | null;
      if (existing) {
        return { record: mapStoredGapRecord(existing), replayed: true };
      }
    }

    const now = new Date();
    const doc: Record<string, unknown> = {
      _id: new Types.ObjectId(),
      organizationId: orgObj,
      projectId: projectObj,
      ...(input.teamId && OBJECT_ID_RE.test(input.teamId)
        ? { teamId: toObjectId(input.teamId) }
        : {}),
      title: input.title,
      description: input.description,
      severity: input.severity,
      status: 'OPEN',
      reason: input.reason,
      sourceKind: input.sourceKind,
      ...(input.sourceFindingId && OBJECT_ID_RE.test(input.sourceFindingId)
        ? { sourceFindingId: toObjectId(input.sourceFindingId) }
        : { sourceFindingId: null }),
      reportedByUserId: input.reportedByUserId,
      assignedToUserId: input.assignedToUserId ?? null,
      references: input.references.map((r) => ({
        kind: r.kind,
        id: r.id.toLowerCase(),
        ...(r.version !== undefined && r.version !== null
          ? { version: r.version }
          : {}),
      })),
      resolutionOutcome: null,
      resolutionNote: null,
      resolvedByUserId: null,
      resolvedAt: null,
      resolutionReferences: [],
      retentionExpiresAt: null,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      version: 1,
      createdAt: now,
      updatedAt: now,
    };

    try {
      await collection.insertOne(doc);
    } catch (err: unknown) {
      const code = (err as { code?: number } | null)?.code;
      if (code === 11000 && input.idempotencyKey) {
        const replayed = (await collection.findOne({
          organizationId: orgObj,
          projectId: projectObj,
          reportedByUserId: input.reportedByUserId,
          idempotencyKey: input.idempotencyKey,
        })) as Record<string, unknown> | null;
        if (replayed) {
          return { record: mapStoredGapRecord(replayed), replayed: true };
        }
      }
      throw err;
    }

    return { record: mapStoredGapRecord(doc), replayed: false };
  }

  async listGapRecords(
    organizationId: string,
    projectId: string,
    filters?: { status?: Datn413GapStatus; sourceFindingId?: string },
  ): Promise<StoredDatn413GapRecord[]> {
    const db = this.db();
    const filter: Record<string, unknown> = {
      organizationId: toObjectId(organizationId),
      projectId: toObjectId(projectId),
    };
    if (filters?.status) {
      filter.status = filters.status;
    }
    if (
      filters?.sourceFindingId &&
      OBJECT_ID_RE.test(filters.sourceFindingId)
    ) {
      filter.sourceFindingId = toObjectId(filters.sourceFindingId);
    }

    const rows = (await db
      .collection(KNOWLEDGE_GAPS_COLLECTION)
      .find(filter)
      .sort({ updatedAt: -1, _id: -1 })
      .limit(200)
      .toArray()) as unknown as Array<Record<string, unknown>>;

    return rows.map(mapStoredGapRecord);
  }

  async findGapRecordById(
    organizationId: string,
    projectId: string,
    recordId: string,
  ): Promise<StoredDatn413GapRecord | null> {
    if (!OBJECT_ID_RE.test(recordId)) return null;
    const db = this.db();
    const doc = (await db.collection(KNOWLEDGE_GAPS_COLLECTION).findOne({
      _id: toObjectId(recordId),
      organizationId: toObjectId(organizationId),
      projectId: toObjectId(projectId),
    })) as Record<string, unknown> | null;
    return doc ? mapStoredGapRecord(doc) : null;
  }

  async updateGapRecord(
    input: UpdateDatn413GapInput,
  ): Promise<StoredDatn413GapRecord> {
    if (!OBJECT_ID_RE.test(input.recordId)) {
      throw new NotFoundException({
        code: 'KNOWLEDGE_GAP_RECORD_NOT_FOUND',
        message: 'Knowledge gap record not found.',
      });
    }
    const hasMutableUpdate =
      input.title !== undefined ||
      input.description !== undefined ||
      input.status !== undefined ||
      input.assignedToUserId !== undefined;
    if (!hasMutableUpdate) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message:
          'At least one updatable field (title, description, status, or assignedToUserId) is required.',
      });
    }
    const db = this.db();
    const setFields: Record<string, unknown> = { updatedAt: new Date() };
    if (input.title !== undefined) setFields.title = input.title;
    if (input.description !== undefined)
      setFields.description = input.description;
    if (input.status !== undefined) setFields.status = input.status;
    if (input.assignedToUserId !== undefined) {
      setFields.assignedToUserId = input.assignedToUserId;
    }

    const updated = (await db
      .collection(KNOWLEDGE_GAPS_COLLECTION)
      .findOneAndUpdate(
        {
          _id: toObjectId(input.recordId),
          organizationId: toObjectId(input.organizationId),
          projectId: toObjectId(input.projectId),
          status: { $ne: 'RESOLVED' },
          version: input.expectedVersion,
        },
        { $set: setFields, $inc: { version: 1 } },
        { returnDocument: 'after' },
      )) as Record<string, unknown> | null;

    if (!updated) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'Knowledge gap record was already resolved or updated concurrently. Refresh and try again.',
      });
    }
    return mapStoredGapRecord(updated);
  }

  async resolveGapRecord(
    input: ResolveDatn413GapInput,
  ): Promise<StoredDatn413GapRecord> {
    if (!OBJECT_ID_RE.test(input.recordId)) {
      throw new NotFoundException({
        code: 'KNOWLEDGE_GAP_RECORD_NOT_FOUND',
        message: 'Knowledge gap record not found.',
      });
    }
    const db = this.db();
    const resolvedAt = new Date(input.resolvedAt);
    const retentionExpiresAt = new Date(
      resolvedAt.getTime() + RETENTION_DAYS_POST_RESOLUTION * 86_400_000,
    );

    const updated = (await db
      .collection(KNOWLEDGE_GAPS_COLLECTION)
      .findOneAndUpdate(
        {
          _id: toObjectId(input.recordId),
          organizationId: toObjectId(input.organizationId),
          projectId: toObjectId(input.projectId),
          status: { $in: ['OPEN', 'IN_PROGRESS'] },
          version: input.expectedVersion,
        },
        {
          $set: {
            status: 'RESOLVED',
            resolutionOutcome: 'RESOLVED',
            resolutionNote: input.resolutionNote,
            resolvedByUserId: input.resolvedByUserId,
            resolvedAt,
            resolutionReferences: input.resolutionReferences.map((r) => ({
              kind: r.kind,
              id: r.id.toLowerCase(),
              ...(r.version !== undefined && r.version !== null
                ? { version: r.version }
                : {}),
            })),
            retentionExpiresAt,
            updatedAt: resolvedAt,
          },
          $inc: { version: 1 },
        },
        { returnDocument: 'after' },
      )) as Record<string, unknown> | null;

    if (!updated) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'Knowledge gap record was already resolved or updated concurrently.',
      });
    }
    return mapStoredGapRecord(updated);
  }

  async appendAudit(event: KnowledgeGapAuditInput): Promise<void> {
    if (!this.auditConnection?.db) return;
    try {
      await this.auditConnection.db.collection('audit_logs').insertOne({
        organizationId: event.organizationId,
        projectId: event.projectId,
        actorUserId: event.actorUserId,
        action: event.action,
        targetResource: event.targetResource,
        targetResourceId: event.targetResourceId,
        metadata: {
          outcome: event.outcome,
          ...(event.correlationId
            ? { correlationId: event.correlationId }
            : {}),
          ...(event.metadata ?? {}),
        },
        occurredAt: new Date(),
      });
    } catch {
      // Audit append failure is logged silently without exposing sensitive data.
    }
  }
}
