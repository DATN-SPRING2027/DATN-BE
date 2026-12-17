import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { WorkNotesService } from '../../../services/capture/application/work-notes.service';
import type { AiChatRequestHeaders } from '../ai-chat.types';
import {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiObservabilityService,
  type AiEvidenceItem,
  type AiEvidenceResult,
  type AiObjectContextInput,
  type AiObservationEvent,
  type AiResolvedContext,
} from '../shared-ai';
import { KnowledgeSearchService } from './knowledge-search.service';

const PROJECT_ID = '69e923c77859fd1c702d4c21';
const ORG_ID = '69e923c77859fd1c702d4a01';
const USER_ID = '69e923c77859fd1c702d4b01';
const TASK_ID = '69e923c77859fd1c702d4d11';
const OTHER_TASK_ID = '69e923c77859fd1c702d4d99';

const HEADERS: AiChatRequestHeaders = {
  authorization: 'Bearer test-token',
  requestId: 'req-g06-1',
};

function makeContext(
  overrides: Partial<AiResolvedContext> = {},
): AiResolvedContext {
  return {
    feature: 'KNOWLEDGE_SEARCH',
    requestId: 'req-g06-1',
    principal: {
      userId: USER_ID,
      organizationId: ORG_ID,
      isProjectMember: true,
      isLeader: false,
      isManager: false,
    },
    organizationId: ORG_ID,
    projectId: PROJECT_ID,
    contextType: 'PROJECT',
    contextId: null,
    contextRevision: null,
    assignmentVersion: null,
    sourceScope: {
      level: 'PROJECT',
      projectIds: [PROJECT_ID],
      preferTaskId: null,
      explicitSources: [],
    },
    resolvedAt: '2026-12-16T06:30:00.000Z',
    ...overrides,
  };
}

function makeEvidenceItem(
  overrides: Partial<AiEvidenceItem> = {},
): AiEvidenceItem {
  return {
    provenance: 'VERIFIED_KNOWLEDGE',
    rank: 1,
    score: 0.91,
    sourceType: 'PROJECT_DOCUMENT',
    continuumSource: {
      kind: 'PROJECT_DOCUMENT',
      id: '69f000000000000000000001',
      version: 2,
      title: 'Access Revocation Policy',
      taskId: null,
      status: 'APPROVED',
    },
    sagSourceId: 'sag-src-1',
    sagDocumentId: 'sag-doc-1',
    documentVersionId: 'sag-ver-2',
    versionNo: 2,
    documentName: 'Access Revocation Policy.md',
    heading: 'Emergency Revocation',
    sectionPath: 'Security > Emergency Revocation',
    pageFrom: 3,
    pageTo: 4,
    chunkId: 'chunk-1',
    searchUnitId: 'unit-1',
    snippet: 'Revoking a source removes active search eligibility immediately.',
    taskLinked: false,
    ...overrides,
  };
}

function makeEvidenceResult(
  items: AiEvidenceItem[],
  overrides: Partial<AiEvidenceResult> = {},
): AiEvidenceResult {
  return {
    items,
    disposition: items.length > 0 ? 'EVIDENCE_FOUND' : 'NO_EVIDENCE',
    reasonCode: items.length > 0 ? null : 'NO_AUTHORIZED_EVIDENCE',
    degraded: false,
    authzFilteredCount: 0,
    timings: { retrievalMs: 42, authorizationMs: 12, e2eMs: 55 },
    generationCalls: 0,
    ...overrides,
  };
}

