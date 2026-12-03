import { performance } from 'node:perf_hooks';
import type { Request, Response } from 'express';
import { meetingWebhookBodyParser } from './meeting-webhook.middleware';

describe('meeting webhook path boundary', () => {
  it('passes a long non-webhook path without superlinear normalization', () => {
    const next = jest.fn();
    const contentType = jest.fn();
    const request = {
      originalUrl: `${'/'.repeat(16_300)}x`,
      method: 'POST',
      is: contentType,
    } as unknown as Request;
    const started = performance.now();
    meetingWebhookBodyParser(request, {} as Response, next);
    const elapsed = performance.now() - started;
    expect(next).toHaveBeenCalledWith();
    expect(contentType).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(50);
  });
});
