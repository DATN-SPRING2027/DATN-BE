import { UnprocessableEntityException } from '@nestjs/common';
import type { Request } from 'express';
import type { WorkReportAiService } from '../application/work-report-ai/work-report-ai.service';
import { WorkReportAiController } from './work-report-ai.controller';

describe('WorkReportAiController', () => {
  const projectId = '650000000000000000000011';
  const reportId = '650000000000000000009001';

  function makeReq(headers: Record<string, string> = {}): Request {
    return {
      headers: {
        authorization: 'Bearer test-token',
        ...headers,
      },
    } as unknown as Request;
  }

  it('delegates auto-draft, verification, and period-pulse endpoints cleanly', async () => {
    const runVerification = jest.fn().mockResolvedValue({ id: 'v2' });
    const service = {
      generateAutoDraft: jest.fn().mockResolvedValue({ title: 'Draft' }),
      getVerification: jest.fn().mockResolvedValue({ id: 'v1' }),
      runVerification,
      getPeriodPulse: jest.fn().mockResolvedValue({ projectId }),
    } as unknown as WorkReportAiService;

    const controller = new WorkReportAiController(service);

    await expect(
      controller.generateAutoDraft(makeReq(), projectId, reportId, {
        language: 'vi',
      }),
    ).resolves.toEqual({ title: 'Draft' });

    await expect(
      controller.getVerification(makeReq(), projectId, reportId),
    ).resolves.toEqual({ verification: { id: 'v1' } });

    await expect(
      controller.runVerification(makeReq(), projectId, reportId, {
        language: 'en',
      }),
    ).resolves.toEqual({ verification: { id: 'v2' } });
    expect(runVerification).toHaveBeenCalledWith(
      expect.any(Object),
      projectId,
      reportId,
      { language: 'en' },
    );

    await expect(
      controller.getPeriodPulse(makeReq(), projectId, {
        periodStart: '2026-12-01T00:00:00.000Z',
        language: 'en',
      }),
    ).resolves.toEqual({ projectId });
  });

  it('rejects unknown query/body fields with 422 VALIDATION_FAILED', async () => {
    const service = {} as unknown as WorkReportAiService;
    const controller = new WorkReportAiController(service);

    expect(() =>
      controller.getPeriodPulse(makeReq(), projectId, {
        unknownParam: 'bad',
      }),
    ).toThrow(UnprocessableEntityException);

    expect(() =>
      controller.generateAutoDraft(makeReq(), projectId, reportId, {
        language: 'fr',
      }),
    ).toThrow(UnprocessableEntityException);

    await expect(
      controller.runVerification(makeReq(), projectId, reportId, {
        language: 'fr',
      }),
    ).rejects.toThrow(UnprocessableEntityException);
  });
});
