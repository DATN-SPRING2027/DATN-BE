import { Module } from '@nestjs/common';
import { IamModule } from '../../services/iam/iam.module';
import { CaptureModule } from '../../services/capture/capture.module';
import { AiChatController } from './ai-chat.controller';
import { AiChatService } from './ai-chat.service';
import { AiConflictsController } from './ai-conflicts.controller';
import { AiEngineController } from './ai-engine.controller';
import { AiEngineAuthController } from './ai-engine-auth.controller';
import { AI_ENGINE_CLIENT } from './ai-engine.port';
import { HttpAiEngineClient } from './http-ai-engine.client';
import { PlatformAiFeedbackController } from './platform-ai-feedback.controller';
import { AiTokenUsageController } from './ai-token-usage.controller';
import { AiTokenUsageService } from './ai-token-usage.service';
import { PlatformRagTraceController } from './platform-rag-trace.controller';
import { PlatformRagTraceService } from './platform-rag-trace.service';
import { RunCapabilityStore } from './run-capability.store';
import { SagPrincipalVerificationService } from './sag-principal-verification.service';
import {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiFeaturesController,
  AiObservabilityService,
} from './shared-ai';

@Module({
  imports: [IamModule, CaptureModule],
  controllers: [
    AiEngineController,
    AiEngineAuthController,
    AiConflictsController,
    AiChatController,
    AiFeaturesController,
    PlatformAiFeedbackController,
    AiTokenUsageController,
    PlatformRagTraceController,
  ],
  providers: [
    { provide: AI_ENGINE_CLIENT, useClass: HttpAiEngineClient },
    AiChatService,
    AiTokenUsageService,
    PlatformRagTraceService,
    RunCapabilityStore,
    SagPrincipalVerificationService,
    AiFeatureFlagsService,
    AiContextResolver,
    AiObservabilityService,
    AiEvidenceService,
  ],
  exports: [
    AI_ENGINE_CLIENT,
    AiChatService,
    AiTokenUsageService,
    RunCapabilityStore,
    AiFeatureFlagsService,
    AiContextResolver,
    AiObservabilityService,
    AiEvidenceService,
  ],
})
export class AiEngineModule {}
