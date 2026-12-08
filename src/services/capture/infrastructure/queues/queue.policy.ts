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
