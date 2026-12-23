import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiObservabilityService,
  type AiResolvedContext,
} from '../../integrations/ai-engine/shared-ai';
import type { WorkNotesService } from '../capture/application/work-notes.service';
import type { HandoverWorkflowService } from '../handover/application/handover-workflow.service';
import type { KnowledgeGapDataCollector } from './knowledge-gap-data.collector';
import { KnowledgeGapExplanationService } from './knowledge-gap-explanation.service';
import { KnowledgeGapController } from './knowledge-gap.controller';
import type { KnowledgeGapRepositoryPort } from './knowledge-gap.repository';
import { KnowledgeGapService } from './knowledge-gap.service';
import type { StoredKnowledgeGapFinding } from './knowledge-gap.types';

const ORG_A = '69e923c77859fd1c702d4c10';
const PROJECT_A = '69e923c77859fd1c702d4c21';
const USER_MEMBER = '69e923c77859fd1c702d4c31';
const USER_LEADER = '69e923c77859fd1c702d4c30';
const HANDOVER_OTHER = '69e923c77859fd1c702d4c70';
const REPORT_PEER = '69e923c77859fd1c702d4c81';
const FINDING_HO = '69e923c77859fd1c702d4c91';
const FINDING_REPORT = '69e923c77859fd1c702d4c92';
const FINDING_CONFLICT = '69e923c77859fd1c702d4c93';
const RECORD_1 = '69e923c77859fd1c702d4c99';

