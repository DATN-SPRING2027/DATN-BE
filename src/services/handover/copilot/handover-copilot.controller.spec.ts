import { ForbiddenException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { HandoverCopilotController } from './handover-copilot.controller';
import type { HandoverCopilotService } from './handover-copilot.service';

const PROJ_ID = '652000000000000000000001';
const HO_ID = '653000000000000000000001';
const PLAN_1 = '658000000000000000000001';

function makeResponse() {
  const headers: Record<string, string> = {};
  const res = {
    setHeader: jest.fn((k: string, v: string) => {
      headers[k.toLowerCase()] = v;
    }),
  } as unknown as Response;
  return { res, headers };
}

function makeRequest(headers: Record<string, string | undefined>): Request & {
  requestId?: string;
} {
  return {
    headers,
    requestId: 'req-ctrl-1',
  } as unknown as Request & { requestId?: string };
}

describe('HandoverCopilotController', () => {
  const serviceMock = {
    getWorkspace: jest.fn().mockResolvedValue({
      body: { ok: true },
      etag: `"handover:${HO_ID}:4"`,
    }),
    generatePlan: jest.fn().mockResolvedValue({
      body: { plan: { planId: PLAN_1 }, replayed: true },
      etag: `"handover:${HO_ID}:4"`,
      replayed: true,
    }),
    reviewPlan: jest.fn().mockResolvedValue({
      body: { planId: PLAN_1 },
      etag: `"handover:${HO_ID}:4"`,
    }),
    updateReadingProgress: jest.fn().mockResolvedValue({
      body: { stepId: 'step-1', acceptanceAffected: false },
      etag: `"handover:${HO_ID}:4"`,
    }),
    submitClarification: jest.fn().mockResolvedValue({
      body: { submittedVia: 'HANDOVER_ITEM_NEEDS_CLARIFICATION' },
      etag: `"handover:${HO_ID}:5"`,
    }),
    ask: jest.fn().mockResolvedValue({
      body: { answerStatus: 'ANSWERED' },
      etag: `"handover:${HO_ID}:4"`,
    }),
  };

  const controller = new HandoverCopilotController(
    serviceMock as unknown as HandoverCopilotService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('sets Cache-Control: no-store and ETag on GET /copilot', async () => {
    const { res, headers } = makeResponse();
    await controller.getCopilotWorkspace(
      PROJ_ID,
      HO_ID,
      makeRequest({ authorization: 'Bearer tok' }),
      res,
    );
    expect(headers['cache-control']).toBe('no-store');
    expect(headers.etag).toBe(`"handover:${HO_ID}:4"`);
    expect(serviceMock.getWorkspace).toHaveBeenCalledTimes(1);
  });

  it('enforces CSRF (C07/C10) on all 5 cookie-authenticated POST/PUT routes', () => {
    const cookieNoCsrf = makeRequest({
      cookie: 'continuum_access=abc; continuum_csrf=xyz',
    });
    const { res } = makeResponse();

    expect(() =>
      controller.generateCopilotPlan(PROJ_ID, HO_ID, {}, cookieNoCsrf, res),
    ).toThrow(ForbiddenException);
    expect(() =>
      controller.reviewCopilotPlan(
        PROJ_ID,
        HO_ID,
        PLAN_1,
        {},
        cookieNoCsrf,
        res,
      ),
    ).toThrow(ForbiddenException);
    expect(() =>
      controller.updateCopilotReadingProgress(
        PROJ_ID,
        HO_ID,
        PLAN_1,
        {},
        cookieNoCsrf,
        res,
      ),
    ).toThrow(ForbiddenException);
    expect(() =>
      controller.submitCopilotClarification(
        PROJ_ID,
        HO_ID,
        {},
        cookieNoCsrf,
        res,
      ),
    ).toThrow(ForbiddenException);
    expect(() =>
      controller.askCopilot(PROJ_ID, HO_ID, {}, cookieNoCsrf, res),
    ).toThrow(ForbiddenException);
  });

  it('forwards Idempotency-Key, If-Match, and sets Idempotency-Replayed header on replay', async () => {
    const { res, headers } = makeResponse();
    const req = makeRequest({
      authorization: 'Bearer tok',
      'idempotency-key': 'idem-key-123456',
      'if-match': `"handover:${HO_ID}:4"`,
    });
    await controller.generateCopilotPlan(PROJ_ID, HO_ID, {}, req, res);
    expect(headers['idempotency-replayed']).toBe('true');

    await controller.submitCopilotClarification(PROJ_ID, HO_ID, {}, req, res);
    expect(serviceMock.submitClarification).toHaveBeenCalledWith(
      PROJ_ID,
      HO_ID,
      {},
      expect.any(Object),
      {
        idempotencyKey: 'idem-key-123456',
        ifMatch: `"handover:${HO_ID}:4"`,
      },
    );
  });
});
