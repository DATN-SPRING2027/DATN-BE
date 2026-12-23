import { forwardRef, Module } from '@nestjs/common';
import { AiEngineModule } from '../ai-engine.module';
import { CaptureModule } from '../../../services/capture/capture.module';
import { HandoverModule } from '../../../services/handover/handover.module';
import { IamModule } from '../../../services/iam/iam.module';
import { TaskWorkspaceModule } from '../../../services/task/workspace/task-workspace.module';
import { TaskAssistantContextService } from './task-assistant-context.service';
import { TaskAssistantController } from './task-assistant.controller';
import { TaskAssistantService } from './task-assistant.service';

@Module({
  imports: [
    AiEngineModule,
    IamModule,
    TaskWorkspaceModule,
    CaptureModule,
    forwardRef(() => HandoverModule),
  ],
  controllers: [TaskAssistantController],
  providers: [TaskAssistantContextService, TaskAssistantService],
  exports: [TaskAssistantService],
})
export class TaskAssistantModule {}
