import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { AiChatCitationDto, AiChatRequestHeaders } from '../ai-chat.types';
import {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiObservabilityService,
  buildSharedAiResponse,
  citationFromEvidence,
  contextIdentity,
  type AiContinuumSourceRef,
  type AiEvidenceItem,
  type AiFailureCategory,
  type AiGroundedAnswerResult,
  type AiLimitationCode,
  type AiReasonCode,
  type AiResolvedContext,
  type AiSuggestedAction,
} from '../shared-ai';
import {
  TaskAssistantContextService,
  type ResolvedTaskAssistantBundle,
} from './task-assistant-context.service';
import {
  TASK_ASSISTANT_MAX_QUESTION_LENGTH,
  buildForbiddenActionMessage,
  buildGreetingSection,
  buildOperationalFactsSection,
  buildUserProvidedRefs,
  classifyTaskAssistantForbiddenAction,
  classifyTaskAssistantIntent,
  computeLimitations,
  detectTaskAssistantLanguage,
  extractSafeSearchKeywordsFromTitle,
  isTaskAssistantGreeting,
  shouldRunBoundedSearchFallback,
  type TaskAssistantLanguage,
} from './task-assistant.policy';
import {
  TASK_ASSISTANT_SUGGESTED_QUESTIONS,
  type AskTaskAssistantRequestBody,
  type TaskAssistantAnswerSection,
  type TaskAssistantCompactContextDto,
  type TaskAssistantContextDto,
  type TaskAssistantHandoverRelation,
  type TaskAssistantResponseDto,
} from './task-assistant.types';

const PRIMARY_TOP_K = 8;
const FALLBACK_TOP_K = 5;

function errorCodeFromException(err: unknown): string | null {
  if (!(err instanceof HttpException)) return null;
  const response = err.getResponse();
  if (typeof response === 'object' && response !== null && 'code' in response) {
    const code = (response as { code?: unknown }).code;
    return typeof code === 'string' ? code : null;
  }
  return null;
}

function classifyFailureCategory(err: unknown): AiFailureCategory {
  const code = errorCodeFromException(err);
  if (code === 'AI_FEATURE_DISABLED') return 'FEATURE_DISABLED';
  if (code === 'VALIDATION_FAILED') return 'VALIDATION';
  if (code === 'STALE_CONTEXT') return 'STALE_CONTEXT';
  if (code === 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE') {
    return 'AUTHORIZATION_UNAVAILABLE';
  }
  if (code === 'AI_ENGINE_UNAVAILABLE') return 'ENGINE_UNAVAILABLE';
  if (code === 'AI_MODEL_UNAVAILABLE') return 'MODEL_UNAVAILABLE';
  if (err instanceof HttpException) {
    const status = err.getStatus();
    if (status === 401 || status === 403 || status === 404) {
      return 'AUTHZ_DENIED';
    }
    if (status === 400 || status === 422) return 'VALIDATION';
    if (status === 409) return 'STALE_CONTEXT';
  }
  return 'INTERNAL';
}

function toCompactContext(
  bundle: ResolvedTaskAssistantBundle,
): TaskAssistantCompactContextDto {
  return {
    taskId: bundle.task.id,
    taskKey: bundle.task.key,
    taskTitle: bundle.task.title,
    status: bundle.task.status,
    priority: bundle.task.priority,
    assigneeId: bundle.task.assigneeId,
    assigneeName: bundle.task.assigneeName,
    dueDate: bundle.task.dueDate,
    version: bundle.task.version,
    updatedAt: bundle.task.updatedAt,
    handoverCount: bundle.handoverRelations.length,
    linkedSourcesCount: bundle.linkedSources.length,
    unreviewedNotesCount: bundle.unreviewedNotesCount,
  };
}

/**
 * Deterministic BE-constructed suggested actions using ONLY server-authorized IDs (C05b).
 * Never parses URLs or actions from model output.
 */
