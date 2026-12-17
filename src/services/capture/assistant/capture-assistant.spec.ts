import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  NotFoundException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { Types } from 'mongoose';
import type {
  AiContextResolver,
  AiEvidenceItem,
  AiEvidenceService,
  AiObservabilityService,
  AiResolvedContext,
} from '../../../integrations/ai-engine/shared-ai';
import { AiFeatureFlagsService } from '../../../integrations/ai-engine/shared-ai';
import type { WorkNotesAuthorizationService } from '../application/work-notes-authorization.service';
import type { WorkNotesService } from '../application/work-notes.service';
import { SensitiveDataBlockedException } from '../application/work-note-agent/security/llm-security-gateway';
import { WorkReportDraftSynthesizer } from '../application/work-report-ai/work-report-draft.synthesizer';
import { WorkReportEvidenceCollector } from '../application/work-report-ai/work-report-evidence.collector';
import { WorkReportLlmClient } from '../application/work-report-ai/work-report-llm.client';
import type { WorkReportCollectedEvidence } from '../application/work-report-ai/work-report-ai.types';
import type { WorkNoteAgentModel } from '../infrastructure/ai/work-note-agent.model';
import { XkiroError } from '../infrastructure/ai/work-note-xkiro.client';
import { CaptureAssistantProposalStore } from './capture-assistant.proposal-store';
import {
  computeWorkNoteContentHash,
  computeWorkReportContentHash,
} from './capture-assistant.types';
import {
  buildStructuredWorkNoteProposal,
  verifyNonFabrication,
} from './work-note-assistant.engine';
import { WorkNoteAssistantController } from './work-note-assistant.controller';
import { WorkNoteAssistantService } from './work-note-assistant.service';
import { WorkReportAssistantController } from './work-report-assistant.controller';
import { WorkReportAssistantService } from './work-report-assistant.service';

const ORG_ID = '650000000000000000000001';
const PROJECT_ID = '650000000000000000000011';
const TASK_ID = '650000000000000000001001';
const NOTE_ID = '650000000000000000004001';
const REPORT_A_ID = '650000000000000000009001';
const REPORT_B_ID = '650000000000000000009002';
const AUTHOR_A = '6500000000000000000000a1';
const MEMBER_B = '6500000000000000000000b2';

const OP_1 = '11111111-1111-4111-8111-111111111111';
const OP_2 = '22222222-2222-4222-8222-222222222222';
const OP_3 = '33333333-3333-4333-8333-333333333333';

