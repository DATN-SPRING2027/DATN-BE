import {
  Controller,
  Get,
  Header,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PlatformAuthorizationGuard } from '../../services/iam/application/authorization/platform-authorization.guard';
import { RequirePlatformPermission } from '../../services/iam/application/authorization/platform-permission.decorator';
import { PlatformRagTraceService } from './platform-rag-trace.service';

@Controller('platform/ai/diagnostics/traces')
@UseGuards(PlatformAuthorizationGuard)
export class PlatformRagTraceController {
  constructor(private readonly traces: PlatformRagTraceService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePlatformPermission('platform.diagnostics.trace.read')
  list(@Query() query: Record<string, unknown>) {
    return this.traces.list(query);
  }

  @Get(':traceId')
  @Header('Cache-Control', 'no-store')
  @RequirePlatformPermission('platform.diagnostics.trace.read')
  detail(@Param('traceId') traceId: string) {
    return this.traces.detail(traceId);
  }
}
