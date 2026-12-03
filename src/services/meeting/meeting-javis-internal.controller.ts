import { timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  Body,
  Controller,
  ForbiddenException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { MeetingConfig } from './meeting.config';
import {
  MeetingJavisVoiceService,
  type MeetingJavisAskBodyDto,
} from './meeting-javis-voice.service';

const LOOPBACK_IPS = new Set([
  '127.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
  'localhost',
]);

@Controller('internal/meetings')
export class MeetingJavisInternalController {
  constructor(
    private readonly config: MeetingConfig,
    private readonly voiceService: MeetingJavisVoiceService,
  ) {}

  private assertWorkerLoopbackAuth(req: Request): void {
    const remoteIp = (req.socket?.remoteAddress ?? '').trim();
    if (
      process.env.NODE_ENV !== 'test' &&
      remoteIp &&
      !LOOPBACK_IPS.has(remoteIp)
    ) {
      throw new ForbiddenException({
        code: 'LOOPBACK_ONLY',
        message: 'Internal Javis voice endpoint is restricted to loopback.',
      });
    }
    const secret = this.config.workerSecret;
    if (!secret || secret.length < 32) {
      throw new UnauthorizedException({
        code: 'JAVIS_WORKER_UNAUTHORIZED',
        message: 'Worker secret is not configured.',
      });
    }
    const provided = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${secret}`);
    if (
      provided.length !== expected.length ||
      !timingSafeEqual(provided, expected)
    ) {
      throw new UnauthorizedException({
        code: 'JAVIS_WORKER_UNAUTHORIZED',
        message: 'Invalid worker authorization.',
      });
    }
  }

  @Post(':meetingId/javis/ask')
  async streamAsk(
    @Param('meetingId') meetingId: string,
    @Body() body: MeetingJavisAskBodyDto,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.assertWorkerLoopbackAuth(req);
    const abortCtrl = new AbortController();
    req.on('close', () => abortCtrl.abort());

    const { response, cleanup } = await this.voiceService.openSagVoiceStream(
      meetingId,
      body,
      abortCtrl.signal,
    );

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    try {
      const nodeStream = Readable.fromWeb(
        response.body as unknown as WebReadableStream,
      );
      await new Promise<void>((resolve, reject) => {
        nodeStream.on('end', () => resolve());
        nodeStream.on('error', (err) => reject(err));
        res.on('close', () => {
          nodeStream.destroy();
          resolve();
        });
        nodeStream.pipe(res, { end: true });
      });
    } finally {
      await cleanup();
    }
  }
}
