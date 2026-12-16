import { ServiceUnavailableException } from '@nestjs/common';
import { StructuredExceptionFilter } from './structured-exception.filter';

describe('StructuredExceptionFilter', () => {
  it('keeps retry response sanitized and supplies Retry-After for Team retries', () => {
    const json = jest.fn();
    const response = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json,
      getHeader: jest.fn(),
    };
    const request = { requestId: 'request-123' };
    const host = {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => response,
      }),
    };

    new StructuredExceptionFilter().catch(
      new ServiceUnavailableException({
        code: 'RETRY_LATER',
        message: 'Retry with the same key.',
        details: { internal: 'must not leak' },
      }),
      host as never,
    );

    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '1');
    expect(response.status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      code: 'RETRY_LATER',
      message: 'Retry with the same key.',
      details: {},
      requestId: 'request-123',
    });
  });

  it('maps ioredis unavailability errors to fail-closed 503 REDIS_UNAVAILABLE without leaking internals (H-05)', () => {
    const json = jest.fn();
    const response = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json,
      getHeader: jest.fn(),
    };
    const request = {
      requestId: 'req-redis-down',
      method: 'POST',
      originalUrl: '/api/v1/ai-chat/projects/p1/knowledge-search',
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => response,
      }),
    };

    new StructuredExceptionFilter().catch(
      new Error(
        "Stream isn't writeable and enableOfflineQueue options is false",
      ),
      host as never,
    );

    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '1');
    expect(response.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'no-store',
    );
    expect(response.status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      code: 'REDIS_UNAVAILABLE',
      message: 'Service temporarily unavailable. Please retry shortly.',
      details: {},
      requestId: 'req-redis-down',
    });
  });

  it('keeps non-Redis unhandled errors mapped to 500 HTTP_500', () => {
    const json = jest.fn();
    const response = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json,
      getHeader: jest.fn(),
    };
    const request = {
      requestId: 'req-generic-500',
      method: 'GET',
      originalUrl: '/api/v1/health',
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => response,
      }),
    };

    new StructuredExceptionFilter().catch(
      new Error('Unexpected database invariant violation'),
      host as never,
    );

    expect(response.status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({
      code: 'HTTP_500',
      message: 'Internal server error',
      details: {},
      requestId: 'req-generic-500',
    });
  });
});
