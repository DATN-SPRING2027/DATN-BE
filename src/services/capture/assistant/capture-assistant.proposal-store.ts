import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  CaptureAssistantLanguage,
  WorkNoteEditorSchema,
  WorkNoteSectionProposal,
  WorkNoteSuggestedReference,
  WorkReportSectionProposal,
} from './capture-assistant.types';

const DEFAULT_PROPOSAL_TTL_MS = 30 * 60 * 1000;
const MAX_STORE_ENTRIES = 2_000;

export interface StoredWorkNoteProposal {
  kind: 'WORK_NOTE';
  proposalId: string;
  userId: string;
  organizationId: string;
  projectId: string;
  taskId: string;
  noteId: string | null;
  draftId: string | null;
  editorSchema: WorkNoteEditorSchema;
  language: CaptureAssistantLanguage;
  baseDraftRevision: number;
  baseContentHash: string;
  proposedTitle: string;
  sections: readonly WorkNoteSectionProposal[];
  suggestedReferences: readonly WorkNoteSuggestedReference[];
  createdAtMs: number;
  expiresAtMs: number;
  consumedByOperationId: string | null;
  consumedResult: unknown;
}

export interface StoredWorkReportProposal {
  kind: 'WORK_REPORT';
  proposalId: string;
  userId: string;
  organizationId: string;
  projectId: string;
  reportId: string;
  language: CaptureAssistantLanguage;
  periodStart: string;
  periodEnd: string;
  baseReportVersion: number;
  baseContentHash: string;
  proposedTitle: string;
  sections: readonly WorkReportSectionProposal[];
  createdAtMs: number;
  expiresAtMs: number;
  consumedByOperationId: string | null;
  consumedResult: unknown;
}

export type StoredCaptureProposal =
  StoredWorkNoteProposal | StoredWorkReportProposal;

interface StoredOperationReceipt {
  payloadHash: string;
  response: unknown;
  expiresAtMs: number;
}

/**
 * Ephemeral in-memory proposal & operation-idempotency store for G13 Capture Assistants.
 * - Strictly bound to `{userId, organizationId, projectId, entityId, baseRevision, baseContentHash}`.
 * - Never writes to canonical MongoDB `work_notes` or `work_reports` collections.
 * - Enforces owner-only access, replay protection, and bounded TTL retention.
 */
@Injectable()
export class CaptureAssistantProposalStore {
  private readonly proposals = new Map<string, StoredCaptureProposal>();
  private readonly operations = new Map<string, StoredOperationReceipt>();

  private opKey(
    scope: Readonly<{
      userId: string;
      organizationId: string;
      projectId: string;
      kind: 'WORK_NOTE' | 'WORK_REPORT';
      operationId: string;
    }>,
  ): string {
    return `${scope.kind}:${scope.organizationId}:${scope.projectId}:${scope.userId}:${scope.operationId}`;
  }

  private sweepExpired(nowMs: number): void {
    if (
      this.proposals.size < MAX_STORE_ENTRIES &&
      this.operations.size < MAX_STORE_ENTRIES
    ) {
      return;
    }
    for (const [id, item] of this.proposals.entries()) {
      if (item.expiresAtMs <= nowMs) this.proposals.delete(id);
    }
    for (const [key, item] of this.operations.entries()) {
      if (item.expiresAtMs <= nowMs) this.operations.delete(key);
    }
    while (this.proposals.size > MAX_STORE_ENTRIES) {
      const oldest = this.proposals.keys().next().value as string | undefined;
      if (!oldest) break;
      this.proposals.delete(oldest);
    }
    while (this.operations.size > MAX_STORE_ENTRIES) {
      const oldest = this.operations.keys().next().value as string | undefined;
      if (!oldest) break;
      this.operations.delete(oldest);
    }
  }

  findOperationReplay<T>(
    scope: Readonly<{
      userId: string;
      organizationId: string;
      projectId: string;
      kind: 'WORK_NOTE' | 'WORK_REPORT';
      operationId: string;
    }>,
    payloadHash: string,
    nowMs = Date.now(),
  ): T | null {
    const key = this.opKey(scope);
    const existing = this.operations.get(key);
    if (!existing) return null;
    if (existing.expiresAtMs <= nowMs) {
      this.operations.delete(key);
      return null;
    }
    if (existing.payloadHash !== payloadHash) {
      throw new ConflictException({
        code: 'OPERATION_CONFLICT',
        message:
          'Operation ID was already used with a different request payload.',
      });
    }
    return existing.response as T;
  }

