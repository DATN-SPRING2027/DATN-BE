import { HttpStatus } from '@nestjs/common';
import type { Request, Response } from 'express';
import { KnowledgeGapController } from './knowledge-gap.controller';
import type { KnowledgeGapService } from './knowledge-gap.service';

describe('KnowledgeGapController — C01 200/201 HTTP status contract', () => {
  function createMockResponse() {
    const headers: Record<string, string> = {};
    let statusCode: number | undefined;
    const res = {
      setHeader: jest.fn((name: string, value: string) => {
        headers[name] = value;
      }),
      status: jest.fn((code: number) => {
        statusCode = code;
        return res;
      }),
    } as unknown as Response;
    return {
      res,
      getHeaders: () => headers,
      getStatus: () => statusCode,
    };
  }

  function createMockRequest(): Request & { requestId?: string } {
    return {
      headers: {
        'x-organization-id': 'org-1',
        'x-csrf-token': 'csrf-1',
      },
      requestId: 'req-c01',
    } as unknown as Request & { requestId?: string };
  }

  it('POST /findings/:findingId/remediate returns 201 on CREATED and 200 on REPLAYED / RETRY_INDEXING / NOOP', async () => {
    const remediateFinding = jest
      .fn()
      .mockResolvedValueOnce({
        outcome: 'CREATED',
        action: 'CREATE_GAP_RECORD',
        replayed: false,
      })
      .mockResolvedValueOnce({
        outcome: 'REPLAYED',
        action: 'CREATE_GAP_RECORD',
        replayed: true,
      })
      .mockResolvedValueOnce({
        outcome: 'QUEUED',
        action: 'RETRY_INDEXING',
        replayed: false,
      });
    const controller = new KnowledgeGapController({
      remediateFinding,
    } as unknown as KnowledgeGapService);

    const r1 = createMockResponse();
    await controller.remediateFinding(
      'proj-1',
      'finding-1',
      { action: 'CREATE_GAP_RECORD', expectedVersion: 1 },
      'idem-1',
      createMockRequest(),
      r1.res,
    );
    expect(r1.getStatus()).toBe(HttpStatus.CREATED);
    expect(r1.getHeaders()['Cache-Control']).toBe('no-store');

    const r2 = createMockResponse();
    await controller.remediateFinding(
      'proj-1',
      'finding-1',
      { action: 'CREATE_GAP_RECORD', expectedVersion: 1 },
      'idem-1',
      createMockRequest(),
      r2.res,
    );
    expect(r2.getStatus()).toBe(HttpStatus.OK);
    expect(r2.getHeaders()['Cache-Control']).toBe('no-store');

    const r3 = createMockResponse();
    await controller.remediateFinding(
      'proj-1',
      'finding-2',
      { action: 'RETRY_INDEXING', expectedVersion: 1 },
      'idem-2',
      createMockRequest(),
      r3.res,
    );
    expect(r3.getStatus()).toBe(HttpStatus.OK);
  });

  it('POST /records returns 201 on initial create and 200 on idempotent replay', async () => {
    const createGapRecord = jest
      .fn()
      .mockResolvedValueOnce({ record: { id: 'rec-1' }, replayed: false })
      .mockResolvedValueOnce({ record: { id: 'rec-1' }, replayed: true });
    const controller = new KnowledgeGapController({
      createGapRecord,
    } as unknown as KnowledgeGapService);

    const r1 = createMockResponse();
    await controller.createGapRecord(
      'proj-1',
      {
        title: 'Gap',
        description: 'Details',
        severity: 'HIGH',
        reason: 'REQUIRED_KNOWLEDGE_MISSING',
      },
      'idem-rec-1',
      createMockRequest(),
      r1.res,
    );
    expect(r1.getStatus()).toBe(HttpStatus.CREATED);
    expect(r1.getHeaders()['Cache-Control']).toBe('no-store');

    const r2 = createMockResponse();
    await controller.createGapRecord(
      'proj-1',
      {
        title: 'Gap',
        description: 'Details',
        severity: 'HIGH',
        reason: 'REQUIRED_KNOWLEDGE_MISSING',
      },
      'idem-rec-1',
      createMockRequest(),
      r2.res,
    );
    expect(r2.getStatus()).toBe(HttpStatus.OK);
    expect(r2.getHeaders()['Cache-Control']).toBe('no-store');
  });
});
