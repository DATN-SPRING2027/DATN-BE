import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Request } from 'express';
import { resolveExpectedOrganizationHeader } from '../../../common/http/organization-header';
import { assertCookieAuthCsrf } from '../../../common/security/csrf';
import { WorkReportAiService } from '../application/work-report-ai/work-report-ai.service';
import type { WorkReportAiLanguage } from '../application/work-report-ai/work-report-ai.types';

function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function invalid(): never {
  throw new UnprocessableEntityException({
    code: 'VALIDATION_FAILED',
    message: 'Request validation failed.',
  });
}

function parseLanguage(raw: unknown): WorkReportAiLanguage | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (raw === 'vi' || raw === 'en') return raw;
  invalid();
}

function parseOptionalIsoDate(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') invalid();
  const trimmed = raw.trim();
  if (!Number.isFinite(Date.parse(trimmed))) invalid();
  return trimmed;
}

@Controller('capture/projects/:projectId/work-reports')
export class WorkReportAiController {
  constructor(private readonly service: WorkReportAiService) {}

  @Get('ai/period-pulse')
  @Header('Cache-Control', 'private, no-store')
  getPeriodPulse(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Query() rawQuery: Record<string, unknown> = {},
  ) {
    if (
      Object.keys(rawQuery).some((k) => k !== 'periodStart' && k !== 'language')
    ) {
      invalid();
    }
    const periodStart = parseOptionalIsoDate(rawQuery.periodStart);
    const language = parseLanguage(rawQuery.language);
    return this.service.getPeriodPulse(
      this.requestHeaders(request),
      projectId,
      {
        ...(periodStart ? { periodStart } : {}),
        ...(language ? { language } : {}),
      },
    );
  }

  @Post('ai/period-pulse/refresh')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  refreshPeriodPulse(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Body() body?: unknown,
  ) {
    const payload =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    if (
      Object.keys(payload).some((k) => k !== 'periodStart' && k !== 'language')
    ) {
      invalid();
    }
    const periodStart = parseOptionalIsoDate(payload.periodStart);
    const language = parseLanguage(payload.language);
    return this.service.getPeriodPulse(
      this.mutationHeaders(request),
      projectId,
      {
        ...(periodStart ? { periodStart } : {}),
        ...(language ? { language } : {}),
      },
    );
  }

  @Post(':reportId/ai/auto-draft')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  generateAutoDraft(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Body() body?: unknown,
  ) {
    const payload =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    if (Object.keys(payload).some((k) => k !== 'language')) {
      invalid();
    }
    const language = parseLanguage(payload.language);
    return this.service.generateAutoDraft(
      this.mutationHeaders(request),
      projectId,
      reportId,
      {
        ...(language ? { language } : {}),
      },
    );
  }

  @Get(':reportId/ai/verification')
  @Header('Cache-Control', 'private, no-store')
  async getVerification(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
  ) {
    const record = await this.service.getVerification(
      this.requestHeaders(request),
      projectId,
      reportId,
    );
    return { verification: record };
  }

  @Post(':reportId/ai/verification/run')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  async runVerification(
    @Req() request: Request,
    @Param('projectId') projectId: string,
    @Param('reportId') reportId: string,
    @Body() body?: unknown,
  ) {
    const payload =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    if (Object.keys(payload).some((k) => k !== 'language')) {
      invalid();
    }
    const language = parseLanguage(payload.language);
    const record = await this.service.runVerification(
      this.mutationHeaders(request),
      projectId,
      reportId,
      {
        ...(language ? { language } : {}),
      },
    );
    return { verification: record };
  }

  private requestHeaders(request: Request) {
    return {
      authorization: headerValue(request.headers.authorization),
      cookie: headerValue(request.headers.cookie),
      csrfToken: headerValue(request.headers['x-csrf-token']),
      organizationId: resolveExpectedOrganizationHeader(request.headers),
      requestId: headerValue(request.headers['x-request-id']),
    };
  }

  private mutationHeaders(request: Request) {
    const headers = this.requestHeaders(request);
    assertCookieAuthCsrf(
      headers.authorization,
      headers.cookie,
      headers.csrfToken,
      'CSRF_INVALID',
    );
    return headers;
  }
}