function mockConfig(values: Record<string, unknown>): ConfigService {
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

function makeContext(
  userId: string,
  feature: 'WORK_NOTE_ASSISTANT' | 'WORK_REPORT_ASSISTANT',
  contextId: string,
): AiResolvedContext {
  return {
    feature,
    requestId: 'req-w4-test',
    principal: {
      userId,
      organizationId: ORG_ID,
      isProjectMember: true,
      isLeader: false,
      isManager: false,
    },
    organizationId: ORG_ID,
    projectId: PROJECT_ID,
    contextType:
      feature === 'WORK_NOTE_ASSISTANT' ? 'WORK_NOTE' : 'WORK_REPORT',
    contextId,
    contextRevision: null,
    assignmentVersion: null,
    sourceScope: {
      level: 'PROJECT',
      projectIds: [PROJECT_ID],
      preferTaskId: null,
      explicitSources: [],
    },
    resolvedAt: '2026-12-16T00:00:00.000Z',
  };
}

function makeContextResolver(
  userIdByAuth: Record<string, string> = {
    'Bearer a': AUTHOR_A,
    'Bearer b': MEMBER_B,
  },
): AiContextResolver {
  return {
    resolve: jest.fn(
      (
        headers: { authorization?: string },
        input: {
          feature: 'WORK_NOTE_ASSISTANT' | 'WORK_REPORT_ASSISTANT';
          contextId?: string | null;
        },
      ) => {
        const uid =
          userIdByAuth[headers.authorization ?? 'Bearer a'] ?? AUTHOR_A;
        return Promise.resolve(
          makeContext(uid, input.feature, input.contextId ?? TASK_ID),
        );
      },
    ),
    withObjectContext: jest.fn(
      (ctx: AiResolvedContext, obj: Partial<AiResolvedContext>) => ({
        ...ctx,
        ...obj,
      }),
    ),
  } as unknown as AiContextResolver;
}

function makeObservability(): AiObservabilityService {
  return {
    startTimer: jest.fn(() => () => 12),
    record: jest.fn(),
    recordTokenUsage: jest.fn().mockResolvedValue(undefined),
  } as unknown as AiObservabilityService;
}

describe('G13a — Work Note Assistant (unit & acceptance §16.3, §16.4, §16.7–§16.9)', () => {
  const approvedEvidence: AiEvidenceItem = {
    provenance: 'VERIFIED_KNOWLEDGE',
    rank: 1,
    score: 0.91,
    sourceType: 'PROJECT_DOCUMENT',
    continuumSource: {
      kind: 'PROJECT_DOCUMENT',
      id: '650000000000000000007001',
      version: 2,
      title: 'Auth Refresh Token Architecture',
      taskId: null,
      status: 'APPROVED',
    },
    sagSourceId: 'sag-src-1',
    sagDocumentId: 'sag-doc-approved-1',
    documentVersionId: 'docver-approved-v2',
    versionNo: 2,
    documentName: 'Auth Refresh Token Architecture',
    heading: 'Token Rotation',
    sectionPath: 'Security / Token Rotation',
    pageFrom: 1,
    pageTo: 2,
    chunkId: 'chunk-1',
    searchUnitId: 'su-1',
    snippet: 'Refresh tokens use RS256 rotation with 15m TTL.',
    taskLinked: false,
  };

  const ineligibleWorkNoteEvidence: AiEvidenceItem = {
    ...approvedEvidence,
    rank: 2,
    sourceType: 'WORK_NOTE',
    continuumSource: {
      kind: 'WORK_NOTE',
      id: '650000000000000000007002',
      version: 1,
      title: 'Unreviewed Task Note',
      taskId: TASK_ID,
      status: 'DRAFT',
    },
    sagDocumentId: 'sag-doc-note-1',
    documentVersionId: 'docver-note-v1',
  };

  function buildService(
    opts: {
      enabled?: boolean;
      evidenceItems?: AiEvidenceItem[];
      noteAuthorId?: string;
      modelOverride?: Partial<WorkNoteAgentModel>;
      extraEnv?: Record<string, unknown>;
      resolveContinuumMap?: Map<string, unknown>;
    } = {},
  ) {
    const cfg = mockConfig({
      AI_WORK_NOTE_ASSISTANT_ENABLED: opts.enabled ?? true,
      ...opts.extraEnv,
    });
    const featureFlags = new AiFeatureFlagsService(cfg);
    const contextResolver = makeContextResolver();
    const evidenceService = {
      retrieve: jest.fn().mockResolvedValue({
        items: opts.evidenceItems ?? [
          approvedEvidence,
          ineligibleWorkNoteEvidence,
        ],
        disposition: 'EVIDENCE_FOUND',
        reasonCode: null,
        degraded: false,
        authzFilteredCount: 1,
        timings: { retrievalMs: 5, authorizationMs: 3, e2eMs: 8 },
        generationCalls: 0,
      }),
    } as unknown as AiEvidenceService;
    const observability = makeObservability();
    const resolveMap =
      opts.resolveContinuumMap ??
      new Map([
        [
          'sag-doc-approved-1',
          {
            outcome: 'AUTHORIZED',
            source: {
              kind: 'PROJECT_DOCUMENT',
              id: '650000000000000000007001',
              version: 2,
              title: 'Auth Refresh Token Architecture',
              status: 'APPROVED',
              isRevoked: false,
            },
          },
        ],
      ]);
    const workNotesService = {
      resolveContinuumSourcesBySagDocumentIds: jest
        .fn()
        .mockResolvedValue(resolveMap),
    } as unknown as WorkNotesService;
    const authService = {
      resolveTask: jest.fn().mockResolvedValue({ userId: AUTHOR_A }),
    } as unknown as WorkNotesAuthorizationService;
    const noteRow = {
      _id: new Types.ObjectId(NOTE_ID),
      organizationId: new Types.ObjectId(ORG_ID),
      projectId: new Types.ObjectId(PROJECT_ID),
      taskId: new Types.ObjectId(TASK_ID),
      authorUserId: new Types.ObjectId(opts.noteAuthorId ?? AUTHOR_A),
      deletedAt: null,
    };
    const fakeConnection = {
      db: {
        collection: jest.fn((name: string) => ({
          findOne: jest
            .fn()
            .mockResolvedValue(name === 'work_notes' ? noteRow : null),
        })),
      },
    };
    const proposalStore = new CaptureAssistantProposalStore();
    const service = new WorkNoteAssistantService(
      featureFlags,
      contextResolver,
      evidenceService,
      observability,
      workNotesService,
      proposalStore,
      cfg,
      undefined,
      fakeConnection as never,
      authService,
      opts.modelOverride as WorkNoteAgentModel | undefined,
    );
    return {
      service,
      evidenceService,
      workNotesService,
      observability,
      proposalStore,
    };
  }

  it('rejects requests with 404 AI_FEATURE_DISABLED when AI_WORK_NOTE_ASSISTANT_ENABLED is false', async () => {
    const { service } = buildService({ enabled: false });
    const draft = {
      title: 'Note',
      contentMarkdown: 'Fixed refresh token issue.',
    };
    await expect(
      service.propose({ authorization: 'Bearer a' }, PROJECT_ID, {
        operationId: OP_1,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: computeWorkNoteContentHash(draft, 'v2_markdown'),
        action: 'structure',
        editorSchema: 'v2_markdown',
        draft,
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('G13-AC01/AC02/AC03 (§16.4): structures "Fixed refresh token issue." strictly without fabrication and flags missing root cause & validation', async () => {
    const { service } = buildService();
    const draft = {
      title: 'Refresh token fix',
      contentMarkdown: 'Fixed refresh token issue.',
    };
    const res = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: OP_1,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: computeWorkNoteContentHash(draft, 'v2_markdown'),
        action: 'structure',
        editorSchema: 'v2_markdown',
        draft,
        includeReferenceSuggestions: true,
      },
    );

    expect(res.mode).toBe('DETERMINISTIC_STRUCTURED');
    expect(res.requiresExplicitSave).toBe(true);
    const problemSec = res.sections.find((s) => s.sectionId === 'problem');
    const rootCauseSec = res.sections.find((s) => s.sectionId === 'root_cause');
    const validationSec = res.sections.find(
      (s) => s.sectionId === 'validation',
    );
    const solutionSec = res.sections.find((s) => s.sectionId === 'solution');

    expect(problemSec?.proposedContent.toLowerCase()).toContain(
      'refresh token',
    );
    expect(problemSec?.provenance).toBe('USER_PROVIDED');
    expect(solutionSec?.proposedContent.toLowerCase()).toContain(
      'user reports',
    );
    expect(rootCauseSec?.proposedContent).toBe('Not provided.');
    expect(rootCauseSec?.hasUserFact).toBe(false);
    expect(validationSec?.proposedContent).toBe('Not provided.');
    expect(validationSec?.hasUserFact).toBe(false);

    // Zero invented files, algorithms, unit tests, deployments, or perf metrics
    expect(res.proposed.contentMarkdown).not.toMatch(
      /src\/|unit tests? pass|deployed to production|%/i,
    );

    // Missing information + clarification questions detected with distinct canonical field keys
    const missingCodes = res.missingInformation.map((m) => m.code);
    const missingFields = res.missingInformation.map((m) => m.field);
    expect(missingCodes).toContain('ROOT_CAUSE_MISSING');
    expect(missingCodes).toContain('VALIDATION_MISSING');
    expect(missingCodes).toContain('DEPLOYMENT_STATUS_UNKNOWN');
    expect(missingFields).toEqual(
      expect.arrayContaining([
        'rootCause',
        'validation',
        'deploymentStatus',
        'decision',
        'followUp',
        'limitations',
      ]),
    );
    expect(new Set(missingFields).size).toBe(missingFields.length);
    expect(res.clarificationQuestions.length).toBeGreaterThanOrEqual(2);

    // Suggested references: only APPROVED eligible sources, Tier-4 WORK_NOTE excluded, NEVER auto-attached
    expect(res.suggestedReferences).toHaveLength(1);
    expect(res.suggestedReferences[0].documentVersionId).toBe(
      'docver-approved-v2',
    );
    expect(res.suggestedReferences[0].autoAttached).toBe(false);
    expect(res.proposed.contentMarkdown).not.toContain(
      'Auth Refresh Token Architecture',
    );
  });

  it('G13-AC03 (§6 regression): flags DEPLOYMENT_STATUS_UNKNOWN when staging/production is mentioned only as test or incident context without deployment status', async () => {
    const { service } = buildService();
    const draft = {
      title: 'Async confirmation outbox write path',
      contentMarkdown:
        'Implemented payment_outbox behind flag confirm_async_enabled. Unit tests (24/24) passed locally; staging soak test is still pending.',
    };
    const res = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: OP_1,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: computeWorkNoteContentHash(draft, 'v2_markdown'),
        action: 'structure',
        editorSchema: 'v2_markdown',
        draft,
      },
    );

    const deployItem = res.missingInformation.find(
      (m) => m.code === 'DEPLOYMENT_STATUS_UNKNOWN',
    );
    expect(deployItem).toBeDefined();
    expect(deployItem?.field).toBe('deploymentStatus');
    expect(
      res.missingInformation.some((m) => m.code === 'VALIDATION_MISSING'),
    ).toBe(false);
    expect(
      res.clarificationQuestions.some(
        (q) => q.targetMissingCode === 'DEPLOYMENT_STATUS_UNKNOWN',
      ),
    ).toBe(true);
    expect(res.proposed.contentMarkdown).not.toMatch(
      /deployed to production|live in prod/i,
    );
  });

  it('G13-AC03 (§6 regression): bare runtime error "failed" and bug location "production" do not suppress VALIDATION_MISSING or DEPLOYMENT_STATUS_UNKNOWN', async () => {
    const { service } = buildService();
    const draft = {
      title: 'Production webhook retry fix',
      contentMarkdown:
        'Fixed production timeout bug where webhook handler failed with HTTP 429.',
    };
    const res = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: OP_1,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: computeWorkNoteContentHash(draft, 'v2_markdown'),
        action: 'detect_missing',
        editorSchema: 'v2_markdown',
        draft,
      },
    );

    const missingFields = res.missingInformation.map((m) => m.field);
    expect(missingFields).toEqual(
      expect.arrayContaining(['rootCause', 'validation', 'deploymentStatus']),
    );
  });

  it('G13-AC03 (§6 regression): explicit EN/VI deployment statements clear DEPLOYMENT_STATUS_UNKNOWN without false alarms', async () => {
    const { service } = buildService();
    const enDraft = {
      title: 'Outbox rollout',
      contentMarkdown:
        'Fixed webhook retries because backoff jitter was zero. Unit tests passed locally; deployed to staging, not yet deployed to production.',
    };
    const enRes = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: OP_1,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: computeWorkNoteContentHash(enDraft, 'v2_markdown'),
        action: 'detect_missing',
        editorSchema: 'v2_markdown',
        draft: enDraft,
      },
    );
    expect(
      enRes.missingInformation.some(
        (m) => m.code === 'DEPLOYMENT_STATUS_UNKNOWN',
      ),
    ).toBe(false);
    expect(
      enRes.missingInformation.some((m) => m.code === 'VALIDATION_MISSING'),
    ).toBe(false);
    expect(
      enRes.missingInformation.some((m) => m.code === 'ROOT_CAUSE_MISSING'),
    ).toBe(false);

    const viDraft = {
      title: 'Triển khai outbox',
      contentMarkdown:
        'Đã sửa lỗi timeout do thiếu jitter. Đã chạy kiểm thử đơn vị cục bộ; đã deploy lên staging, chưa triển khai lên production.',
    };
    const viRes = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: OP_2,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: computeWorkNoteContentHash(viDraft, 'v2_markdown'),
        action: 'detect_missing',
        editorSchema: 'v2_markdown',
        language: 'vi',
        draft: viDraft,
      },
    );
    expect(
      viRes.missingInformation.some(
        (m) => m.code === 'DEPLOYMENT_STATUS_UNKNOWN',
      ),
    ).toBe(false);
  });

  it('G13-AC03 (§6 negation guard): negated EN/VI validation & deployment clauses still flag VALIDATION_MISSING and DEPLOYMENT_STATUS_UNKNOWN', async () => {
    const { service } = buildService();

    // Vietnamese negated load test & deployment ("chưa chạy load test", "chưa deploy")
    const viNegDraft = {
      title: 'Cập nhật xử lý webhook timeout',
      contentMarkdown:
        'Đã sửa cấu hình retry cho payment_outbox, chưa chạy load test và chưa deploy lên staging.',
    };
    const viNegRes = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: OP_1,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: computeWorkNoteContentHash(viNegDraft, 'v2_markdown'),
        action: 'structure',
        editorSchema: 'v2_markdown',
        language: 'vi',
        draft: viNegDraft,
      },
    );
    const viNegFields = viNegRes.missingInformation.map((m) => m.field);
    expect(viNegFields).toEqual(
      expect.arrayContaining(['validation', 'deploymentStatus']),
    );
    // Original negated statement is preserved verbatim (never fabricated into "passed")
    expect(viNegRes.proposed.contentMarkdown).toContain('chưa chạy load test');

    // English negated validation & deployment ("not yet tested", "haven't run", "pending deployment")
    const enNegDraft = {
      title: 'Refresh token patch',
      contentMarkdown:
        "Updated /auth/refresh TTL handler; haven't run integration tests yet, not yet tested on staging, and deployment is pending.",
    };
    const enNegRes = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: OP_2,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: computeWorkNoteContentHash(enNegDraft, 'v2_markdown'),
        action: 'detect_missing',
        editorSchema: 'v2_markdown',
        language: 'en',
        draft: enNegDraft,
      },
    );
    const enNegFields = enNegRes.missingInformation.map((m) => m.field);
    expect(enNegFields).toEqual(
      expect.arrayContaining(['validation', 'deploymentStatus']),
    );

    // Even inside an explicit ## Validation heading, a purely negated line still flags VALIDATION_MISSING
    const headedNegDraft = {
      title: 'Heading negation check',
      contentMarkdown:
        '## Solution\nAdjusted retry backoff.\n\n## Validation\nchưa chạy load test\n',
    };
    const headedRes = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: '00000000-0000-4000-8000-000000000099',
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: computeWorkNoteContentHash(
          headedNegDraft,
          'v2_markdown',
        ),
        action: 'detect_missing',
        editorSchema: 'v2_markdown',
        language: 'vi',
        draft: headedNegDraft,
      },
    );
    expect(
      headedRes.missingInformation.some((m) => m.code === 'VALIDATION_MISSING'),
    ).toBe(true);
    expect(
      headedRes.missingInformation.some(
        (m) => m.code === 'DEPLOYMENT_STATUS_UNKNOWN',
      ),
    ).toBe(true);
  });

  it('G13-AC04: preserves exact technical identifiers, endpoints, versions, and negations during clarify', async () => {
    const { service } = buildService();
    const draft = {
      title: 'Auth update',
      contentMarkdown:
        'updated JWT RS256 rotation on /auth/refresh for v2.4.1; not tested yet on staging',
    };
    const res = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: OP_1,
        taskId: TASK_ID,
        baseDraftRevision: 2,
        baseContentHash: computeWorkNoteContentHash(draft, 'v2_markdown'),
        action: 'clarify',
        editorSchema: 'v2_markdown',
        draft,
      },
    );

    expect(res.proposed.contentMarkdown).toContain('JWT');
    expect(res.proposed.contentMarkdown).toContain('RS256');
    expect(res.proposed.contentMarkdown).toContain('/auth/refresh');
    expect(res.proposed.contentMarkdown).toContain('v2.4.1');
    expect(res.proposed.contentMarkdown.toLowerCase()).toContain('not tested');
  });

  it('verifyNonFabrication rejects LLM candidates that drop identifiers or invent tests/files/deploys', () => {
    const orig = 'Fixed /auth/refresh v2.4.1; not tested yet.';
    expect(
      verifyNonFabrication(orig, 'Fixed auth endpoint. All unit tests passed!')
        .ok,
    ).toBe(false);
    expect(
      verifyNonFabrication(
        orig,
        'Fixed /auth/refresh v2.4.1 in src/auth/refresh.ts; deployed to production; not tested yet.',
      ).ok,
    ).toBe(false);
    expect(
      verifyNonFabrication(
        orig,
        'User reports fixing /auth/refresh in v2.4.1. Not tested yet.',
      ).ok,
    ).toBe(true);
  });

  it('G13-AC12/AC13/AC11 (D-05/D-06/D-07): selective apply merges only chosen sections + authorized refs, rejects stale revisions with 409 STALE_CONTEXT, and supports clean discard', async () => {
    const { service } = buildService();
    const draft = {
      title: 'Refresh fix',
      contentMarkdown: 'Fixed refresh token issue.',
    };
    const hash = computeWorkNoteContentHash(draft, 'v2_markdown');
    const prop = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: OP_1,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: hash,
        action: 'structure',
        editorSchema: 'v2_markdown',
        draft,
        includeReferenceSuggestions: true,
      },
    );

    // Stale draft edited by user before applying -> 409 STALE_CONTEXT (never silently overwrites!)
    const editedDraft = {
      title: 'Refresh fix',
      contentMarkdown: 'Fixed refresh token issue. Added manual notes.',
    };
    await expect(
      service.apply(
        { authorization: 'Bearer a' },
        PROJECT_ID,
        prop.proposalId,
        {
          operationId: OP_2,
          expectedBaseDraftRevision: 1,
          currentDraftRevision: 2,
          currentContentHash: computeWorkNoteContentHash(
            editedDraft,
            'v2_markdown',
          ),
          selectedSectionIds: ['problem'],
          currentDraft: editedDraft,
        },
      ),
    ).rejects.toThrow(ConflictException);

    // Valid selective apply (only 'problem' + explicitly selected authorized ref)
    const applied = await service.apply(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      prop.proposalId,
      {
        operationId: OP_2,
        expectedBaseDraftRevision: 1,
        currentDraftRevision: 1,
        currentContentHash: hash,
        selectedSectionIds: ['problem'],
        selectedReferenceIds: [prop.suggestedReferences[0].id],
        applyTitle: false,
        currentDraft: draft,
      },
    );
    expect(applied.applied).toBe(true);
    expect(applied.requiresExplicitSave).toBe(true);
    expect(applied.mergedDraft.contentMarkdown).toContain('## Problem');
    expect(applied.mergedDraft.contentMarkdown).toContain('## References');
    expect(applied.mergedDraft.contentMarkdown).toContain(
      'Auth Refresh Token Architecture',
    );
    // Original text preserved when applying subset
    expect(applied.mergedDraft.contentMarkdown).toContain(
      'Fixed refresh token issue.',
    );

    // Idempotent replay with same operationId returns same response
    const replay = await service.apply(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      prop.proposalId,
      {
        operationId: OP_2,
        expectedBaseDraftRevision: 1,
        currentDraftRevision: 1,
        currentContentHash: hash,
        selectedSectionIds: ['problem'],
        currentDraft: draft,
      },
    );
    expect(replay.nextContentHash).toBe(applied.nextContentHash);

    // Discard on a second proposal removes it cleanly
    const prop2 = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: OP_3,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: hash,
        action: 'detect_missing',
        editorSchema: 'v2_markdown',
        draft,
      },
    );
    const discarded = await service.discard(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      prop2.proposalId,
    );
    expect(discarded.discarded).toBe(true);
  });

  it('C07/#171/#173: rejects apply when a selected reference was revoked between propose and apply', async () => {
    const resolveMap = new Map([
      [
        'sag-doc-approved-1',
        {
          outcome: 'AUTHORIZED',
          source: {
            kind: 'PROJECT_DOCUMENT',
            id: '650000000000000000007001',
            version: 2,
            title: 'Auth Refresh Token Architecture',
            status: 'REVOKED',
            isRevoked: true,
          },
        },
      ],
    ]);
    const { service } = buildService({ resolveContinuumMap: resolveMap });
    const draft = {
      title: 'Note',
      contentMarkdown: 'Fixed refresh token issue.',
    };
    const hash = computeWorkNoteContentHash(draft, 'v2_markdown');
    const prop = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: OP_1,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: hash,
        action: 'structure',
        editorSchema: 'v2_markdown',
        draft,
        includeReferenceSuggestions: true,
      },
    );

    await expect(
      service.apply(
        { authorization: 'Bearer a' },
        PROJECT_ID,
        prop.proposalId,
        {
          operationId: OP_2,
          expectedBaseDraftRevision: 1,
          currentDraftRevision: 1,
          currentContentHash: hash,
          selectedSectionIds: ['problem'],
          selectedReferenceIds: [prop.suggestedReferences[0].id],
          currentDraft: draft,
        },
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('G13-AC18 (D-13 / T-G13-01): blocks another user from proposing on author note or applying/discarding author proposal (403)', async () => {
    const { service } = buildService({ noteAuthorId: AUTHOR_A });
    const draft = {
      title: 'Note',
      contentMarkdown: 'Fixed refresh token issue.',
    };
    const hash = computeWorkNoteContentHash(draft, 'v2_markdown');

    // Member B tries to propose on Member A's existing note -> 403
    await expect(
      service.propose({ authorization: 'Bearer b' }, PROJECT_ID, {
        operationId: OP_1,
        taskId: TASK_ID,
        noteId: NOTE_ID,
        baseDraftRevision: 1,
        baseContentHash: hash,
        action: 'structure',
        editorSchema: 'v2_markdown',
        draft,
      }),
    ).rejects.toThrow(ForbiddenException);

    // Member A creates proposal; Member B tries to apply or discard it -> 403
    const prop = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      {
        operationId: OP_1,
        taskId: TASK_ID,
        noteId: NOTE_ID,
        baseDraftRevision: 1,
        baseContentHash: hash,
        action: 'structure',
        editorSchema: 'v2_markdown',
        draft,
      },
    );

    await expect(
      service.apply(
        { authorization: 'Bearer b' },
        PROJECT_ID,
        prop.proposalId,
        {
          operationId: OP_2,
          expectedBaseDraftRevision: 1,
          currentDraftRevision: 1,
          currentContentHash: hash,
          selectedSectionIds: ['problem'],
          currentDraft: draft,
        },
      ),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      service.discard(
        { authorization: 'Bearer b' },
        PROJECT_ID,
        prop.proposalId,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('G13-AC10 (D-12): returns safe 504 AGENT_DEADLINE on configured LLM timeout and blocks raw private keys fail-closed', async () => {
    const { service } = buildService({
      extraEnv: {
        WORKNOTE_AGENT_ENABLED: true,
        XKIRO_API_KEY: 'test-key',
        XKIRO_MODEL: 'test-model',
      },
      modelOverride: {
        rewrite: jest
          .fn()
          .mockRejectedValue(new XkiroError('TIMEOUT', 'Upstream timeout')),
      },
    });
    const draft = {
      title: 'Note',
      contentMarkdown: 'Fixed refresh token issue.',
    };
    await expect(
      service.propose({ authorization: 'Bearer a' }, PROJECT_ID, {
        operationId: OP_1,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: computeWorkNoteContentHash(draft, 'v2_markdown'),
        action: 'clarify',
        editorSchema: 'v2_markdown',
        draft,
      }),
    ).rejects.toThrow(GatewayTimeoutException);

    // Secret private key blocked pre-flight
    const secretDraft = {
      title: 'Secret',
      contentMarkdown:
        '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----',
    };
    await expect(
      service.propose({ authorization: 'Bearer a' }, PROJECT_ID, {
        operationId: OP_2,
        taskId: TASK_ID,
        baseDraftRevision: 1,
        baseContentHash: computeWorkNoteContentHash(secretDraft, 'v2_markdown'),
        action: 'structure',
        editorSchema: 'v2_markdown',
        draft: secretDraft,
      }),
    ).rejects.toThrow(SensitiveDataBlockedException);
  });

  it('supports v1_fields accepted editor schema mapping (title/accomplishments/approach/reason) and controller rejects spoofed fields', () => {
    const built = buildStructuredWorkNoteProposal({
      draft: {
        title: 'Token fix',
        accomplishments: 'Fixed refresh token issue.',
        approach: 'Updated /auth/refresh handler.',
        reason: '',
      },
      editorSchema: 'v1_fields',
      language: 'en',
      suggestedReferences: [],
    });
    expect(built.proposedV1Fields.reason).toContain('Not provided.');
    expect(built.proposedV1Fields.approach).toContain('/auth/refresh');
    expect(built.proposedV1Fields.accomplishments).toContain('Not provided.');

    const controller = new WorkNoteAssistantController(
      {} as WorkNoteAssistantService,
    );
    const req = {
      headers: { authorization: 'Bearer a' },
    } as unknown as Request;
    expect(() =>
      controller.propose(req, PROJECT_ID, {
        operationId: OP_1,
        taskId: TASK_ID,
        role: 'ADMIN',
      }),
    ).toThrow(BadRequestException);
  });
});

describe('G13b — Periodic Work Report Assistant (unit & acceptance §16.5–§16.9)', () => {
  const periodStart = new Date('2026-12-01T00:00:00.000Z');
  const periodEnd = new Date('2026-12-08T00:00:00.000Z');

  function makeEvidenceFixture(
    overrides?: Partial<WorkReportCollectedEvidence>,
  ): WorkReportCollectedEvidence {
    return {
      taskSnapshot: {
        organizationId: ORG_ID,
        projectId: PROJECT_ID,
        authorUserId: AUTHOR_A,
        periodStart: periodStart.toISOString(),
        periodEnd: periodEnd.toISOString(),
        capturedAt: '2026-12-07T12:00:00.000Z',
        tasks: [
          // 1. Author completed IN period
          {
            id: '650000000000000000001011',
            key: 'PAY-11',
            title: 'Implement refresh token rotation',
            descriptionExcerpt: 'Rotate refresh token',
            status: 'DONE',
            priority: 'HIGH',
            type: 'TASK',
            assigneeId: AUTHOR_A,
            dueDate: '2026-12-06T00:00:00.000Z',
            completedAt: '2026-12-05T10:00:00.000Z',
            updatedAt: '2026-12-05T10:00:00.000Z',
            isOverdue: false,
            isBlocked: false,
          },
          // 2. Assigned to Author but completed OUTSIDE period (must be excluded!)
          {
            id: '650000000000000000001012',
            key: 'PAY-OLD',
            title: 'Canary task completed last month',
            descriptionExcerpt: 'Old task',
            status: 'DONE',
            priority: 'LOW',
            type: 'TASK',
            assigneeId: AUTHOR_A,
            dueDate: '2026-11-10T00:00:00.000Z',
            completedAt: '2026-11-09T10:00:00.000Z',
            updatedAt: '2026-11-09T10:00:00.000Z',
            isOverdue: false,
            isBlocked: false,
          },
          // 3. Completed by ANOTHER member B (must NOT be attributed to A!)
          {
            id: '650000000000000000001013',
            key: 'PAY-OTHER',
            title: 'Canary task completed by Member B',
            descriptionExcerpt: 'Other member work',
            status: 'DONE',
            priority: 'MEDIUM',
            type: 'TASK',
            assigneeId: MEMBER_B,
            dueDate: '2026-12-05T00:00:00.000Z',
            completedAt: '2026-12-04T10:00:00.000Z',
            updatedAt: '2026-12-04T10:00:00.000Z',
            isOverdue: false,
            isBlocked: false,
          },
          // 4. Assigned to Author as IN_PROGRESS with ZERO author activity in period (must NOT infer contribution!)
          {
            id: '650000000000000000001014',
            key: 'PAY-UNREC',
            title: 'Unrecorded assigned task',
            descriptionExcerpt: 'No events or logs',
            status: 'IN_PROGRESS',
            priority: 'MEDIUM',
            type: 'TASK',
            assigneeId: AUTHOR_A,
            dueDate: '2026-12-15T00:00:00.000Z',
            completedAt: null,
            updatedAt: '2026-12-02T00:00:00.000Z',
            isOverdue: false,
            isBlocked: false,
          },
          // 5. Planned TODO task (must NEVER be claimed completed!)
          {
            id: '650000000000000000001015',
            key: 'PAY-PLAN',
            title: 'Planned audit log export',
            descriptionExcerpt: 'Future work',
            status: 'TODO',
            priority: 'LOW',
            type: 'TASK',
            assigneeId: AUTHOR_A,
            dueDate: '2026-12-20T00:00:00.000Z',
            completedAt: null,
            updatedAt: '2026-12-02T00:00:00.000Z',
            isOverdue: false,
            isBlocked: false,
          },
          // 6. Blocked task
          {
            id: '650000000000000000001016',
            key: 'PAY-BLK',
            title: 'Configure webhook secret',
            descriptionExcerpt: 'Blocked on vendor',
            status: 'BLOCKED',
            priority: 'HIGH',
            type: 'TASK',
            assigneeId: AUTHOR_A,
            dueDate: '2026-12-04T00:00:00.000Z',
            completedAt: null,
            updatedAt: '2026-12-03T08:00:00.000Z',
            isOverdue: true,
            isBlocked: true,
          },
        ],
        events: [
          {
            id: 'e1',
            taskId: '650000000000000000001011',
            taskKey: 'PAY-11',
            eventType: 'TASK_STATUS_TRANSITIONED',
            actorId: AUTHOR_A,
            fromStatus: 'IN_PROGRESS',
            toStatus: 'DONE',
            occurredAt: '2026-12-05T10:00:00.000Z',
          },
          // Event at exact periodEnd boundary (half-open [start, end) MUST exclude!)
          {
            id: 'e-boundary',
            taskId: '650000000000000000001015',
            taskKey: 'PAY-PLAN',
            eventType: 'TASK_STATUS_TRANSITIONED',
            actorId: AUTHOR_A,
            fromStatus: 'TODO',
            toStatus: 'DONE',
            occurredAt: '2026-12-08T00:00:00.000Z',
          },
          // Event by Member B (MUST exclude!)
          {
            id: 'e-other',
            taskId: '650000000000000000001013',
            taskKey: 'PAY-OTHER',
            eventType: 'TASK_STATUS_TRANSITIONED',
            actorId: MEMBER_B,
            fromStatus: 'IN_PROGRESS',
            toStatus: 'DONE',
            occurredAt: '2026-12-04T10:00:00.000Z',
          },
          {
            id: 'e-blk',
            taskId: '650000000000000000001016',
            taskKey: 'PAY-BLK',
            eventType: 'TASK_STATUS_TRANSITIONED',
            actorId: AUTHOR_A,
            fromStatus: 'IN_PROGRESS',
            toStatus: 'BLOCKED',
            reason: 'Waiting for sandbox credentials',
            occurredAt: '2026-12-03T08:00:00.000Z',
          },
        ],
        worklogs: [],
        totalLoggedMinutes: 0,
        overdueTasks: [],
        blockedTasks: [],
      },
      taskNotes: [
        {
          id: '6500000000000000000040aa',
          citationCode: 'NOTE-0040AA',
          taskId: '650000000000000000001011',
          taskKey: 'PAY-11',
          title: 'Rotation implementation note',
          excerpt: 'Added single-use nonce check.',
          createdAt: '2026-12-05T09:00:00.000Z',
        },
      ],
      taskEvidenceStatus: { available: true, source: 'MONOLITH_CONTRACT' },
      previousReports: [],
      ...overrides,
    };
  }

  function buildReportService(
    opts: {
      enabled?: boolean;
      evidence?: WorkReportCollectedEvidence;
      reportAuthorId?: string;
      reportVersion?: number;
      reportStatus?: string;
      verifiedItems?: AiEvidenceItem[];
    } = {},
  ) {
    const cfg = mockConfig({
      AI_WORK_REPORT_ASSISTANT_ENABLED: opts.enabled ?? true,
      WORK_REPORT_AI_ENABLED: false,
    });
    const featureFlags = new AiFeatureFlagsService(cfg);
    const contextResolver = makeContextResolver();
    const evidenceService = {
      retrieve: jest.fn().mockResolvedValue({
        items: opts.verifiedItems ?? [
          {
            provenance: 'VERIFIED_KNOWLEDGE',
            rank: 1,
            score: 0.88,
            sourceType: 'PROJECT_DOCUMENT',
            continuumSource: {
              kind: 'PROJECT_DOCUMENT',
              id: '650000000000000000007099',
              version: 1,
              title: 'Security Spec v1',
              taskId: null,
              status: 'APPROVED',
            },
            sagSourceId: 'src-sec',
            sagDocumentId: 'sag-doc-sec',
            documentVersionId: 'docver-sec-v1',
            versionNo: 1,
            documentName: 'Security Spec v1',
            heading: 'Refresh Policy',
            sectionPath: 'Auth / Refresh Policy',
            pageFrom: 1,
            pageTo: 1,
            chunkId: 'c1',
            searchUnitId: 's1',
            snippet: 'Approved refresh token security baseline.',
            taskLinked: false,
          },
        ],
        disposition: 'EVIDENCE_FOUND',
        reasonCode: null,
        degraded: false,
        authzFilteredCount: 0,
        timings: { retrievalMs: 4, authorizationMs: 2, e2eMs: 6 },
        generationCalls: 0,
      }),
    } as unknown as AiEvidenceService;
    const observability = makeObservability();
    const collector = {
      collectForPeriod: jest
        .fn()
        .mockResolvedValue(opts.evidence ?? makeEvidenceFixture()),
    } as unknown as WorkReportEvidenceCollector;
    const synthesizer = new WorkReportDraftSynthesizer(
      new WorkReportLlmClient(cfg),
    );
    const reportRow = {
      _id: new Types.ObjectId(REPORT_A_ID),
      organizationId: new Types.ObjectId(ORG_ID),
      projectId: new Types.ObjectId(PROJECT_ID),
      memberUserId: new Types.ObjectId(opts.reportAuthorId ?? AUTHOR_A),
      memberName: 'Departing A',
      reportScope: 'MEMBER',
      frequency: 'WEEKLY',
      periodStart,
      periodEnd,
      status: opts.reportStatus ?? 'DRAFT',
      title: '',
      contentMarkdown: '',
      currentVersionNumber: opts.reportVersion ?? 1,
    };
    const fakeConnection = {
      db: {
        collection: jest.fn(() => ({
          findOne: jest
            .fn()
            .mockImplementation((query: { _id: Types.ObjectId }) => {
              if (query._id.toHexString().toLowerCase() === REPORT_A_ID) {
                return Promise.resolve(reportRow);
              }
              return Promise.resolve(null);
            }),
        })),
      },
    };
    const proposalStore = new CaptureAssistantProposalStore();
    const service = new WorkReportAssistantService(
      featureFlags,
      contextResolver,
      evidenceService,
      observability,
      proposalStore,
      undefined,
      fakeConnection as never,
      collector,
      synthesizer,
    );
    return { service, collector, reportRow };
  }

  it('rejects requests with 404 AI_FEATURE_DISABLED when AI_WORK_REPORT_ASSISTANT_ENABLED is false', async () => {
    const { service } = buildReportService({ enabled: false });
    const hash = computeWorkReportContentHash({
      title: '',
      contentMarkdown: '',
    });
    await expect(
      service.propose({ authorization: 'Bearer a' }, PROJECT_ID, REPORT_A_ID, {
        operationId: OP_1,
        action: 'generate',
        baseReportVersion: 1,
        baseContentHash: hash,
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('G13-AC05/AC07/AC08/E-01/E-04/E-05/E-06: enforces [start, end) boundaries, excludes other member work, classifies 5 buckets, and separates provenance', async () => {
    const { service } = buildReportService();
    const hash = computeWorkReportContentHash({
      title: '',
      contentMarkdown: '',
    });
    const res = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      REPORT_A_ID,
      {
        operationId: OP_1,
        action: 'generate',
        baseReportVersion: 1,
        baseContentHash: hash,
        language: 'en',
        timezone: 'UTC',
      },
    );

    expect(res.periodWindow.boundaryMode).toBe(
      'HALF_OPEN_START_INCLUSIVE_END_EXCLUSIVE',
    );
    const completedSec = res.sections.find((s) => s.sectionId === 'completed');
    const blockedSec = res.sections.find((s) => s.sectionId === 'blocked');
    const plannedSec = res.sections.find((s) => s.sectionId === 'planned');
    const unknownSec = res.sections.find((s) => s.sectionId === 'unknown');
    const notesSec = res.sections.find(
      (s) => s.sectionId === 'referenced_notes',
    );
    const verifiedSec = res.sections.find(
      (s) => s.sectionId === 'verified_references',
    );

    // Completed contains ONLY PAY-11 (not PAY-OLD outside period, not PAY-OTHER by Member B, not PAY-PLAN at exact periodEnd!)
    expect(completedSec?.content).toContain('[PAY-11]');
    expect(completedSec?.content).not.toContain('PAY-OLD');
    expect(completedSec?.content).not.toContain('PAY-OTHER');
    expect(completedSec?.content).not.toContain('PAY-PLAN');
    expect(completedSec?.provenance).toBe('OPERATIONAL_FACT');

    // Member B work never appears anywhere in A's report
    expect(res.proposed.contentMarkdown).not.toContain('PAY-OTHER');
    expect(res.proposed.contentMarkdown).not.toContain(
      'Canary task completed by Member B',
    );

    // Blocked, Planned, Unknown properly separated
    expect(blockedSec?.content).toContain('[PAY-BLK]');
    expect(blockedSec?.content).toContain('Waiting for sandbox credentials');
    expect(plannedSec?.content).toContain('[PAY-PLAN]');
    expect(plannedSec?.content).toContain('PLANNED');
    expect(unknownSec?.content).toContain('[PAY-UNREC]');
    expect(unknownSec?.content.toLowerCase()).toContain(
      'not inferred from assignment alone',
    );
    // Zero invented logged hours when totalLoggedMinutes == 0
    expect(unknownSec?.content.toLowerCase()).toContain('not recorded');
    expect(res.evidenceSummary.totalLoggedMinutes).toBe(0);

    // Provenance separation: Task notes = USER_PROVIDED, Approved doc = VERIFIED_KNOWLEDGE
    expect(notesSec?.provenance).toBe('USER_PROVIDED');
    expect(notesSec?.content).toContain('[NOTE-0040AA]');
    expect(verifiedSec?.provenance).toBe('VERIFIED_KNOWLEDGE');
    expect(verifiedSec?.content).toContain('Security Spec v1');
    expect(res.verifiedKnowledgeRefs[0].documentVersionId).toBe(
      'docver-sec-v1',
    );
  });

  it('G13-AC06 (E-02 / T-G13-03): rejects invalid reporting windows and invalid timezones with 400 INVALID_REPORT_PERIOD', async () => {
    const { service } = buildReportService();
    const hash = computeWorkReportContentHash({
      title: '',
      contentMarkdown: '',
    });

    // Inverted range
    await expect(
      service.propose({ authorization: 'Bearer a' }, PROJECT_ID, REPORT_A_ID, {
        operationId: OP_1,
        action: 'generate',
        baseReportVersion: 1,
        baseContentHash: hash,
        periodStart: '2026-12-06T00:00:00.000Z',
        periodEnd: '2026-12-02T00:00:00.000Z',
      }),
    ).rejects.toThrow(BadRequestException);

    // Window expanding beyond report authoritative bounds (T-G13-03)
    await expect(
      service.propose({ authorization: 'Bearer a' }, PROJECT_ID, REPORT_A_ID, {
        operationId: OP_2,
        action: 'generate',
        baseReportVersion: 1,
        baseContentHash: hash,
        periodStart: '2026-11-20T00:00:00.000Z',
        periodEnd: '2026-12-08T00:00:00.000Z',
      }),
    ).rejects.toThrow(BadRequestException);

    // Invalid IANA timezone
    await expect(
      service.propose({ authorization: 'Bearer a' }, PROJECT_ID, REPORT_A_ID, {
        operationId: OP_3,
        action: 'generate',
        baseReportVersion: 1,
        baseContentHash: hash,
        timezone: 'Mars/Olympus_Mons',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('G13-AC09 (E-03/E-07): honestly reports insufficient activity with zero fabricated tasks, hours, or metrics', async () => {
    const emptyEvidence = makeEvidenceFixture({
      taskSnapshot: {
        organizationId: ORG_ID,
        projectId: PROJECT_ID,
        authorUserId: AUTHOR_A,
        periodStart: periodStart.toISOString(),
        periodEnd: periodEnd.toISOString(),
        capturedAt: '2026-12-07T12:00:00.000Z',
        tasks: [],
        events: [],
        worklogs: [],
        totalLoggedMinutes: 0,
        overdueTasks: [],
        blockedTasks: [],
      },
      taskNotes: [],
    });
    const { service } = buildReportService({
      evidence: emptyEvidence,
      verifiedItems: [],
    });
    const hash = computeWorkReportContentHash({
      title: '',
      contentMarkdown: '',
    });
    const res = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      REPORT_A_ID,
      {
        operationId: OP_1,
        action: 'generate',
        baseReportVersion: 1,
        baseContentHash: hash,
        language: 'en',
      },
    );

    expect(res.insufficientActivity).toBe(true);
    expect(res.limitations).toContain('INFORMATION_NOT_RECORDED');
    expect(res.proposed.contentMarkdown).toContain('No recorded task activity');
    expect(res.proposed.contentMarkdown).not.toMatch(/\b\d+\s*h\b|%/i);
  });

  it('G13-AC18 / C07 (E-08/E-10/T-G13-01): blocks cross-user & cross-report IDOR, rejects stale apply (409), and merges only selected sections without DB write', async () => {
    const { service, reportRow } = buildReportService();
    const initialDraft = {
      title: 'My draft',
      contentMarkdown: 'Custom intro line.',
    };
    const hash = computeWorkReportContentHash(initialDraft);

    // Another member B cannot generate on A's report -> 403
    await expect(
      service.propose({ authorization: 'Bearer b' }, PROJECT_ID, REPORT_A_ID, {
        operationId: OP_1,
        action: 'generate',
        baseReportVersion: 1,
        baseContentHash: hash,
        currentDraft: initialDraft,
      }),
    ).rejects.toThrow(ForbiddenException);

    // Author A generates proposal
    const prop = await service.propose(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      REPORT_A_ID,
      {
        operationId: OP_1,
        action: 'generate',
        baseReportVersion: 1,
        baseContentHash: hash,
        language: 'en',
        currentDraft: initialDraft,
      },
    );

    // Cross-user apply -> 403
    await expect(
      service.apply(
        { authorization: 'Bearer b' },
        PROJECT_ID,
        REPORT_A_ID,
        prop.proposalId,
        {
          operationId: OP_2,
          expectedBaseReportVersion: 1,
          currentReportVersion: 1,
          currentContentHash: hash,
          selectedSectionIds: ['completed'],
          mode: 'append_selected',
          currentDraft: initialDraft,
        },
      ),
    ).rejects.toThrow(ForbiddenException);

    // Cross-report IDOR (apply Report A proposal onto Report B) -> 404
    await expect(
      service.apply(
        { authorization: 'Bearer a' },
        PROJECT_ID,
        REPORT_B_ID,
        prop.proposalId,
        {
          operationId: OP_2,
          expectedBaseReportVersion: 1,
          currentReportVersion: 1,
          currentContentHash: hash,
          selectedSectionIds: ['completed'],
          mode: 'append_selected',
          currentDraft: initialDraft,
        },
      ),
    ).rejects.toThrow(NotFoundException);

    // Live DB version bumped -> 409 STALE_CONTEXT
    reportRow.currentVersionNumber = 2;
    await expect(
      service.apply(
        { authorization: 'Bearer a' },
        PROJECT_ID,
        REPORT_A_ID,
        prop.proposalId,
        {
          operationId: OP_2,
          expectedBaseReportVersion: 1,
          currentReportVersion: 1,
          currentContentHash: hash,
          selectedSectionIds: ['completed'],
          mode: 'append_selected',
          currentDraft: initialDraft,
        },
      ),
    ).rejects.toThrow(ConflictException);

    // Reset live version to 1 and selectively apply only 'completed'
    reportRow.currentVersionNumber = 1;
    const applied = await service.apply(
      { authorization: 'Bearer a' },
      PROJECT_ID,
      REPORT_A_ID,
      prop.proposalId,
      {
        operationId: OP_2,
        expectedBaseReportVersion: 1,
        currentReportVersion: 1,
        currentContentHash: hash,
        selectedSectionIds: ['completed'],
        mode: 'append_selected',
        applyTitle: false,
        currentDraft: initialDraft,
      },
    );
    expect(applied.applied).toBe(true);
    expect(applied.requiresExplicitSave).toBe(true);
    expect(applied.mergedDraft.title).toBe('My draft');
    expect(applied.mergedDraft.contentMarkdown).toContain('Custom intro line.');
    expect(applied.mergedDraft.contentMarkdown).toContain('[PAY-11]');
    expect(applied.mergedDraft.contentMarkdown).not.toContain('## Blockers');

    // Controller rejects unknown fields with 400
    const ctrl = new WorkReportAssistantController(
      {} as WorkReportAssistantService,
    );
    const req = {
      headers: { authorization: 'Bearer a' },
    } as unknown as Request;
    expect(() =>
      ctrl.propose(req, PROJECT_ID, REPORT_A_ID, {
        operationId: OP_1,
        action: 'generate',
        spoofedRole: 'MANAGER',
      }),
    ).toThrow(BadRequestException);
  });
});
