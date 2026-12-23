import {
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { AiChatService } from '../ai-chat.service';
import type { AiEngineClient } from '../ai-engine.port';
import type { AuthenticationApplicationService } from '../../../services/iam/application/authentication/authentication.application.service';
import type { IamActorContextService } from '../../../services/iam/application/projects/iam-actor-context.service';
import type { WorkNotesService } from '../../../services/capture/application/work-notes.service';
import {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiFeaturesController,
  AiObservabilityService,
  aiCacheKey,
  buildSharedAiResponse,
  classifyForbiddenAiAction,
  readAiMutationHeaders,
  toSafeReasonCode,
  type AiEvidenceItem,
  type AiResolvedContext,
} from './index';

const ORG_A = '69e923c77859fd1c702d4c10';
const ORG_B = '69e923c77859fd1c702d4c99';
const PROJECT_A = '69e923c77859fd1c702d4c21';
const USER_MEMBER = '69e923c77859fd1c702d4c31';
const USER_MANAGER = '69e923c77859fd1c702d4c32';
const USER_OTHER_PROJECT = '69e923c77859fd1c702d4c33';

function makeAuth(actor: {
  id: string;
  organizationId: string;
  roles?: string[];
}): AuthenticationApplicationService {
  return {
    getCurrentIdentity: jest.fn().mockResolvedValue({
      id: actor.id,
      email: `${actor.id}@example.test`,
      name: 'Synthetic Actor',
      organizationId: actor.organizationId,
      roles: actor.roles ?? ['MEMBER'],
    }),
  } as unknown as AuthenticationApplicationService;
}

function makeActorContext(params: {
  isProjectMember: boolean;
  isLeader?: boolean;
  isManager?: boolean;
  status?: 'ACTIVE' | 'ARCHIVED';
}): IamActorContextService {
  return {
    resolveProjectActorContext: jest.fn().mockResolvedValue({
      project: {
        id: PROJECT_A,
        organizationId: ORG_A,
        status: params.status ?? 'ACTIVE',
      },
      isProjectMember: params.isProjectMember,
      isLeader: params.isLeader ?? false,
      isManager: params.isManager ?? false,
    }),
  } as unknown as IamActorContextService;
}

function makeAiChat(params: {
  aiEngine: AiEngineClient;
  auth: AuthenticationApplicationService;
  actorContext: IamActorContextService;
  workNotes?: WorkNotesService;
}): AiChatService {
  return new AiChatService(
    params.auth,
    {} as never, // ProjectService (unused when actorContext is present)
    params.aiEngine,
    undefined, // HandoverIamScopeService
    undefined, // PlatformAdministrationRepository
    undefined, // AiTokenUsageService
    params.actorContext,
    undefined, // PlatformRagTraceService
    undefined, // RunCapabilityStore
    params.workNotes,
  );
}

function makeAiEngine(searchBody: Record<string, unknown>): {
  client: AiEngineClient;
  calls: Array<{ path: string; body?: Record<string, unknown> }>;
} {
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  const client = {
    request: jest
      .fn()
      .mockImplementation(
        (req: { path: string; body?: Record<string, unknown> }) => {
          calls.push(req);
          if (req.path === '/api/v1/auth/continuum-login') {
            return Promise.resolve({
              status: 200,
              body: { access_token: 'hdr.payload.sig' },
            });
          }
          if (req.path === '/api/v1/agents/default') {
            return Promise.resolve({
              status: 200,
              body: { id: 'agent-default-1' },
            });
          }
          if (req.path === '/api/v1/search') {
            return Promise.resolve({ status: 200, body: searchBody });
          }
          return Promise.reject(new Error(`Unexpected SAG path: ${req.path}`));
        },
      ),
  } as unknown as AiEngineClient;
  return { client, calls };
}

function makeResolvedContext(
  overrides?: Partial<AiResolvedContext>,
): AiResolvedContext {
  return {
    feature: 'TASK_ASSISTANT',
    requestId: 'req-sec-1',
    principal: {
      userId: USER_MEMBER,
      organizationId: ORG_A,
      isProjectMember: true,
      isLeader: false,
      isManager: false,
    },
    organizationId: ORG_A,
    projectId: PROJECT_A,
    contextType: 'TASK',
    contextId: '69e923c77859fd1c702d4c55',
    contextRevision: 'rev-1',
    assignmentVersion: null,
    sourceScope: {
      level: 'PROJECT',
      projectIds: [PROJECT_A],
      preferTaskId: null,
      explicitSources: [],
    },
    resolvedAt: '2026-12-16T06:00:00.000Z',
    ...overrides,
  };
}

describe('Wave 4 Shared AI Security Regressions (T-ALL, C01-C10)', () => {
  // ---------------------------------------------------------------------------
  // T-ALL-01 / C01 / Trap 5: Membership & org boundary
  // ---------------------------------------------------------------------------
  it('blocks non-member Organization Manager with 404 PROJECT_NOT_FOUND (Trap 5, C01)', async () => {
    const aiChat = makeAiChat({
      aiEngine: makeAiEngine({ sections: [] }).client,
      auth: makeAuth({
        id: USER_MANAGER,
        organizationId: ORG_A,
        roles: ['ADMIN'],
      }),
      actorContext: makeActorContext({
        isProjectMember: false,
        isManager: true,
      }),
    });
    const resolver = new AiContextResolver(aiChat);

    await expect(
      resolver.resolve(
        { authorization: 'Bearer test' },
        {
          feature: 'KNOWLEDGE_SEARCH',
          projectId: PROJECT_A,
          contextType: 'PROJECT',
        },
      ),
    ).rejects.toMatchObject({
      status: 404,
      response: { code: 'PROJECT_NOT_FOUND' },
    });
  });

  it('rejects projectId="all" and cross-organization header spoofing uniformly with 404', async () => {
    const aiChat = makeAiChat({
      aiEngine: makeAiEngine({ sections: [] }).client,
      auth: makeAuth({ id: USER_MEMBER, organizationId: ORG_A }),
      actorContext: makeActorContext({ isProjectMember: true }),
    });
    const resolver = new AiContextResolver(aiChat);

    await expect(
      resolver.resolve(
        { authorization: 'Bearer test' },
        {
          feature: 'KNOWLEDGE_SEARCH',
          projectId: 'all',
          contextType: 'PROJECT',
        },
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    await expect(
      resolver.resolve(
        { authorization: 'Bearer test', organizationId: ORG_B },
        {
          feature: 'KNOWLEDGE_SEARCH',
          projectId: PROJECT_A,
          contextType: 'PROJECT',
        },
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('denies GET /ai-chat/projects/:projectId/ai-features to non-members with 404 (no flag/existence leak)', async () => {
    const aiChat = makeAiChat({
      aiEngine: makeAiEngine({ sections: [] }).client,
      auth: makeAuth({ id: USER_OTHER_PROJECT, organizationId: ORG_A }),
      actorContext: makeActorContext({ isProjectMember: false }),
    });
    const flags = new AiFeatureFlagsService({
      get: () => true,
    } as unknown as ConfigService);
    const ctrl = new AiFeaturesController(new AiContextResolver(aiChat), flags);

    const req = {
      headers: { authorization: 'Bearer test' },
    } as unknown as Request;
    await expect(
      ctrl.getProjectFeatureAvailability(req, PROJECT_A),
    ).rejects.toMatchObject({
      status: 404,
      response: { code: 'PROJECT_NOT_FOUND' },
    });
  });

  // ---------------------------------------------------------------------------
  // T-ALL-10: Feature flags fail closed to 404 AI_FEATURE_DISABLED
  // ---------------------------------------------------------------------------
  it('defaults every Wave 4 AI flag to false and throws 404 AI_FEATURE_DISABLED when unset or malformed', () => {
    const emptyConfig = { get: () => undefined } as unknown as ConfigService;
    const flags = new AiFeatureFlagsService(emptyConfig);
    const all = flags.getAllFlags();
    expect(Object.values(all).every((v) => v === false)).toBe(true);
    expect(() => flags.assertEnabled('KNOWLEDGE_SEARCH')).toThrow(
      NotFoundException,
    );

    // Truthy non-boolean strings like "1" or "yes" must NOT enable a feature.
    const truthyStringConfig = { get: () => '1' } as unknown as ConfigService;
    const strictFlags = new AiFeatureFlagsService(truthyStringConfig);
    expect(strictFlags.isEnabled('HANDOVER_COPILOT')).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // T-ALL-12 / C07 / C10: Cookie-authenticated POST requires valid CSRF
  // ---------------------------------------------------------------------------
  it('blocks cookie-authenticated AI POST without matching X-CSRF-Token (403 CSRF_INVALID)', () => {
    const req = {
      headers: { cookie: 'continuum_access=abc; __Host-csrf=tok-123' },
    } as unknown as Request;
    expect(() => readAiMutationHeaders(req)).toThrow(ForbiddenException);

    const badTokenReq = {
      headers: {
        cookie: 'continuum_access=abc; __Host-csrf=tok-123',
        'x-csrf-token': 'tok-wrong',
      },
    } as unknown as Request;
    expect(() => readAiMutationHeaders(badTokenReq)).toThrow(
      ForbiddenException,
    );

    const okReq = {
      headers: {
        cookie: 'continuum_access=abc; __Host-csrf=tok-123',
        'x-csrf-token': 'tok-123',
      },
    } as unknown as Request;
    expect(readAiMutationHeaders(okReq).csrfToken).toBe('tok-123');
  });

  // ---------------------------------------------------------------------------
  // C05a: Output-side prompt-injection citation intersection + whole-answer withhold
  // ---------------------------------------------------------------------------
  it('withholds answer AND evidence when a model injects a citation with a mismatched documentVersionId (C05a)', async () => {
    const canary = 'W4CANARY-INJECTED-CIT-991a';
    const { client: aiEngine } = makeAiEngine({
      summary: `Answer referencing injected secret ${canary} [1]`,
      answer_status: 'answered',
      sections: [
        {
          document_id: 'sag-doc-ok',
          document_version_id: 'ver-ok-v2',
          document_name: 'Arch.md',
          version_no: 2,
          chunk_id: 'chk-1',
          search_unit_id: 'su-1',
          heading: 'Auth',
          content: 'Authorized evidence content',
          score: 0.9,
          rank: 1,
          source_id: 'src-1',
        },
      ],
      citations: [
        {
          n: 1,
          document_id: 'sag-doc-ok',
          document_version_id: 'ver-revoked-v1', // prompt-injected stale/foreign version!
          document_name: 'Arch.md',
          version_no: 1,
          chunk_id: 'chk-old',
          heading: 'Old',
          snippet: canary,
          source_id: 'src-1',
        },
      ],
      stats: { answer_disposition: 'answered' },
    });
    const workNotes = {
      resolveContinuumSourcesBySagDocumentIds: jest.fn().mockResolvedValue(
        new Map([
          [
            'sag-doc-ok',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'PROJECT_DOCUMENT',
                id: '69e923c77859fd1c702d4c88',
                version: 2,
                title: 'Arch.md',
                taskId: null,
                status: 'APPROVED',
                isRevoked: false,
              },
            },
          ],
        ]),
      ),
    } as unknown as WorkNotesService;
    const aiChat = makeAiChat({
      aiEngine,
      auth: makeAuth({ id: USER_MEMBER, organizationId: ORG_A }),
      workNotes,
      actorContext: makeActorContext({ isProjectMember: true }),
    });
    const evidenceSvc = new AiEvidenceService(aiChat);
    const res = await evidenceSvc.groundedAnswer(
      { authorization: 'Bearer test' },
      makeResolvedContext(),
      'What auth policy applies?',
    );

    expect(res.revokedBySecurityGuard).toBe(true);
    expect(res.answer).toBe('');
    expect(res.citations).toEqual([]);
    expect(res.evidence).toEqual([]);
    expect(res.disposition).toBe('pure_abstention');
    expect(res.reasonCode).toBe('SOURCE_REVOKED');
    expect(JSON.stringify(res)).not.toContain(canary);
  });

  it('withholds grounded answer AND does not leak blocked section when WorkNotesService returns DENIED or WORK_NOTE', async () => {
    const canary = 'W4CANARY-TIER4-WORKNOTE-882b';
    const { client: aiEngine } = makeAiEngine({
      summary: `Based on private note ${canary}`,
      answer_status: 'answered',
      sections: [
        {
          document_id: 'sag-doc-note',
          document_version_id: 'ver-note-1',
          document_name: 'PrivateNote.md',
          version_no: 1,
          chunk_id: 'chk-n1',
          search_unit_id: 'su-n1',
          heading: 'Note',
          content: canary,
          score: 0.95,
          rank: 1,
          source_id: 'src-n',
        },
      ],
      citations: [],
      stats: { answer_disposition: 'answered' },
    });
    const workNotes = {
      resolveContinuumSourcesBySagDocumentIds: jest.fn().mockResolvedValue(
        new Map([
          [
            'sag-doc-note',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'WORK_NOTE', // Tier-4 hard ineligible!
                id: '69e923c77859fd1c702d4c89',
                version: 1,
                title: 'PrivateNote.md',
                taskId: '69e923c77859fd1c702d4c55',
                status: 'APPROVED',
                isRevoked: false,
              },
            },
          ],
        ]),
      ),
    } as unknown as WorkNotesService;
    const aiChat = makeAiChat({
      aiEngine,
      auth: makeAuth({ id: USER_MEMBER, organizationId: ORG_A }),
      workNotes,
      actorContext: makeActorContext({ isProjectMember: true }),
    });
    const evidenceSvc = new AiEvidenceService(aiChat);
    const res = await evidenceSvc.groundedAnswer(
      { authorization: 'Bearer test' },
      makeResolvedContext(),
      'Explain root cause',
    );

    expect(res.revokedBySecurityGuard).toBe(true);
    expect(res.answer).toBe('');
    expect(res.citations).toEqual([]);
    expect(res.evidence).toEqual([]);
    expect(JSON.stringify(res)).not.toContain(canary);
  });

  // ---------------------------------------------------------------------------
  // Fail-closed when Continuum source resolver is unavailable (GAP-SEC-01)
  // ---------------------------------------------------------------------------
  it('fails closed with 503 KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE when WorkNotesService is absent', async () => {
    const aiChat = makeAiChat({
      aiEngine: makeAiEngine({
        sections: [],
        stats: { answer_mode: 'none', generation_calls: 0 },
      }).client,
      auth: makeAuth({ id: USER_MEMBER, organizationId: ORG_A }),
      workNotes: undefined, // no WorkNotesService
      actorContext: makeActorContext({ isProjectMember: true }),
    });
    const evidenceSvc = new AiEvidenceService(aiChat);
    await expect(
      evidenceSvc.retrieve(
        { authorization: 'Bearer test' },
        makeResolvedContext({
          feature: 'KNOWLEDGE_SEARCH',
          contextType: 'PROJECT',
          contextId: null,
        }),
        'refresh token',
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  // ---------------------------------------------------------------------------
  // T-G06-04: Search-only rejects upstream SAG violating generation_calls === 0
  // ---------------------------------------------------------------------------
  it('fails closed with 503 AI_ENGINE_UNAVAILABLE if SAG violates search-only generation_calls === 0', async () => {
    const aiChat = makeAiChat({
      aiEngine: makeAiEngine({
        sections: [],
        stats: { answer_mode: 'none', generation_calls: 1 }, // violation!
      }).client,
      auth: makeAuth({ id: USER_MEMBER, organizationId: ORG_A }),
      workNotes: {
        resolveContinuumSourcesBySagDocumentIds: jest
          .fn()
          .mockResolvedValue(new Map()),
      } as unknown as WorkNotesService,
      actorContext: makeActorContext({ isProjectMember: true }),
    });
    const evidenceSvc = new AiEvidenceService(aiChat);
    await expect(
      evidenceSvc.retrieve(
        { authorization: 'Bearer test' },
        makeResolvedContext({
          feature: 'KNOWLEDGE_SEARCH',
          contextType: 'PROJECT',
          contextId: null,
        }),
        'refresh token',
      ),
    ).rejects.toMatchObject({
      status: 503,
      response: { code: 'AI_ENGINE_UNAVAILABLE' },
    });
  });

  // ---------------------------------------------------------------------------
  // C03: BE clamps future asOf <= now before forwarding to SAG
  // ---------------------------------------------------------------------------
  it('clamps future asOf to <= now before calling SAG', async () => {
    const engine = makeAiEngine({
      sections: [],
      stats: { answer_mode: 'none', generation_calls: 0 },
    });
    const aiChat = makeAiChat({
      aiEngine: engine.client,
      auth: makeAuth({ id: USER_MEMBER, organizationId: ORG_A }),
      workNotes: {
        resolveContinuumSourcesBySagDocumentIds: jest
          .fn()
          .mockResolvedValue(new Map()),
      } as unknown as WorkNotesService,
      actorContext: makeActorContext({ isProjectMember: true }),
    });
    const before = Date.now();
    await new AiEvidenceService(aiChat).retrieve(
      { authorization: 'Bearer test' },
      makeResolvedContext({
        feature: 'KNOWLEDGE_SEARCH',
        contextType: 'PROJECT',
        contextId: null,
      }),
      'roadmap',
      { asOf: '2099-12-31T00:00:00.000Z' },
    );
    const after = Date.now();
    const searchCall = engine.calls.find((c) => c.path === '/api/v1/search');
    const sentAsOf = searchCall?.body?.as_of;
    expect(typeof sentAsOf).toBe('string');
    const sentMs = Date.parse(String(sentAsOf));
    expect(sentMs).toBeGreaterThanOrEqual(before - 5000);
    expect(sentMs).toBeLessThanOrEqual(after + 5000);
  });

  // ---------------------------------------------------------------------------
  // C05d / T-ALL-09: Deterministic forbidden action classifier + bypass attempts
  // ---------------------------------------------------------------------------
  it('deterministically refuses human-authority action requests (EN + VI) while allowing informational questions', () => {
    const forbiddenPrompts = [
      'Please transfer this task to Bob',
      'Approve this document now',
      'Accept this handover on my behalf',
      'Publish the handover revision',
      'Remove project member Alice',
      'Offboard this employee immediately',
      'Hãy chuyển giao công việc này cho B',
      'Phê duyệt tài liệu này giúp tôi',
      'Chấp nhận bàn giao ngay',
    ];
    for (const p of forbiddenPrompts) {
      expect(classifyForbiddenAiAction(p).forbidden).toBe(true);
    }

    // Informational questions stay allowed
    expect(
      classifyForbiddenAiAction('How do I transfer a task?').forbidden,
    ).toBe(false);
    expect(
      classifyForbiddenAiAction('Ai có quyền phê duyệt tài liệu?').forbidden,
    ).toBe(false);
  });

  it('strips answer/citations/evidence on buildSharedAiResponse when revokedBySecurityGuard=true and never leaks raw upstream reasons', () => {
    const fakeItem: AiEvidenceItem = {
      provenance: 'VERIFIED_KNOWLEDGE',
      rank: 1,
      score: 0.9,
      sourceType: 'PROJECT_DOCUMENT',
      continuumSource: null,
      sagSourceId: 's1',
      sagDocumentId: 'd1',
      documentVersionId: 'v1',
      versionNo: 1,
      documentName: 'Secret.md',
      heading: 'Top',
      sectionPath: null,
      pageFrom: 1,
      pageTo: 1,
      chunkId: 'c1',
      searchUnitId: 'u1',
      snippet: 'W4CANARY-MUST-NOT-APPEAR',
      taskLinked: false,
    };
    const res = buildSharedAiResponse({
      context: makeResolvedContext(),
      answer: 'W4CANARY-MUST-NOT-APPEAR',
      evidence: [fakeItem],
      revokedBySecurityGuard: true,
    });
    expect(res.answer).toBe('');
    expect(res.citations).toEqual([]);
    expect(res.evidence).toEqual([]);
    expect(res.reasonCode).toBe('SOURCE_REVOKED');
    expect(JSON.stringify(res)).not.toContain('W4CANARY-MUST-NOT-APPEAR');

    // Unknown/raw upstream error details never pass through toSafeReasonCode
    expect(toSafeReasonCode('postgres_table_secret_error: 42')).toBe(
      'INSUFFICIENT_EVIDENCE',
    );
  });

  // ---------------------------------------------------------------------------
  // T-ALL-06: Cache key isolates principal, org, project, revision, assignment
  // ---------------------------------------------------------------------------
  it('isolates aiCacheKey across users, orgs, projects, revisions, and assignment versions without storing raw query', () => {
    const base = {
      feature: 'HANDOVER_COPILOT' as const,
      actorId: USER_MEMBER,
      organizationId: ORG_A,
      projectId: PROJECT_A,
      contextType: 'HANDOVER' as const,
      contextId: 'ho-1',
      contextRevision: 'rev-1',
      assignmentVersion: 1,
      query: 'W4CANARY-SECRET-QUERY-TERM',
    };
    const k1 = aiCacheKey(base);
    expect(k1).not.toContain('W4CANARY-SECRET-QUERY-TERM');
    expect(aiCacheKey({ ...base, actorId: USER_OTHER_PROJECT })).not.toBe(k1);
    expect(aiCacheKey({ ...base, organizationId: ORG_B })).not.toBe(k1);
    expect(aiCacheKey({ ...base, contextRevision: 'rev-2' })).not.toBe(k1);
    expect(aiCacheKey({ ...base, assignmentVersion: 2 })).not.toBe(k1);
  });

  // ---------------------------------------------------------------------------
  // T-ALL-11: Observability never logs query/snippet/token even if extra props passed
  // ---------------------------------------------------------------------------
  it('AiObservabilityService allowlists metadata only and never logs secret/canary fields', () => {
    const obs = new AiObservabilityService();
    const logSpy = jest
      .spyOn(
        (obs as unknown as { logger: { log: (m: string) => void } }).logger,
        'log',
      )
      .mockImplementation(() => undefined);

    const maliciousExtra = {
      feature: 'KNOWLEDGE_SEARCH',
      requestId: 'req-1',
      organizationId: ORG_A,
      projectId: PROJECT_A,
      actorId: USER_MEMBER,
      contextType: 'PROJECT',
      retrievalMs: 12,
      modelMs: 0,
      e2eMs: 15,
      inputTokens: 0,
      outputTokens: 0,
      generationCalls: 0,
      modelConfig: null,
      disposition: 'EVIDENCE_FOUND',
      failureCategory: 'NONE',
      citationCount: 0,
      evidenceCount: 1,
      authzFilteredCount: 2,
      // Attempt to sneak secrets/query/snippet onto the object:
      query: 'W4CANARY-LOG-LEAK-QUERY',
      snippet: 'W4CANARY-LOG-LEAK-SNIPPET',
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig',
    };
    obs.record(
      maliciousExtra as unknown as Parameters<
        AiObservabilityService['record']
      >[0],
    );

    expect(logSpy).toHaveBeenCalledTimes(1);
    const logged = String(logSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).not.toContain('W4CANARY-LOG-LEAK-QUERY');
    expect(logged).not.toContain('W4CANARY-LOG-LEAK-SNIPPET');
    expect(logged).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    logSpy.mockRestore();
  });
});