function createHarness(options?: { enabled?: boolean }) {
  const enabled = options?.enabled ?? true;
  const assertEnabledMock = jest.fn(() => {
    if (!enabled) {
      throw new NotFoundException({
        code: 'AI_FEATURE_DISABLED',
        message: 'This AI feature is not enabled.',
      });
    }
  });
  const featureFlags = {
    isEnabled: jest.fn(() => enabled),
    assertEnabled: assertEnabledMock,
  } as unknown as AiFeatureFlagsService;

  const resolveContextMock = jest.fn(() => Promise.resolve(makeContext()));
  const withObjectContextMock = jest.fn(
    (ctx: AiResolvedContext, obj: AiObjectContextInput): AiResolvedContext => ({
      ...ctx,
      sourceScope: {
        ...ctx.sourceScope,
        preferTaskId: obj.preferTaskId ?? ctx.sourceScope.preferTaskId,
      },
    }),
  );
  const contextResolver = {
    resolve: resolveContextMock,
    withObjectContext: withObjectContextMock,
  } as unknown as AiContextResolver;

  const retrieveMock = jest.fn(() =>
    Promise.resolve(makeEvidenceResult([makeEvidenceItem()])),
  );
  const groundedAnswerMock = jest.fn();
  const evidenceService = {
    retrieve: retrieveMock,
    groundedAnswer: groundedAnswerMock,
  } as unknown as AiEvidenceService;

  const recordObservationMock = jest.fn<void, [AiObservationEvent]>();
  const observability = {
    startTimer: jest.fn(() => () => 55),
    record: recordObservationMock,
    recordTokenUsage: jest.fn(),
  } as unknown as AiObservabilityService;

  const listWorkReportsMock = jest.fn(() =>
    Promise.resolve<{ data: Array<{ id: string }> }>({ data: [] }),
  );
  const resolveBatchMock = jest.fn(() =>
    Promise.resolve(
      new Map([
        [
          'sag-doc-1',
          {
            outcome: 'AUTHORIZED' as const,
            source: {
              kind: 'PROJECT_DOCUMENT' as const,
              id: '69f000000000000000000001',
              version: 2,
              title: 'Access Revocation Policy',
              status: 'APPROVED',
              isRevoked: false,
            },
          },
        ],
      ]),
    ),
  );
  const workNotes = {
    listWorkReports: listWorkReportsMock,
    resolveContinuumSourcesBySagDocumentIds: resolveBatchMock,
  } as unknown as WorkNotesService;

  const service = new KnowledgeSearchService(
    featureFlags,
    contextResolver,
    evidenceService,
    observability,
    workNotes,
  );

  return {
    service,
    resolveContextMock,
    retrieveMock,
    groundedAnswerMock,
    recordObservationMock,
    listWorkReportsMock,
    resolveBatchMock,
  };
}

