import { forwardRef, Module } from '@nestjs/common';
import { RuntimeConfigModule } from '../../config/runtime-config.module';
import { AiEngineModule } from '../../integrations/ai-engine/ai-engine.module';
import { CaptureModule } from '../capture/capture.module';
import { HandoverModule } from '../handover/handover.module';
import { IamModule } from '../iam/iam.module';
import { LifecycleModule } from '../lifecycle/lifecycle.module';
import { KnowledgeGapController } from './knowledge-gap.controller';
import { KnowledgeGapDataCollector } from './knowledge-gap-data.collector';
import { KnowledgeGapExplanationService } from './knowledge-gap-explanation.service';
import {
  KNOWLEDGE_GAP_REPOSITORY,
  MongoKnowledgeGapRepository,
} from './knowledge-gap.repository';
import { KnowledgeGapService } from './knowledge-gap.service';

@Module({
  imports: [
    RuntimeConfigModule,
    IamModule,
    CaptureModule,
    LifecycleModule,
    AiEngineModule,
    forwardRef(() => HandoverModule),
  ],
  controllers: [KnowledgeGapController],
  providers: [
    MongoKnowledgeGapRepository,
    {
      provide: KNOWLEDGE_GAP_REPOSITORY,
      useExisting: MongoKnowledgeGapRepository,
    },
    KnowledgeGapDataCollector,
    KnowledgeGapExplanationService,
    KnowledgeGapService,
  ],
  exports: [KnowledgeGapService],
})
export class KnowledgeGapModule {}
