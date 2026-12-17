import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Request } from 'express';
import { Types, type Connection } from 'mongoose';
import {
  AiContextResolver,
  AiEvidenceService,
  AiFeatureFlagsService,
  AiObservabilityService,
  type AiResolvedContext,
} from '../../../integrations/ai-engine/shared-ai';
import type { WorkNotesService } from '../application/work-notes.service';
import type { WorkNotesAuthorizationService } from '../application/work-notes-authorization.service';
import type { WorkReportDraftSynthesizer } from '../application/work-report-ai/work-report-draft.synthesizer';
import type { WorkReportEvidenceCollector } from '../application/work-report-ai/work-report-evidence.collector';
import { CaptureAssistantProposalStore } from './capture-assistant.proposal-store';
import {
  computeWorkNoteContentHash,
  computeWorkReportContentHash,
} from './capture-assistant.types';
import { WorkNoteAssistantController } from './work-note-assistant.controller';
import { WorkNoteAssistantService } from './work-note-assistant.service';
import { WorkReportAssistantController } from './work-report-assistant.controller';
import { WorkReportAssistantService } from './work-report-assistant.service';

const ORG_A = '69e923c77859fd1c702d4c10';
const PROJECT_A = '69e923c77859fd1c702d4c21';
const PROJECT_B = '69e923c77859fd1c702d4c22';
const TASK_A = '69e923c77859fd1c702d4c55';
const NOTE_A = '69e923c77859fd1c702d4c66';
const REPORT_A = '69e923c77859fd1c702d4c77';
const REPORT_B = '69e923c77859fd1c702d4c78';
const USER_AUTHOR = '69e923c77859fd1c702d4c31';
const USER_PEER = '69e923c77859fd1c702d4c32';
const OP_1 = '11111111-1111-4111-8111-111111111111';
const OP_2 = '22222222-2222-4222-8222-222222222222';
const OP_3 = '33333333-3333-4333-8333-333333333333';

function makeContext(params: {
  feature: 'WORK_NOTE_ASSISTANT' | 'WORK_REPORT_ASSISTANT';
  userId?: string;
  projectId?: string;
}): AiResolvedContext {
  const pid = params.projectId ?? PROJECT_A;
  return {
    feature: params.feature,
    requestId: 'req-g13-sec',
    principal: {
      userId: params.userId ?? USER_AUTHOR,
      organizationId: ORG_A,
      isProjectMember: true,
      isLeader: false,
      isManager: false,
    },
    organizationId: ORG_A,
    projectId: pid,
    contextType:
      params.feature === 'WORK_NOTE_ASSISTANT' ? 'WORK_NOTE' : 'WORK_REPORT',
    contextId: null,
    contextRevision: null,
    assignmentVersion: null,
    sourceScope: {
      level: 'PROJECT',
      projectIds: [pid],
      preferTaskId: null,
      explicitSources: [],
    },
    resolvedAt: '2026-12-16T06:48:00.000Z',
  };
}

function makeFakeConnection(
  collections: Record<string, { findOne: jest.Mock; find?: jest.Mock }>,
): Connection {
  return {
    db: {
      collection: (name: string) =>
        collections[name] ?? {
          findOne: jest.fn().mockResolvedValue(null),
          find: jest.fn().mockReturnValue({
            sort: jest.fn().mockReturnThis(),
            limit: jest.fn().mockReturnThis(),
            toArray: jest.fn().mockResolvedValue([]),
          }),
        },
    },
  } as unknown as Connection;
}

