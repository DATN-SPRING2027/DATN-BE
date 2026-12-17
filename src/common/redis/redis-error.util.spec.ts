import { ServiceUnavailableException } from '@nestjs/common';
import {
  createRedisUnavailableException,
  isRedisUnavailableError,
  REDIS_UNAVAILABLE_CODE,
} from './redis-error.util';

describe('redis-error.util (H-05 fail-closed 503 mapping)', () => {
  it('recognizes ioredis MaxRetriesPerRequestError and ClusterAllFailedError', () => {
    const maxRetries = new Error(
      'Reached the max retries per request limit (which is 1).',
    );
    maxRetries.name = 'MaxRetriesPerRequestError';
    expect(isRedisUnavailableError(maxRetries)).toBe(true);

    const clusterFailed = new Error('Failed to refresh slots cache.');
    clusterFailed.name = 'ClusterAllFailedError';
    expect(isRedisUnavailableError(clusterFailed)).toBe(true);
  });

  it('recognizes enableOfflineQueue, Connection is closed, and Command timed out errors', () => {
    expect(
      isRedisUnavailableError(
        new Error(
          "Stream isn't writeable and enableOfflineQueue options is false",
        ),
      ),
    ).toBe(true);
    expect(isRedisUnavailableError(new Error('Connection is closed.'))).toBe(
      true,
    );
    expect(isRedisUnavailableError(new Error('Command timed out'))).toBe(true);
    expect(isRedisUnavailableError(new Error('Connect timeout'))).toBe(true);
    expect(
      isRedisUnavailableError(
        new Error('LOADING Redis is loading the dataset in memory'),
      ),
    ).toBe(true);
  });

  it('recognizes dual-stack AggregateError ECONNREFUSED originating from ioredis', () => {
    const inner = Object.assign(
      new Error('connect ECONNREFUSED 127.0.0.1:6380'),
      {
        code: 'ECONNREFUSED',
      },
    );
    const agg = Object.assign(new AggregateError([inner], ''), {
      code: 'ECONNREFUSED',
      stack:
        'AggregateError: \n    at Redis.connect (node_modules/ioredis/built/Redis.js:120:11)',
    });
    expect(isRedisUnavailableError(agg)).toBe(true);
  });

  it('does NOT misclassify unrelated non-Redis errors', () => {
    expect(isRedisUnavailableError(new Error('Unexpected null pointer'))).toBe(
      false,
    );
    const genericConn = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
      stack:
        'Error: connect ECONNREFUSED\n    at MongoClient.connect (mongodb/client.js:42:5)',
    });
    expect(isRedisUnavailableError(genericConn)).toBe(false);
    expect(isRedisUnavailableError(null)).toBe(false);
  });

  it('builds a sanitized 503 ServiceUnavailableException', () => {
    const exc = createRedisUnavailableException();
    expect(exc).toBeInstanceOf(ServiceUnavailableException);
    expect(exc.getStatus()).toBe(503);
    expect(exc.getResponse()).toEqual({
      code: REDIS_UNAVAILABLE_CODE,
      message: 'Service temporarily unavailable. Please retry shortly.',
    });
  });
});
