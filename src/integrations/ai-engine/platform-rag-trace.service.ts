import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { CAPTURE_PERSISTENCE } from '../../services/capture/infrastructure/persistence';
import type {
  AiChatMessagePageDto,
  AiChatSseFrame,
  AiChatCitationDto,
} from './ai-chat.types';

const COLLECTION = 'platform_rag_traces';
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
function boundUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}
type RuntimeState = 'completed' | 'failed' | 'cancelled' | 'interrupted';
type TraceMessage = {
  messageId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt?: string;
  traced: boolean;
};
export interface TraceCaptureContext {
  requestId?: string;
  cacheKey: string;
  projectId: string;
  threadId: string;
  question?: string;
  history: () => Promise<AiChatMessagePageDto>;
  providerContext?: unknown;
}
type TraceDocument = {
  schemaVersion: 1;
  trace: {
    traceId: string;
    requestId: string;
    runId: string | null;
    startedAt: string;
    runtimeState: RuntimeState;
    answerStatus: 'answered' | 'no_answer' | null;
    captureState: 'partial' | 'truncated';
    durationMs: number;
    firstTextMs: number | null;
    organizationId: string;
    projectId: string;
    userId: string;
    threadId: string;
    question: string | null;
  };
  spans: Array<{
    spanId: string;
    parentSpanId: string | null;
    sequence: number;
    kind: string;
    startOffsetMs: number | null;
    durationMs: number | null;
    status: string;
  }>;
  checkpoints: Array<{
    spanId: string;
    stage: 'final_citation';
    coverage: 'complete' | 'truncated';
    items: Array<{
      unitRef: string;
      citationNumber: number;
      disposition: 'present';
    }>;
  }>;
  content: {
    question: string | null;
    answer: string | null;
    messages: TraceMessage[];
    conversationCoverage: 'complete' | 'partial' | 'not_recorded';
    modelContext: {
      coverage: 'complete' | 'partial' | 'truncated' | 'not_recorded';
      messages: Array<{ role: string; content: string }>;
      sources: [];
      retrieval?: {
        sourceCount: number | null;
        searches: Array<{
          query: string;
          resultCount: number;
          reason: string | null;
        }>;
      };
      generation?: {
        answerStatus: 'answered' | 'no_answer';
        groundingRequired: boolean;
        gate: 'accepted' | 'no_claim_citations';
        reason: string | null;
        draftCharacters: number;
        citationMarkerCount: number;
        traceableCitationCount: number;
        mappedCitationCount: number;
      };
    };
    sources: Array<{ unitRef: string; title: string; excerpt: string }>;
  };
};

@Injectable()
export class PlatformRagTraceService {
  private readonly logger = new Logger(PlatformRagTraceService.name);
  constructor(
    @Optional()
    @InjectConnection(CAPTURE_PERSISTENCE.databaseName)
    private readonly connection?: Connection,
  ) {}

  private collection() {
    const db = this.connection?.db;
    if (!db)
      throw new ServiceUnavailableException({
        code: 'RAG_TRACE_STORAGE_UNAVAILABLE',
      });
    return db.collection<TraceDocument>(COLLECTION);
  }

  async list(query: Record<string, unknown>) {
    const allowed = new Set([
      'limit',
      'cursor',
      'requestId',
      'organizationId',
      'projectId',
    ]);
    if (Object.keys(query).some((key) => !allowed.has(key)))
      throw new BadRequestException({ code: 'VALIDATION_FAILED' });
    const rawLimit = query.limit ?? '20';
    if (typeof rawLimit !== 'string' || !/^\d{1,3}$/.test(rawLimit))
      throw new BadRequestException({ code: 'VALIDATION_FAILED' });
    const limit = Number(rawLimit);
    if (limit < 1 || limit > 100)
      throw new BadRequestException({ code: 'VALIDATION_FAILED' });
    const filter: Record<string, unknown> = {};
    for (const key of ['requestId', 'organizationId', 'projectId']) {
      const value = query[key];
      if (value === undefined) continue;
      if (typeof value !== 'string' || !SAFE_ID.test(value))
        throw new BadRequestException({ code: 'VALIDATION_FAILED' });
      filter[`trace.${key}`] = value;
    }
    if (query.cursor !== undefined) {
      try {
        if (
          typeof query.cursor !== 'string' ||
          query.cursor.length > 1024 ||
          !/^[A-Za-z0-9_-]+$/.test(query.cursor)
        )
          throw new Error();
        const cursor = JSON.parse(
          Buffer.from(query.cursor, 'base64url').toString(),
        ) as { at?: unknown; id?: unknown };
        if (
          typeof cursor.at !== 'string' ||
          !Number.isFinite(Date.parse(cursor.at)) ||
          typeof cursor.id !== 'string' ||
          !SAFE_ID.test(cursor.id)
        )
          throw new Error();
        filter.$or = [
          { 'trace.startedAt': { $lt: cursor.at } },
          { 'trace.startedAt': cursor.at, 'trace.traceId': { $lt: cursor.id } },
        ];
      } catch {
        throw new BadRequestException({ code: 'VALIDATION_FAILED' });
      }
    }
    const rows = await this.collection()
      .find(filter, { projection: { _id: 0, trace: 1 } })
      .sort({ 'trace.startedAt': -1, 'trace.traceId': -1 })
      .limit(limit + 1)
      .toArray();
    const data = rows.slice(0, limit).map((row) => row.trace);
    const last = data.at(-1);
    return {
      data,
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(
              JSON.stringify({ at: last.startedAt, id: last.traceId }),
            ).toString('base64url')
          : null,
    };
  }

