import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';

const parseWebhook = express.raw({
  type: 'application/webhook+json',
  limit: '256kb',
});

/** LiveKit signs the original bytes, including whitespace, under its vendor JSON MIME. */
export function meetingWebhookBodyParser(
  req: Request & { rawBody?: Buffer },
  res: Response,
  next: NextFunction,
): void {
  const originalPath = (req.originalUrl || req.url || '').split('?')[0];
  let pathEnd = originalPath.length;
  while (pathEnd > 0 && originalPath.charCodeAt(pathEnd - 1) === 47) pathEnd--;
  const path = originalPath.slice(0, pathEnd);
  if (
    (path !== '/api/v1/meetings/webhook' &&
      path !== '/internal/meetings/webhook') ||
    req.method !== 'POST' ||
    !req.is('application/webhook+json')
  ) {
    next();
    return;
  }
  parseWebhook(req, res, (error: unknown) => {
    if (error) {
      const oversized =
        typeof error === 'object' &&
        error !== null &&
        'type' in error &&
        error.type === 'entity.too.large';
      next(
        oversized
          ? new PayloadTooLargeException({
              code: 'WEBHOOK_TOO_LARGE',
              message: 'Webhook payload exceeds the limit.',
            })
          : new BadRequestException({
              code: 'WEBHOOK_INVALID',
              message: 'Invalid webhook body.',
            }),
      );
      return;
    }
    if (Buffer.isBuffer(req.body)) req.rawBody = req.body;
    next();
  });
}
