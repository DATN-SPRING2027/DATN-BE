import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Request } from 'express';
import type { WorkNotesService } from '../../../services/capture/application/work-notes.service';
import {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiObservabilityService,
  type AiEvidenceItem,
  type AiResolvedContext,
} from '../shared-ai';
import { KnowledgeSearchController } from './knowledge-search.controller';
import { KnowledgeSearchService } from './knowledge-search.service';

const ORG_A = '69e923c77859fd1c702d4c10';
const PROJECT_A = '69e923c77859fd1c702d4c21';
const USER_MEMBER = '69e923c77859fd1c702d4c31';
const TASK_FOREIGN = '69e923c77859fd1c702d4c99';

function makeContext(
  overrides?: Partial<AiResolvedContext>,
): AiResolvedContext {
  return {
    feature: 'KNOWLEDGE_SEARCH',
    requestId: 'req-g06-sec',
    principal: {
      userId: USER_MEMBER,
      organizationId: ORG_A,
      isProjectMember: true,
      isLeader: false,
      isManager: false,
    },
    organizationId: ORG_A,
    projectId: PROJECT_A,
    contextType: 'PROJECT',
    contextId: null,
    contextRevision: null,
    assignmentVersion: null,
    sourceScope: {
      level: 'PROJECT',
      projectIds: [PROJECT_A],
      preferTaskId: null,
      explicitSources: [],
    },
    resolvedAt: '2026-12-16T06:43:00.000Z',
    ...overrides,
  };
}

function makeEvidenceItem(overrides?: Partial<AiEvidenceItem>): AiEvidenceItem {
  return {
    provenance: 'VERIFIED_KNOWLEDGE',
    rank: 1,
    score: 0.91,
    sourceType: 'PROJECT_DOCUMENT',
    continuumSource: {
      kind: 'PROJECT_DOCUMENT',
      id: '69e923c77859fd1c702d4c81',
      version: 2,
      title: 'Auth Policy',
      taskId: null,
      status: 'APPROVED',
    },
    sagSourceId: 'sag-src-1',
    sagDocumentId: 'sag-doc-1',
    documentVersionId: 'sag-ver-2',
    versionNo: 2,
    documentName: 'AuthPolicy.md',
    heading: 'Revocation',
    sectionPath: 'Auth > Revocation',
    pageFrom: 2,
    pageTo: 2,
    chunkId: 'chk-1',
    searchUnitId: 'su-1',
    snippet: 'Revoked documents are excluded immediately.',
    taskLinked: false,
    ...overrides,
  };
}

function makeHarness(opts?: {
  flagEnabled?: boolean;
  resolveError?: Error;
  retrieveResult?: Record<string, unknown>;
  workNotes?: Partial<WorkNotesService>;
}) {
  const featureFlags = {
    assertEnabled: jest.fn().mockImplementation(() => {
      if (opts?.flagEnabled === false) {
        throw new NotFoundException({
          code: 'AI_FEATURE_DISABLED',
          message: 'Disabled',
        });
      }
    }),
  } as unknown as AiFeatureFlagsService;

  const contextResolver = {
    resolve: opts?.resolveError
      ? jest.fn().mockRejectedValue(opts.resolveError)
      : jest.fn().mockResolvedValue(makeContext()),
    withObjectContext: jest
      .fn()
      .mockImplementation(
        (ctx: AiResolvedContext, extra: { preferTaskId?: string | null }) => ({
          ...ctx,
          sourceScope: {
            ...ctx.sourceScope,
            preferTaskId: extra.preferTaskId ?? null,
          },
        }),
      ),
  } as unknown as AiContextResolver;

  const retrieve = jest.fn().mockResolvedValue(
    opts?.retrieveResult ?? {
      items: [makeEvidenceItem()],
      disposition: 'EVIDENCE_FOUND',
      reasonCode: null,
      degraded: false,
      authzFilteredCount: 4,
      timings: { retrievalMs: 11, authorizationMs: 3, e2eMs: 14 },
      generationCalls: 0,
    },
  );
  const groundedAnswer = jest.fn();

  const evidenceService = {
    retrieve,
    groundedAnswer,
  } as unknown as AiEvidenceService;

  const workNotes = {
    listWorkReports: jest.fn().mockResolvedValue({ data: [] }),
    resolveContinuumSourcesBySagDocumentIds: jest
      .fn()
      .mockResolvedValue(new Map()),
    ...opts?.workNotes,
  } as unknown as WorkNotesService;

  const observability = new AiObservabilityService();
  const service = new KnowledgeSearchService(
    featureFlags,
    contextResolver,
    evidenceService,
    observability,
    workNotes,
  );
  const controller = new KnowledgeSearchController(service);
  return {
    controller,
    service,
    retrieve,
    groundedAnswer,
    workNotes,
    contextResolver,
  };
}