  async detail(traceId: string) {
    if (!SAFE_ID.test(traceId))
      throw new BadRequestException({ code: 'VALIDATION_FAILED' });
    const row = await this.collection().findOne(
      { 'trace.traceId': traceId },
      { projection: { _id: 0 } },
    );
    if (!row) throw new NotFoundException({ code: 'RAG_TRACE_NOT_FOUND' });
    return row;
  }

  async *capture(
    stream: AsyncGenerator<AiChatSseFrame>,
    context: TraceCaptureContext,
  ): AsyncGenerator<AiChatSseFrame> {
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const traceId = randomUUID();
    const [userId, organizationId] = context.cacheKey.split(':');
    let runId: string | null = null;
    let messageId: string | undefined;
    let userMessageId: string | undefined;
    let state: RuntimeState = 'interrupted';
    let answerStatus: 'answered' | 'no_answer' | null = null;
    let answer: string | null = null;
    let firstTextMs: number | null = null;
    let citations: readonly AiChatCitationDto[] = [];
    let steps: Extract<
      AiChatSseFrame,
      { event: 'completed' }
    >['data']['retrievalSteps'] = [];
    try {
      for await (const frame of stream) {
        if (frame.event === 'started') {
          runId = frame.data.runId;
          userMessageId = frame.data.userMessageId;
        }
        if (frame.event === 'delta' && frame.data.text && firstTextMs === null)
          firstTextMs = Math.round(performance.now() - started);
        if (frame.event === 'completed') {
          state = 'completed';
          messageId = frame.data.messageId;
          answer = frame.data.content;
          userMessageId ??= frame.data.replyToMessageId;
          answerStatus = frame.data.answerStatus;
          citations = frame.data.citations;
          steps = frame.data.retrievalSteps;
        }
        if (frame.event === 'failed') {
          state = frame.data.code === 'CANCELLED' ? 'cancelled' : 'failed';
          messageId = frame.data.messageId;
        }
        yield frame;
      }
    } catch (error) {
      state = 'failed';
      throw error;
    } finally {
      const durationMs = Math.round(performance.now() - started);
      try {
        let messages: TraceMessage[] = [];
        let conversationCoverage: 'complete' | 'partial' | 'not_recorded' =
          'not_recorded';
        let question = context.question ?? null;
        try {
          const history = await context.history();
          messages = history.items.map((message) => ({
            messageId: message.id,
            role: message.role,
            content: message.content.slice(0, 100000),
            createdAt: message.createdAt,
            traced: message.id === messageId || message.id === userMessageId,
          }));
          const current = history.items.find(
            (message) => message.id === messageId,
          );
          const user = history.items.find(
            (message) =>
              message.id === (current?.replyToMessageId ?? userMessageId),
          );
          question ??= user?.content ?? null;
          if (user)
            messages = messages.map((message) => ({
              ...message,
              traced: message.traced || message.messageId === user.id,
            }));
          conversationCoverage =
            history.hasMore ||
            history.items.some((message) => message.content.length > 100000)
              ? 'partial'
              : 'complete';
        } catch {
          this.logger.warn(
            `RAG trace ${traceId} conversation capture unavailable`,
          );
        }
        if (
          question &&
          !messages.some((message) => message.messageId === userMessageId)
        ) {
          messages.push({
            messageId: userMessageId ?? `${traceId}-user`,
            role: 'user',
            content: question.slice(0, 100000),
            traced: true,
          });
          conversationCoverage = 'partial';
        }
        if (
          answer &&
          !messages.some((message) => message.messageId === messageId)
        ) {
          messages.push({
            messageId: messageId ?? `${traceId}-answer`,
            role: 'assistant',
            content: answer.slice(0, 100000),
            traced: true,
          });
          conversationCoverage = 'partial';
        }
        let truncated = citations.length > 64 || steps.length > 64;
        let remainingMessageBytes = 512000;
        const retained = new Map<number, TraceMessage>();
        const priority = messages.map((message, index) => ({ message, index }));
        priority.sort(
          (left, right) =>
            Number(right.message.traced) - Number(left.message.traced) ||
            right.index - left.index,
        );
        for (const { message, index } of priority) {
          if (remainingMessageBytes <= 0) {
            truncated = true;
            continue;
          }
          const content = boundUtf8(
            message.content,
            Math.min(remainingMessageBytes, 100000),
          );
          truncated ||= content !== message.content;
          remainingMessageBytes -= Buffer.byteLength(content);
          retained.set(index, { ...message, content });
        }
        messages = [...retained]
          .sort(([left], [right]) => left - right)
          .map(([, message]) => message);
        if (truncated) conversationCoverage = 'partial';
        const modelContext = this.parseProviderContext(context.providerContext);
        truncated ||= modelContext.coverage === 'truncated';
        const capturedQuestion =
          question === null ? null : boundUtf8(question, 100000);
        const capturedAnswer =
          answer === null ? null : boundUtf8(answer, 100000);
        truncated ||=
          capturedQuestion !== question || capturedAnswer !== answer;
        const sources = citations.slice(0, 64).map((citation) => ({
          unitRef: `C-${citation.number}`,
          title: boundUtf8(
            citation.documentName ?? citation.sourceName ?? citation.documentId,
            1000,
          ),
          excerpt: boundUtf8(citation.snippet ?? '', 4000),
        }));
        const spans: TraceDocument['spans'] = [
          {
            spanId: 'request',
            parentSpanId: null,
            sequence: 0,
            kind: 'request',
            startOffsetMs: 0,
            durationMs,
            status: state,
          },
        ];
        steps.slice(0, 64).forEach((step, index) =>
          spans.push({
            spanId: `step-${index}`,
            parentSpanId: 'request',
            sequence: index + 1,
            kind:
              step.kind === 'answer'
                ? 'generation'
                : step.kind === 'session_context'
                  ? 'model_input'
                  : 'tool',
            startOffsetMs: null,
            durationMs:
              Number.isFinite(step.durationMs) && step.durationMs > 0
                ? step.durationMs
                : null,
            status:
              step.status ??
              (state === 'completed' ? 'completed' : 'interrupted'),
          }),
        );
        if (state === 'completed')
          spans.push({
            spanId: 'citations',
            parentSpanId: 'request',
            sequence: spans.length,
            kind: 'citation',
            startOffsetMs: null,
            durationMs: null,
            status: 'completed',
          });
        const document: TraceDocument = {
          schemaVersion: 1,
          trace: {
            traceId,
            requestId:
              context.requestId && SAFE_ID.test(context.requestId)
                ? context.requestId
                : traceId,
            runId,
            startedAt,
            runtimeState: state,
            answerStatus,
            captureState: truncated ? 'truncated' : 'partial',
            durationMs,
            firstTextMs,
            organizationId,
            projectId: context.projectId,
            userId,
            threadId: context.threadId,
            question: question?.slice(0, 2000) ?? null,
          },
          spans,
          checkpoints:
            state === 'completed'
              ? [
                  {
                    spanId: 'citations',
                    stage: 'final_citation',
                    coverage: citations.length > 64 ? 'truncated' : 'complete',
                    items: citations.slice(0, 64).map((citation) => ({
                      unitRef: `C-${citation.number}`,
                      citationNumber: citation.number,
                      disposition: 'present',
                    })),
                  },
                ]
              : [],
          content: {
            question: capturedQuestion,
            answer: capturedAnswer,
            messages,
            conversationCoverage,
            modelContext,
            sources,
          },
        };
        await this.collection().updateOne(
          { 'trace.traceId': traceId },
          { $setOnInsert: document },
          { upsert: true },
        );
      } catch {
        this.logger.warn(`RAG trace ${traceId} could not be persisted`);
      }
    }
  }

