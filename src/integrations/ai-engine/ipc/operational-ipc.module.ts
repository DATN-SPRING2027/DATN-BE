import { Module } from '@nestjs/common';
import { McpModule } from '../../../mcp/mcp.module';
import { IamModule } from '../../../services/iam/iam.module';
import { AiEngineModule } from '../ai-engine.module';
import { OperationalIpcServer } from './operational-ipc.server';
import { ProposalStore } from './proposal.store';

/**
 * Monolith-only operational IPC adapter exposing McpToolsService over a local
 * Unix domain socket (or dev TCP loopback) to co-located SAG.
 *
 * Must be imported ONLY by AppModule (monolith runtime). Microservices runtime
 * is explicitly out of scope for this rollout.
 */
@Module({
  imports: [IamModule, AiEngineModule, McpModule],
  providers: [ProposalStore, OperationalIpcServer],
  exports: [ProposalStore, OperationalIpcServer],
})
export class OperationalIpcModule {}
