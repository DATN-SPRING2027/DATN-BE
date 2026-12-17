import { BadRequestException, Injectable } from '@nestjs/common';
import { AiChatService } from '../ai-chat.service';
import type { AiChatRequestHeaders } from '../ai-chat.types';
import type {
  AiContextInput,
  AiObjectContextInput,
  AiResolvedContext,
} from './shared-ai.types';

const MAX_CONTEXT_ID_LENGTH = 128;

/**
 * Server-side context resolver for all Wave 4 AI features (contract §2).
 * Never trusts FE-provided roles, org/project scope, or source lists.
 */
@Injectable()
export class AiContextResolver {
  constructor(private readonly aiChat: AiChatService) {}

  async resolve(
    headers: AiChatRequestHeaders,
    input: AiContextInput,
  ): Promise<AiResolvedContext> {
    let contextId: string | null = null;
    if (input.contextId !== undefined && input.contextId !== null) {
      if (typeof input.contextId !== 'string') {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: 'contextId must be a string.',
        });
      }
      const trimmed = input.contextId.trim();
      if (trimmed.length > MAX_CONTEXT_ID_LENGTH) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: `contextId must be at most ${MAX_CONTEXT_ID_LENGTH} characters.`,
        });
      }
      contextId = trimmed.length > 0 ? trimmed : null;
    }

    const resolved = await this.aiChat.resolveProjectPrincipal(
      headers,
      input.projectId,
    );

    return {
      feature: input.feature,
      requestId: headers.requestId?.trim() || null,
      principal: {
        userId: resolved.actorId,
        organizationId: resolved.organizationId,
        isProjectMember: true,
        isLeader: resolved.isLeader,
        isManager: resolved.isManager,
      },
      organizationId: resolved.organizationId,
      projectId: resolved.projectId,
      contextType: input.contextType,
      contextId,
      contextRevision: null,
      assignmentVersion: null,
      sourceScope: {
        level: 'PROJECT',
        projectIds: [resolved.projectId],
        preferTaskId: null,
        explicitSources: [],
      },
      resolvedAt: new Date().toISOString(),
    };
  }

  /**
   * Attaches feature-authorized object metadata (task/handover/draft revision,
   * assignment version, server-resolved explicit sources) without altering
   * principal or project scope.
   */
  withObjectContext(
    context: AiResolvedContext,
    objectCtx: AiObjectContextInput,
  ): AiResolvedContext {
    return {
      ...context,
      contextRevision:
        objectCtx.contextRevision !== undefined
          ? objectCtx.contextRevision
          : context.contextRevision,
      assignmentVersion:
        objectCtx.assignmentVersion !== undefined
          ? objectCtx.assignmentVersion
          : context.assignmentVersion,
      sourceScope: {
        ...context.sourceScope,
        preferTaskId:
          objectCtx.preferTaskId !== undefined
            ? objectCtx.preferTaskId
            : context.sourceScope.preferTaskId,
        explicitSources:
          objectCtx.explicitSources !== undefined
            ? [...objectCtx.explicitSources]
            : context.sourceScope.explicitSources,
      },
    };
  }
}
