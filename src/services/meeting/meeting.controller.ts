import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import { resolveExpectedOrganizationHeader } from '../../common/http/organization-header';
import { MeetingService } from './meeting.service';

@Controller('meetings')
export class MeetingController {
  constructor(private readonly service: MeetingService) {}
  private context(req: Request, res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return {
      authorization: req.headers.authorization,
      cookie: req.headers.cookie,
      csrf:
        typeof req.headers['x-csrf-token'] === 'string'
          ? req.headers['x-csrf-token']
          : undefined,
      organizationHeader: resolveExpectedOrganizationHeader(req.headers),
    };
  }
  @Get('projects/:projectId')
  list(
    @Param('projectId') projectId: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.service.list(this.context(req, res), projectId, query);
  }
  @Post('projects/:projectId')
  create(
    @Param('projectId') projectId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.service.create(this.context(req, res), projectId, body);
  }
  @Post('webhook')
  @HttpCode(204)
  webhook(@Req() req: RawBodyRequest<Request>) {
    return this.service.webhook(req.rawBody, req.headers.authorization);
  }
  @Get(':meetingId')
  detail(
    @Param('meetingId') id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.service.detail(this.context(req, res), id);
  }
  @Post(':meetingId/join')
  @HttpCode(200)
  join(
    @Param('meetingId') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.service.join(this.context(req, res), id, body);
  }
  @Post(':meetingId/end')
  @HttpCode(200)
  end(
    @Param('meetingId') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.service.end(this.context(req, res), id, body);
  }
  @Post(':meetingId/javis')
  @HttpCode(200)
  invite(
    @Param('meetingId') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.service.inviteJavis(this.context(req, res), id, body);
  }
  @Delete(':meetingId/javis')
  remove(
    @Param('meetingId') id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.service.removeJavis(this.context(req, res), id);
  }
}