  private parseProviderContext(
    raw: unknown,
  ): TraceDocument['content']['modelContext'] {
    const unavailable: TraceDocument['content']['modelContext'] = {
      coverage: 'not_recorded',
      messages: [],
      sources: [],
    };
    if (
      !raw ||
      typeof raw !== 'object' ||
      !('messages' in raw) ||
      !Array.isArray(raw.messages) ||
      !('coverage' in raw) ||
      !['complete', 'partial', 'truncated'].includes(String(raw.coverage))
    )
      return unavailable;
    let remaining = 200000;
    let truncated = raw.messages.length > 64;
    const messages = raw.messages.slice(0, 64).flatMap((message: unknown) => {
      if (
        !message ||
        typeof message !== 'object' ||
        !('role' in message) ||
        !['system', 'user', 'assistant', 'tool'].includes(
          String(message.role),
        ) ||
        !('content' in message) ||
        typeof message.content !== 'string'
      ) {
        truncated = true;
        return [];
      }
      const content = boundUtf8(message.content, Math.min(remaining, 20000));
      truncated ||= content.length < message.content.length;
      remaining -= Buffer.byteLength(content);
      return [{ role: String(message.role), content }];
    });
    return messages.length
      ? {
          coverage:
            truncated || raw.coverage === 'truncated'
              ? 'truncated'
              : (raw.coverage as 'complete' | 'partial'),
          messages,
          sources: [],
          ...this.parseRetrieval(raw),
          ...this.parseGeneration(raw),
        }
      : unavailable;
  }

