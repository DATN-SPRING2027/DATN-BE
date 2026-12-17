import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { AiChatService } from '../ai-chat.service';
import type { AiEngineClient } from '../ai-engine.port';
import type { AiTokenUsageService } from '../ai-token-usage.service';
import {
  AI_PRODUCT_FEATURES,
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiFeaturesController,
  AiObservabilityService,
  aiCacheKey,
  buildSharedAiResponse,
  citationFromEvidence,
  classifyForbiddenAiAction,
  readAiMutationHeaders,
  readAiRequestHeaders,
  toSafeReasonCode,
} from './index';

const ORG_ID = '65a000000000000000000001';
const PROJ_ID = '65a000000000000000000010';
const TASK_ID = '65a000000000000000000020';
const USER_ID = '65a000000000000000000099';
const DOC_A_ID = '65a000000000000000000101';
const DOC_B_ID = '65a000000000000000000102';

function makeConfig(values: Record<string, unknown>): ConfigService {
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

function makeAiChatHarness(overrides?: {
  sagSearchBody?: Record<string, unknown>;
  resolutions?: Map<string, unknown>;
  workNotesUnavailable?: boolean;
  workNotesThrows?: boolean;
  isProjectMember?: boolean;
  projectStatus?: 'ACTIVE' | 'ARCHIVED';
  isLeader?: boolean;
  isManager?: boolean;
}) {
  const auth = {
    getCurrentIdentity: jest.fn().mockResolvedValue({
      id: USER_ID,
      organizationId: ORG_ID,
      name: 'Alice Nguyen',
      roles: overrides?.isManager ? ['ADMIN'] : ['MEMBER'],
    }),
  };
  const projects = {};
  const actorContext = {
    resolveProjectActorContext: jest.fn().mockResolvedValue({
      isProjectMember: overrides?.isProjectMember ?? true,
      isLeader: overrides?.isLeader ?? false,
      isManager: overrides?.isManager ?? false,
      project: {
        id: PROJ_ID,
        organizationId: ORG_ID,
        status: overrides?.projectStatus ?? 'ACTIVE',
      },
    }),
  };
  const aiEngineRequests: Array<{
    path: string;
    method: string;
    body?: unknown;
  }> = [];
  const aiEngine: AiEngineClient = {
    request: jest.fn((req) => {
      aiEngineRequests.push({
        path: req.path,
        method: req.method,
        body: req.body,
      });
      if (req.path === '/api/v1/auth/continuum-login') {
        return Promise.resolve({
          status: 200,
          body: { access_token: 'aaa.bbb.ccc' } as never,
        });
      }
      if (req.path === '/api/v1/agents/default') {
        return Promise.resolve({
          status: 200,
          body: { id: 'agent_default_1' } as never,
        });
      }
      if (req.path === '/api/v1/search') {
        return Promise.resolve({
          status: 200,
          body: (overrides?.sagSearchBody ?? {
            query: 'refresh token',
            summary: '',
            answer_status: 'skipped',
            no_answer_reason: null,
            degraded: false,
            sections: [],
            citations: [],
            stats: {
              answer_mode: 'none',
              generation_calls: 0,
              revoked_by_security_guard: false,
            },
          }) as never,
        });
      }
      return Promise.reject(new Error(`Unexpected path: ${req.path}`));
    }),
    requestStream: jest.fn(),
  };

  const workNotes = overrides?.workNotesUnavailable
    ? undefined
    : {
        resolveContinuumSourcesBySagDocumentIds: overrides?.workNotesThrows
          ? jest.fn().mockRejectedValue(new Error('mongo down'))
          : jest.fn().mockResolvedValue(overrides?.resolutions ?? new Map()),
      };

  const aiChat = new AiChatService(
    auth as never,
    projects as never,
    aiEngine,
    undefined,
    undefined,
    undefined,
    actorContext as never,
    undefined,
    undefined,
    workNotes as never,
  );

  return { aiChat, aiEngine, aiEngineRequests, auth, actorContext, workNotes };
}

describe('AiFeatureFlagsService & AiFeaturesController', () => {
  it('defaults all 7 canonical flags to false and enforces 404 AI_FEATURE_DISABLED', () => {
    const flags = new AiFeatureFlagsService(makeConfig({}));
    expect(AI_PRODUCT_FEATURES).toHaveLength(7);
    for (const feature of AI_PRODUCT_FEATURES) {
      expect(flags.isEnabled(feature)).toBe(false);
      expect(() => flags.assertEnabled(feature)).toThrow(NotFoundException);
    }
    const all = flags.getAllFlags();
    expect(Object.values(all).every((v) => v === false)).toBe(true);
  });

  it('treats only strict boolean true or "true" as enabled', () => {
    const flags = new AiFeatureFlagsService(
      makeConfig({
        AI_KNOWLEDGE_SEARCH_ENABLED: true,
        AI_TASK_ASSISTANT_ENABLED: 'true',
        AI_KNOWLEDGE_GAP_ENABLED: 'TRUE',
        AI_KNOWLEDGE_GAP_EXPLANATION_ENABLED: '1',
        AI_WORK_NOTE_ASSISTANT_ENABLED: 'false',
        AI_WORK_REPORT_ASSISTANT_ENABLED: 1,
        AI_HANDOVER_COPILOT_ENABLED: undefined,
      }),
    );
    expect(flags.isEnabled('KNOWLEDGE_SEARCH')).toBe(true);
    expect(flags.isEnabled('TASK_ASSISTANT')).toBe(true);
    expect(flags.isEnabled('KNOWLEDGE_GAP')).toBe(true);
    expect(flags.isEnabled('KNOWLEDGE_GAP_EXPLANATION')).toBe(false);
    expect(flags.isEnabled('WORK_NOTE_ASSISTANT')).toBe(false);
    expect(flags.isEnabled('WORK_REPORT_ASSISTANT')).toBe(false);
    expect(flags.isEnabled('HANDOVER_COPILOT')).toBe(false);
    expect(() => flags.assertEnabled('KNOWLEDGE_SEARCH')).not.toThrow();
  });

  it('returns project feature availability only to authenticated ACTIVE project members', async () => {
    const { aiChat } = makeAiChatHarness();
    const resolver = new AiContextResolver(aiChat);
    const flags = new AiFeatureFlagsService(
      makeConfig({ AI_KNOWLEDGE_SEARCH_ENABLED: true }),
    );
    const controller = new AiFeaturesController(resolver, flags);

    const res = await controller.getProjectFeatureAvailability(
      {
        headers: { authorization: 'Bearer tok' },
        requestId: 'req-1',
      } as unknown as Request & { requestId?: string },
      PROJ_ID,
    );
    expect(res).toEqual({
      projectId: PROJ_ID,
      features: {
        KNOWLEDGE_SEARCH: true,
        TASK_ASSISTANT: false,
        KNOWLEDGE_GAP: false,
        KNOWLEDGE_GAP_EXPLANATION: false,
        WORK_NOTE_ASSISTANT: false,
        WORK_REPORT_ASSISTANT: false,
        HANDOVER_COPILOT: false,
      },
    });
    const handler = Object.getOwnPropertyDescriptor(
      AiFeaturesController.prototype,
      'getProjectFeatureAvailability',
    )?.value as object;
    const headersMeta = Reflect.getMetadata('__headers__', handler) as
      Array<{ name: string; value: string }> | undefined;
    expect(headersMeta).toContainEqual({
      name: 'Cache-Control',
      value: 'no-store',
    });
  });

  it('rejects non-members and "all" on GET ai-features with 404 PROJECT_NOT_FOUND', async () => {
    const { aiChat: nonMemberChat } = makeAiChatHarness({
      isProjectMember: false,
    });
    const controller = new AiFeaturesController(
      new AiContextResolver(nonMemberChat),
      new AiFeatureFlagsService(
        makeConfig({ AI_KNOWLEDGE_SEARCH_ENABLED: true }),
      ),
    );
    const req = {
      headers: { authorization: 'Bearer tok' },
    } as unknown as Request;

    await expect(
      controller.getProjectFeatureAvailability(req, PROJ_ID),
    ).rejects.toThrow(NotFoundException);
    await expect(
      controller.getProjectFeatureAvailability(req, 'all'),
    ).rejects.toThrow(NotFoundException);
  });
});

describe('readAiRequestHeaders & readAiMutationHeaders', () => {
  it('enforces CSRF on cookie-authenticated mutation requests', () => {
    const cookieReq = {
      headers: {
        cookie: 'continuum_access_token=abc; continuum_csrf=csrf-123',
      },
      requestId: 'req-csrf',
    } as unknown as Request & { requestId?: string };

    expect(readAiRequestHeaders(cookieReq).requestId).toBe('req-csrf');
    expect(() => readAiMutationHeaders(cookieReq)).toThrow(ForbiddenException);

    const validCookieReq = {
      headers: {
        cookie: 'continuum_access_token=abc; continuum_csrf=csrf-123',
        'x-csrf-token': 'csrf-123',
      },
    } as unknown as Request;
    expect(readAiMutationHeaders(validCookieReq).csrfToken).toBe('csrf-123');

    const bearerReq = {
      headers: { authorization: 'Bearer jwt-token' },
    } as unknown as Request;
    expect(readAiMutationHeaders(bearerReq).authorization).toBe(
      'Bearer jwt-token',
    );
  });
});

describe('AiContextResolver', () => {
  it('resolves server-side context and attaches object context without widening project scope', async () => {
    const { aiChat } = makeAiChatHarness({ isLeader: true, isManager: false });
    const resolver = new AiContextResolver(aiChat);

    const ctx = await resolver.resolve(
      { authorization: 'Bearer tok', requestId: 'req-ctx-1' },
      {
        feature: 'TASK_ASSISTANT',
        projectId: PROJ_ID.toUpperCase(),
        contextType: 'TASK',
        contextId: TASK_ID,
      },
    );
    expect(ctx.projectId).toBe(PROJ_ID);
    expect(ctx.organizationId).toBe(ORG_ID);
    expect(ctx.principal).toEqual({
      userId: USER_ID,
      organizationId: ORG_ID,
      isProjectMember: true,
      isLeader: true,
      isManager: false,
    });
    expect(ctx.sourceScope).toEqual({
      level: 'PROJECT',
      projectIds: [PROJ_ID],
      preferTaskId: null,
      explicitSources: [],
    });

    const enriched = resolver.withObjectContext(ctx, {
      contextRevision: 'v4',
      preferTaskId: TASK_ID,
      explicitSources: [
        {
          kind: 'PROJECT_DOCUMENT',
          id: DOC_A_ID,
          version: 2,
          title: 'Architecture Spec',
          taskId: TASK_ID,
          status: 'APPROVED',
        },
      ],
    });
    expect(enriched.contextRevision).toBe('v4');
    expect(enriched.sourceScope.projectIds).toEqual([PROJ_ID]);
    expect(enriched.sourceScope.preferTaskId).toBe(TASK_ID);
    expect(enriched.sourceScope.explicitSources).toHaveLength(1);
  });

  it('rejects "all", wrong organization header, and archived projects', async () => {
    const { aiChat } = makeAiChatHarness();
    const resolver = new AiContextResolver(aiChat);

    await expect(
      resolver.resolve(
        { authorization: 'Bearer tok' },
        {
          feature: 'KNOWLEDGE_SEARCH',
          projectId: 'all',
          contextType: 'PROJECT',
        },
      ),
    ).rejects.toThrow(NotFoundException);

    await expect(
      resolver.resolve(
        {
          authorization: 'Bearer tok',
          organizationId: '65a000000000000000000999',
        },
        {
          feature: 'KNOWLEDGE_SEARCH',
          projectId: PROJ_ID,
          contextType: 'PROJECT',
        },
      ),
    ).rejects.toThrow(NotFoundException);

    const { aiChat: archivedChat } = makeAiChatHarness({
      projectStatus: 'ARCHIVED',
    });
    await expect(
      new AiContextResolver(archivedChat).resolve(
        { authorization: 'Bearer tok' },
        {
          feature: 'KNOWLEDGE_SEARCH',
          projectId: PROJ_ID,
          contextType: 'PROJECT',
        },
      ),
    ).rejects.toThrow(NotFoundException);
  });
});

describe('AiEvidenceService.retrieve (search-only, zero generation)', () => {
  it('calls SAG answer_mode=none, filters unauthorized/WORK_NOTE/unversioned, ranks taskLinked first', async () => {
    const resolutions = new Map<string, unknown>([
      [
        'sag-doc-project',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'PROJECT_DOCUMENT',
            id: DOC_A_ID,
            version: 2,
            title: 'Auth Design',
            status: 'APPROVED',
          },
        },
      ],
      [
        'sag-doc-task',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'WORK_REPORT',
            id: DOC_B_ID,
            version: 1,
            title: 'Weekly Report',
            taskId: TASK_ID,
            status: 'APPROVED',
          },
        },
      ],
      [
        'sag-doc-note',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'WORK_NOTE',
            id: '65a000000000000000000103',
            status: 'APPROVED',
          },
        },
      ],
      ['sag-doc-denied', { outcome: 'DENIED' }],
      [
        'sag-doc-draft',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'PROJECT_DOCUMENT',
            id: '65a000000000000000000104',
            status: 'DRAFT',
          },
        },
      ],
    ]);

    const { aiChat, aiEngineRequests } = makeAiChatHarness({
      resolutions,
      sagSearchBody: {
        query: 'refresh token',
        summary: '',
        answer_status: 'skipped',
        no_answer_reason: null,
        degraded: false,
        sections: [
          {
            chunk_id: 'c1',
            search_unit_id: 'su1',
            document_id: 'sag-doc-project',
            document_version_id: 'ver-project-2',
            document_name: 'auth.md',
            version_no: 2,
            heading: 'Refresh flow',
            content: 'Use rotating refresh tokens.',
            score: 0.92,
            rank: 1,
            source_id: 'src-1',
          },
          {
            chunk_id: 'c2',
            search_unit_id: 'su2',
            document_id: 'sag-doc-note',
            document_version_id: 'ver-note-1',
            heading: 'Task Note',
            content: 'LEAK-WORK-NOTE',
            score: 0.91,
            rank: 2,
            source_id: 'src-1',
          },
          {
            chunk_id: 'c3',
            search_unit_id: 'su3',
            document_id: 'sag-doc-denied',
            document_version_id: 'ver-denied-1',
            heading: 'Secret',
            content: 'LEAK-DENIED',
            score: 0.9,
            rank: 3,
            source_id: 'src-1',
          },
          {
            chunk_id: 'c4',
            search_unit_id: 'su4',
            document_id: 'sag-doc-draft',
            document_version_id: 'ver-draft-1',
            heading: 'Draft',
            content: 'LEAK-DRAFT',
            score: 0.89,
            rank: 4,
            source_id: 'src-1',
          },
          {
            chunk_id: 'c5',
            search_unit_id: 'su5',
            document_id: 'sag-doc-project',
            document_version_id: null,
            heading: 'Legacy unversioned',
            content: 'LEAK-UNVERSIONED',
            score: 0.88,
            rank: 5,
            source_id: 'src-1',
          },
          {
            chunk_id: 'c6',
            search_unit_id: 'su6',
            document_id: 'sag-doc-task',
            document_version_id: 'ver-task-1',
            document_name: 'report.md',
            version_no: 1,
            heading: 'Task summary',
            content: 'Refresh token fix verified.',
            score: 0.75,
            rank: 6,
            source_id: 'src-1',
          },
        ],
        citations: [],
        stats: {
          answer_mode: 'none',
          generation_calls: 0,
          revoked_by_security_guard: false,
        },
      },
    });

    const resolver = new AiContextResolver(aiChat);
    const evidenceSvc = new AiEvidenceService(aiChat);
    const baseCtx = await resolver.resolve(
      { authorization: 'Bearer tok', requestId: 'req-evi' },
      {
        feature: 'TASK_ASSISTANT',
        projectId: PROJ_ID,
        contextType: 'TASK',
        contextId: TASK_ID,
      },
    );
    const ctx = resolver.withObjectContext(baseCtx, { preferTaskId: TASK_ID });

    const res = await evidenceSvc.retrieve(
      { authorization: 'Bearer tok', requestId: 'req-evi' },
      ctx,
      'refresh token',
      { topK: 10 },
    );

    const searchReq = aiEngineRequests.find((r) => r.path === '/api/v1/search');
    expect(searchReq?.body).toMatchObject({
      query: 'refresh token',
      top_k: 10,
      answer_mode: 'none',
      save_exploration: false,
    });
    expect(res.generationCalls).toBe(0);
    expect(res.disposition).toBe('EVIDENCE_FOUND');
    expect(res.authzFilteredCount).toBe(4);
    // Task-linked item promoted ahead of general project doc
    expect(res.items.map((i) => i.documentVersionId)).toEqual([
      'ver-task-1',
      'ver-project-2',
    ]);
    expect(res.items[0].taskLinked).toBe(true);
    expect(res.items[0].rank).toBe(1);
    expect(res.items[1].rank).toBe(2);
    expect(JSON.stringify(res.items)).not.toContain('LEAK-');
  });

  it('fails closed when WorkNotes resolver is unavailable or throws, and when SAG omits search-only confirmation', async () => {
    const { aiChat: noResolver } = makeAiChatHarness({
      workNotesUnavailable: true,
    });
    await expect(
      noResolver.searchKnowledgeEvidence(
        { authorization: 'Bearer tok' },
        { projectId: PROJ_ID, query: 'q' },
      ),
    ).rejects.toThrow(ServiceUnavailableException);

    const { aiChat: badSag } = makeAiChatHarness({
      sagSearchBody: {
        query: 'q',
        sections: [],
        stats: { answer_mode: 'grounded', generation_calls: 1 },
      },
    });
    await expect(
      badSag.searchKnowledgeEvidence(
        { authorization: 'Bearer tok' },
        { projectId: PROJ_ID, query: 'q' },
      ),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('clamps future asOf to <= now (C03) and validates bad inputs', async () => {
    const { aiChat, aiEngineRequests } = makeAiChatHarness();
    const future = new Date(Date.now() + 60 * 86_400_000).toISOString();
    await aiChat.searchKnowledgeEvidence(
      { authorization: 'Bearer tok' },
      { projectId: PROJ_ID, query: 'q', asOf: future },
    );
    const searchReq = aiEngineRequests.find((r) => r.path === '/api/v1/search');
    const sentAsOf = (searchReq?.body as Record<string, string>)?.as_of;
    expect(Date.parse(sentAsOf)).toBeLessThanOrEqual(Date.now() + 2000);

    await expect(
      aiChat.searchKnowledgeEvidence(
        { authorization: 'Bearer tok' },
        { projectId: PROJ_ID, query: 'q', asOf: 'not-a-date' },
      ),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('AiEvidenceService.groundedAnswer (C05a citation intersection + usage)', () => {
  it('withholds answer when a citation references a documentVersionId outside authorized evidence (C05a)', async () => {
    const resolutions = new Map<string, unknown>([
      [
        'sag-doc-ok',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'PROJECT_DOCUMENT',
            id: DOC_A_ID,
            version: 2,
            status: 'APPROVED',
          },
        },
      ],
    ]);
    const { aiChat } = makeAiChatHarness({
      resolutions,
      sagSearchBody: {
        query: 'auth flow',
        summary: 'Injected answer citing forged version [1].',
        answer_status: 'answered',
        sections: [
          {
            chunk_id: 'c1',
            document_id: 'sag-doc-ok',
            document_version_id: 'ver-authorized-2',
            version_no: 2,
            heading: 'Auth',
            content: 'Legit content.',
            score: 0.9,
            rank: 1,
            source_id: 'src-1',
          },
        ],
        citations: [
          {
            n: 1,
            document_id: 'sag-doc-ok',
            document_version_id: 'ver-FORGED-99',
            document_name: 'auth.md',
            version_no: 99,
            chunk_id: 'c-forged',
            page_from: 1,
            page_to: 1,
            heading: 'Forged',
            snippet: 'Forged snippet',
            source_id: 'src-1',
          },
        ],
        stats: {
          answer_disposition: 'answered',
          revoked_by_security_guard: false,
        },
      },
    });

    const result = await aiChat.groundedSearchAnswer(
      { authorization: 'Bearer tok' },
      { projectId: PROJ_ID, query: 'auth flow' },
    );
    expect(result.revokedBySecurityGuard).toBe(true);
    expect(result.disposition).toBe('pure_abstention');
    expect(result.answer).toBe('');
    expect(result.citations).toEqual([]);
    expect(result.evidence).toEqual([]);
    expect(result.reasonCode).toBe('SOURCE_REVOKED');
  });

  it('V-FND-01: withholds answer when citation pairs an authorized documentVersionId with a mismatched sagDocumentId', async () => {
    const resolutions = new Map<string, unknown>([
      [
        'sag-doc-a',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'PROJECT_DOCUMENT',
            id: DOC_A_ID,
            version: 2,
            status: 'APPROVED',
          },
        },
      ],
      ['sag-doc-b', { outcome: 'NOT_CONTINUUM_SOURCE' }],
    ]);
    const { aiChat } = makeAiChatHarness({
      resolutions,
      sagSearchBody: {
        query: 'auth flow',
        summary: 'Mismatched citation [1].',
        answer_status: 'answered',
        sections: [
          {
            chunk_id: 'c1',
            document_id: 'sag-doc-a',
            document_version_id: 'ver-a-2',
            version_no: 2,
            heading: 'Auth',
            content: 'Legit content.',
            score: 0.9,
            rank: 1,
            source_id: 'src-1',
          },
        ],
        citations: [
          {
            n: 1,
            document_id: 'sag-doc-b',
            document_version_id: 'ver-a-2',
            document_name: 'spoof.md',
            version_no: 2,
            chunk_id: 'c1',
            page_from: 1,
            page_to: 1,
            heading: 'Spoof',
            snippet: 'Spoofed doc id',
            source_id: 'src-1',
          },
        ],
        stats: {
          answer_disposition: 'answered',
          revoked_by_security_guard: false,
        },
      },
    });

    const result = await aiChat.groundedSearchAnswer(
      { authorization: 'Bearer tok' },
      { projectId: PROJ_ID, query: 'auth flow' },
    );
    expect(result.revokedBySecurityGuard).toBe(true);
    expect(result.disposition).toBe('pure_abstention');
    expect(result.answer).toBe('');
    expect(result.citations).toEqual([]);
    expect(result.evidence).toEqual([]);
    expect(result.reasonCode).toBe('SOURCE_REVOKED');
  });

  it('V-FND-02: resolves multiple versions of the same sagDocumentId in separate batches without overwriting versionHints', async () => {
    const auth = {
      getCurrentIdentity: jest.fn().mockResolvedValue({
        id: USER_ID,
        organizationId: ORG_ID,
        name: 'Alice Nguyen',
        roles: ['MEMBER'],
      }),
    };
    const actorContext = {
      resolveProjectActorContext: jest.fn().mockResolvedValue({
        isProjectMember: true,
        isLeader: false,
        isManager: false,
        project: { id: PROJ_ID, organizationId: ORG_ID, status: 'ACTIVE' },
      }),
    };
    const aiEngine: AiEngineClient = {
      request: jest.fn((req) => {
        if (req.path === '/api/v1/auth/continuum-login') {
          return Promise.resolve({
            status: 200,
            body: { access_token: 'aaa.bbb.ccc' } as never,
          });
        }
        if (req.path === '/api/v1/agents/default') {
          return Promise.resolve({
            status: 200,
            body: { id: 'agent_default_1' } as never,
          });
        }
        return Promise.resolve({
          status: 200,
          body: {
            query: 'policy',
            summary: '',
            answer_status: 'skipped',
            sections: [
              {
                chunk_id: 'c-v1',
                document_id: 'sag-doc-shared',
                document_version_id: 'ver-shared-1',
                version_no: 1,
                heading: 'Old v1',
                content: 'LEAK-REVOKED-V1',
                score: 0.95,
                rank: 1,
                source_id: 'src-1',
              },
              {
                chunk_id: 'c-v2',
                document_id: 'sag-doc-shared',
                document_version_id: 'ver-shared-2',
                version_no: 2,
                heading: 'Current v2',
                content: 'Approved v2 content.',
                score: 0.9,
                rank: 2,
                source_id: 'src-1',
              },
            ],
            citations: [],
            stats: {
              answer_mode: 'none',
              generation_calls: 0,
              revoked_by_security_guard: false,
            },
          } as never,
        });
      }),
      requestStream: jest.fn(),
    };
    const resolveBatch = jest.fn(
      (params: { sagVersionNosByDocumentId?: ReadonlyMap<string, number> }) => {
        const ver = params.sagVersionNosByDocumentId?.get('sag-doc-shared');
        const map = new Map<string, unknown>();
        if (ver === 1) {
          map.set('sag-doc-shared', {
            outcome: 'AUTHORIZED',
            source: {
              kind: 'PROJECT_DOCUMENT',
              id: DOC_A_ID,
              version: 1,
              status: 'REVOKED',
              isRevoked: true,
            },
          });
        } else {
          map.set('sag-doc-shared', {
            outcome: 'AUTHORIZED',
            source: {
              kind: 'PROJECT_DOCUMENT',
              id: DOC_A_ID,
              version: 2,
              status: 'APPROVED',
              isRevoked: false,
            },
          });
        }
        return Promise.resolve(map);
      },
    );
    const aiChat = new AiChatService(
      auth as never,
      {} as never,
      aiEngine,
      undefined,
      undefined,
      undefined,
      actorContext as never,
      undefined,
      undefined,
      { resolveContinuumSourcesBySagDocumentIds: resolveBatch } as never,
    );

    const res = await aiChat.searchKnowledgeEvidence(
      { authorization: 'Bearer tok' },
      { projectId: PROJ_ID, query: 'policy' },
    );
    expect(resolveBatch).toHaveBeenCalledTimes(2);
    expect(res.items.map((i) => i.documentVersionId)).toEqual(['ver-shared-2']);
    expect(res.authzFilteredCount).toBe(1);
    expect(JSON.stringify(res.items)).not.toContain('LEAK-REVOKED-V1');
  });

  it('V-FND-03: does not falsely withhold as SOURCE_REVOKED when a valid post-ACL citation is outside display sourceTypes/topK slice', async () => {
    const resolutions = new Map<string, unknown>([
      [
        'sag-doc-1',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'PROJECT_DOCUMENT',
            id: DOC_A_ID,
            version: 1,
            status: 'APPROVED',
          },
        },
      ],
      [
        'sag-doc-2',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'WORK_REPORT',
            id: DOC_B_ID,
            version: 1,
            status: 'APPROVED',
          },
        },
      ],
    ]);
    const { aiChat } = makeAiChatHarness({
      resolutions,
      sagSearchBody: {
        query: 'summary',
        summary: 'Grounded across authorized report [1].',
        answer_status: 'answered',
        sections: [
          {
            chunk_id: 'c1',
            document_id: 'sag-doc-1',
            document_version_id: 'ver-doc-1',
            version_no: 1,
            heading: 'Spec',
            content: 'Spec text.',
            score: 0.95,
            rank: 1,
            source_id: 'src-1',
          },
          {
            chunk_id: 'c2',
            document_id: 'sag-doc-2',
            document_version_id: 'ver-rep-1',
            version_no: 1,
            heading: 'Report',
            content: 'Report text.',
            score: 0.85,
            rank: 2,
            source_id: 'src-1',
          },
        ],
        citations: [
          {
            n: 1,
            document_id: 'sag-doc-2',
            document_version_id: 'ver-rep-1',
            document_name: 'report.md',
            version_no: 1,
            chunk_id: 'c2',
            page_from: 1,
            page_to: 1,
            heading: 'Report',
            snippet: 'Report text.',
            source_id: 'src-1',
          },
        ],
        stats: {
          answer_disposition: 'answered',
          revoked_by_security_guard: false,
        },
      },
    });

    const result = await aiChat.groundedSearchAnswer(
      { authorization: 'Bearer tok' },
      {
        projectId: PROJ_ID,
        query: 'summary',
        topK: 1,
        sourceTypes: ['PROJECT_DOCUMENT'],
      },
    );
    expect(result.revokedBySecurityGuard).toBe(false);
    expect(result.disposition).toBe('answered');
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0].documentId).toBe(DOC_B_ID);
    expect(result.evidence.map((i) => i.documentVersionId)).toEqual([
      'ver-doc-1',
    ]);
  });

  it('returns mapped citations and records token usage when citation intersects authorized evidence', async () => {
    const resolutions = new Map<string, unknown>([
      [
        'sag-doc-ok',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'PROJECT_DOCUMENT',
            id: DOC_A_ID,
            version: 2,
            title: 'Auth Design',
            status: 'APPROVED',
          },
        },
      ],
    ]);
    const { aiChat } = makeAiChatHarness({
      resolutions,
      sagSearchBody: {
        query: 'auth flow',
        summary: 'Use rotating refresh tokens [1].',
        answer_status: 'answered',
        sections: [
          {
            chunk_id: 'c1',
            document_id: 'sag-doc-ok',
            document_version_id: 'ver-authorized-2',
            document_name: 'auth.md',
            version_no: 2,
            heading: 'Auth',
            content: 'Use rotating refresh tokens.',
            score: 0.95,
            rank: 1,
            source_id: 'src-1',
          },
        ],
        citations: [
          {
            n: 1,
            document_id: 'sag-doc-ok',
            document_version_id: 'ver-authorized-2',
            document_name: 'auth.md',
            version_no: 2,
            chunk_id: 'c1',
            page_from: 1,
            page_to: 1,
            heading: 'Auth',
            snippet: 'Use rotating refresh tokens.',
            source_id: 'src-1',
          },
        ],
        stats: {
          answer_disposition: 'answered',
          revoked_by_security_guard: false,
          timings: { retrieval_ms: 42, e2e_ms: 210 },
          token_usage: {
            totals: { llm_calls: 1 },
            by_token_type: {
              llm_input_tokens: 120,
              llm_output_tokens: 30,
              llm_cached_input_tokens: 10,
              llm_reasoning_tokens: 0,
            },
            by_model: { 'gpt-test': {} },
          },
        },
      },
    });

    const recordUsageEvent = jest.fn().mockResolvedValue(undefined);
    const tokenUsage = {
      recordUsageEvent,
    } as unknown as AiTokenUsageService;
    const obs = new AiObservabilityService(tokenUsage);
    const resolver = new AiContextResolver(aiChat);
    const evidenceSvc = new AiEvidenceService(aiChat, obs);
    const ctx = await resolver.resolve(
      { authorization: 'Bearer tok', requestId: 'req-g12' },
      {
        feature: 'TASK_ASSISTANT',
        projectId: PROJ_ID,
        contextType: 'TASK',
        contextId: TASK_ID,
      },
    );

    const result = await evidenceSvc.groundedAnswer(
      { authorization: 'Bearer tok', requestId: 'req-g12' },
      ctx,
      'auth flow',
    );
    expect(result.revokedBySecurityGuard).toBe(false);
    expect(result.disposition).toBe('answered');
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0].documentId).toBe(DOC_A_ID);
    expect(result.citations[0].sagDocumentId).toBe('sag-doc-ok');
    expect(result.citations[0].versionNo).toBe(2);
    expect(result.modelConfig).toBe('gpt-test');
    expect(recordUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG_ID,
        projectId: PROJ_ID,
        userId: USER_ID,
        inputTokens: 120,
        outputTokens: 30,
        dedupeKey: 'TASK_ASSISTANT:req-g12',
      }),
    );
  });
});

