import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnvironment } from '../config/env.validation';
import { MetricsModule } from '../common/observability/metrics.module';
import { GatewayHealthController } from './gateway-health.controller';
import { GatewayIamController } from './gateway-iam.controller';
import { GatewayChatController } from './gateway-chat.controller';
import { GatewayTaskWorkspaceController } from './gateway-task-workspace.controller';
import { GatewayCaptureController } from './gateway-capture.controller';
import { GatewayHandoverController } from './gateway-handover.controller';
import { GatewayAiController } from './gateway-ai.controller';
import { GatewayMcpController } from './gateway-mcp.controller';
import { GatewayMeetingController } from './gateway-meeting.controller';

@Module({
  imports: [
    ConfigModule.forRoot({
      cache: true,
      isGlobal: true,
      validate: validateEnvironment,
    }),
    MetricsModule,
  ],
  controllers: [
    GatewayHealthController,
    GatewayIamController,
    GatewayChatController,
    GatewayTaskWorkspaceController,
    GatewayCaptureController,
    GatewayHandoverController,
    GatewayAiController,
    GatewayMcpController,
    GatewayMeetingController,
  ],
})
export class GatewayModule {}