  private parseGeneration(
    raw: object,
  ): Pick<TraceDocument['content']['modelContext'], 'generation'> {
    if (
      !('generation' in raw) ||
      !raw.generation ||
      typeof raw.generation !== 'object'
    )
      return {};
    const value = raw.generation as Record<string, unknown>;
    if (
      (value.answerStatus !== 'answered' &&
        value.answerStatus !== 'no_answer') ||
      typeof value.groundingRequired !== 'boolean' ||
      (value.gate !== 'accepted' && value.gate !== 'no_claim_citations') ||
      ![
        'draftCharacters',
        'citationMarkerCount',
        'traceableCitationCount',
        'mappedCitationCount',
      ].every(
        (key) =>
          typeof value[key] === 'number' &&
          Number.isSafeInteger(value[key]) &&
          Number(value[key]) >= 0 &&
          Number(value[key]) <= 1000000,
      )
    )
      return {};
    const allowedReasons = [
      'no_sources',
      'empty_evidence',
      'weak_evidence',
      'insufficient_evidence',
      'context_budget',
    ];
    return {
      generation: {
        answerStatus: value.answerStatus,
        groundingRequired: value.groundingRequired,
        gate: value.gate,
        reason:
          value.reason === null
            ? null
            : typeof value.reason === 'string' &&
                allowedReasons.includes(value.reason)
              ? value.reason
              : 'unknown',
        draftCharacters: Number(value.draftCharacters),
        citationMarkerCount: Number(value.citationMarkerCount),
        traceableCitationCount: Number(value.traceableCitationCount),
        mappedCitationCount: Number(value.mappedCitationCount),
      },
    };
  }

  private parseRetrieval(
    raw: object,
  ): Pick<TraceDocument['content']['modelContext'], 'retrieval'> {
    if (
      !('retrieval' in raw) ||
      !raw.retrieval ||
      typeof raw.retrieval !== 'object'
    )
      return {};
    const value = raw.retrieval;
    if (
      !('sourceCount' in value) ||
      !('searches' in value) ||
      !Array.isArray(value.searches)
    )
      return {};
    const sourceCount = value.sourceCount;
    if (
      sourceCount !== null &&
      (typeof sourceCount !== 'number' ||
        !Number.isSafeInteger(sourceCount) ||
        sourceCount < 0)
    )
      return {};
    const searches = value.searches.slice(0, 16).flatMap((entry: unknown) => {
      if (
        !entry ||
        typeof entry !== 'object' ||
        !('query' in entry) ||
        typeof entry.query !== 'string' ||
        !('resultCount' in entry) ||
        typeof entry.resultCount !== 'number' ||
        !Number.isSafeInteger(entry.resultCount) ||
        entry.resultCount < 0
      )
        return [];
      return [
        {
          query: boundUtf8(entry.query, 4000),
          resultCount: entry.resultCount,
          reason:
            'reason' in entry && typeof entry.reason === 'string'
              ? entry.reason.slice(0, 64)
              : null,
        },
      ];
    });
    return { retrieval: { sourceCount, searches } };
  }
}
