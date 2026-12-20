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
  type MeetingAttentionEvalBodyDto,
  type MeetingJavisAskBodyDto,
} from './meeting-javis-voice.service';

const LOOPBACK_IPS = new Set([
  '127.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
  'localhost',
]);

function ipv4ToUint32(ip: string): number | null {
  const clean = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const parts = clean.split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    acc = (acc * 256 + n) >>> 0;
  }
  return acc;
}

export function isTrustedInternalIp(
  remoteIp: string,
  trustedCidrsCsv = process.env.MEETING_INTERNAL_TRUSTED_CIDRS ?? '',
): boolean {
  const ip = remoteIp.trim();
  if (!ip) return true;
  if (LOOPBACK_IPS.has(ip)) return true;
  const cidrs = trustedCidrsCsv
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (cidrs.length === 0) return false;
  const ipNum = ipv4ToUint32(ip);
  if (ipNum === null) return false;
  for (const entry of cidrs) {
    const [baseIp, prefixStr] = entry.split('/');
    const baseNum = ipv4ToUint32(baseIp ?? '');
    if (baseNum === null) continue;
    const prefix = prefixStr === undefined ? 32 : Number(prefixStr);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) continue;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((ipNum & mask) === (baseNum & mask)) return true;
  }
  return false;
}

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
      !isTrustedInternalIp(remoteIp)
    ) {
      throw new ForbiddenException({
        code: 'LOOPBACK_ONLY',
        message:
          'Internal Javis voice endpoint is restricted to loopback or trusted internal CIDRs.',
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

  @Post(':meetingId/javis/evaluate-turn')
  async evaluateTurn(
    @Param('meetingId') meetingId: string,
    @Body() body: MeetingAttentionEvalBodyDto,
    @Req() req: Request,
  ) {
    this.assertWorkerLoopbackAuth(req);
    const abortCtrl = new AbortController();
    req.on('close', () => abortCtrl.abort());
    return this.voiceService.evaluateAttentionTurn(
      meetingId,
      body,
      abortCtrl.signal,
    );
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
