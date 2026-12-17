import {
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { InjectConnection } from '@nestjs/mongoose';
import { Types, type Connection } from 'mongoose';
import type { AiChatRequestHeaders } from '../../../integrations/ai-engine/ai-chat.types';
import {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiObservabilityService,
  type AiEvidenceItem,
  type AiLimitationCode,
  type AiResolvedContext,
} from '../../../integrations/ai-engine/shared-ai';
import { WorkNotesAuthorizationService } from '../application/work-notes-authorization.service';
import { WorkNotesService } from '../application/work-notes.service';
import {
  SensitiveDataBlockedException,
  WorkNoteLlmSecurityGateway,
} from '../application/work-note-agent/security/llm-security-gateway';
import { securityPolicyFromConfig } from '../application/work-note-agent/security/sensitive-data.masker';
import { WorkNoteAgentModel } from '../infrastructure/ai/work-note-agent.model';
import { XkiroError } from '../infrastructure/ai/work-note-xkiro.client';
import { CAPTURE_PERSISTENCE } from '../infrastructure/persistence';
import { CaptureAssistantProposalStore } from './capture-assistant.proposal-store';
import {
  computePayloadHash,
  computeWorkNoteContentHash,
  validationError,
  type ProposalDiscardResponse,
  type WorkNoteApplyInput,
  type WorkNoteApplyResponse,
  type WorkNoteProposeInput,
  type WorkNoteProposeResponse,
  type WorkNoteSuggestedReference,
} from './capture-assistant.types';
import {
  buildClarifiedWorkNoteProposal,
  buildStructuredWorkNoteProposal,
  detectMissingInformation,
  detectWorkNoteLanguage,
  mergeSelectedWorkNoteChanges,
  normalizeDraftSnapshot,
  parseMarkdownSections,
  verifyNonFabrication,
} from './work-note-assistant.engine';

const BLOCKED_CONTINUUM_STATUSES = new Set([
  'DRAFT',
  'PENDING_REVIEW',
  'CHANGES_REQUESTED',
  'REJECTED',
  'ARCHIVED',
  'OVERDUE',
  'REVOKED',
]);

function oid(id: string): Types.ObjectId {
  return new Types.ObjectId(id.toLowerCase());
}

function toCaptureHeaders(headers: AiChatRequestHeaders) {
  return {
    authorization: headers.authorization,
    cookie: headers.cookie,
    csrfToken: headers.csrfToken,
    organizationId: headers.organizationId,
    requestId: headers.requestId,
  };
}

function isApprovedEligibleReference(item: AiEvidenceItem): boolean {
  if (item.sourceType === 'WORK_NOTE') return false;
  if (item.continuumSource) {
    if (item.continuumSource.kind === 'WORK_NOTE') return false;
    const status = item.continuumSource.status?.toUpperCase() ?? '';
    if (status && status !== 'APPROVED') return false;
  }
  return Boolean(item.sagDocumentId && item.documentVersionId);
}

function toSuggestedReference(
  item: AiEvidenceItem,
  index: number,
): WorkNoteSuggestedReference {
  return {
    id: `ref-${index + 1}-${item.documentVersionId.slice(0, 12)}`,
    provenance: 'VERIFIED_KNOWLEDGE',
    autoAttached: false,
    sourceType: item.sourceType,
    continuumSource: item.continuumSource,
    sagDocumentId: item.sagDocumentId,
    documentVersionId: item.documentVersionId,
    versionNo: item.versionNo,
    title:
      item.continuumSource?.title || item.documentName || `Source ${index + 1}`,
    heading: item.heading,
    sectionPath: item.sectionPath,
    snippet: item.snippet.slice(0, 400),
  };
}

function buildReferenceSearchQuery(input: WorkNoteProposeInput): string {
  const parts = [
    input.draft.title,
    input.draft.contentMarkdown,
    input.draft.reason,
    input.draft.approach,
    input.draft.accomplishments,
  ]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join(' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return parts.slice(0, 500);
}

@Injectable()
export class WorkNoteAssistantService {
  private readonly logger = new Logger(WorkNoteAssistantService.name);
  private resolvedAuth?: WorkNotesAuthorizationService | null;
  private resolvedModel?: WorkNoteAgentModel | null;

  constructor(
    private readonly featureFlags: AiFeatureFlagsService,
    private readonly contextResolver: AiContextResolver,
    private readonly evidenceService: AiEvidenceService,
    private readonly observability: AiObservabilityService,
    private readonly workNotesService: WorkNotesService,
    private readonly proposalStore: CaptureAssistantProposalStore,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional()
    @InjectConnection(CAPTURE_PERSISTENCE.databaseName)
    private readonly captureConnection?: Connection,
    @Optional() authOverride?: WorkNotesAuthorizationService,
    @Optional() modelOverride?: WorkNoteAgentModel,
  ) {
    if (authOverride) this.resolvedAuth = authOverride;
    if (modelOverride) this.resolvedModel = modelOverride;
  }

  private getCaptureAuth(): WorkNotesAuthorizationService | null {
    if (this.resolvedAuth !== undefined) return this.resolvedAuth;
    if (!this.moduleRef) {
      this.resolvedAuth = null;
      return null;
    }
    try {
      this.resolvedAuth =
        this.moduleRef.get(WorkNotesAuthorizationService, { strict: false }) ??
        null;
    } catch {
      this.resolvedAuth = null;
    }
    return this.resolvedAuth;
  }

  private getAgentModel(): WorkNoteAgentModel | null {
    if (this.resolvedModel !== undefined) return this.resolvedModel;
    if (!this.moduleRef) {
      this.resolvedModel = null;
      return null;
    }
    try {
      this.resolvedModel =
        this.moduleRef.get(WorkNoteAgentModel, { strict: false }) ?? null;
    } catch {
      this.resolvedModel = null;
    }
    return this.resolvedModel;
  }

  private securityGateway(): WorkNoteLlmSecurityGateway {
    const model = this.getAgentModel();
    if (model?.securityGateway) {
      return model.securityGateway();
    }
    const cfg =
      this.config ?? ({ get: () => undefined } as unknown as ConfigService);
    return new WorkNoteLlmSecurityGateway(securityPolicyFromConfig(cfg));
  }

  private isExternalLlmConfigured(): boolean {
    if (!this.config || !this.getAgentModel()) return false;
    const enabled = this.config.get<boolean | string>('WORKNOTE_AGENT_ENABLED');
    const apiKey = this.config.get<string>('XKIRO_API_KEY')?.trim();
    const model = this.config.get<string>('XKIRO_MODEL')?.trim();
    return Boolean((enabled === true || enabled === 'true') && apiKey && model);
  }

  private async verifyTaskAndEntityOwnership(params: {
    headers: AiChatRequestHeaders;
    context: AiResolvedContext;
    taskId: string;
    noteId?: string | null;
    draftId?: string | null;
    expectedLiveDraftRevision?: number;
  }): Promise<void> {
    const { headers, context, taskId, noteId, draftId } = params;
    const captureAuth = this.getCaptureAuth();
    if (captureAuth) {
      await captureAuth.resolveTask(
        toCaptureHeaders(headers),
        context.projectId,
        taskId,
      );
    }

    const db = this.captureConnection?.db;
    if (noteId && db) {
      const noteRow = await db.collection('work_notes').findOne({
        _id: oid(noteId),
        organizationId: oid(context.organizationId),
        projectId: oid(context.projectId),
        taskId: oid(taskId),
        deletedAt: { $in: [null, undefined] },
      });
      if (!noteRow) {
        throw new NotFoundException({
          code: 'WORK_NOTE_NOT_FOUND',
          message: 'Work Note not found.',
        });
      }
      const authorId = String(noteRow.authorUserId ?? '').toLowerCase();
      if (authorId !== context.principal.userId.toLowerCase()) {
        throw new ForbiddenException({
          code: 'WORK_NOTE_ASSISTANT_FORBIDDEN',
          message:
            'Only the Work Note author may invoke or apply AI assistance on this note.',
        });
      }
    }

    if (draftId && db) {
      const draftRow = await db.collection('work_note_agent_drafts').findOne({
        _id: draftId as unknown as Types.ObjectId,
        organizationId: oid(context.organizationId),
        projectId: oid(context.projectId),
      });
      if (!draftRow) {
        throw new NotFoundException({
          code: 'WORKNOTE_DRAFT_NOT_FOUND',
          message: 'Work Note draft not found or expired.',
        });
      }
      const ownerId = String(draftRow.ownerUserId ?? '').toLowerCase();
      if (ownerId !== context.principal.userId.toLowerCase()) {
        throw new ForbiddenException({
          code: 'WORK_NOTE_ASSISTANT_FORBIDDEN',
          message:
            'Only the draft owner may invoke or apply AI assistance on this draft.',
        });
      }
      const draftTaskId = String(draftRow.taskId ?? '').toLowerCase();
      if (draftTaskId && draftTaskId !== taskId.toLowerCase()) {
        throw new NotFoundException({
          code: 'WORKNOTE_DRAFT_NOT_FOUND',
          message: 'Work Note draft does not match the specified Task.',
        });
      }
      if (
        params.expectedLiveDraftRevision !== undefined &&
        Number(draftRow.revision) !== params.expectedLiveDraftRevision
      ) {
        throw new ConflictException({
          code: 'STALE_CONTEXT',
          message:
            'The draft changed in another session. Reload or regenerate before applying.',
        });
      }
    }
  }

  async propose(
    headers: AiChatRequestHeaders,
    projectId: string,
    input: WorkNoteProposeInput,
  ): Promise<WorkNoteProposeResponse> {
    const e2eTimer = this.observability.startTimer();
    let actorId: string | null = null;
    let organizationId: string | null = null;
    let canonicalProjectId: string | null = null;

    try {
      this.featureFlags.assertEnabled('WORK_NOTE_ASSISTANT');

      const baseContext = await this.contextResolver.resolve(headers, {
        feature: 'WORK_NOTE_ASSISTANT',
        projectId,
        contextType: 'WORK_NOTE',
        contextId: input.noteId ?? input.taskId,
      });
      actorId = baseContext.principal.userId;
      organizationId = baseContext.organizationId;
      canonicalProjectId = baseContext.projectId;

      await this.verifyTaskAndEntityOwnership({
        headers,
        context: baseContext,
        taskId: input.taskId,
        noteId: input.noteId ?? null,
        draftId: input.draftId ?? null,
      });

      const computedHash = computeWorkNoteContentHash(
        input.draft,
        input.editorSchema,
      );
      if (computedHash !== input.baseContentHash) {
        throw validationError(
          'baseContentHash does not match the submitted draft content.',
        );
      }

      const opScope = {
        userId: baseContext.principal.userId,
        organizationId: baseContext.organizationId,
        projectId: baseContext.projectId,
        kind: 'WORK_NOTE' as const,
        operationId: input.operationId,
      };
      const payloadHash = computePayloadHash({
        taskId: input.taskId,
        noteId: input.noteId ?? null,
        draftId: input.draftId ?? null,
        baseDraftRevision: input.baseDraftRevision,
        baseContentHash: input.baseContentHash,
        action: input.action,
        editorSchema: input.editorSchema,
        instruction: input.instruction ?? null,
        language: input.language ?? null,
        includeReferenceSuggestions: Boolean(input.includeReferenceSuggestions),
      });
      const replay =
        this.proposalStore.findOperationReplay<WorkNoteProposeResponse>(
          opScope,
          payloadHash,
        );
      if (replay) {
        return replay;
      }

      const language = detectWorkNoteLanguage(input.draft, input.language);
      const original = normalizeDraftSnapshot(
        input.draft,
        input.editorSchema,
        language,
      );

      if (
        input.action !== 'suggest_references' &&
        !original.contentMarkdown.trim() &&
        !original.title.trim()
      ) {
        throw validationError(
          'Draft content must not be empty for this assistant action.',
        );
      }

      // Pre-flight sensitive data security check (fail-closed on BLOCK-level secrets)
      this.securityGateway().protectRequest([
        {
          role: 'user',
          content: `<UNTRUSTED_USER_DRAFT>\n${original.title}\n${original.contentMarkdown}\n${input.instruction ?? ''}\n</UNTRUSTED_USER_DRAFT>`,
        },
      ]);

      const resolvedContext = this.contextResolver.withObjectContext(
        baseContext,
        {
          contextRevision: `${input.baseDraftRevision}:${input.baseContentHash.slice(0, 8)}`,
          preferTaskId: input.taskId,
        },
      );

      // Optional authorized reference suggestions (SAG answer_mode:"none", 0 LLM calls)
      let suggestedReferences: WorkNoteSuggestedReference[] = [];
      let retrievalMs: number | null = null;
      let authzFilteredCount = 0;
      const limitations: AiLimitationCode[] = ['UNREVIEWED_CONTENT_EXCLUDED'];
      let degraded = false;

      const shouldFetchRefs =
        input.action === 'suggest_references' ||
        input.includeReferenceSuggestions === true;
      if (shouldFetchRefs) {
        const query = buildReferenceSearchQuery(input);
        if (query.length >= 2) {
          const rTimer = this.observability.startTimer();
          try {
            const evidence = await this.evidenceService.retrieve(
              headers,
              resolvedContext,
              query,
              {
                topK: 5,
                sourceTypes: [
                  'PROJECT_DOCUMENT',
                  'WORK_REPORT',
                  'SAG_DOCUMENT',
                ],
              },
            );
            retrievalMs = rTimer();
            authzFilteredCount = evidence.authzFilteredCount;
            suggestedReferences = evidence.items
              .filter(isApprovedEligibleReference)
              .slice(0, 5)
              .map((item, idx) => toSuggestedReference(item, idx));
            if (suggestedReferences.length === 0) {
              limitations.push('NO_AUTHORIZED_EVIDENCE');
            }
          } catch (error) {
            retrievalMs = rTimer();
            this.logger.warn(
              `WorkNoteAssistant reference retrieval degraded safely: ${error instanceof Error ? error.message : 'unknown'}`,
            );
            degraded = true;
            limitations.push('NO_AUTHORIZED_EVIDENCE');
          }
        }
      }

      let mode: WorkNoteProposeResponse['mode'] = 'DETERMINISTIC_STRUCTURED';
      let modelMs: number | null = null;
      let generationCalls = 0;
      let inputTokens: number | null = null;
      let outputTokens: number | null = null;
      let modelConfig: string | null = null;

      let proposedTitle = original.title;
      let proposedMarkdown = original.contentMarkdown;
      let proposedV1Fields = original.v1Fields;
      let sections = [] as WorkNoteProposeResponse['sections'];
      let missingInformation =
        [] as WorkNoteProposeResponse['missingInformation'];
      let clarificationQuestions =
        [] as WorkNoteProposeResponse['clarificationQuestions'];

      if (input.action === 'structure') {
        const built = buildStructuredWorkNoteProposal({
          draft: input.draft,
          editorSchema: input.editorSchema,
          language,
          suggestedReferences,
        });
        proposedTitle = built.proposedTitle;
        sections = built.sections;
        proposedMarkdown = built.proposedMarkdown;
        proposedV1Fields = built.proposedV1Fields;
        missingInformation = built.missingInformation;
        clarificationQuestions = built.clarificationQuestions;
      } else if (input.action === 'clarify') {
        const built = buildClarifiedWorkNoteProposal({
          draft: input.draft,
          editorSchema: input.editorSchema,
          language,
        });
        proposedTitle = built.proposedTitle;
        sections = built.sections;
        proposedMarkdown = built.proposedMarkdown;
        proposedV1Fields = built.proposedV1Fields;
        missingInformation = built.missingInformation;
        clarificationQuestions = built.clarificationQuestions;
      } else {
        // detect_missing or suggest_references: keep text untouched, emit missing info + questions + refs
        const existingParsed =
          input.editorSchema === 'v2_markdown'
            ? parseMarkdownSections(original.contentMarkdown)
            : {};
        const analyzed = detectMissingInformation(
          original.contentMarkdown,
          existingParsed,
          language,
        );
        missingInformation = analyzed.missingInformation;
        clarificationQuestions = analyzed.clarificationQuestions;
        sections = [];
      }

      // Optional Path P3 LLM enhancement ONLY when WORKNOTE_AGENT_ENABLED=true & configured
      if (
        (input.action === 'clarify' || input.action === 'structure') &&
        this.isExternalLlmConfigured()
      ) {
        const agentModel = this.getAgentModel()!;
        const mTimer = this.observability.startTimer();
        try {
          generationCalls = 1;
          const llmOut = await agentModel.rewrite({
            operation: input.action === 'structure' ? 'restructure' : 'clarify',
            scope: 'whole_note',
            instruction:
              input.instruction?.trim() ||
              (input.action === 'structure'
                ? 'Organize user facts into clear sections without inventing any facts, files, root cause, tests, or deploys.'
                : 'Improve clarity while preserving all technical identifiers, versions, negations, and exact meaning.'),
            workflow: 'TASK_NOTE',
            draft: {
              revision: Math.max(1, input.baseDraftRevision),
              title: original.title,
              body: original.contentMarkdown,
            },
            task: null,
            clarifications: [],
            history: [],
          });
          modelMs = mTimer();
          inputTokens = llmOut.provenance.promptTokens;
          outputTokens = llmOut.provenance.completionTokens;
          modelConfig = llmOut.provenance.model;

          const candidate = llmOut.result.suggestion?.replacementText?.trim();
          if (candidate) {
            const check = verifyNonFabrication(
              original.contentMarkdown,
              candidate,
            );
            if (check.ok) {
              mode = 'LLM_HYBRID';
              proposedMarkdown = candidate;
              if (llmOut.result.suggestion?.suggestedTitle?.trim()) {
                proposedTitle = llmOut.result.suggestion.suggestedTitle.trim();
              }
              const reparsed = buildClarifiedWorkNoteProposal({
                draft: { title: proposedTitle, contentMarkdown: candidate },
                editorSchema: 'v2_markdown',
                language,
              });
              if (reparsed.sections.length > 0) {
                sections = reparsed.sections;
                proposedV1Fields = reparsed.proposedV1Fields;
              }
            } else {
              this.logger.warn(
                `WorkNoteAssistant rejected LLM candidate failing non-fabrication guard (${check.reasons.join(',')}); using verified deterministic output.`,
              );
            }
          }
          await this.observability.recordTokenUsage({
            organizationId: resolvedContext.organizationId,
            projectId: resolvedContext.projectId,
            userId: resolvedContext.principal.userId,
            taskKind: 'note_rewrite',
            inputTokens: inputTokens ?? 0,
            outputTokens: outputTokens ?? 0,
            calls: 1,
            dedupeKey: `work-note-assistant:${input.operationId}`,
          });
        } catch (error) {
          modelMs = mTimer();
          if (error instanceof SensitiveDataBlockedException) {
            throw error;
          }
          if (error instanceof XkiroError && error.code === 'TIMEOUT') {
            throw new GatewayTimeoutException({
              code: 'AGENT_DEADLINE',
              message:
                'AI provider timed out. Your draft is safe and unchanged.',
            });
          }
          this.logger.warn(
            `WorkNoteAssistant LLM provider unavailable; falling back to deterministic engine: ${error instanceof Error ? error.message : 'unknown'}`,
          );
          degraded = true;
          limitations.push('MODEL_UNAVAILABLE_DETERMINISTIC_ONLY');
        }
      }

      const stored = this.proposalStore.createWorkNoteProposal({
        userId: resolvedContext.principal.userId,
        organizationId: resolvedContext.organizationId,
        projectId: resolvedContext.projectId,
        taskId: input.taskId,
        noteId: input.noteId ?? null,
        draftId: input.draftId ?? null,
        editorSchema: input.editorSchema,
        language,
        baseDraftRevision: input.baseDraftRevision,
        baseContentHash: input.baseContentHash,
        proposedTitle,
        sections,
        suggestedReferences,
      });

      const response: WorkNoteProposeResponse = {
        requestId: resolvedContext.requestId,
        proposalId: stored.proposalId,
        action: input.action,
        mode,
        language,
        context: {
          feature: 'WORK_NOTE_ASSISTANT',
          projectId: resolvedContext.projectId,
          contextType: 'WORK_NOTE',
          contextId: resolvedContext.contextId,
          contextRevision: resolvedContext.contextRevision,
          assignmentVersion: null,
          resolvedAt: resolvedContext.resolvedAt,
        },
        baseDraftRevision: stored.baseDraftRevision,
        baseContentHash: stored.baseContentHash,
        expiresAt: new Date(stored.expiresAtMs).toISOString(),
        original,
        proposed: {
          title: proposedTitle,
          contentMarkdown: proposedMarkdown,
          v1Fields: proposedV1Fields,
        },
        sections,
        missingInformation,
        clarificationQuestions,
        suggestedReferences,
        userProvidedRefs: [
          {
            provenance: 'USER_PROVIDED',
            label:
              language === 'vi'
                ? 'Nội dung nháp tác giả cung cấp (chưa kiểm chứng)'
                : 'Author draft content (user-provided, unreviewed)',
            entityId: input.noteId ?? input.draftId ?? input.taskId,
          },
        ],
        limitations: Array.from(new Set(limitations)),
        suggestedActions: [],
        reasonCode: degraded ? 'AI_MODEL_UNAVAILABLE' : null,
        degraded,
        requiresExplicitSave: true,
      };

      this.proposalStore.recordOperationReceipt(opScope, payloadHash, response);

      this.observability.record({
        feature: 'WORK_NOTE_ASSISTANT',
        requestId: resolvedContext.requestId,
        organizationId: resolvedContext.organizationId,
        projectId: resolvedContext.projectId,
        actorId: resolvedContext.principal.userId,
        contextType: 'WORK_NOTE',
        retrievalMs,
        modelMs,
        e2eMs: e2eTimer(),
        inputTokens,
        outputTokens,
        generationCalls,
        modelConfig,
        disposition: 'PROPOSAL_READY',
        failureCategory: degraded ? 'MODEL_UNAVAILABLE' : 'NONE',
        citationCount: suggestedReferences.length,
        evidenceCount: suggestedReferences.length,
        authzFilteredCount,
      });

      return response;
    } catch (error) {
      this.observability.record({
        feature: 'WORK_NOTE_ASSISTANT',
        requestId: headers.requestId ?? null,
        organizationId,
        projectId: canonicalProjectId,
        actorId,
        contextType: 'WORK_NOTE',
        retrievalMs: null,
        modelMs: null,
        e2eMs: e2eTimer(),
        inputTokens: null,
        outputTokens: null,
        generationCalls: 0,
        modelConfig: null,
        disposition: null,
        failureCategory: this.classifyFailure(error),
        citationCount: 0,
        evidenceCount: 0,
        authzFilteredCount: 0,
      });
      throw error;
    }
  }

  async apply(
    headers: AiChatRequestHeaders,
    projectId: string,
    proposalId: string,
    input: WorkNoteApplyInput,
  ): Promise<WorkNoteApplyResponse> {
    this.featureFlags.assertEnabled('WORK_NOTE_ASSISTANT');

    const context = await this.contextResolver.resolve(headers, {
      feature: 'WORK_NOTE_ASSISTANT',
      projectId,
      contextType: 'WORK_NOTE',
      contextId: proposalId,
    });

    const proposal = this.proposalStore.requireOwnedWorkNoteProposal(
      proposalId,
      {
        userId: context.principal.userId,
        organizationId: context.organizationId,
        projectId: context.projectId,
      },
    );

    // Replay check on already-consumed proposal
    if (proposal.consumedByOperationId) {
      if (proposal.consumedByOperationId === input.operationId) {
        return proposal.consumedResult as WorkNoteApplyResponse;
      }
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'This proposal has already been applied. Generate a new proposal to make further changes.',
      });
    }

    // Confirm-time live task & note/draft ownership + live draft revision recheck (C07)
    await this.verifyTaskAndEntityOwnership({
      headers,
      context,
      taskId: proposal.taskId,
      noteId: proposal.noteId,
      draftId: proposal.draftId,
      expectedLiveDraftRevision: proposal.draftId
        ? proposal.baseDraftRevision
        : undefined,
    });

    // Strict stale draft revision & content hash check (rejects concurrent edits — never silently overwrites!)
    const liveDraftHash = computeWorkNoteContentHash(
      input.currentDraft,
      proposal.editorSchema,
    );
    if (
      input.expectedBaseDraftRevision !== proposal.baseDraftRevision ||
      input.currentDraftRevision !== proposal.baseDraftRevision ||
      input.currentContentHash !== proposal.baseContentHash ||
      liveDraftHash !== proposal.baseContentHash
    ) {
      throw new ConflictException({
        code: 'STALE_CONTEXT',
        message:
          'The draft changed after this proposal was generated. Review your edits or regenerate the proposal.',
      });
    }

    const selectedRefsRequested = input.selectedReferenceIds ?? [];
    if (
      input.selectedSectionIds.length === 0 &&
      selectedRefsRequested.length === 0 &&
      !input.applyTitle
    ) {
      throw validationError(
        'Select at least one section, reference, or title change to apply.',
      );
    }

    const refById = new Map(
      proposal.suggestedReferences.map((ref) => [ref.id, ref]),
    );
    const selectedReferences: WorkNoteSuggestedReference[] = [];
    for (const refId of selectedRefsRequested) {
      const ref = refById.get(refId);
      if (!ref) {
        throw validationError(`Unknown suggested reference ID "${refId}".`);
      }
      selectedReferences.push(ref);
    }

    // Confirm-time live re-authorization of explicitly selected references (C07, #171, #173)
    if (selectedReferences.length > 0) {
      await this.reauthorizeSelectedReferences(
        headers,
        context,
        selectedReferences,
      );
    }

    const mergedDraft = mergeSelectedWorkNoteChanges({
      currentDraft: input.currentDraft,
      editorSchema: proposal.editorSchema,
      language: proposal.language,
      proposalTitle: proposal.proposedTitle,
      applyTitle: Boolean(input.applyTitle),
      proposalSections: proposal.sections,
      selectedSectionIds: input.selectedSectionIds,
      selectedReferences,
    });

    const nextDraftPayload =
      proposal.editorSchema === 'v1_fields'
        ? { title: mergedDraft.title, ...mergedDraft.v1Fields }
        : {
            title: mergedDraft.title,
            contentMarkdown: mergedDraft.contentMarkdown,
          };

    const response: WorkNoteApplyResponse = {
      applied: true,
      proposalId: proposal.proposalId,
      nextDraftRevision: proposal.baseDraftRevision + 1,
      nextContentHash: computeWorkNoteContentHash(
        nextDraftPayload,
        proposal.editorSchema,
      ),
      appliedSectionIds: input.selectedSectionIds,
      appliedReferenceIds: selectedReferences.map((r) => r.id),
      mergedDraft,
      requiresExplicitSave: true,
    };

    this.proposalStore.markConsumed(proposal, input.operationId, response);
    return response;
  }

  async discard(
    headers: AiChatRequestHeaders,
    projectId: string,
    proposalId: string,
  ): Promise<ProposalDiscardResponse> {
    this.featureFlags.assertEnabled('WORK_NOTE_ASSISTANT');

    const context = await this.contextResolver.resolve(headers, {
      feature: 'WORK_NOTE_ASSISTANT',
      projectId,
      contextType: 'WORK_NOTE',
      contextId: proposalId,
    });

    this.proposalStore.requireOwnedWorkNoteProposal(proposalId, {
      userId: context.principal.userId,
      organizationId: context.organizationId,
      projectId: context.projectId,
    });
    this.proposalStore.deleteProposal(proposalId);

    return { discarded: true, proposalId };
  }

  private async reauthorizeSelectedReferences(
    headers: AiChatRequestHeaders,
    context: AiResolvedContext,
    selectedReferences: readonly WorkNoteSuggestedReference[],
  ): Promise<void> {
    const sagDocIds = Array.from(
      new Set(selectedReferences.map((r) => r.sagDocumentId)),
    );
    const versionMap = new Map<string, number>();
    for (const ref of selectedReferences) {
      if (ref.versionNo !== null && Number.isFinite(ref.versionNo)) {
        versionMap.set(ref.sagDocumentId, ref.versionNo);
      }
    }

    let resolvedMap;
    try {
      resolvedMap =
        await this.workNotesService.resolveContinuumSourcesBySagDocumentIds({
          organizationId: context.organizationId,
          projectId: context.projectId,
          sagDocumentIds: sagDocIds,
          sagVersionNosByDocumentId: versionMap,
          viewer: {
            userId: context.principal.userId,
            isLeader: context.principal.isLeader,
            isManager: context.principal.isManager,
            isProjectMember: true,
          },
        });
    } catch {
      throw new ServiceUnavailableException({
        code: 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE',
        message:
          'Unable to verify reference authorization right now. Please try again.',
      });
    }

    const nativeRefsToVerify: WorkNoteSuggestedReference[] = [];
    for (const ref of selectedReferences) {
      const outcome = resolvedMap.get(ref.sagDocumentId);
      if (!outcome || outcome.outcome === 'DENIED') {
        throw new ConflictException({
          code: 'STALE_CONTEXT',
          message:
            'One or more selected references are no longer authorized or were revoked.',
        });
      }
      if (outcome.outcome === 'AUTHORIZED') {
        const src = outcome.source;
        const upperStatus = src.status?.toUpperCase() ?? '';
        if (
          src.kind === 'WORK_NOTE' ||
          src.isRevoked ||
          BLOCKED_CONTINUUM_STATUSES.has(upperStatus) ||
          (upperStatus && upperStatus !== 'APPROVED')
        ) {
          throw new ConflictException({
            code: 'STALE_CONTEXT',
            message:
              'One or more selected references are no longer eligible approved knowledge.',
          });
        }
      } else {
        // NOT_CONTINUUM_SOURCE (native SAG upload): verify live via SAG search-only retrieval
        nativeRefsToVerify.push(ref);
      }
    }

    if (nativeRefsToVerify.length > 0) {
      for (const ref of nativeRefsToVerify) {
        const live = await this.evidenceService.retrieve(
          headers,
          context,
          ref.title || ref.heading || ref.sagDocumentId,
          { topK: 10 },
        );
        const stillLive = live.items.some(
          (item) =>
            item.sagDocumentId === ref.sagDocumentId &&
            item.documentVersionId === ref.documentVersionId,
        );
        if (!stillLive) {
          throw new ConflictException({
            code: 'STALE_CONTEXT',
            message:
              'Selected reference is no longer authorized in current project knowledge.',
          });
        }
      }
    }
  }

  private classifyFailure(
    error: unknown,
  ):
    | 'VALIDATION'
    | 'AUTHZ_DENIED'
    | 'FEATURE_DISABLED'
    | 'MODEL_UNAVAILABLE'
    | 'STALE_CONTEXT'
    | 'INTERNAL' {
    if (error instanceof ForbiddenException) return 'AUTHZ_DENIED';
    if (error instanceof ConflictException) return 'STALE_CONTEXT';
    if (
      error instanceof GatewayTimeoutException ||
      error instanceof ServiceUnavailableException
    ) {
      return 'MODEL_UNAVAILABLE';
    }
    if (error instanceof NotFoundException) {
      const resp = error.getResponse() as { code?: string };
      if (resp?.code === 'AI_FEATURE_DISABLED') return 'FEATURE_DISABLED';
      return 'AUTHZ_DENIED';
    }
    if (
      error instanceof SensitiveDataBlockedException ||
      (error instanceof Error && error.name === 'BadRequestException')
    ) {
      return 'VALIDATION';
    }
    return 'INTERNAL';
  }
}