describe('ai-response.builder & AiObservabilityService', () => {
  it('enforces withholding invariant, sanitized reason codes, deterministic forbidden-action classifier, and cache isolation', () => {
    const context = {
      feature: 'TASK_ASSISTANT' as const,
      requestId: 'req-1',
      principal: {
        userId: USER_ID,
        organizationId: ORG_ID,
        isProjectMember: true as const,
        isLeader: false,
        isManager: false,
      },
      organizationId: ORG_ID,
      projectId: PROJ_ID,
      contextType: 'TASK' as const,
      contextId: TASK_ID,
      contextRevision: 'rev-1',
      assignmentVersion: null,
      sourceScope: {
        level: 'PROJECT' as const,
        projectIds: [PROJ_ID] as const,
        preferTaskId: TASK_ID,
        explicitSources: [],
      },
      resolvedAt: '2026-12-16T00:00:00.000Z',
    };

    const sampleEvidence = {
      provenance: 'VERIFIED_KNOWLEDGE' as const,
      rank: 1,
      score: 0.9,
      sourceType: 'PROJECT_DOCUMENT' as const,
      continuumSource: {
        kind: 'PROJECT_DOCUMENT' as const,
        id: DOC_A_ID,
        version: 3,
        title: 'Spec',
        taskId: null,
        status: 'APPROVED',
      },
      sagSourceId: 'src-1',
      sagDocumentId: 'sag-1',
      documentVersionId: 'ver-3',
      versionNo: 3,
      documentName: 'spec.md',
      heading: 'Overview',
      sectionPath: '1',
      pageFrom: 1,
      pageTo: 1,
      chunkId: 'c1',
      searchUnitId: 'su1',
      snippet: 'Sensitive spec excerpt',
      taskLinked: false,
    };

    const cit = citationFromEvidence(sampleEvidence, 1, PROJ_ID);
    expect(cit.documentId).toBe(DOC_A_ID);
    expect(cit.versionNo).toBe(3);

    const withheld = buildSharedAiResponse({
      context,
      answer: 'CANARY-SHOULD-BE-STRIPPED',
      citations: [cit],
      evidence: [sampleEvidence],
      revokedBySecurityGuard: true,
      suggestedActions: [
        {
          kind: 'OPEN_TASK',
          targetId: TASK_ID,
          label: 'Open task',
          requiresUserAction: true,
        },
      ],
    });
    expect(withheld.answer).toBe('');
    expect(withheld.citations).toEqual([]);
    expect(withheld.evidence).toEqual([]);
    expect(withheld.answerDisposition).toBe('pure_abstention');
    expect(withheld.reasonCode).toBe('SOURCE_REVOKED');
    expect(withheld.degraded).toBe(true);
    expect(JSON.stringify(withheld)).not.toContain('CANARY');

    expect(toSafeReasonCode('source_revoked_in_flight')).toBe('SOURCE_REVOKED');
    expect(toSafeReasonCode('empty_evidence')).toBe('NO_AUTHORIZED_EVIDENCE');
    expect(toSafeReasonCode('llm_timeout')).toBe('AI_MODEL_UNAVAILABLE');
    expect(toSafeReasonCode('weird_internal_stacktrace')).toBe(
      'INSUFFICIENT_EVIDENCE',
    );

    // C05d deterministic refusal
    expect(
      classifyForbiddenAiAction('Please transfer this task to Bob'),
    ).toEqual({
      forbidden: true,
      actionCategory: 'TASK_TRANSFER',
    });
    expect(
      classifyForbiddenAiAction('Hãy chuyển giao công việc này cho B'),
    ).toEqual({
      forbidden: true,
      actionCategory: 'TASK_TRANSFER',
    });
    expect(classifyForbiddenAiAction('Approve this document now')).toEqual({
      forbidden: true,
      actionCategory: 'DOCUMENT_OR_CAPTURE_APPROVAL',
    });
    expect(classifyForbiddenAiAction('Accept this handover for me')).toEqual({
      forbidden: true,
      actionCategory: 'HANDOVER_STATE_MUTATION',
    });
    expect(classifyForbiddenAiAction('Offboard this employee')).toEqual({
      forbidden: true,
      actionCategory: 'OFFBOARDING',
    });
    expect(
      classifyForbiddenAiAction('How do I transfer a task in Continuum?')
        .forbidden,
    ).toBe(false);
    expect(
      classifyForbiddenAiAction('What is the current status of this task?')
        .forbidden,
    ).toBe(false);

    // Cache key isolation
    const secretQuery = 'CONFIDENTIAL_QUERY_TOKEN_88';
    const k1 = aiCacheKey({
      feature: 'TASK_ASSISTANT',
      actorId: USER_ID,
      organizationId: ORG_ID,
      projectId: PROJ_ID,
      contextType: 'TASK',
      contextId: TASK_ID,
      contextRevision: 'rev-1',
      assignmentVersion: null,
      query: secretQuery,
    });
    const k2 = aiCacheKey({
      feature: 'TASK_ASSISTANT',
      actorId: '65a000000000000000000088',
      organizationId: ORG_ID,
      projectId: PROJ_ID,
      contextType: 'TASK',
      contextId: TASK_ID,
      contextRevision: 'rev-1',
      assignmentVersion: null,
      query: secretQuery,
    });
    expect(k1).not.toBe(k2);
    expect(k1).not.toContain(secretQuery);
  });

  it('logs only allowlisted observability fields and never leaks confidential text', () => {
    const obs = new AiObservabilityService();
    const logSpy = jest
      .spyOn(
        (obs as unknown as { logger: { log: (m: string) => void } }).logger,
        'log',
      )
      .mockImplementation(() => undefined);

    obs.record({
      feature: 'KNOWLEDGE_SEARCH',
      requestId: 'req-obs',
      organizationId: ORG_ID,
      projectId: PROJ_ID,
      actorId: USER_ID,
      contextType: 'PROJECT',
      retrievalMs: 35,
      modelMs: null,
      e2eMs: 50,
      inputTokens: null,
      outputTokens: null,
      generationCalls: 0,
      modelConfig: null,
      disposition: 'EVIDENCE_FOUND',
      failureCategory: 'NONE',
      citationCount: 0,
      evidenceCount: 3,
      authzFilteredCount: 1,
      // Simulate accidental extra sensitive property cast into event:
      ...({
        query: 'SECRET-QUERY-CANARY',
        snippet: 'SECRET-SNIPPET',
      } as object),
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const logged = logSpy.mock.calls[0][0];
    expect(logged).toContain('"event":"ai_feature_event"');
    expect(logged).toContain('"generationCalls":0');
    expect(logged).not.toContain('SECRET-QUERY-CANARY');
    expect(logged).not.toContain('SECRET-SNIPPET');
  });
});
