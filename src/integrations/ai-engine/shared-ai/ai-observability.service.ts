import { Injectable, Logger, Optional } from '@nestjs/common';
import { AiTokenUsageService } from '../ai-token-usage.service';
import type { AiTokenUsageTaskKind } from '../ai-token-usage.types';
import type { AiObservationEvent } from './shared-ai.types';

/**
 * Shared structured observability for Wave 4 AI features (contract §8).
 * Strictly allowlists safe metadata fields so query text, answers, snippets,
 * source titles, drafts, and credentials can NEVER be logged.
 */
@Injectable()
export class AiObservabilityService {
  private readonly logger = new Logger(AiObservabilityService.name);

  constructor(@Optional() private readonly tokenUsage?: AiTokenUsageService) {}

  startTimer(): () => number {
    const startedAt = Date.now();
    return () => Math.max(0, Date.now() - startedAt);
  }

  record(event: AiObservationEvent): void {
    const safePayload = {
      event: 'ai_feature_event',
      feature: event.feature,
      requestId: event.requestId,
      organizationId: event.organizationId,
      projectId: event.projectId,
      actorId: event.actorId,
      contextType: event.contextType,
      retrievalMs: event.retrievalMs,
      modelMs: event.modelMs,
      e2eMs: event.e2eMs,
      inputTokens: event.inputTokens,
      outputTokens: event.outputTokens,
      generationCalls: event.generationCalls,
      modelConfig: event.modelConfig,
      disposition: event.disposition,
      failureCategory: event.failureCategory,
      citationCount: event.citationCount,
      evidenceCount: event.evidenceCount,
      authzFilteredCount: event.authzFilteredCount,
    };
    this.logger.log(JSON.stringify(safePayload));
  }

  async recordTokenUsage(input: {
    organizationId: string;
    projectId: string | null;
    userId: string;
    taskKind?: AiTokenUsageTaskKind;
    inputTokens: number;
    cacheReadTokens?: number;
    outputTokens: number;
    calls?: number;
    dedupeKey?: string;
  }): Promise<void> {
    if (!this.tokenUsage) return;
    if (
      input.inputTokens <= 0 &&
      input.outputTokens <= 0 &&
      (input.calls ?? 0) <= 0
    ) {
      return;
    }
    try {
      await this.tokenUsage.recordUsageEvent({
        organizationId: input.organizationId,
        projectId: input.projectId,
        userId: input.userId,
        taskKind: input.taskKind ?? 'ai_chat',
        inputTokens: input.inputTokens,
        cacheReadTokens: input.cacheReadTokens ?? 0,
        outputTokens: input.outputTokens,
        calls: input.calls ?? 1,
        ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
      });
    } catch {
      // Telemetry failure must never break the user response.
    }
  }
}