function buildDeterministicSuggestedActions(input: {
  taskId: string;
  handoverRelations: readonly TaskAssistantHandoverRelation[];
  linkedSources: readonly AiContinuumSourceRef[];
  evidence: readonly AiEvidenceItem[];
  forbiddenAction: boolean;
}): readonly AiSuggestedAction[] {
  const actions: AiSuggestedAction[] = [];
  const seen = new Set<string>();
  const push = (action: AiSuggestedAction) => {
    const key = `${action.kind}:${action.targetId}`;
    if (seen.has(key)) return;
    seen.add(key);
    actions.push(action);
  };

  if (input.forbiddenAction) {
    push({
      kind: 'START_EXISTING_WORKFLOW',
      targetId: input.taskId,
      label: 'Open Task Detail workflow',
      requiresUserAction: true,
    });
  }

  for (const handover of input.handoverRelations.slice(0, 2)) {
    push({
      kind: 'OPEN_HANDOVER',
      targetId: handover.id,
      label: handover.title,
      requiresUserAction: true,
    });
  }

  for (const item of input.evidence.slice(0, 3)) {
    if (item.continuumSource && item.continuumSource.kind !== 'WORK_NOTE') {
      push({
        kind: 'OPEN_SOURCE',
        targetId: item.continuumSource.id,
        label:
          item.continuumSource.title ??
          item.documentName ??
          item.continuumSource.id,
        requiresUserAction: true,
      });
    }
  }

  for (const source of input.linkedSources.slice(0, 3)) {
    if (source.kind === 'WORK_NOTE') continue;
    push({
      kind: 'OPEN_SOURCE',
      targetId: source.id,
      label: source.title ?? source.id,
      requiresUserAction: true,
    });
  }

  return actions.slice(0, 6);
}

function combineSectionsIntoMarkdown(
  sections: readonly TaskAssistantAnswerSection[],
): string {
  return sections
    .map((s) => s.content.trim())
    .filter((text) => text.length > 0)
    .join('\n\n');
}

/**
 * G12 Contextual Task AI Assistant orchestration service (§12, SHARED_AI_CONTRACT_V1 v1.1).
 *
 * Security & provenance guarantees:
 * - Server-resolved ACTIVE project membership + live Task object authorization on every call.
 * - Strict separation between OPERATIONAL_FACT (MongoDB, never SAG-cited) and
 *   VERIFIED_KNOWLEDGE (eligible SAG evidence with exact version citations).
 * - User's question ONLY is passed to SAG grounded synthesis (C11, T-G12-02, T-G12-04).
 * - Strictly read-only: deterministic write refusal before any model call (C05d, G12-R07).
 * - Zero AI Chat thread creation or cross-task persistence (T-G12-05).
 */
@Injectable()
export class TaskAssistantService {
  constructor(
    private readonly featureFlags: AiFeatureFlagsService,
    private readonly contextResolver: AiContextResolver,
    private readonly taskContextService: TaskAssistantContextService,
    private readonly evidenceService: AiEvidenceService,
    private readonly observability: AiObservabilityService,
  ) {}

  async getContext(
    headers: AiChatRequestHeaders,
    projectId: string,
    taskId: string,
  ): Promise<TaskAssistantContextDto> {
    const stopTimer = this.observability.startTimer();
    let resolvedContext: AiResolvedContext | null = null;
    try {
      this.featureFlags.assertEnabled('TASK_ASSISTANT');
      const baseContext = await this.contextResolver.resolve(headers, {
        feature: 'TASK_ASSISTANT',
        projectId,
        contextType: 'TASK',
        contextId: taskId,
      });
      resolvedContext = baseContext;

      const bundle = await this.taskContextService.resolveAuthorizedTaskContext(
        headers,
        baseContext,
        taskId,
      );
      resolvedContext = bundle.context;

      this.observability.record({
        feature: 'TASK_ASSISTANT',
        requestId: bundle.context.requestId,
        organizationId: bundle.context.organizationId,
        projectId: bundle.context.projectId,
        actorId: bundle.context.principal.userId,
        contextType: 'TASK',
        retrievalMs: null,
        modelMs: null,
        e2eMs: stopTimer(),
        inputTokens: null,
        outputTokens: null,
        generationCalls: 0,
        modelConfig: null,
        disposition: 'context_resolved',
        failureCategory: 'NONE',
        citationCount: 0,
        evidenceCount: bundle.linkedSources.length,
        authzFilteredCount: 0,
      });

      return {
        requestId: bundle.context.requestId,
        context: contextIdentity(bundle.context),
        task: bundle.task,
        handoverRelations: bundle.handoverRelations,
        linkedSources: bundle.linkedSources,
        unreviewedNotesCount: bundle.unreviewedNotesCount,
        operationalRefs: bundle.operationalRefs,
        suggestedQuestions: TASK_ASSISTANT_SUGGESTED_QUESTIONS,
      };
    } catch (err) {
      this.recordError(resolvedContext, headers, projectId, stopTimer(), err);
      throw err;
    }
  }

