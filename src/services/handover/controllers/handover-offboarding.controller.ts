import { Controller, Get, Param, Req, Res, UseFilters } from '@nestjs/common';
import type { Request, Response } from 'express';
import { resolveExpectedOrganizationHeader } from '../../../common/http/organization-header';
import { StructuredExceptionFilter } from '../../../common/http/structured-exception.filter';
import {
  HandoverOffboardingService,
  type MemberOffboardingHandoverSummaryDto,
  type OffboardingSummaryRequestHeaders,
} from '../application/handover-offboarding.service';

function headerValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

@Controller('handover/organizations/:organizationId/members')
@UseFilters(StructuredExceptionFilter)
export class HandoverOffboardingController {
  constructor(
    private readonly offboardingService: HandoverOffboardingService,
  ) {}

  private extractHeaders(request: Request): OffboardingSummaryRequestHeaders {
    const resolvedOrgId = resolveExpectedOrganizationHeader(request.headers);
    const rawExpectedOrgId = headerValue(
      request.headers['x-expected-organization-id'],
    )?.trim();
    return {
      authorization: headerValue(request.headers['authorization']),
      cookie: headerValue(request.headers['cookie']),
      organizationId: resolvedOrgId,
      expectedOrganizationId: rawExpectedOrgId || undefined,
      requestId: headerValue(request.headers['x-request-id']),
    };
  }

  @Get(':userId/offboarding-summary')
  async getMemberOffboardingSummary(
    @Param('organizationId') organizationId: string,
    @Param('userId') userId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<MemberOffboardingHandoverSummaryDto> {
    response.setHeader('Cache-Control', 'no-store');
    return this.offboardingService.getMemberOffboardingSummary(
      organizationId,
      userId,
      this.extractHeaders(request),
    );
  }
}