describe('G13 Capture Assistants Security Regressions (T-G13-01..06, C04, C07, C10)', () => {
  // ---------------------------------------------------------------------------
  // G13a: Work Note Assistant
  // ---------------------------------------------------------------------------
  describe('G13a Work Note Assistant', () => {
    function makeNoteHarness(opts?: {
      flagEnabled?: boolean;
      actorUserId?: string;
      noteAuthorId?: string;
      resolveMap?: Map<string, unknown>;
      resolveError?: Error;
    }) {
      const store = new CaptureAssistantProposalStore();
      const actorRef = {
        userId: opts?.actorUserId ?? USER_AUTHOR,
        projectId: PROJECT_A,
      };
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
        resolve: jest.fn().mockImplementation(() =>
          Promise.resolve(
            makeContext({
              feature: 'WORK_NOTE_ASSISTANT',
              userId: actorRef.userId,
              projectId: actorRef.projectId,
            }),
          ),
        ),
        withObjectContext: jest
          .fn()
          .mockImplementation(
            (ctx: AiResolvedContext, ext: Record<string, unknown>) => ({
              ...ctx,
              ...ext,
            }),
          ),
      } as unknown as AiContextResolver;
      const retrieve = jest.fn().mockResolvedValue({
        items: [
          {
            provenance: 'VERIFIED_KNOWLEDGE',
            rank: 1,
            score: 0.9,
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
            sagDocumentId: 'sag-doc-ref-1',
            documentVersionId: 'sag-ver-ref-2',
            versionNo: 2,
            documentName: 'AuthPolicy.md',
            heading: 'Tokens',
            sectionPath: 'Auth > Tokens',
            pageFrom: 1,
            pageTo: 1,
            chunkId: 'c1',
            searchUnitId: 'su1',
            snippet: 'Refresh token policy.',
            taskLinked: false,
          },
        ],
        disposition: 'EVIDENCE_FOUND',
        reasonCode: null,
        degraded: false,
        authzFilteredCount: 0,
        timings: { retrievalMs: 5, authorizationMs: 2, e2eMs: 7 },
        generationCalls: 0,
      });
      const evidenceService = { retrieve } as unknown as AiEvidenceService;
      const resolveContinuumMock = opts?.resolveError
        ? jest.fn().mockRejectedValue(opts.resolveError)
        : jest.fn().mockResolvedValue(
            opts?.resolveMap ??
              new Map([
                [
                  'sag-doc-ref-1',
                  {
                    outcome: 'AUTHORIZED',
                    source: {
                      kind: 'PROJECT_DOCUMENT',
                      id: '69e923c77859fd1c702d4c81',
                      version: 2,
                      title: 'Auth Policy',
                      taskId: null,
                      status: 'APPROVED',
                      isRevoked: false,
                    },
                  },
                ],
              ]),
          );
      const workNotesService = {
        resolveContinuumSourcesBySagDocumentIds: resolveContinuumMock,
      } as unknown as WorkNotesService;
      const captureAuth = {
        resolveTask: jest.fn().mockResolvedValue({ id: TASK_A }),
      } as unknown as WorkNotesAuthorizationService;
      const noteCollection = {
        findOne: jest.fn().mockResolvedValue({
          _id: new Types.ObjectId(NOTE_A),
          organizationId: new Types.ObjectId(ORG_A),
          projectId: new Types.ObjectId(PROJECT_A),
          taskId: new Types.ObjectId(TASK_A),
          authorUserId: new Types.ObjectId(opts?.noteAuthorId ?? USER_AUTHOR),
          deletedAt: null,
        }),
      };
      const conn = makeFakeConnection({ work_notes: noteCollection });
      const service = new WorkNoteAssistantService(
        featureFlags,
        contextResolver,
        evidenceService,
        new AiObservabilityService(),
        workNotesService,
        store,
        undefined,
        undefined,
        conn,
        captureAuth,
      );
      const controller = new WorkNoteAssistantController(service);
      return {
        controller,
        service,
        store,
        actorRef,
        resolveContinuumMock,
        noteCollection,
      };
    }

    it('rejects cookie-auth POST without CSRF (403) and unknown/spoofed body keys (400)', async () => {
      const { controller } = makeNoteHarness();
      const noCsrfReq = {
        headers: { cookie: 'continuum_access=t; __Host-csrf=tok-1' },
      } as unknown as Request;
      expect(() =>
        controller.propose(noCsrfReq, PROJECT_A, {
          operationId: OP_1,
          taskId: TASK_A,
          baseDraftRevision: 1,
          baseContentHash: 'a'.repeat(64),
          action: 'structure',
          editorSchema: 'v2_markdown',
          draft: { title: 'T', contentMarkdown: 'Fixed refresh token issue.' },
        }),
      ).toThrow(ForbiddenException);

      const okReq = {
        headers: { authorization: 'Bearer test' },
      } as unknown as Request;
      expect(() =>
        controller.propose(okReq, PROJECT_A, {
          operationId: OP_1,
          taskId: TASK_A,
          baseDraftRevision: 1,
          baseContentHash: 'a'.repeat(64),
          action: 'structure',
          editorSchema: 'v2_markdown',
          draft: { title: 'T', contentMarkdown: 'Fixed refresh token issue.' },
          role: 'ADMIN', // spoofed key rejected by strict allowlist!
        }),
      ).toThrow(BadRequestException);
      await Promise.resolve();
    });

    it('blocks another user (peer/reviewer) from proposing on someone else’s Work Note OR applying/discarding their proposal (T-G13-01)', async () => {
      const { service, actorRef } = makeNoteHarness({
        actorUserId: USER_PEER,
        noteAuthorId: USER_AUTHOR,
      });
      const draft = {
        title: 'Fix',
        contentMarkdown: 'Fixed refresh token issue.',
      };
      const hash = computeWorkNoteContentHash(draft, 'v2_markdown');

      await expect(
        service.propose({ authorization: 'Bearer peer' }, PROJECT_A, {
          operationId: OP_1,
          taskId: TASK_A,
          noteId: NOTE_A,
          baseDraftRevision: 1,
          baseContentHash: hash,
          action: 'structure',
          editorSchema: 'v2_markdown',
          draft,
        }),
      ).rejects.toMatchObject({
        status: 403,
        response: { code: 'WORK_NOTE_ASSISTANT_FORBIDDEN' },
      });

      // Author generates proposal; peer tries to apply & discard it -> 403
      actorRef.userId = USER_AUTHOR;
      const proposed = await service.propose(
        { authorization: 'Bearer author' },
        PROJECT_A,
        {
          operationId: OP_2,
          taskId: TASK_A,
          noteId: NOTE_A,
          baseDraftRevision: 1,
          baseContentHash: hash,
          action: 'structure',
          editorSchema: 'v2_markdown',
          draft,
          includeReferenceSuggestions: true,
        },
      );
      expect(proposed.requiresExplicitSave).toBe(true);

      actorRef.userId = USER_PEER;
      await expect(
        service.apply(
          { authorization: 'Bearer peer' },
          PROJECT_A,
          proposed.proposalId,
          {
            operationId: OP_3,
            expectedBaseDraftRevision: 1,
            currentDraftRevision: 1,
            currentContentHash: hash,
            selectedSectionIds: ['problem'],
            applyTitle: false,
            currentDraft: draft,
          },
        ),
      ).rejects.toMatchObject({
        status: 403,
        response: { code: 'WORK_NOTE_ASSISTANT_FORBIDDEN' },
      });
      await expect(
        service.discard(
          { authorization: 'Bearer peer' },
          PROJECT_A,
          proposed.proposalId,
        ),
      ).rejects.toMatchObject({
        status: 403,
        response: { code: 'WORK_NOTE_ASSISTANT_FORBIDDEN' },
      });
    });

    it('rejects stale draft edits (409 STALE_CONTEXT) AND rejects selectedReferenceIds revoked between propose and apply (C07, T-G13-02)', async () => {
      const { service, resolveContinuumMock } = makeNoteHarness();
      const draft = {
        title: 'Fix',
        contentMarkdown: 'Fixed refresh token issue.',
      };
      const hash = computeWorkNoteContentHash(draft, 'v2_markdown');

      const proposed = await service.propose(
        { authorization: 'Bearer author' },
        PROJECT_A,
        {
          operationId: OP_1,
          taskId: TASK_A,
          baseDraftRevision: 1,
          baseContentHash: hash,
          action: 'structure',
          editorSchema: 'v2_markdown',
          draft,
          includeReferenceSuggestions: true,
        },
      );
      expect(proposed.suggestedReferences.length).toBe(1);
      const refId = proposed.suggestedReferences[0].id;

      // 1. Concurrent editor change -> 409 STALE_CONTEXT
      const editedDraft = {
        title: 'Fix',
        contentMarkdown: 'User edited manually!',
      };
      await expect(
        service.apply(
          { authorization: 'Bearer author' },
          PROJECT_A,
          proposed.proposalId,
          {
            operationId: OP_2,
            expectedBaseDraftRevision: 1,
            currentDraftRevision: 1,
            currentContentHash: hash,
            selectedSectionIds: ['problem'],
            applyTitle: false,
            currentDraft: editedDraft,
          },
        ),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: 'STALE_CONTEXT' },
      });

      // 2. Reference revoked between propose and apply -> 409 STALE_CONTEXT (confirm-time re-auth)
      resolveContinuumMock.mockResolvedValueOnce(
        new Map([
          [
            'sag-doc-ref-1',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'PROJECT_DOCUMENT',
                id: '69e923c77859fd1c702d4c81',
                version: 2,
                title: 'Auth Policy',
                taskId: null,
                status: 'APPROVED',
                isRevoked: true, // revoked after propose!
              },
            },
          ],
        ]),
      );
      await expect(
        service.apply(
          { authorization: 'Bearer author' },
          PROJECT_A,
          proposed.proposalId,
          {
            operationId: OP_3,
            expectedBaseDraftRevision: 1,
            currentDraftRevision: 1,
            currentContentHash: hash,
            selectedSectionIds: [],
            selectedReferenceIds: [refId],
            applyTitle: false,
            currentDraft: draft,
          },
        ),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: 'STALE_CONTEXT' },
      });

      // 3. Resolver outage during apply -> fail closed 503
      resolveContinuumMock.mockRejectedValueOnce(new Error('mongo down'));
      await expect(
        service.apply(
          { authorization: 'Bearer author' },
          PROJECT_A,
          proposed.proposalId,
          {
            operationId: OP_3,
            expectedBaseDraftRevision: 1,
            currentDraftRevision: 1,
            currentContentHash: hash,
            selectedSectionIds: [],
            selectedReferenceIds: [refId],
            applyTitle: false,
            currentDraft: draft,
          },
        ),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });

  // ---------------------------------------------------------------------------
  // G13b: Periodic Work Report Assistant
  // ---------------------------------------------------------------------------
  describe('G13b Periodic Work Report Assistant', () => {
    function makeReportHarness(opts?: {
      actorUserId?: string;
      reportOwnerId?: string;
      reportStatus?: string;
      reportVersion?: number;
    }) {
      const store = new CaptureAssistantProposalStore();
      const actorRef = {
        userId: opts?.actorUserId ?? USER_AUTHOR,
        projectId: PROJECT_A,
      };
      const reportRow = {
        _id: new Types.ObjectId(REPORT_A),
        organizationId: new Types.ObjectId(ORG_A),
        projectId: new Types.ObjectId(PROJECT_A),
        memberUserId: new Types.ObjectId(opts?.reportOwnerId ?? USER_AUTHOR),
        memberName: 'Author A',
        reportScope: 'MEMBER' as const,
        frequency: 'WEEKLY',
        periodStart: new Date('2026-12-08T00:00:00.000Z'),
        periodEnd: new Date('2026-12-15T00:00:00.000Z'),
        status: opts?.reportStatus ?? 'DRAFT',
        title: 'Weekly Report',
        contentMarkdown: 'Initial draft',
        currentVersionNumber: opts?.reportVersion ?? 1,
      };
      const featureFlags = {
        assertEnabled: jest.fn(),
      } as unknown as AiFeatureFlagsService;
      const contextResolver = {
        resolve: jest.fn().mockImplementation(() =>
          Promise.resolve(
            makeContext({
              feature: 'WORK_REPORT_ASSISTANT',
              userId: actorRef.userId,
              projectId: actorRef.projectId,
            }),
          ),
        ),
        withObjectContext: jest
          .fn()
          .mockImplementation(
            (ctx: AiResolvedContext, ext: Record<string, unknown>) => ({
              ...ctx,
              ...ext,
            }),
          ),
      } as unknown as AiContextResolver;
      const evidenceService = {
        retrieve: jest.fn().mockResolvedValue({
          items: [],
          disposition: 'NO_EVIDENCE',
          reasonCode: 'NO_AUTHORIZED_EVIDENCE',
          degraded: false,
          authzFilteredCount: 0,
          timings: { retrievalMs: 3, authorizationMs: 1, e2eMs: 4 },
          generationCalls: 0,
        }),
      } as unknown as AiEvidenceService;
      const collector = {
        collectForPeriod: jest.fn().mockResolvedValue({
          taskSnapshot: { tasks: [], events: [], worklogs: [] },
          taskNotes: [],
          verifiedKnowledge: [],
          previousReports: [],
        }),
      } as unknown as WorkReportEvidenceCollector;
      const synthesizer = {
        synthesize: jest.fn().mockResolvedValue({
          mode: 'SYMBOLIC_FALLBACK',
          title: 'Weekly Report',
          contentMarkdown: '## Completed\nNo recorded activity in period.',
          accomplishments: '',
          approach: '',
          reason: '',
          blockers: '',
          nextSteps: '',
          citations: [],
          sections: [
            {
              sectionId: 'completed',
              category: 'COMPLETED',
              heading: 'Completed',
              content: 'No recorded activity in period.',
              provenance: 'OPERATIONAL_FACT',
              hasEvidence: false,
              items: [],
            },
          ],
          evidenceSummary: {
            tasksTouchedCount: 0,
            tasksCompletedCount: 0,
            tasksInProgressCount: 0,
            tasksBlockedCount: 0,
            tasksOverdueCount: 0,
            tasksPlannedCount: 0,
            tasksUnrecordedAssignedCount: 0,
            eventsCount: 0,
            worklogsCount: 0,
            totalLoggedMinutes: 0,
            taskNotesCount: 0,
          },
          insufficientActivity: true,
        }),
      } as unknown as WorkReportDraftSynthesizer;
      const reportsCollection = {
        findOne: jest
          .fn()
          .mockImplementation((query: { _id?: Types.ObjectId }) => {
            if (query._id?.toHexString() === REPORT_A) {
              return Promise.resolve(reportRow);
            }
            return Promise.resolve(null);
          }),
        find: jest.fn().mockReturnValue({
          sort: jest.fn().mockReturnThis(),
          limit: jest.fn().mockReturnThis(),
          toArray: jest.fn().mockResolvedValue([]),
        }),
      };
      const conn = makeFakeConnection({ work_reports: reportsCollection });
      const service = new WorkReportAssistantService(
        featureFlags,
        contextResolver,
        evidenceService,
        new AiObservabilityService(),
        store,
        undefined,
        conn,
        collector,
        synthesizer,
      );
      const controller = new WorkReportAssistantController(service);
      return { controller, service, actorRef, reportRow };
    }

    it('rejects periodStart/periodEnd expanding outside authoritative report window (T-G13-03)', async () => {
      const { service } = makeReportHarness();
      const hash = computeWorkReportContentHash({
        title: 'Weekly Report',
        contentMarkdown: 'Initial draft',
      });
      await expect(
        service.propose({ authorization: 'Bearer a' }, PROJECT_A, REPORT_A, {
          operationId: OP_1,
          action: 'generate',
          baseReportVersion: 1,
          baseContentHash: hash,
          periodStart: '2026-12-01T00:00:00.000Z', // earlier than authoritative 2026-12-08!
          periodEnd: '2026-12-15T00:00:00.000Z',
        }),
      ).rejects.toMatchObject({
        status: 400,
        response: { code: 'INVALID_REPORT_PERIOD' },
      });
    });

    it('blocks cross-user report access (403), cross-report proposalId IDOR (404), and cross-project proposal apply (404) (T-G13-01/02)', async () => {
      const { service, actorRef, reportRow } = makeReportHarness();
      const draft = {
        title: 'Weekly Report',
        contentMarkdown: 'Initial draft',
      };
      const hash = computeWorkReportContentHash(draft);

      // Author generates proposal on REPORT_A
      const proposed = await service.propose(
        { authorization: 'Bearer a' },
        PROJECT_A,
        REPORT_A,
        {
          operationId: OP_1,
          action: 'generate',
          baseReportVersion: 1,
          baseContentHash: hash,
        },
      );

      // 1. Cross-entity IDOR: applying REPORT_A's proposalId onto REPORT_B -> 404
      await expect(
        service.apply(
          { authorization: 'Bearer a' },
          PROJECT_A,
          REPORT_B,
          proposed.proposalId,
          {
            operationId: OP_2,
            expectedBaseReportVersion: 1,
            currentReportVersion: 1,
            currentContentHash: hash,
            selectedSectionIds: ['completed'],
            mode: 'replace_selected',
            applyTitle: false,
            currentDraft: draft,
          },
        ),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'CAPTURE_PROPOSAL_NOT_FOUND' },
      });

      // 2. Cross-project IDOR -> 404
      actorRef.projectId = PROJECT_B;
      await expect(
        service.apply(
          { authorization: 'Bearer a' },
          PROJECT_B,
          REPORT_A,
          proposed.proposalId,
          {
            operationId: OP_2,
            expectedBaseReportVersion: 1,
            currentReportVersion: 1,
            currentContentHash: hash,
            selectedSectionIds: ['completed'],
            mode: 'replace_selected',
            applyTitle: false,
            currentDraft: draft,
          },
        ),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'CAPTURE_PROPOSAL_NOT_FOUND' },
      });

      // 3. Peer user trying to apply author's proposal -> 403
      actorRef.projectId = PROJECT_A;
      actorRef.userId = USER_PEER;
      await expect(
        service.apply(
          { authorization: 'Bearer peer' },
          PROJECT_A,
          REPORT_A,
          proposed.proposalId,
          {
            operationId: OP_2,
            expectedBaseReportVersion: 1,
            currentReportVersion: 1,
            currentContentHash: hash,
            selectedSectionIds: ['completed'],
            mode: 'replace_selected',
            applyTitle: false,
            currentDraft: draft,
          },
        ),
      ).rejects.toMatchObject({
        status: 403,
        response: { code: 'WORK_REPORT_AUTO_DRAFT_FORBIDDEN' },
      });

      // 4. Confirm-time live status check: if report moved to PENDING_REVIEW/APPROVED -> 409
      actorRef.userId = USER_AUTHOR;
      reportRow.status = 'PENDING_REVIEW';
      await expect(
        service.apply(
          { authorization: 'Bearer a' },
          PROJECT_A,
          REPORT_A,
          proposed.proposalId,
          {
            operationId: OP_3,
            expectedBaseReportVersion: 1,
            currentReportVersion: 1,
            currentContentHash: hash,
            selectedSectionIds: ['completed'],
            mode: 'replace_selected',
            applyTitle: false,
            currentDraft: draft,
          },
        ),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: 'WORK_REPORT_NOT_EDITABLE' },
      });
    });

    it('enforces CSRF on cookie-auth POST /work-reports/:id/propose (403 CSRF_INVALID)', () => {
      const { controller } = makeReportHarness();
      const noCsrfReq = {
        headers: { cookie: 'continuum_access=t; __Host-csrf=tok-1' },
      } as unknown as Request;
      expect(() =>
        controller.propose(noCsrfReq, PROJECT_A, REPORT_A, {
          operationId: OP_1,
          action: 'generate',
          baseReportVersion: 1,
          baseContentHash: 'a'.repeat(64),
        }),
      ).toThrow(ForbiddenException);
    });
  });
});
