import { Injectable, Optional } from '@nestjs/common';
import { AiChatService } from '../ai-chat.service';
import type { AiChatRequestHeaders } from '../ai-chat.types';
import { AiObservabilityService } from './ai-observability.service';
import type {
  AiEvidenceRequest,
  AiEvidenceResult,
  AiGroundedAnswerResult,
  AiResolvedContext,
} from './shared-ai.types';

/**
 * Shared authorized evidence retrieval & grounded synthesis facade (contract §4).
 * Always executes within the server-resolved project context — never organization-wide.
 */
@Injectable()
export class AiEvidenceService {
  constructor(
    private readonly aiChat: AiChatService,
    @Optional() private readonly observability?: AiObservabilityService,
  ) {}

  /**
   * Search-only authorized evidence retrieval (zero answer-generation LLM calls).
   */
  async retrieve(
    headers: AiChatRequestHeaders,
    context: AiResolvedContext,
    query: string,
    options?: AiEvidenceRequest,
  ): Promise<AiEvidenceResult> {
    return this.aiChat.searchKnowledgeEvidence(headers, {
      projectId: context.projectId,
      query,
      topK: options?.topK,
      asOf: options?.asOf,
      preferTaskId: context.sourceScope.preferTaskId,
      sourceTypes: options?.sourceTypes,
    });
  }

  /**
   * Grounded SAG synthesis without AI Chat thread creation/persistence.
   * Intersects citations with authorized evidence by exact `documentVersionId` (C05a)
   * and records token usage when present.
   */
  async groundedAnswer(
    headers: AiChatRequestHeaders,
    context: AiResolvedContext,
    query: string,
    options?: AiEvidenceRequest,
  ): Promise<AiGroundedAnswerResult> {
    const result = await this.aiChat.groundedSearchAnswer(headers, {
      projectId: context.projectId,
      query,
      topK: options?.topK,
      asOf: options?.asOf,
      preferTaskId: context.sourceScope.preferTaskId,
      sourceTypes: options?.sourceTypes,
    });
    if (this.observability && result.usage) {
      await this.observability.recordTokenUsage({
        organizationId: context.organizationId,
        projectId: context.projectId,
        userId: context.principal.userId,
        taskKind: 'ai_chat',
        inputTokens: result.usage.inputTokens,
        cacheReadTokens: result.usage.cachedTokens,
        outputTokens: result.usage.outputTokens,
        calls: result.usage.requests || 1,
        ...(context.requestId
          ? { dedupeKey: `${context.feature}:${context.requestId}` }
          : {}),
      });
    }
    return result;
  }
}