function makeContext(opts?: {
  isLeader?: boolean;
  userId?: string;
}): AiResolvedContext {
  return {
    feature: 'KNOWLEDGE_GAP',
    requestId: 'req-g09-sec',
    principal: {
      userId: opts?.userId ?? USER_MEMBER,
      organizationId: ORG_A,
      isProjectMember: true,
      isLeader: opts?.isLeader ?? false,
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
    resolvedAt: '2026-12-16T06:50:00.000Z',
  };
}

function makeFinding(
  overrides: Partial<StoredKnowledgeGapFinding>,
): StoredKnowledgeGapFinding {
  return {
    id: FINDING_HO,
    findingKey: 'key-1',
    organizationId: ORG_A,
    projectId: PROJECT_A,
    handoverId: null,
    ruleId: 'GAP-05',
    ruleVersion: '1.0.0',
    ruleFamily: 'CAPTURE',
    category: 'KNOWLEDGE_AVAILABILITY',
    entityType: 'WORK_REPORT',
    entityId: REPORT_PEER,
    discriminator: 'default',
    statusClass: 'CONFIRMED_VIOLATION',
    severity: 'HIGH',
    severityReasonCode: 'INDEX_FAILED',
    lifecycleState: 'ACTIVE',
    triggeringFacts: [
      {
        code: 'INDEX_FAILED',
        field: 'indexState',
        value: 'FAILED',
        observedAt: '2026-12-16T06:00:00.000Z',
      },
    ],
    evidenceRefs: [{ kind: 'WORK_REPORT', id: REPORT_PEER, version: 1 }],
    explanationCode: 'GAP_05_INDEX_FAILED',
    explanationParams: {},
    explanation: 'Indexing failed for the referenced source.',
    recommendedRemediationCode: 'RETRY_INDEXING',
    recommendedRemediation: 'Retry indexing from Capture.',
    firstDetectedAt: '2026-12-16T06:00:00.000Z',
    lastDetectedAt: '2026-12-16T06:00:00.000Z',
    clearedAt: null,
    reopenedAt: null,
    occurrenceCount: 1,
    lastEvaluationRunId: 'run-1',
    version: 1,
    createdAt: '2026-12-16T06:00:00.000Z',
    updatedAt: '2026-12-16T06:00:00.000Z',
    ...overrides,
  };
}

function makeHarness(opts?: {
  flagEnabled?: boolean;
  explainEnabled?: boolean;
  isLeader?: boolean;
  userId?: string;
  findings?: StoredKnowledgeGapFinding[];
  workNotes?: Partial<WorkNotesService>;
  handoverWorkflow?: Partial<HandoverWorkflowService>;
  groundedAnswer?: jest.Mock;
}) {
  const findings = opts?.findings ?? [];
  const featureFlags = {
    isEnabled: jest.fn().mockImplementation((f: string) => {
      if (f === 'KNOWLEDGE_GAP_EXPLANATION')
        return opts?.explainEnabled === true;
      return opts?.flagEnabled !== false;
    }),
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
    resolve: jest
      .fn()
      .mockResolvedValue(
        makeContext({ isLeader: opts?.isLeader, userId: opts?.userId }),
      ),
  } as unknown as AiContextResolver;

  const repository = {
    listFindings: jest.fn().mockResolvedValue(findings),
    findFindingById: jest
      .fn()
      .mockImplementation((_org: string, _proj: string, id: string) =>
        Promise.resolve(findings.find((f) => f.id === id) ?? null),
      ),
    listGapRecords: jest.fn().mockResolvedValue([]),
    findGapRecordById: jest.fn().mockResolvedValue({
      id: RECORD_1,
      organizationId: ORG_A,
      projectId: PROJECT_A,
      title: 'Missing spec',
      description: 'Need spec',
      severity: 'HIGH',
      status: 'OPEN',
      reason: 'REQUIRED_KNOWLEDGE_MISSING',
      sourceKind: 'GAP_FINDING',
      sourceFindingId: FINDING_HO,
      reportedByUserId: USER_LEADER,
      assignedToUserId: USER_LEADER,
      references: [],
      resolutionOutcome: null,
      resolutionNote: null,
      resolvedByUserId: null,
      resolvedAt: null,
      resolutionReferences: [],
      version: 1,
      createdAt: '2026-12-16T06:00:00.000Z',
      updatedAt: '2026-12-16T06:00:00.000Z',
    }),
    getLatestRun: jest.fn().mockResolvedValue(null),
    appendAudit: jest.fn().mockResolvedValue(undefined),
  } as unknown as KnowledgeGapRepositoryPort;

  const collector = {
    collectForProject: jest.fn(),
  } as unknown as KnowledgeGapDataCollector;

  const evidenceService = {
    groundedAnswer:
      opts?.groundedAnswer ??
      jest.fn().mockResolvedValue({
        answer: 'Grounded summary.',
        disposition: 'answered',
        citations: [],
        evidence: [],
        reasonCode: null,
        degraded: false,
        revokedBySecurityGuard: false,
        authzFilteredCount: 0,
        timings: { retrievalMs: 5, modelMs: 10, e2eMs: 15 },
        usage: null,
        modelConfig: 'mock-llm',
      }),
  } as unknown as AiEvidenceService;

  const observability = new AiObservabilityService();
  const explanationService = new KnowledgeGapExplanationService(
    featureFlags,
    evidenceService,
    observability,
  );

  const workNotes =
    opts?.workNotes === null
      ? undefined
      : ({
          getWorkReport: jest
            .fn()
            .mockRejectedValue(new ForbiddenException('Denied peer report')),
          getDocument: jest
            .fn()
            .mockRejectedValue(new ForbiddenException('Denied doc')),
          getProjectTaskNote: jest
            .fn()
            .mockRejectedValue(new ForbiddenException('Denied note')),
          resolveContinuumSourcesBySagDocumentIds: jest
            .fn()
            .mockResolvedValue(
              new Map([['sag-doc-secret', { outcome: 'DENIED' }]]),
            ),
          ...opts?.workNotes,
        } as unknown as WorkNotesService);

  const handoverWorkflow = {
    listHandovers: jest.fn().mockResolvedValue({ body: { data: [] } }),
    ...opts?.handoverWorkflow,
  } as unknown as HandoverWorkflowService;

  const service = new KnowledgeGapService(
    featureFlags,
    contextResolver,
    repository,
    collector,
    explanationService,
    observability,
    handoverWorkflow,
    workNotes,
  );
  const controller = new KnowledgeGapController(service);
  return { controller, service, repository, evidenceService };
}

describe('G09 Knowledge Gap Security Regressions (T-G09-01..05, C06, C07, OD-G09-02/03)', () => {
  // OD-G09-03: Regular Member cannot trigger detection (403)
  it('forbids non-Leader Member from triggering POST /detect (403) and blocks spoofed role claims (400)', async () => {
    const { service } = makeHarness({ isLeader: false });
    await expect(
      service.runDetection({ authorization: 'Bearer m' }, PROJECT_A, {}),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'KNOWLEDGE_GAP_DETECT_FORBIDDEN' },
    });

    await expect(
      service.runDetection({ authorization: 'Bearer m' }, PROJECT_A, {
        role: 'TEAM_LEADER',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  // T-ALL-12 / C10: Cookie-auth POST/PATCH endpoints require CSRF
  it('rejects cookie-authenticated POST /detect and POST /records/:id/resolve without CSRF (403)', async () => {
    const { controller } = makeHarness({ isLeader: true });
    const noCsrfReq = {
      headers: { cookie: 'continuum_access=t; __Host-csrf=tok-1' },
    } as unknown as Request;
    const res = {
      setHeader: jest.fn(),
      status: jest.fn(),
    } as unknown as Response;

    await expect(
      controller.runDetection(PROJECT_A, {}, noCsrfReq, res),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.resolveGapRecord(PROJECT_A, RECORD_1, {}, noCsrfReq, res),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  // C06 / T-G09-01 / T-ALL-05: Per-viewer re-auth hides unauthorized Handover, peer Work Report, and DENIED GAP-07 conflict + projectSummary: null
  it('hides unauthorized Handover, peer Work Report, and DENIED conflict findings for Member and returns projectSummary: null (zero count oracle)', async () => {
    const hoFinding = makeFinding({
      id: FINDING_HO,
      ruleId: 'GAP-06',
      handoverId: HANDOVER_OTHER,
      entityType: 'HANDOVER',
      entityId: HANDOVER_OTHER,
      evidenceRefs: [{ kind: 'HANDOVER', id: HANDOVER_OTHER }],
    });
    const reportFinding = makeFinding({
      id: FINDING_REPORT,
      ruleId: 'GAP-05',
      entityType: 'WORK_REPORT',
      entityId: REPORT_PEER,
    });
    const conflictFinding = makeFinding({
      id: FINDING_CONFLICT,
      ruleId: 'GAP-07',
      entityType: 'CONFLICT',
      entityId: 'conflict-1',
      evidenceRefs: [{ kind: 'PROJECT_DOCUMENT', id: 'sag-doc-secret' }],
    });

    const { service } = makeHarness({
      isLeader: false,
      findings: [hoFinding, reportFinding, conflictFinding],
    });

    const list = await service.listFindings(
      { authorization: 'Bearer m' },
      PROJECT_A,
      {},
    );
    expect(list.findings).toEqual([]);
    expect(list.projectSummary).toBeNull();
    expect(list.scopeLevel).toBe('ENTITY_SCOPED');

    // Direct IDOR on GET /findings/:id and POST /recheck returns uniform 404
    for (const id of [FINDING_HO, FINDING_REPORT, FINDING_CONFLICT]) {
      await expect(
        service.getFindingDetail({ authorization: 'Bearer m' }, PROJECT_A, id),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'KNOWLEDGE_GAP_FINDING_NOT_FOUND' },
      });
    }
  });

  // S-G09-01 regression check: Fail-closed when Capture ACL service is absent (no silent allow)
  it('fails closed (or denies) when Capture source ACL cannot be verified for a non-Leader Member', async () => {
    const reportFinding = makeFinding({
      id: FINDING_REPORT,
      ruleId: 'GAP-05',
      entityType: 'WORK_REPORT',
      entityId: REPORT_PEER,
    });
    const { service } = makeHarness({
      isLeader: false,
      findings: [reportFinding],
      workNotes: null as unknown as undefined,
    });

    const list = await service.listFindings(
      { authorization: 'Bearer m' },
      PROJECT_A,
      {},
    );
    // MUST NOT expose unverified peer Work Report finding!
    expect(list.findings).toEqual([]);
  });

  // T-G09-03: Non-assignee Member cannot resolve another user's DATN-413 Gap record (403) + IGNORED forbidden
  it('blocks non-assignee Member from resolving DATN-413 Gap record (403) and rejects IGNORED status filter (400)', async () => {
    const { service } = makeHarness({ isLeader: false, userId: USER_MEMBER });
    await expect(
      service.resolveGapRecord(
        { authorization: 'Bearer m' },
        PROJECT_A,
        RECORD_1,
        {
          expectedVersion: 1,
          resolutionNote: 'Attempting unauthorized resolve',
        },
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'KNOWLEDGE_GAP_RESOLVE_FORBIDDEN' },
    });

    await expect(
      service.listGapRecords({ authorization: 'Bearer m' }, PROJECT_A, {
        status: 'IGNORED',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  // T-G09-05 / C04: Optional AI explanation uses untrusted delimiters, never alters rule output, fails closed on revocation
  it('encloses facts in <UNTRUSTED_FINDING_FACTS>, preserves deterministic rule output, and withholds AI text on SOURCE_REVOKED', async () => {
    const groundedMock = jest.fn().mockResolvedValue({
      answer: 'W4CANARY-SHOULD-BE-WITHHELD',
      disposition: 'pure_abstention',
      citations: [],
      evidence: [],
      reasonCode: 'SOURCE_REVOKED',
      degraded: true,
      revokedBySecurityGuard: true,
      authzFilteredCount: 1,
      timings: { retrievalMs: 4, modelMs: 8, e2eMs: 12 },
      usage: null,
      modelConfig: 'mock-llm',
    });
    const finding = makeFinding({
      id: FINDING_REPORT,
      ruleId: 'GAP-05',
      severity: 'HIGH',
      statusClass: 'CONFIRMED_VIOLATION',
    });
    const { service } = makeHarness({
      isLeader: true,
      explainEnabled: true,
      findings: [finding],
      groundedAnswer: groundedMock,
    });

    const explained = await service.explainFinding(
      { authorization: 'Bearer leader' },
      PROJECT_A,
      FINDING_REPORT,
    );

    expect(groundedMock).toHaveBeenCalledTimes(1);
    const [, , sentPrompt] = groundedMock.mock.calls[0] as [
      unknown,
      unknown,
      string,
    ];
    expect(sentPrompt).toContain('<UNTRUSTED_FINDING_FACTS>');
    expect(sentPrompt).toContain('</UNTRUSTED_FINDING_FACTS>');
    expect(explained.aiExplanationAvailable).toBe(false);
    expect(explained.aiExplanation).toBeNull();
    expect(explained.reasonCode).toBe('SOURCE_REVOKED');
    expect(explained.severity).toBe('HIGH');
    expect(explained.statusClass).toBe('CONFIRMED_VIOLATION');
    expect(JSON.stringify(explained)).not.toContain(
      'W4CANARY-SHOULD-BE-WITHHELD',
    );
  });

  // T-G09-05: Fail-closed 503 if SAG conflict source authz resolver fails
  it('fails closed with 503 KNOWLEDGE_SOURCE_AUTHORIZATION_UNAVAILABLE when conflict source authz throws', async () => {
    const conflictFinding = makeFinding({
      id: FINDING_CONFLICT,
      ruleId: 'GAP-07',
      entityType: 'CONFLICT',
      entityId: 'conflict-1',
      evidenceRefs: [{ kind: 'PROJECT_DOCUMENT', id: 'sag-doc-secret' }],
    });
    const { service } = makeHarness({
      isLeader: false,
      findings: [conflictFinding],
      workNotes: {
        resolveContinuumSourcesBySagDocumentIds: jest
          .fn()
          .mockRejectedValue(new Error('mongo down')),
      },
    });
    await expect(
      service.listFindings({ authorization: 'Bearer m' }, PROJECT_A, {}),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
