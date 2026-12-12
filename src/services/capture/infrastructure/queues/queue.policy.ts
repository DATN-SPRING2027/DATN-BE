import type { JobsOptions } from 'bullmq';

export const KNOWLEDGE_INGESTION_MAX_ATTEMPTS = 5;
export const KNOWLEDGE_INGESTION_INITIAL_RETRY_MS = 15_000;
export const KNOWLEDGE_INGESTION_MAX_RETRY_MS = 5 * 60_000;

export const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: KNOWLEDGE_INGESTION_INITIAL_RETRY_MS,
  },
  removeOnComplete: { count: 1000 },
  removeOnFail: { count: 5000 },
};

function sanitizeBullMqJobIdSegment(segment: string): string {
  return segment.replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * Builds a deterministic BullMQ custom jobId containing ZERO `:` characters.
 * BullMQ rejects custom jobIds containing `:` (`Custom Id cannot contain :`).
 */
export function buildKnowledgeIngestionJobId(params: {
  documentId: string;
  event: string;
  version: number;
  outboxId?: string;
  retryAttempt?: number;
  extraSegment?: string;
}): string {
  const parts = [
    'knowledge',
    sanitizeBullMqJobIdSegment(params.documentId),
    sanitizeBullMqJobIdSegment(params.event),
    `v${params.version}`,
  ];
  if (params.outboxId) {
    parts.push(sanitizeBullMqJobIdSegment(params.outboxId));
  }
  if (params.extraSegment) {
    parts.push(sanitizeBullMqJobIdSegment(params.extraSegment));
  }
  if (
    typeof params.retryAttempt === 'number' &&
    Number.isInteger(params.retryAttempt) &&
    params.retryAttempt > 0
  ) {
    parts.push(`retry-${params.retryAttempt}`);
  }
  return parts.join('-');
}
