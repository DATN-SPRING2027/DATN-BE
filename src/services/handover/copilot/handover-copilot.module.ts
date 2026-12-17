import { forwardRef, Module } from '@nestjs/common';
import { RuntimeConfigModule } from '../../../config/runtime-config.module';
import { AiEngineModule } from '../../../integrations/ai-engine/ai-engine.module';
import { CaptureModule } from '../../capture/capture.module';
import { IamModule } from '../../iam/iam.module';
import { KnowledgeGapModule } from '../../knowledge-gap/knowledge-gap.module';
import { KnowledgeGapService } from '../../knowledge-gap/knowledge-gap.service';
import { LifecycleModule } from '../../lifecycle/lifecycle.module';
import { HandoverModule } from '../handover.module';
import { HandoverCopilotController } from './handover-copilot.controller';
import { HandoverCopilotRepository } from './handover-copilot.repository';
import { HandoverCopilotService } from './handover-copilot.service';
import { HANDOVER_COPILOT_GAP_READER } from './handover-copilot.types';

@Module({
  imports: [
    RuntimeConfigModule,
    IamModule,
    CaptureModule,
    LifecycleModule,
    AiEngineModule,
    forwardRef(() => HandoverModule),
    forwardRef(() => KnowledgeGapModule),
  ],
  controllers: [HandoverCopilotController],
  providers: [
    HandoverCopilotRepository,
    {
      provide: HANDOVER_COPILOT_GAP_READER,
      useExisting: KnowledgeGapService,
    },
    HandoverCopilotService,
  ],
  exports: [HandoverCopilotService],
})
export class HandoverCopilotModule {}