describe('G06 Knowledge Search Security Regressions (T-G06-01..08, C03, C08, C10)', () => {
  // T-ALL-10: Disabled feature flag -> 404 AI_FEATURE_DISABLED
  it('blocks search and resolve-source with 404 AI_FEATURE_DISABLED when flag is off', async () => {
    const { service, retrieve } = makeHarness({ flagEnabled: false });
    await expect(
      service.search({ authorization: 'Bearer t' }, PROJECT_A, {
        query: 'revocation',
      }),
    ).rejects.toMatchObject({
      status: 404,
      response: { code: 'AI_FEATURE_DISABLED' },
    });
    await expect(
      service.resolveSource({ authorization: 'Bearer t' }, PROJECT_A, {
        sagDocumentId: 'sag-doc-1',
      }),
    ).rejects.toMatchObject({
      status: 404,
      response: { code: 'AI_FEATURE_DISABLED' },
    });
    expect(retrieve).not.toHaveBeenCalled();
  });

  // T-ALL-12 / C10: Cookie-authenticated POST requires CSRF on both endpoints
  it('rejects cookie-authenticated POST /knowledge-search and /resolve-source without CSRF (403)', async () => {
    const { controller, retrieve } = makeHarness();
    const req = {
      headers: { cookie: 'continuum_access=tok; __Host-csrf=csrf-ok' },
    } as unknown as Request;

    await expect(
      controller.search(req, PROJECT_A, { query: 'auth' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.resolveSource(req, PROJECT_A, { sagDocumentId: 'sag-doc-1' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(retrieve).not.toHaveBeenCalled();
  });

  // T-G06-04 & C08: 0 LLM calls, zero raw stats/score/authzFilteredCount leak, identical empty state
  it('makes 0 answer-generation calls and never leaks authzFilteredCount, raw score, or count oracle', async () => {
    const filteredEmpty = makeHarness({
      retrieveResult: {
        items: [],
        disposition: 'NO_EVIDENCE',
        reasonCode: 'NO_AUTHORIZED_EVIDENCE',
        degraded: false,
        authzFilteredCount: 7, // 7 unauthorized hits filtered out
        timings: { retrievalMs: 9, authorizationMs: 2, e2eMs: 11 },
        generationCalls: 0,
      },
    });
    const trueEmpty = makeHarness({
      retrieveResult: {
        items: [],
        disposition: 'NO_EVIDENCE',
        reasonCode: 'NO_AUTHORIZED_EVIDENCE',
        degraded: false,
        authzFilteredCount: 0,
        timings: { retrievalMs: 9, authorizationMs: 2, e2eMs: 11 },
        generationCalls: 0,
      },
    });

    const r1 = await filteredEmpty.service.search(
      { authorization: 'Bearer t' },
      PROJECT_A,
      { query: 'W4CANARY-SECRET-DOC' },
    );
    const r2 = await trueEmpty.service.search(
      { authorization: 'Bearer t' },
      PROJECT_A,
      { query: 'W4CANARY-SECRET-DOC' },
    );

    expect(filteredEmpty.groundedAnswer).not.toHaveBeenCalled();
    expect(r1.generationCalls).toBe(0);
    expect(r1.pagination.total).toBe(0);
    // Identical response body between "7 hidden unauthorized hits" and "0 hits" (no count oracle)
    expect(r1).toEqual(r2);
    expect(JSON.stringify(r1)).not.toContain('authzFilteredCount');
    expect(JSON.stringify(r1)).not.toContain('acl_filtered');
  });

  // T-G06-01 & C03: Rejects WORK_NOTE filter & asOf temporal bypass; strips defensive Tier-4 item
  it('rejects filters.sourceTypes=["WORK_NOTE"] and any asOf/as_of parameter with 400 VALIDATION_FAILED', async () => {
    const { service, retrieve } = makeHarness();
    for (const badBody of [
      { query: 'x', filters: { sourceTypes: ['WORK_NOTE'] } },
      { query: 'x', asOf: '2026-01-01' },
      { query: 'x', as_of: '2026-01-01' },
      { query: 'x', filters: { asOf: '2099-01-01' } },
      { query: 'x', filters: { as_of: '2099-01-01' } },
    ]) {
      await expect(
        service.search({ authorization: 'Bearer t' }, PROJECT_A, badBody),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('defensively drops any Tier-4 WORK_NOTE item even if returned upstream (DEC-W4-D04)', async () => {
    const canary = 'W4CANARY-TIER4-G06-11a2';
    const { service } = makeHarness({
      retrieveResult: {
        items: [
          makeEvidenceItem({
            sourceType: 'WORK_NOTE',
            snippet: canary,
            continuumSource: {
              kind: 'WORK_NOTE',
              id: '69e923c77859fd1c702d4c82',
              version: 1,
              title: 'Task Note',
              taskId: TASK_FOREIGN,
              status: 'APPROVED',
            },
          }),
        ],
        disposition: 'EVIDENCE_FOUND',
        reasonCode: null,
        degraded: false,
        authzFilteredCount: 0,
        timings: { retrievalMs: 5, authorizationMs: 1, e2eMs: 6 },
        generationCalls: 0,
      },
    });

    const res = await service.search({ authorization: 'Bearer t' }, PROJECT_A, {
      query: 'note',
    });
    expect(res.items).toEqual([]);
    expect(res.pagination.total).toBe(0);
    expect(JSON.stringify(res)).not.toContain(canary);
  });

  // T-ALL-05 (#159 point 1): Foreign/nonexistent taskId filter returns empty total:0 (no TASK_NOT_FOUND oracle)
  it('returns uniform empty result (total:0, no TASK_NOT_FOUND oracle) for foreign taskId filter', async () => {
    const { service } = makeHarness();
    const res = await service.search({ authorization: 'Bearer t' }, PROJECT_A, {
      query: 'auth policy',
      filters: { taskId: TASK_FOREIGN },
    });
    expect(res.items).toEqual([]);
    expect(res.pagination.total).toBe(0);
    expect(res.disposition).toBe('NO_EVIDENCE');
    expect(res.reasonCode).toBe('NO_AUTHORIZED_EVIDENCE');
  });

  // T-G06-05 / T-G06-07 (#159 point 2): resolve-source revalidates live ACL and fails closed with uniform 404
  it('rejects revoked, denied, unapproved, Tier-4 WORK_NOTE, version-mismatched, and foreign SAG IDs with uniform 404 SOURCE_NOT_AVAILABLE', async () => {
    const deniedCases = [
      new Map([['sag-doc-1', { outcome: 'DENIED' }]]),
      new Map([['sag-doc-1', { outcome: 'NOT_CONTINUUM_SOURCE' }]]),
      new Map(), // missing
      new Map([
        [
          'sag-doc-1',
          {
            outcome: 'AUTHORIZED',
            source: {
              kind: 'PROJECT_DOCUMENT',
              id: '69e923c77859fd1c702d4c81',
              version: 2,
              title: 'Secret Canary Title',
              taskId: null,
              status: 'APPROVED',
              isRevoked: true, // revoked!
            },
          },
        ],
      ]),
      new Map([
        [
          'sag-doc-1',
          {
            outcome: 'AUTHORIZED',
            source: {
              kind: 'WORK_NOTE', // Tier-4!
              id: '69e923c77859fd1c702d4c82',
              version: 1,
              title: 'Secret Note',
              taskId: null,
              status: 'APPROVED',
              isRevoked: false,
            },
          },
        ],
      ]),
      new Map([
        [
          'sag-doc-1',
          {
            outcome: 'AUTHORIZED',
            source: {
              kind: 'PROJECT_DOCUMENT',
              id: '69e923c77859fd1c702d4c81',
              version: 2,
              title: 'Draft Doc',
              taskId: null,
              status: 'DRAFT', // unapproved!
              isRevoked: false,
            },
          },
        ],
      ]),
      new Map([
        [
          'sag-doc-1',
          {
            outcome: 'AUTHORIZED',
            source: {
              kind: 'PROJECT_DOCUMENT',
              id: '69e923c77859fd1c702d4c81',
              version: 3, // version mismatch vs requested versionNo=2!
              title: 'Superseded Doc',
              taskId: null,
              status: 'APPROVED',
              isRevoked: false,
            },
          },
        ],
      ]),
    ];

    for (const resolutionMap of deniedCases) {
      const { service } = makeHarness({
        workNotes: {
          resolveContinuumSourcesBySagDocumentIds: jest
            .fn()
            .mockResolvedValue(resolutionMap),
        },
      });
      await expect(
        service.resolveSource({ authorization: 'Bearer t' }, PROJECT_A, {
          sagDocumentId: 'sag-doc-1',
          versionNo: 2,
        }),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'SOURCE_NOT_AVAILABLE' },
      });
    }
  });

  // Fail-closed 503 if WorkNotesService throws during resolve-source
  it('fails closed with 503 KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE when resolver throws on resolve-source', async () => {
    const { service } = makeHarness({
      workNotes: {
        resolveContinuumSourcesBySagDocumentIds: jest
          .fn()
          .mockRejectedValue(new Error('mongo outage')),
      },
    });
    await expect(
      service.resolveSource({ authorization: 'Bearer t' }, PROJECT_A, {
        sagDocumentId: 'sag-doc-1',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  // T-ALL-07: In-flight revocation withholds all results
  it('withholds all search items and sets revokedBySecurityGuard=true when upstream disposition is WITHHELD', async () => {
    const { service } = makeHarness({
      retrieveResult: {
        items: [],
        disposition: 'WITHHELD',
        reasonCode: 'SOURCE_REVOKED',
        degraded: true,
        authzFilteredCount: 2,
        timings: { retrievalMs: 6, authorizationMs: 1, e2eMs: 7 },
        generationCalls: 0,
      },
    });
    const res = await service.search({ authorization: 'Bearer t' }, PROJECT_A, {
      query: 'revoked policy',
    });
    expect(res.items).toEqual([]);
    expect(res.pagination.total).toBe(0);
    expect(res.revokedBySecurityGuard).toBe(true);
    expect(res.reasonCode).toBe('SOURCE_REVOKED');
    expect(res.generationCalls).toBe(0);
  });

  // T-G06-06: Navigation reference carries opaque IDs only (never snippets/query text)
  it('emits opaque IDs only in aiChatContextRef (never snippets or query text)', async () => {
    const secretQuery = 'W4CANARY-QUERY-NEVER-IN-REF';
    const { service } = makeHarness();
    const res = await service.search({ authorization: 'Bearer t' }, PROJECT_A, {
      query: secretQuery,
    });
    expect(res.items).toHaveLength(1);
    const refJson = JSON.stringify(res.items[0]?.navigation.aiChatContextRef);
    expect(refJson).not.toContain(secretQuery);
    expect(refJson).not.toContain('Revoked documents are excluded');
  });
});