  async ask(
    headers: AiChatRequestHeaders,
    projectId: string,
    taskId: string,
    body: AskTaskAssistantRequestBody,
  ): Promise<TaskAssistantResponseDto> {
    const stopTimer = this.observability.startTimer();
    let resolvedContext: AiResolvedContext | null = null;

    try {
      this.featureFlags.assertEnabled('TASK_ASSISTANT');

      const question = this.parseQuestion(body);
      const expectedContextRevision =
        typeof body?.expectedContextRevision === 'string' &&
        body.expectedContextRevision.trim().length > 0
          ? body.expectedContextRevision.trim()
          : null;
      const strictRevisionCheck = body?.strictRevisionCheck === true;

      const baseContext = await this.contextResolver.resolve(headers, {
        feature: 'TASK_ASSISTANT',
        projectId,
        contextType: 'TASK',
        contextId: taskId,
      });
      resolvedContext = baseContext;

      const bundle = await this.taskContextService.resolveAuthorizedTaskContext(
        headers,
        baseContext,
        taskId,
      );
      resolvedContext = bundle.context;

      const contextRefreshed = Boolean(
        expectedContextRevision &&
        expectedContextRevision !== bundle.context.contextRevision,
      );
      if (strictRevisionCheck && contextRefreshed) {
        throw new ConflictException({
          code: 'STALE_CONTEXT',
          message:
            'Task context has changed since last viewed. Refresh and ask again.',
          details: {
            currentContextRevision: bundle.context.contextRevision,
          },
        });
      }

      const questionLang = detectTaskAssistantLanguage(question);

      const userProvidedRefs = buildUserProvidedRefs({
        question,
        unreviewedNotesCount: bundle.unreviewedNotesCount,
      });

      // 1. Deterministic write / approval / transfer refusal (C05d, G12-R07)
      const writeGuard = classifyTaskAssistantForbiddenAction(question);
      if (writeGuard.forbidden) {
        const refusalSection: TaskAssistantAnswerSection = {
          provenance: 'OPERATIONAL_FACT',
          titleKey: 'actionRefused',
          content: buildForbiddenActionMessage(
            writeGuard.category,
            bundle.task.key,
            questionLang,
          ),
          citationNumbers: [],
        };
        const suggestedActions = buildDeterministicSuggestedActions({
          taskId: bundle.task.id,
          handoverRelations: bundle.handoverRelations,
          linkedSources: bundle.linkedSources,
          evidence: [],
          forbiddenAction: true,
        });
        const shared = buildSharedAiResponse({
          context: bundle.context,
          answer: refusalSection.content,
          answerDisposition: 'pure_abstention',
          citations: [],
          evidence: [],
          operationalRefs: bundle.operationalRefs,
          userProvidedRefs,
          limitations: computeLimitations({
            unreviewedNotesCount: bundle.unreviewedNotesCount,
            hasMissingOperationalInfo: false,
            operationalOnly: true,
            hasVerifiedEvidence: false,
            modelUnavailable: false,
          }),
          suggestedActions,
          reasonCode: 'ACTION_NOT_PERMITTED_FOR_AI',
          revokedBySecurityGuard: false,
          degraded: false,
        });
        this.observability.record({
          feature: 'TASK_ASSISTANT',
          requestId: bundle.context.requestId,
          organizationId: bundle.context.organizationId,
          projectId: bundle.context.projectId,
          actorId: bundle.context.principal.userId,
          contextType: 'TASK',
          retrievalMs: null,
          modelMs: null,
          e2eMs: stopTimer(),
          inputTokens: null,
          outputTokens: null,
          generationCalls: 0,
          modelConfig: null,
          disposition: 'action_refused',
          failureCategory: 'NONE',
          citationCount: 0,
          evidenceCount: 0,
          authzFilteredCount: 0,
        });
        return {
          ...shared,
          sections: [refusalSection],
          taskContext: toCompactContext(bundle),
          linkedSources: bundle.linkedSources,
          contextRefreshed,
        };
      }

      // 1b. Natural greeting / conversational acknowledgement (0 SAG calls, 0 LLM calls)
      if (isTaskAssistantGreeting(question)) {
        const greetingSection = buildGreetingSection({
          question,
          task: bundle.task,
        });
        const shared = buildSharedAiResponse({
          context: bundle.context,
          answer: greetingSection.content,
          answerDisposition: 'answered',
          citations: [],
          evidence: [],
          operationalRefs: bundle.operationalRefs,
          userProvidedRefs,
          limitations: computeLimitations({
            unreviewedNotesCount: bundle.unreviewedNotesCount,
            hasMissingOperationalInfo: false,
            operationalOnly: true,
            hasVerifiedEvidence: false,
            modelUnavailable: false,
          }),
          suggestedActions: [],
          reasonCode: null,
          revokedBySecurityGuard: false,
          degraded: false,
        });
        this.observability.record({
          feature: 'TASK_ASSISTANT',
          requestId: bundle.context.requestId,
          organizationId: bundle.context.organizationId,
          projectId: bundle.context.projectId,
          actorId: bundle.context.principal.userId,
          contextType: 'TASK',
          retrievalMs: 0,
          modelMs: 0,
          e2eMs: stopTimer(),
          inputTokens: null,
          outputTokens: null,
          generationCalls: 0,
          modelConfig: null,
          disposition: shared.answerDisposition,
          failureCategory: 'NONE',
          citationCount: 0,
          evidenceCount: 0,
          authzFilteredCount: 0,
        });
        return {
          ...shared,
          sections: [greetingSection],
          taskContext: toCompactContext(bundle),
          linkedSources: bundle.linkedSources,
          contextRefreshed,
        };
      }

      // 2. Deterministic intent routing
      const intent = classifyTaskAssistantIntent(question);
      const operational =
        intent === 'KNOWLEDGE_ONLY'
          ? null
          : buildOperationalFactsSection({
              question,
              task: bundle.task,
              handoverRelations: bundle.handoverRelations,
              linkedSources: bundle.linkedSources,
            });

      // 3. Pure operational questions → MongoDB facts only, 0 SAG calls, 0 LLM calls, 0 SAG citations
      if (intent === 'OPERATIONAL_ONLY' && operational) {
        const sections: TaskAssistantAnswerSection[] = [operational.section];
        if (bundle.unreviewedNotesCount > 0) {
          sections.push(
            this.buildUnreviewedExcludedSection(
              bundle.unreviewedNotesCount,
              questionLang,
            ),
          );
        }
        const suggestedActions = buildDeterministicSuggestedActions({
          taskId: bundle.task.id,
          handoverRelations: bundle.handoverRelations,
          linkedSources: bundle.linkedSources,
          evidence: [],
          forbiddenAction: false,
        });
        const shared = buildSharedAiResponse({
          context: bundle.context,
          answer: combineSectionsIntoMarkdown(sections),
          answerDisposition: 'answered',
          citations: [],
          evidence: [],
          operationalRefs: bundle.operationalRefs,
          userProvidedRefs,
          limitations: computeLimitations({
            unreviewedNotesCount: bundle.unreviewedNotesCount,
            hasMissingOperationalInfo: operational.hasMissingInfo,
            operationalOnly: true,
            hasVerifiedEvidence: false,
            modelUnavailable: false,
          }),
          suggestedActions,
          reasonCode: null,
          revokedBySecurityGuard: false,
          degraded: false,
        });
        this.observability.record({
          feature: 'TASK_ASSISTANT',
          requestId: bundle.context.requestId,
          organizationId: bundle.context.organizationId,
          projectId: bundle.context.projectId,
          actorId: bundle.context.principal.userId,
          contextType: 'TASK',
          retrievalMs: 0,
          modelMs: 0,
          e2eMs: stopTimer(),
          inputTokens: null,
          outputTokens: null,
          generationCalls: 0,
          modelConfig: null,
          disposition: shared.answerDisposition,
          failureCategory: 'NONE',
          citationCount: 0,
          evidenceCount: 0,
          authzFilteredCount: 0,
        });
        return {
          ...shared,
          sections,
          taskContext: toCompactContext(bundle),
          linkedSources: bundle.linkedSources,
          contextRefreshed,
        };
      }

      // 4. Verified knowledge retrieval + grounded synthesis (C11/T-G12-02/T-G12-04: user question ONLY)
      let grounded: AiGroundedAnswerResult | null = null;
      let fallbackEvidence: readonly AiEvidenceItem[] = [];
      let fallbackReasonCode: AiReasonCode | null = null;
      let modelUnavailable = false;
      let retrievalMs: number | null = null;
      let modelMs: number | null = null;
      let authzFilteredCount = 0;
      let generationCalls = 0;

      try {
        generationCalls = 1;
        grounded = await this.evidenceService.groundedAnswer(
          headers,
          bundle.context,
          question,
          { topK: PRIMARY_TOP_K },
        );
        retrievalMs = grounded.timings.retrievalMs;
        modelMs = grounded.timings.modelMs;
        authzFilteredCount += grounded.authzFilteredCount;
      } catch (err) {
        const code = errorCodeFromException(err);
        if (code === 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE') {
          throw err;
        }
        // Provider/engine degradation: attempt deterministic 0-LLM search-only retrieval
        modelUnavailable = true;
        generationCalls = 0;
        try {
          const searchFallback = await this.evidenceService.retrieve(
            headers,
            bundle.context,
            question,
            { topK: FALLBACK_TOP_K },
          );
          retrievalMs = searchFallback.timings.retrievalMs;
          authzFilteredCount += searchFallback.authzFilteredCount;
          if (searchFallback.disposition === 'WITHHELD') {
            return this.buildRevokedResponse({
              bundle,
              userProvidedRefs,
              contextRefreshed,
              retrievalMs,
              modelMs,
              e2eMs: stopTimer(),
              generationCalls: 0,
              authzFilteredCount,
            });
          }
          fallbackEvidence = searchFallback.items;
          fallbackReasonCode = 'AI_MODEL_UNAVAILABLE';
        } catch (retrieveErr) {
          const retrieveCode = errorCodeFromException(retrieveErr);
          if (retrieveCode === 'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE') {
            throw retrieveErr;
          }
          if (intent === 'KNOWLEDGE_ONLY') {
            throw new ServiceUnavailableException({
              code: 'AI_ENGINE_UNAVAILABLE',
              message: 'Knowledge retrieval service is currently unavailable.',
            });
          }
          fallbackReasonCode = 'AI_MODEL_UNAVAILABLE';
        }
      }

      // 5. Strict fail-closed handling on in-flight revocation / unauthorized citation
      if (grounded?.revokedBySecurityGuard) {
        return this.buildRevokedResponse({
          bundle,
          userProvidedRefs,
          contextRefreshed,
          retrievalMs,
          modelMs,
          e2eMs: stopTimer(),
          generationCalls,
          authzFilteredCount,
          usage: grounded.usage,
          modelConfig: grounded.modelConfig,
        });
      }

      let evidence: readonly AiEvidenceItem[] =
        grounded?.evidence ?? fallbackEvidence;
      let citations: readonly AiChatCitationDto[] = grounded?.citations ?? [];
      let knowledgeText = grounded?.answer?.trim() ?? '';
      let reasonCode: AiReasonCode | null =
        grounded?.reasonCode ?? fallbackReasonCode;

      if (reasonCode === 'AI_MODEL_UNAVAILABLE') {
        modelUnavailable = true;
      }

      // 6. Bounded 0-LLM search-only expansion (§12.5 step 3) when primary grounded search returned 0 evidence
      if (
        !modelUnavailable &&
        evidence.length === 0 &&
        citations.length === 0 &&
        shouldRunBoundedSearchFallback(question, intent)
      ) {
        const keywords = extractSafeSearchKeywordsFromTitle(bundle.task.title);
        if (
          keywords.length >= 3 &&
          keywords.toLowerCase() !== question.toLowerCase()
        ) {
          try {
            const expanded = await this.evidenceService.retrieve(
              headers,
              bundle.context,
              keywords,
              { topK: FALLBACK_TOP_K },
            );
            authzFilteredCount += expanded.authzFilteredCount;
            if (expanded.disposition === 'WITHHELD') {
              return this.buildRevokedResponse({
                bundle,
                userProvidedRefs,
                contextRefreshed,
                retrievalMs,
                modelMs,
                e2eMs: stopTimer(),
                generationCalls,
                authzFilteredCount,
                usage: grounded?.usage ?? null,
                modelConfig: grounded?.modelConfig ?? null,
              });
            }
            if (expanded.items.length > 0) {
              evidence = expanded.items;
              citations = expanded.items.map((item, idx) =>
                citationFromEvidence(item, idx + 1, bundle.context.projectId),
              );
            }
          } catch (expandErr) {
            if (
              errorCodeFromException(expandErr) ===
              'KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE'
            ) {
              throw expandErr;
            }
          }
        }
      }

      // 7. Assemble distinct provenance sections
      const sections: TaskAssistantAnswerSection[] = [];
      if (operational) {
        sections.push(operational.section);
      }

      const verifiedCitationNumbers = citations.map((c) => c.number);
      if (knowledgeText.length > 0 && citations.length > 0) {
        sections.push({
          provenance: 'VERIFIED_KNOWLEDGE',
          titleKey: 'verifiedKnowledge',
          content: knowledgeText,
          citationNumbers: verifiedCitationNumbers,
        });
      } else if (evidence.length > 0) {
        // Model unavailable or bounded search-only fallback found eligible project sources
        if (citations.length === 0) {
          citations = evidence.map((item, idx) =>
            citationFromEvidence(item, idx + 1, bundle.context.projectId),
          );
        }
        const docLines = evidence.slice(0, 5).map((item, idx) => {
          const title =
            item.continuumSource?.title ??
            item.documentName ??
            item.sagDocumentId;
          const versionTag =
            item.versionNo !== null ? ` v${item.versionNo}` : '';
          const sectionTag = item.heading ? ` — ${item.heading}` : '';
          return `- [${idx + 1}] **${title}${versionTag}**${sectionTag}: ${item.snippet}`;
        });
        knowledgeText = modelUnavailable
          ? questionLang === 'vi'
            ? `Dịch vụ tổng hợp AI tạm thời gián đoạn; dưới đây là các nguồn tài liệu đã duyệt trong dự án khớp với câu hỏi của bạn:\n${docLines.join('\n')}`
            : `Answer synthesis is temporarily unavailable; here are the verified, authorized Project sources matching your question:\n${docLines.join('\n')}`
          : questionLang === 'vi'
            ? `Các tài liệu đã phê duyệt trong dự án liên quan tới công việc này:\n${docLines.join('\n')}`
            : `Relevant verified, authorized Project sources found for this Task:\n${docLines.join('\n')}`;
        sections.push({
          provenance: 'VERIFIED_KNOWLEDGE',
          titleKey: 'verifiedKnowledge',
          content: knowledgeText,
          citationNumbers: citations.map((c) => c.number),
        });
      } else {
        const missingMsg = modelUnavailable
          ? questionLang === 'vi'
            ? 'Dịch vụ tổng hợp tri thức tạm thời không khả dụng và chưa tìm thấy thêm tài liệu phù hợp trong dự án.'
            : 'Verified knowledge synthesis is temporarily unavailable and no additional Project sources were retrieved.'
          : questionLang === 'vi'
            ? 'Chưa có tài liệu đã phê duyệt nào trong dự án ghi nhận thêm thông tin cho câu hỏi này.'
            : 'No authorized, eligible verified knowledge in this Project documents an answer to this question.';
        sections.push({
          provenance: 'VERIFIED_KNOWLEDGE',
          titleKey: 'missingInfo',
          content: missingMsg,
          citationNumbers: [],
        });
        if (!reasonCode) {
          reasonCode = 'NO_AUTHORIZED_EVIDENCE';
        }
      }

      if (bundle.unreviewedNotesCount > 0) {
        sections.push(
          this.buildUnreviewedExcludedSection(
            bundle.unreviewedNotesCount,
            questionLang,
          ),
        );
      }

      const hasVerifiedSupport = citations.length > 0 || evidence.length > 0;
      const answerDisposition =
        intent === 'KNOWLEDGE_ONLY'
          ? knowledgeText.length > 0 && citations.length > 0
            ? (grounded?.disposition ?? 'answered')
            : 'pure_abstention'
          : hasVerifiedSupport
            ? knowledgeText.length > 0 && !modelUnavailable
              ? 'answered'
              : 'partial_answered'
            : 'partial_answered';

      const baseLimitations: AiLimitationCode[] = [];
      if (evidence.length >= PRIMARY_TOP_K) {
        baseLimitations.push('EVIDENCE_TRUNCATED');
      }

      const suggestedActions = buildDeterministicSuggestedActions({
        taskId: bundle.task.id,
        handoverRelations: bundle.handoverRelations,
        linkedSources: bundle.linkedSources,
        evidence,
        forbiddenAction: false,
      });

      const shared = buildSharedAiResponse({
        context: bundle.context,
        answer: combineSectionsIntoMarkdown(sections),
        answerDisposition,
        citations,
        evidence,
        operationalRefs: bundle.operationalRefs,
        userProvidedRefs,
        limitations: computeLimitations({
          baseLimitations,
          unreviewedNotesCount: bundle.unreviewedNotesCount,
          hasMissingOperationalInfo: operational?.hasMissingInfo ?? false,
          operationalOnly: false,
          hasVerifiedEvidence: hasVerifiedSupport,
          modelUnavailable,
        }),
        suggestedActions,
        reasonCode:
          answerDisposition === 'answered' && !modelUnavailable
            ? null
            : reasonCode,
        revokedBySecurityGuard: false,
        degraded: Boolean(grounded?.degraded || modelUnavailable),
      });

      this.observability.record({
        feature: 'TASK_ASSISTANT',
        requestId: bundle.context.requestId,
        organizationId: bundle.context.organizationId,
        projectId: bundle.context.projectId,
        actorId: bundle.context.principal.userId,
        contextType: 'TASK',
        retrievalMs,
        modelMs,
        e2eMs: stopTimer(),
        inputTokens: grounded?.usage?.inputTokens ?? null,
        outputTokens: grounded?.usage?.outputTokens ?? null,
        generationCalls,
        modelConfig: grounded?.modelConfig ?? null,
        disposition: shared.answerDisposition,
        failureCategory: modelUnavailable ? 'MODEL_UNAVAILABLE' : 'NONE',
        citationCount: shared.citations.length,
        evidenceCount: shared.evidence.length,
        authzFilteredCount,
      });

      return {
        ...shared,
        sections,
        taskContext: toCompactContext(bundle),
        linkedSources: bundle.linkedSources,
        contextRefreshed,
      };
    } catch (err) {
      this.recordError(resolvedContext, headers, projectId, stopTimer(), err);
      throw err;
    }
  }

