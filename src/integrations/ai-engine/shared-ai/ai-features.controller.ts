import { Controller, Get, Header, Param, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AiContextResolver } from './ai-context.resolver';
import { AiFeatureFlagsService } from './ai-feature-flags.service';
import { readAiRequestHeaders } from './ai-request-headers';
import type { AiFeatureAvailabilityDto } from './shared-ai.types';

/**
 * FE feature availability discovery endpoint (contract §7, #143/#145).
 * Authenticated + ACTIVE project membership verified server-side; no `NEXT_PUBLIC_AI_*` flags.
 */
@Controller('ai-chat')
export class AiFeaturesController {
  constructor(
    private readonly contextResolver: AiContextResolver,
    private readonly featureFlags: AiFeatureFlagsService,
  ) {}

  @Get('projects/:projectId/ai-features')
  @Header('Cache-Control', 'no-store')
  async getProjectFeatureAvailability(
    @Req() request: Request & { requestId?: string },
    @Param('projectId') projectId: string,
  ): Promise<AiFeatureAvailabilityDto> {
    const headers = readAiRequestHeaders(request);
    const context = await this.contextResolver.resolve(headers, {
      feature: 'KNOWLEDGE_SEARCH',
      projectId,
      contextType: 'PROJECT',
    });
    return {
      projectId: context.projectId,
      features: this.featureFlags.getAllFlags(),
    };
  }
}
