import { Module } from '@nestjs/common';
import { RuntimeConfigModule } from '../../../config/runtime-config.module';
import { AiEngineModule } from '../../../integrations/ai-engine/ai-engine.module';
import { CaptureModule } from '../capture.module';
import { CaptureInfrastructureModule } from '../infrastructure/capture.infrastructure.module';
import { CaptureAssistantProposalStore } from './capture-assistant.proposal-store';
import { WorkNoteAssistantController } from './work-note-assistant.controller';
import { WorkNoteAssistantService } from './work-note-assistant.service';
import { WorkReportAssistantController } from './work-report-assistant.controller';
import { WorkReportAssistantService } from './work-report-assistant.service';

/**
 * Standalone Wave 4 G13 Capture Assistant Nest module.
 * - Imports `CaptureModule` + `AiEngineModule` (no circular dependency).
 * - Registered in `AppModule` (monolith) and `HandoverModule` (Gateway `AI_ENGINE_SERVICE_URL` host).
 */
@Module({
  imports: [
    RuntimeConfigModule,
    CaptureModule,
    AiEngineModule,
    CaptureInfrastructureModule.register(),
  ],
  controllers: [WorkNoteAssistantController, WorkReportAssistantController],
  providers: [
    CaptureAssistantProposalStore,
    WorkNoteAssistantService,
    WorkReportAssistantService,
  ],
  exports: [WorkNoteAssistantService, WorkReportAssistantService],
})
export class CaptureAssistantModule {}
