import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { readAiMutationHeaders, readAiRequestHeaders } from '../shared-ai';
import { TaskAssistantService } from './task-assistant.service';
import type {
  AskTaskAssistantRequestBody,
  TaskAssistantContextDto,
  TaskAssistantResponseDto,
} from './task-assistant.types';

/**
 * G12 Contextual Task AI Assistant HTTP controller (§12, SHARED_AI_CONTRACT_V1 v1.1).
 * Strictly read-only endpoints; POST enforces CSRF for cookie-authenticated callers (C10).
 */
@Controller('ai-chat')
export class TaskAssistantController {
  constructor(private readonly service: TaskAssistantService) {}

  @Get('projects/:projectId/tasks/:taskId/assistant/context')
  @Header('Cache-Control', 'no-store')
  async getTaskAssistantContext(
    @Req() request: Request & { requestId?: string },
    @Param('projectId') projectId: string,
    @Param('taskId') taskId: string,
  ): Promise<TaskAssistantContextDto> {
    const headers = readAiRequestHeaders(request);
    return this.service.getContext(headers, projectId, taskId);
  }

  @Post('projects/:projectId/tasks/:taskId/assistant')
  @Header('Cache-Control', 'no-store')
  @HttpCode(HttpStatus.OK)
  async askTaskAssistant(
    @Req() request: Request & { requestId?: string },
    @Param('projectId') projectId: string,
    @Param('taskId') taskId: string,
    @Body() body: AskTaskAssistantRequestBody,
  ): Promise<TaskAssistantResponseDto> {
    const headers = readAiMutationHeaders(request);
    return this.service.ask(headers, projectId, taskId, body);
  }
}
