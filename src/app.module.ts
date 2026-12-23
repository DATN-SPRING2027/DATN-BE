import { Module } from '@nestjs/common';
import { RuntimeConfigModule } from './config/runtime-config.module';
import { HealthModule } from './health/health.module';
import { AiEngineModule } from './integrations/ai-engine/ai-engine.module';
import { OperationalIpcModule } from './integrations/ai-engine/ipc/operational-ipc.module';
import { KnowledgeSearchModule } from './integrations/ai-engine/knowledge-search/knowledge-search.module';
import { TaskAssistantModule } from './integrations/ai-engine/task-assistant/task-assistant.module';
import { CaptureAssistantModule } from './services/capture/assistant/capture-assistant.module';
import { CaptureModule } from './services/capture/capture.module';
import { ChatModule } from './services/chat/chat.module';
import { HandoverCopilotModule } from './services/handover/copilot/handover-copilot.module';
import { HandoverModule } from './services/handover/handover.module';
import { IamModule } from './services/iam/iam.module';
import { IngestionModule } from './services/ingestion/ingestion.module';
import { JiraModule } from './services/jira/jira.module';
import { KnowledgeGapModule } from './services/knowledge-gap/knowledge-gap.module';
import { LifecycleModule } from './services/lifecycle/lifecycle.module';
import { NotificationModule } from './services/notification/notification.module';
import { TaskWorkspaceModule } from './services/task/workspace/task-workspace.module';
import { McpModule } from './mcp/mcp.module';
import { MeetingModule } from './services/meeting/meeting.module';

@Module({
  imports: [
    RuntimeConfigModule,
    HealthModule,
    IamModule,
    CaptureModule,
    CaptureAssistantModule,
    JiraModule,
    LifecycleModule,
    ChatModule,
    HandoverModule,
    HandoverCopilotModule,
    KnowledgeGapModule,
    IngestionModule,
    NotificationModule,
    TaskWorkspaceModule,
    AiEngineModule,
    KnowledgeSearchModule,
    TaskAssistantModule,
    McpModule,
    MeetingModule,
    OperationalIpcModule,
  ],
})
export class AppModule {}
