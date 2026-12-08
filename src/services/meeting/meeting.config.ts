import { Injectable, ServiceUnavailableException } from '@nestjs/common';

@Injectable()
export class MeetingConfig {
  readonly enabled = process.env.MEETING_ENABLED === 'true';
  readonly serverUrl = (process.env.LIVEKIT_URL ?? '').trim();
  readonly apiUrl =
    process.env.LIVEKIT_API_URL?.trim() ||
    this.serverUrl.replace(/^ws/, 'http');
  readonly apiKey = (process.env.LIVEKIT_API_KEY ?? '').trim();
  readonly apiSecret = (process.env.LIVEKIT_API_SECRET ?? '').trim();
  readonly workerUrl =
    process.env.JAVIS_WORKER_URL?.trim() || 'http://127.0.0.1:7890';
  readonly workerSecret = (process.env.JAVIS_WORKER_SECRET ?? '').trim();
  readonly brainEnabled = process.env.JAVIS_BRAIN_ENABLED === 'true';

  assertEnabled(): void {
    if (!this.enabled)
      throw new ServiceUnavailableException({
        code: 'MEETING_DISABLED',
        message: 'Meet is not enabled.',
      });
    if (
      !this.apiKey ||
      this.apiSecret.length < 32 ||
      process.env.LIVEKIT_AUTO_CREATE_DISABLED !== 'true'
    ) {
      throw new ServiceUnavailableException({
        code: 'MEETING_UNAVAILABLE',
        message: 'Meet server configuration is incomplete.',
      });
    }
    try {
      const media = new URL(this.serverUrl);
      const api = new URL(this.apiUrl);
      if (
        !['ws:', 'wss:'].includes(media.protocol) ||
        !['http:', 'https:'].includes(api.protocol) ||
        media.username ||
        media.password ||
        api.username ||
        api.password
      )
        throw new Error('invalid');
      if (
        process.env.NODE_ENV === 'production' &&
        (media.protocol !== 'wss:' || api.protocol !== 'https:')
      )
        throw new Error('insecure');
    } catch {
      throw new ServiceUnavailableException({
        code: 'MEETING_UNAVAILABLE',
        message: 'Meet URLs are invalid.',
      });
    }
  }

  assertWorker(): void {
    this.assertEnabled();
    try {
      const url = new URL(this.workerUrl);
      // Worker control is intentionally local; never forward its bearer secret to a browser-controlled URL.
      if (
        url.protocol !== 'http:' ||
        !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
        url.username ||
        url.password ||
        this.workerSecret.length < 32
      )
        throw new Error('invalid');
    } catch {
      throw new ServiceUnavailableException({
        code: 'JAVIS_UNAVAILABLE',
        message: 'Javis worker configuration is incomplete.',
      });
    }
  }
}
