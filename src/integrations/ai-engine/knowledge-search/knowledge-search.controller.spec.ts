import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';
import { KnowledgeSearchController } from './knowledge-search.controller';
import type { KnowledgeSearchService } from './knowledge-search.service';

const PROJECT_ID = '69e923c77859fd1c702d4c21';

function makeReq(
  headers: Record<string, string | undefined>,
  requestId = 'req-ctrl-1',
): Request & { requestId?: string } {
  return {
    headers,
    requestId,
  } as unknown as Request & { requestId?: string };
}

describe('KnowledgeSearchController (G06)', () => {
  const searchMock = jest.fn(() =>
    Promise.resolve({ items: [], generationCalls: 0 }),
  );
  const resolveSourceMock = jest.fn(() =>
    Promise.resolve({ authorized: true }),
  );
  const mockService = {
    search: searchMock,
    resolveSource: resolveSourceMock,
  } as unknown as KnowledgeSearchService;

  const controller = new KnowledgeSearchController(mockService);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects cookie-authenticated POST without CSRF token (C10)', async () => {
    const req = makeReq({
      cookie: 'continuum_access=abc; continuum_csrf=tok1',
    });

    await expect(
      controller.search(req, PROJECT_ID, { query: 'test' }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      controller.resolveSource(req, PROJECT_ID, { sagDocumentId: 'sag-1' }),
    ).rejects.toThrow(ForbiddenException);

    expect(searchMock).not.toHaveBeenCalled();
    expect(resolveSourceMock).not.toHaveBeenCalled();
  });

  it('accepts cookie-authenticated POST with matching X-CSRF-Token and ignores spoofed X-Continuum-* headers', async () => {
    const req = makeReq({
      cookie: 'continuum_access=abc; continuum_csrf=csrf-ok',
      'x-csrf-token': 'csrf-ok',
      'x-expected-organization-id': '69e923c77859fd1c702d4a01',
      'x-continuum-user-id': 'spoofed-admin',
      'x-continuum-role': 'PLATFORM_OPERATOR',
    });

    await controller.search(req, PROJECT_ID, { query: 'hello' });

    expect(searchMock).toHaveBeenCalledWith(
      {
        authorization: undefined,
        cookie: 'continuum_access=abc; continuum_csrf=csrf-ok',
        csrfToken: 'csrf-ok',
        organizationId: '69e923c77859fd1c702d4a01',
        requestId: 'req-ctrl-1',
      },
      PROJECT_ID,
      { query: 'hello' },
    );
  });

  it('accepts Bearer-authenticated POST for search and resolve-source', async () => {
    const req = makeReq({ authorization: 'Bearer jwt-token' });

    await controller.search(req, PROJECT_ID, { query: 'policy' });
    await controller.resolveSource(req, PROJECT_ID, {
      sagDocumentId: 'sag-doc-1',
    });

    expect(searchMock).toHaveBeenCalledTimes(1);
    expect(resolveSourceMock).toHaveBeenCalledTimes(1);
  });

  it('sets Cache-Control: no-store header metadata on both POST endpoints (S-HDR-01)', () => {
    const searchHandler = Object.getOwnPropertyDescriptor(
      KnowledgeSearchController.prototype,
      'search',
    )?.value as object;
    const resolveHandler = Object.getOwnPropertyDescriptor(
      KnowledgeSearchController.prototype,
      'resolveSource',
    )?.value as object;
    const searchHeaders = Reflect.getMetadata('__headers__', searchHandler) as
      Array<{ name: string; value: string }> | undefined;
    const resolveHeaders = Reflect.getMetadata(
      '__headers__',
      resolveHandler,
    ) as Array<{ name: string; value: string }> | undefined;

    expect(searchHeaders).toEqual(
      expect.arrayContaining([{ name: 'Cache-Control', value: 'no-store' }]),
    );
    expect(resolveHeaders).toEqual(
      expect.arrayContaining([{ name: 'Cache-Control', value: 'no-store' }]),
    );
  });

  it('rejects invalid projectId path parameters with 400 VALIDATION_FAILED', async () => {
    const req = makeReq({ authorization: 'Bearer jwt-token' });

    await expect(
      controller.search(req, '../bad/id', { query: 'policy' }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      controller.resolveSource(req, 'bad id', { sagDocumentId: 'sag-1' }),
    ).rejects.toThrow(BadRequestException);
  });
});
