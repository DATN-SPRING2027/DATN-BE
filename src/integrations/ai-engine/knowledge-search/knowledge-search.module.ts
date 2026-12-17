import { Module } from '@nestjs/common';
import { CaptureModule } from '../../../services/capture/capture.module';
import { AiEngineModule } from '../ai-engine.module';
import { KnowledgeSearchController } from './knowledge-search.controller';
import { KnowledgeSearchService } from './knowledge-search.service';

@Module({
  imports: [AiEngineModule, CaptureModule],
  controllers: [KnowledgeSearchController],
  providers: [KnowledgeSearchService],
  exports: [KnowledgeSearchService],
})
export class KnowledgeSearchModule {}