  recordOperationReceipt(
    scope: Readonly<{
      userId: string;
      organizationId: string;
      projectId: string;
      kind: 'WORK_NOTE' | 'WORK_REPORT';
      operationId: string;
    }>,
    payloadHash: string,
    response: unknown,
    ttlMs = DEFAULT_PROPOSAL_TTL_MS,
    nowMs = Date.now(),
  ): void {
    this.sweepExpired(nowMs);
    this.operations.set(this.opKey(scope), {
      payloadHash,
      response,
      expiresAtMs: nowMs + ttlMs,
    });
  }

  createWorkNoteProposal(
    input: Omit<
      StoredWorkNoteProposal,
      | 'kind'
      | 'proposalId'
      | 'createdAtMs'
      | 'expiresAtMs'
      | 'consumedByOperationId'
      | 'consumedResult'
    >,
    ttlMs = DEFAULT_PROPOSAL_TTL_MS,
    nowMs = Date.now(),
  ): StoredWorkNoteProposal {
    this.sweepExpired(nowMs);
    const record: StoredWorkNoteProposal = {
      ...input,
      kind: 'WORK_NOTE',
      proposalId: randomUUID(),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      consumedByOperationId: null,
      consumedResult: null,
    };
    this.proposals.set(record.proposalId, record);
    return record;
  }

  createWorkReportProposal(
    input: Omit<
      StoredWorkReportProposal,
      | 'kind'
      | 'proposalId'
      | 'createdAtMs'
      | 'expiresAtMs'
      | 'consumedByOperationId'
      | 'consumedResult'
    >,
    ttlMs = DEFAULT_PROPOSAL_TTL_MS,
    nowMs = Date.now(),
  ): StoredWorkReportProposal {
    this.sweepExpired(nowMs);
    const record: StoredWorkReportProposal = {
      ...input,
      kind: 'WORK_REPORT',
      proposalId: randomUUID(),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      consumedByOperationId: null,
      consumedResult: null,
    };
    this.proposals.set(record.proposalId, record);
    return record;
  }

  requireOwnedWorkNoteProposal(
    proposalId: string,
    actor: Readonly<{
      userId: string;
      organizationId: string;
      projectId: string;
    }>,
    nowMs = Date.now(),
  ): StoredWorkNoteProposal {
    const record = this.proposals.get(proposalId);
    if (!record || record.kind !== 'WORK_NOTE' || record.expiresAtMs <= nowMs) {
      if (record && record.expiresAtMs <= nowMs) {
        this.proposals.delete(proposalId);
      }
      throw new NotFoundException({
        code: 'CAPTURE_PROPOSAL_NOT_FOUND',
        message: 'Work Note AI proposal not found or expired.',
      });
    }
    if (
      record.organizationId !== actor.organizationId ||
      record.projectId !== actor.projectId
    ) {
      throw new NotFoundException({
        code: 'CAPTURE_PROPOSAL_NOT_FOUND',
        message: 'Work Note AI proposal not found or expired.',
      });
    }
    if (record.userId !== actor.userId) {
      throw new ForbiddenException({
        code: 'WORK_NOTE_ASSISTANT_FORBIDDEN',
        message: 'Only the draft author may apply or discard this AI proposal.',
      });
    }
    return record;
  }

  requireOwnedWorkReportProposal(
    proposalId: string,
    reportId: string,
    actor: Readonly<{
      userId: string;
      organizationId: string;
      projectId: string;
    }>,
    nowMs = Date.now(),
  ): StoredWorkReportProposal {
    const record = this.proposals.get(proposalId);
    if (
      !record ||
      record.kind !== 'WORK_REPORT' ||
      record.expiresAtMs <= nowMs
    ) {
      if (record && record.expiresAtMs <= nowMs) {
        this.proposals.delete(proposalId);
      }
      throw new NotFoundException({
        code: 'CAPTURE_PROPOSAL_NOT_FOUND',
        message: 'Work Report AI proposal not found or expired.',
      });
    }
    if (
      record.organizationId !== actor.organizationId ||
      record.projectId !== actor.projectId ||
      record.reportId !== reportId
    ) {
      throw new NotFoundException({
        code: 'CAPTURE_PROPOSAL_NOT_FOUND',
        message: 'Work Report AI proposal not found or expired.',
      });
    }
    if (record.userId !== actor.userId) {
      throw new ForbiddenException({
        code: 'WORK_REPORT_AUTO_DRAFT_FORBIDDEN',
        message:
          'Only the report author may apply or discard this AI proposal.',
      });
    }
    return record;
  }

  markConsumed(
    proposal: StoredCaptureProposal,
    operationId: string,
    result: unknown,
  ): void {
    proposal.consumedByOperationId = operationId;
    proposal.consumedResult = result;
  }

  deleteProposal(proposalId: string): void {
    this.proposals.delete(proposalId);
  }
}
