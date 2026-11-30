import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Connection } from 'mongoose';
import type { AiChatSseFrame } from './ai-chat.types';
import { PlatformRagTraceService } from './platform-rag-trace.service';
import { PlatformRagTraceController } from './platform-rag-trace.controller';
import { PLATFORM_PERMISSION } from '../../services/iam/application/authorization/platform-permission.decorator';

type CapturedDocument = Awaited<ReturnType<PlatformRagTraceService['detail']>>;

describe('PlatformRagTraceService', () => {
  function setup() {
    const updateOne = jest
      .fn<
        Promise<unknown>,
        [unknown, { $setOnInsert: CapturedDocument }, unknown]
      >()
      .mockResolvedValue({});
    const findOne = jest.fn().mockResolvedValue(null);
    const toArray = jest.fn().mockResolvedValue([]);
    const cursor = {
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      toArray,
    };
    const find = jest.fn().mockReturnValue(cursor);
    const service = new PlatformRagTraceService({
      db: { collection: () => ({ updateOne, findOne, find }) },
    } as unknown as Connection);
    return { service, updateOne, findOne, find, toArray };
  }
  async function* stream(): AsyncGenerator<AiChatSseFrame> {
    yield await Promise.resolve<AiChatSseFrame>({
      event: 'started',
      data: { runId: 'run1', threadId: 'thread1', userMessageId: 'u1' },
    });
    yield { event: 'delta', data: { text: 'Answer' } };
    yield {
      event: 'completed',
      data: {
        messageId: 'a1',
        content: 'Answer',
        answerStatus: 'answered',
        citations: [
          {
            number: 1,
            sourceId: 's1',
            documentId: 'd1',
            snippet: 'Actual source',
          },
        ],
        sessionCitations: [],
        retrievalSteps: [{ kind: 'tool', label: 'Search', durationMs: 12 }],
      },
    };
  }
  it('captures real streamed answer and bounded history without inventing provider context or step offsets', async () => {
    const { service, updateOne } = setup();
    const frames = [];
    const history = () =>
      Promise.resolve({
        items: [
          {
            id: 'u1',
            role: 'user' as const,
            content: 'Question',
            status: 'ok' as const,
            citations: [],
            sessionCitations: [],
            retrievalSteps: [],
            createdAt: '2026-11-29T00:00:00Z',
          },
        ],
        nextCursor: null,
        hasMore: false,
      });
    for await (const frame of service.capture(stream(), {
      cacheKey: 'user:org:project:name',
      projectId: 'project',
      threadId: 'thread1',
      question: 'Question',
      requestId: 'request1',
      history,
    }))
      frames.push(frame);
    expect(frames).toHaveLength(3);
    const document = updateOne.mock.calls[0][1].$setOnInsert;
    expect(document.trace).toMatchObject({
      requestId: 'request1',
      runId: 'run1',
      runtimeState: 'completed',
      captureState: 'partial',
      organizationId: 'org',
    });
    expect(document.content.modelContext).toEqual({
      coverage: 'not_recorded',
      messages: [],
      sources: [],
    });
    expect(document.content.sources[0].excerpt).toBe('Actual source');
    expect(document.spans[1]).toMatchObject({
      durationMs: 12,
      startOffsetMs: null,
    });
  });
  it('records an interrupted consumer and persists fallback messages if history cannot be read', async () => {
    const { service, updateOne } = setup();
    const capture = service.capture(stream(), {
      cacheKey: 'user:org:project',
      projectId: 'project',
      threadId: 'thread1',
      question: 'Question',
      history: () => Promise.reject(new Error('upstream unavailable')),
    });
    await capture.next();
    await capture.return(undefined);
    expect(updateOne.mock.calls[0][1].$setOnInsert.trace.runtimeState).toBe(
      'interrupted',
    );
    expect(
      updateOne.mock.calls[0][1].$setOnInsert.content.conversationCoverage,
    ).toBe('partial');
  });
  it('rejects malformed list input and missing details', async () => {
    const { service } = setup();
    for (const query of [
      { limit: '101' },
      { cursor: 'not-json' },
      { projectId: ['$ne'] },
      { extra: 'x' },
    ])
      await expect(service.list(query)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    await expect(service.detail('trace1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(new PlatformRagTraceService().list({})).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
  it('bounds large Unicode conversations by bytes and retains the traced turn', async () => {
    const { service, updateOne } = setup();
    const items = Array.from({ length: 100 }, (_, index) => ({
      id: `older-${index}`,
      role: 'assistant' as const,
      content: '😀'.repeat(100000),
      status: 'ok' as const,
      citations: [],
      sessionCitations: [],
      retrievalSteps: [],
      createdAt: '2026-11-29T00:00:00Z',
    }));
    for await (const frame of service.capture(stream(), {
      cacheKey: 'user:org:project',
      projectId: 'project',
      threadId: 'thread1',
      question: 'Current question',
      history: () =>
        Promise.resolve({ items, nextCursor: null, hasMore: false }),
    }))
      void frame;
    const document = updateOne.mock.calls[0][1].$setOnInsert;
    expect(Buffer.byteLength(JSON.stringify(document))).toBeLessThan(2000000);
    expect(document.trace.captureState).toBe('truncated');
    expect(
      document.content.messages.some(
        (message: { content: string }) =>
          message.content === 'Current question',
      ),
    ).toBe(true);
    expect(
      document.content.messages.some((message: { content: string }) =>
        message.content.includes('\ufffd'),
      ),
    ).toBe(false);
  });
  it('retains the recorded source scope and search attempts from the internal context transport', async () => {
    const { service, updateOne } = setup();
    const retrieval = {
      sourceCount: 0,
      searches: [
        { query: 'webhook process', resultCount: 0, reason: 'no_sources' },
      ],
    };
    for await (const frame of service.capture(stream(), {
      cacheKey: 'user:org:project',
      projectId: 'project',
      threadId: 'thread1',
      question: 'Question',
      history: () =>
        Promise.resolve({ items: [], nextCursor: null, hasMore: false }),
      providerContext: {
        coverage: 'complete',
        messages: [{ role: 'user', content: 'Question' }],
        retrieval,
      },
    }))
      void frame;
    expect(
      updateOne.mock.calls[0][1].$setOnInsert.content.modelContext.retrieval,
    ).toEqual(retrieval);
  });

  it('retains a bounded generation verdict without retaining an unverified draft', async () => {
    const { service, updateOne } = setup();
    const generation = {
      answerStatus: 'no_answer',
      groundingRequired: true,
      gate: 'no_claim_citations',
      reason: 'weak_evidence',
      draftCharacters: 128,
      citationMarkerCount: 0,
      traceableCitationCount: 3,
      mappedCitationCount: 0,
    };
    for await (const frame of service.capture(stream(), {
      cacheKey: 'user:org:project',
      projectId: 'project',
      threadId: 'thread1',
      history: () =>
        Promise.resolve({ items: [], nextCursor: null, hasMore: false }),
      providerContext: {
        coverage: 'complete',
        messages: [{ role: 'user', content: 'Question' }],
        generation: {
          ...generation,
          draft: 'Unverified draft must not be stored',
        },
      },
    }))
      void frame;
    expect(
      updateOne.mock.calls[0][1].$setOnInsert.content.modelContext,
    ).toMatchObject({ generation });
    expect(
      JSON.stringify(updateOne.mock.calls[0][1].$setOnInsert),
    ).not.toContain('Unverified draft must not be stored');
  });

  it('requires diagnostics permission for both platform routes', () => {
    for (const handler of ['list', 'detail'] as const) {
      const method: unknown = Object.getOwnPropertyDescriptor(
        PlatformRagTraceController.prototype,
        handler,
      )?.value;
      if (typeof method !== 'function')
        throw new Error('Missing route handler');
      expect(Reflect.getMetadata(PLATFORM_PERMISSION, method)).toBe(
        'platform.diagnostics.trace.read',
      );
    }
  });
});