  private parseQuestion(body: AskTaskAssistantRequestBody): string {
    if (
      !body ||
      typeof body !== 'object' ||
      typeof body.question !== 'string'
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'question is required and must be a string.',
      });
    }
    const trimmed = body.question.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > TASK_ASSISTANT_MAX_QUESTION_LENGTH
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: `question must be between 1 and ${TASK_ASSISTANT_MAX_QUESTION_LENGTH} characters.`,
      });
    }
    return trimmed;
  }

  private buildUnreviewedExcludedSection(
    count: number,
    lang: TaskAssistantLanguage = 'en',
  ): TaskAssistantAnswerSection {
    return {
      provenance: 'UNREVIEWED_CONTENT',
      titleKey: 'unreviewedExcluded',
      content:
        lang === 'vi'
          ? `Công việc này có ${count} ghi chú công việc (Task Note) chưa qua phê duyệt, nên được loại trừ khỏi các quyết định kỹ thuật đã kiểm chứng.`
          : `${count} Task Note(s) exist on this Task. Task Notes are unreviewed operational notes (not approved knowledge) and are excluded from verified technical decisions.`,
      citationNumbers: [],
    };
  }

  private buildRevokedResponse(input: {
    bundle: ResolvedTaskAssistantBundle;
    userProvidedRefs: ReturnType<typeof buildUserProvidedRefs>;
    contextRefreshed: boolean;
    retrievalMs: number | null;
    modelMs: number | null;
    e2eMs: number;
    generationCalls: number;
    authzFilteredCount: number;
    usage?: AiGroundedAnswerResult['usage'];
    modelConfig?: string | null;
  }): TaskAssistantResponseDto {
    const shared = buildSharedAiResponse({
      context: input.bundle.context,
      answer: '',
      answerDisposition: 'pure_abstention',
      citations: [],
      evidence: [],
      operationalRefs: input.bundle.operationalRefs,
      userProvidedRefs: input.userProvidedRefs,
      limitations: computeLimitations({
        unreviewedNotesCount: input.bundle.unreviewedNotesCount,
        hasMissingOperationalInfo: false,
        operationalOnly: false,
        hasVerifiedEvidence: false,
        modelUnavailable: false,
      }),
      suggestedActions: [],
      reasonCode: 'SOURCE_REVOKED',
      revokedBySecurityGuard: true,
      degraded: true,
    });

    this.observability.record({
      feature: 'TASK_ASSISTANT',
      requestId: input.bundle.context.requestId,
      organizationId: input.bundle.context.organizationId,
      projectId: input.bundle.context.projectId,
      actorId: input.bundle.context.principal.userId,
      contextType: 'TASK',
      retrievalMs: input.retrievalMs,
      modelMs: input.modelMs,
      e2eMs: input.e2eMs,
      inputTokens: input.usage?.inputTokens ?? null,
      outputTokens: input.usage?.outputTokens ?? null,
      generationCalls: input.generationCalls,
      modelConfig: input.modelConfig ?? null,
      disposition: 'pure_abstention',
      failureCategory: 'SOURCE_REVOKED',
      citationCount: 0,
      evidenceCount: 0,
      authzFilteredCount: input.authzFilteredCount,
    });

    return {
      ...shared,
      sections: [],
      taskContext: toCompactContext(input.bundle),
      linkedSources: input.bundle.linkedSources,
      contextRefreshed: input.contextRefreshed,
    };
  }

  private recordError(
    context: AiResolvedContext | null,
    headers: AiChatRequestHeaders,
    projectId: string,
    e2eMs: number,
    err: unknown,
  ): void {
    this.observability.record({
      feature: 'TASK_ASSISTANT',
      requestId: context?.requestId ?? headers.requestId ?? null,
      organizationId: context?.organizationId ?? null,
      projectId: context?.projectId ?? (projectId || null),
      actorId: context?.principal.userId ?? null,
      contextType: 'TASK',
      retrievalMs: null,
      modelMs: null,
      e2eMs,
      inputTokens: null,
      outputTokens: null,
      generationCalls: 0,
      modelConfig: null,
      disposition: null,
      failureCategory: classifyFailureCategory(err),
      citationCount: 0,
      evidenceCount: 0,
      authzFilteredCount: 0,
    });
  }
}
