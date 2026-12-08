import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, Optional } from '@nestjs/common';
import type { Job } from 'bullmq';
import {
  KnowledgeOutboxConsumer,
  type KnowledgeOutboxRunResult,
} from '../outbox/knowledge-outbox.consumer';
import { QueueRuntime, type QueueJobData } from './queue-runtime';
import { QUEUE_NAMES } from './queue.names';
import {
  buildKnowledgeIngestionJobId,
  KNOWLEDGE_INGESTION_INITIAL_RETRY_MS,
} from './queue.policy';

const INGESTION_WORKER_CONCURRENCY = Math.max(
  1,
  Math.min(64, Number(process.env.INGESTION_WORKER_CONCURRENCY ?? 8) || 8),
);

const RETRY_CLOCK_BUFFER_MS = 250;

@Processor(QUEUE_NAMES.ingestion, {
  concurrency: INGESTION_WORKER_CONCURRENCY,
})
export class KnowledgeIngestionProcessor extends WorkerHost {
  private readonly logger = new Logger(KnowledgeIngestionProcessor.name);

  constructor(
    private readonly knowledgeOutboxConsumer: KnowledgeOutboxConsumer,
    @Optional() private readonly queueRuntime?: QueueRuntime,
  ) {
    super();
  }

  async process(
    job: Job<QueueJobData>,
  ): Promise<{ documentId: string; outcomes: KnowledgeOutboxRunResult[] }> {
    const rawDocumentId = job.data?.payload?.documentId;
    const documentId =
      typeof rawDocumentId === 'string' ? rawDocumentId.trim() : '';
    if (!documentId) {
      return { documentId: '', outcomes: [] };
    }

    const outcomes =
      await this.knowledgeOutboxConsumer.processDocumentEvents(documentId);

    if (outcomes.includes('RETRY')) {
      const retrySchedule =
        typeof this.knowledgeOutboxConsumer.getPendingRetrySchedule ===
        'function'
          ? await this.knowledgeOutboxConsumer
              .getPendingRetrySchedule(documentId)
              .catch(() => null)
          : null;
      const delayMs = retrySchedule
        ? Math.max(
            1_000,
            retrySchedule.nextAttemptAt.getTime() -
              Date.now() +
              RETRY_CLOCK_BUFFER_MS,
          )
        : KNOWLEDGE_INGESTION_INITIAL_RETRY_MS;
      const priorAttempt = Number(job.data?.payload?.retryAttempt ?? 0);
      const retryAttempt = Math.max(
        1,
        retrySchedule?.attemptCount ??
          (Number.isFinite(priorAttempt) ? priorAttempt + 1 : 1),
      );
      const retryEvent =
        retrySchedule?.eventName ??
        job.data?.event ??
        'KNOWLEDGE_SOURCE_APPROVED';
      const retryVersion =
        retrySchedule?.version ?? Number(job.data?.payload?.version ?? 0);
      const retryJobId = buildKnowledgeIngestionJobId({
        documentId,
        event: retryEvent,
        version: retryVersion,
        outboxId: retrySchedule?.outboxId,
        retryAttempt,
      });

      this.logger.warn(
        `knowledge_ingestion_worker_retry_scheduled (${documentId}, job=${String(job.id ?? '')}, delayMs=${delayMs}, nextJobId=${retryJobId})`,
      );

      if (this.queueRuntime) {
        await this.queueRuntime.add(
          QUEUE_NAMES.ingestion,
          'knowledge-outbox-sync',
          {
            event: retryEvent,
            payload: {
              ...(job.data?.payload ?? {}),
              documentId,
              version: retryVersion,
              retryAttempt,
            },
            ...(job.data?.requestId ? { requestId: job.data.requestId } : {}),
          },
          {
            jobId: retryJobId,
            delay: delayMs,
            attempts: 1,
          },
        );
        return { documentId, outcomes };
      }

      throw new Error(`KNOWLEDGE_INGESTION_RETRY_PENDING:${documentId}`);
    }

    return { documentId, outcomes };
  }
}