describe('KnowledgeSearchService (G06)', () => {
  it('fails closed with 404 AI_FEATURE_DISABLED when flag is off', async () => {
    const { service, retrieveMock, recordObservationMock } = createHarness({
      enabled: false,
    });

    await expect(
      service.search(HEADERS, PROJECT_ID, { query: 'revocation policy' }),
    ).rejects.toThrow(NotFoundException);
    expect(retrieveMock).not.toHaveBeenCalled();
    expect(recordObservationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        feature: 'KNOWLEDGE_SEARCH',
        failureCategory: 'FEATURE_DISABLED',
        generationCalls: 0,
      }),
    );

    await expect(
      service.resolveSource(HEADERS, PROJECT_ID, {
        sagDocumentId: 'sag-doc-1',
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('propagates 404 PROJECT_NOT_FOUND for unauthorized project / non-member Manager', async () => {
    const { service, resolveContextMock, retrieveMock } = createHarness();
    resolveContextMock.mockRejectedValueOnce(
      new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      }),
    );

    await expect(
      service.search(HEADERS, PROJECT_ID, { query: 'architecture' }),
    ).rejects.toThrow(NotFoundException);
    expect(retrieveMock).not.toHaveBeenCalled();
  });

  it('executes search-only retrieval (0 generation calls) with exact version metadata and opaque AI Chat ref', async () => {
    const { service, retrieveMock, groundedAnswerMock, recordObservationMock } =
      createHarness();
    const doc1 = makeEvidenceItem();
    const doc2 = makeEvidenceItem({
      rank: 2,
      sourceType: 'WORK_REPORT',
      sagDocumentId: 'sag-doc-2',
      documentVersionId: 'sag-ver-3',
      versionNo: 1,
      documentName: 'Báo cáo tuần 48',
      heading: 'Kết quả triển khai',
      sectionPath: 'Tuần 48 > Kết quả',
      snippet: 'Đã hoàn tất kiểm thử chính sách thu hồi quyền truy cập.',
      continuumSource: {
        kind: 'WORK_REPORT',
        id: '69f000000000000000000002',
        version: 1,
        title: 'Báo cáo tuần 48',
        taskId: TASK_ID,
        status: 'APPROVED',
      },
    });
    retrieveMock.mockResolvedValueOnce(makeEvidenceResult([doc1, doc2]));

    const response = await service.search(HEADERS, PROJECT_ID, {
      query: 'chính sách thu hồi quyền truy cập',
      // Spoofed claims must be ignored (T-ALL-02)
      role: 'PLATFORM_OPERATOR',
      organizationId: 'other-org',
      allowedProjectIds: ['other-proj'],
      sources: ['secret-source'],
    });

    expect(response.generationCalls).toBe(0);
    expect(groundedAnswerMock).not.toHaveBeenCalled();
    expect(response.context.projectId).toBe(PROJECT_ID);
    expect(response.disposition).toBe('EVIDENCE_FOUND');
    expect(response.reasonCode).toBeNull();
    expect(response.pagination).toEqual({
      page: 1,
      pageSize: 10,
      total: 2,
      totalPages: 1,
      hasNext: false,
      hasPrevious: false,
      boundedMaxResults: 20,
    });
    expect(response.items).toHaveLength(2);
    expect(response.items[0]).toMatchObject({
      rank: 1,
      provenance: 'VERIFIED_KNOWLEDGE',
      sourceType: 'PROJECT_DOCUMENT',
      title: 'Access Revocation Policy',
      documentVersionId: 'sag-ver-2',
      versionNo: 2,
      sectionPath: 'Security > Emergency Revocation',
      pageFrom: 3,
      pageTo: 4,
      navigation: {
        canOpenSource: true,
        canOpenSection: true,
        canOpenTask: false,
        canOpenInAiChat: true,
        aiChatContextRef: {
          projectId: PROJECT_ID,
          sourceRef: 'sag-doc-1',
          documentVersionId: 'sag-ver-2',
          sourceType: 'PROJECT_DOCUMENT',
          versionNo: 2,
        },
      },
    });
    // Must not expose raw score or authzFilteredCount to FE (C08 / §11.3)
    expect('score' in response.items[0]).toBe(false);
    expect('authzFilteredCount' in response).toBe(false);
    expect(
      JSON.stringify(response.items[0].navigation.aiChatContextRef),
    ).not.toContain('Revoking a source');
    expect(response.items[1].relatedTaskId).toBe(TASK_ID);
    expect(response.items[1].navigation.canOpenTask).toBe(true);

    // Observability must not log query or snippet text (T-ALL-11)
    const obsArg = recordObservationMock.mock.calls[0][0];
    expect(obsArg.generationCalls).toBe(0);
    expect(JSON.stringify(obsArg)).not.toContain('thu hồi');
    expect(JSON.stringify(obsArg)).not.toContain('Revoking a source');
  });

  it('rejects WORK_NOTE filter, asOf parameter (C03), and invalid input with 400 VALIDATION_FAILED', async () => {
    const { service } = createHarness();

    await expect(
      service.search(HEADERS, PROJECT_ID, {
        query: 'test',
        filters: { sourceTypes: ['WORK_NOTE'] },
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.search(HEADERS, PROJECT_ID, {
        query: 'test',
        asOf: '2026-01-01T00:00:00Z',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.search(HEADERS, PROJECT_ID, {
        query: 'test',
        filters: { asOf: '2026-01-01' },
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.search(HEADERS, PROJECT_ID, { query: '   ' }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.search(HEADERS, PROJECT_ID, {
        query: 'test',
        filters: { taskId: 'not-an-object-id' },
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.search(HEADERS, PROJECT_ID, {
        query: 'test',
        pageSize: 50,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('strictly filters by versionNo and taskId (via WorkNotesService G07 verifiedTaskIds) without broadening scope or leaking task existence', async () => {
    const { service, retrieveMock, listWorkReportsMock } = createHarness();
    const docV1 = makeEvidenceItem({
      rank: 1,
      sagDocumentId: 'sag-doc-v1',
      documentVersionId: 'ver-1',
      versionNo: 1,
      continuumSource: {
        kind: 'PROJECT_DOCUMENT',
        id: '69f000000000000000000010',
        version: 1,
        title: 'Spec v1',
        taskId: null,
        status: 'APPROVED',
      },
    });
    const reportV2 = makeEvidenceItem({
      rank: 2,
      sourceType: 'WORK_REPORT',
      sagDocumentId: 'sag-rep-1',
      documentVersionId: 'ver-rep-2',
      versionNo: 2,
      continuumSource: {
        kind: 'WORK_REPORT',
        id: '69f000000000000000000020',
        version: 2,
        title: 'Weekly Report',
        taskId: null,
        status: 'APPROVED',
      },
    });
    retrieveMock.mockResolvedValue(makeEvidenceResult([docV1, reportV2]));
    listWorkReportsMock.mockResolvedValueOnce({
      data: [{ id: '69f000000000000000000020' }],
    });

    const filtered = await service.search(HEADERS, PROJECT_ID, {
      query: 'release verification',
      filters: {
        sourceTypes: ['WORK_REPORT'],
        taskId: TASK_ID,
        versionNo: 2,
      },
    });

    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0].rank).toBe(1);
    expect(filtered.items[0].continuumSource?.id).toBe(
      '69f000000000000000000020',
    );
    expect(filtered.items[0].relatedTaskId).toBe(TASK_ID);
    expect(filtered.items[0].taskLinked).toBe(true);
    expect(filtered.pagination.total).toBe(1);

    // Foreign or nonexistent taskId yields identical empty result (no TASK_NOT_FOUND oracle, #159)
    listWorkReportsMock.mockResolvedValueOnce({
      data: [],
    });
    const emptyForeign = await service.search(HEADERS, PROJECT_ID, {
      query: 'release verification',
      filters: { taskId: OTHER_TASK_ID },
    });
    expect(emptyForeign.items).toEqual([]);
    expect(emptyForeign.pagination.total).toBe(0);
    expect(emptyForeign.disposition).toBe('NO_EVIDENCE');
    expect(emptyForeign.reasonCode).toBe('NO_AUTHORIZED_EVIDENCE');
  });

  it('produces identical empty response whether 0 docs matched or unauthorized docs were filtered (C08 zero count oracle)', async () => {
    const { service, retrieveMock } = createHarness();

    retrieveMock.mockResolvedValueOnce(
      makeEvidenceResult([], { authzFilteredCount: 0 }),
    );
    const naturalEmpty = await service.search(HEADERS, PROJECT_ID, {
      query: 'nonexistent term',
    });

    retrieveMock.mockResolvedValueOnce(
      makeEvidenceResult([], { authzFilteredCount: 7 }),
    );
    const filteredEmpty = await service.search(HEADERS, PROJECT_ID, {
      query: 'nonexistent term',
    });

    expect(filteredEmpty).toEqual(naturalEmpty);
    expect(filteredEmpty.pagination.total).toBe(0);
    expect(filteredEmpty.disposition).toBe('NO_EVIDENCE');
    expect(filteredEmpty.reasonCode).toBe('NO_AUTHORIZED_EVIDENCE');
  });

  it('supports bounded pagination with re-indexed ranks', async () => {
    const { service, retrieveMock } = createHarness();
    const fiveItems = [1, 2, 3, 4, 5].map((n) =>
      makeEvidenceItem({
        rank: n,
        sagDocumentId: `sag-doc-${n}`,
        documentVersionId: `sag-ver-${n}`,
        continuumSource: {
          kind: 'PROJECT_DOCUMENT',
          id: `69f00000000000000000000${n}`,
          version: 1,
          title: `Doc ${n}`,
          taskId: null,
          status: 'APPROVED',
        },
      }),
    );
    retrieveMock.mockResolvedValueOnce(makeEvidenceResult(fiveItems));

    const page2 = await service.search(HEADERS, PROJECT_ID, {
      query: 'architecture',
      page: 2,
      pageSize: 2,
    });

    expect(page2.items.map((item) => item.rank)).toEqual([3, 4]);
    expect(page2.items.map((item) => item.title)).toEqual(['Doc 3', 'Doc 4']);
    expect(page2.pagination).toEqual({
      page: 2,
      pageSize: 2,
      total: 5,
      totalPages: 3,
      hasNext: true,
      hasPrevious: true,
      boundedMaxResults: 20,
    });
  });

  it('withholds all results when SAG live guard reports in-flight revocation', async () => {
    const { service, retrieveMock } = createHarness();
    retrieveMock.mockResolvedValueOnce(
      makeEvidenceResult([], {
        disposition: 'WITHHELD',
        reasonCode: 'SOURCE_REVOKED',
        degraded: true,
        authzFilteredCount: 3,
      }),
    );

    const response = await service.search(HEADERS, PROJECT_ID, {
      query: 'secret token',
    });

    expect(response.items).toEqual([]);
    expect(response.disposition).toBe('WITHHELD');
    expect(response.reasonCode).toBe('SOURCE_REVOKED');
    expect(response.revokedBySecurityGuard).toBe(true);
    expect(response.degraded).toBe(true);
    expect(response.generationCalls).toBe(0);
  });

  describe('resolveSource (live access revalidation)', () => {
    it('returns authorized metadata and opaque navigation target for APPROVED PROJECT_DOCUMENT', async () => {
      const { service } = createHarness();

      const res = await service.resolveSource(HEADERS, PROJECT_ID, {
        sagDocumentId: 'sag-doc-1',
        documentVersionId: 'sag-ver-2',
        versionNo: 2,
      });

      expect(res.authorized).toBe(true);
      expect(res.source).toMatchObject({
        kind: 'PROJECT_DOCUMENT',
        id: '69f000000000000000000001',
        version: 2,
        title: 'Access Revocation Policy',
        status: 'APPROVED',
      });
      expect(res.navigation).toEqual({
        targetKind: 'PROJECT_DOCUMENT',
        projectId: PROJECT_ID,
        entityId: '69f000000000000000000001',
        versionNo: 2,
        taskId: null,
      });
    });

    const blockedCases: ReadonlyArray<readonly [string, unknown]> = [
      [
        'revoked source',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'PROJECT_DOCUMENT',
            id: '69f000000000000000000001',
            version: 2,
            status: 'REVOKED',
            isRevoked: true,
          },
        },
      ],
      [
        'draft source',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'PROJECT_DOCUMENT',
            id: '69f000000000000000000001',
            version: 2,
            status: 'DRAFT',
            isRevoked: false,
          },
        },
      ],
      [
        'archived source',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'PROJECT_DOCUMENT',
            id: '69f000000000000000000001',
            version: 2,
            status: 'ARCHIVED',
            isRevoked: false,
          },
        },
      ],
      [
        'Tier-4 WORK_NOTE',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'WORK_NOTE',
            id: '69f000000000000000000009',
            version: 1,
            status: 'APPROVED',
            isRevoked: false,
          },
        },
      ],
      ['DENIED viewer ACL', { outcome: 'DENIED' }],
      [
        'NOT_CONTINUUM_SOURCE foreign SAG ID (#159)',
        { outcome: 'NOT_CONTINUUM_SOURCE' },
      ],
      [
        'version mismatch (superseded v1 requested, live v2)',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'PROJECT_DOCUMENT',
            id: '69f000000000000000000001',
            version: 2,
            status: 'APPROVED',
            isRevoked: false,
          },
        },
      ],
    ];

    it.each(blockedCases)(
      'rejects %s with uniform 404 SOURCE_NOT_AVAILABLE',
      async (_label, outcome) => {
        const { service, resolveBatchMock } = createHarness();
        resolveBatchMock.mockResolvedValueOnce(
          new Map([['sag-doc-1', outcome as never]]),
        );

        let caught: unknown;
        try {
          await service.resolveSource(HEADERS, PROJECT_ID, {
            sagDocumentId: 'sag-doc-1',
            versionNo: 1,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(NotFoundException);
        expect((caught as NotFoundException).getResponse()).toMatchObject({
          code: 'SOURCE_NOT_AVAILABLE',
        });
      },
    );

    it('fails closed with 503 KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE when resolver throws', async () => {
      const { service, resolveBatchMock } = createHarness();
      resolveBatchMock.mockRejectedValueOnce(
        new Error('MongoDB connection reset'),
      );

      await expect(
        service.resolveSource(HEADERS, PROJECT_ID, {
          sagDocumentId: 'sag-doc-1',
        }),
      ).rejects.toThrow(ServiceUnavailableException);
    });
  });
});
