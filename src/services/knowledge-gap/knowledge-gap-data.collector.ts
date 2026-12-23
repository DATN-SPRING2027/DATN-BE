import { forwardRef, Inject, Injectable, Optional } from '@nestjs/common';
import type { AiChatRequestHeaders } from '../../integrations/ai-engine/ai-chat.types';
import { AI_ENGINE_CLIENT } from '../../integrations/ai-engine/ai-engine.port';
import type { AiEngineClient } from '../../integrations/ai-engine/ai-engine.port';
import type { AiResolvedContext } from '../../integrations/ai-engine/shared-ai';
import {
  HandoverCaptureSourceService,
  type HandoverSourceViewer,
} from '../capture/application/handover-capture-source.service';
import { WorkNotesService } from '../capture/application/work-notes.service';
import type {
  CaptureRequestHeaders,
  WorkReportRecord,
} from '../capture/application/work-notes.types';
import { HandoverWorkflowService } from '../handover/application/handover-workflow.service';
import type {
  HandoverDetailDto,
  HandoverRequestHeaders,
  ProjectedSourceRefDto,
} from '../handover/application/handover.types';
import { parseSourceVersionNumber } from '../handover/application/handover.domain';
import { TaskWorkspaceService } from '../task/workspace/task-workspace.service';
import type {
  CollectedCaptureDocumentFact,
  CollectedConflictFact,
  CollectedHandoverBlockerFact,
  CollectedHandoverFollowUpFact,
  CollectedHandoverItemFact,
  CollectedHandoverSnapshot,
  CollectedHandoverSourceFact,
  CollectedHandoverTaskFact,
  CollectedPendingTaskNoteFact,
  KnowledgeGapRuleEvaluationInput,
} from './knowledge-gap.rules';
import type { KnowledgeGapRuleFamily } from './knowledge-gap.types';

export interface CollectedDisplayMetadata {
  readonly taskLabels: ReadonlyMap<string, string>;
  readonly handoverTitles: ReadonlyMap<string, string>;
  readonly documentTitles: ReadonlyMap<string, string>;
  readonly reportTitles: ReadonlyMap<string, string>;
  readonly canRetryBySourceKey: ReadonlyMap<string, boolean>;
  readonly readableHandoverIds: ReadonlySet<string>;
}

export interface CollectedKnowledgeGapBundle {
  readonly input: KnowledgeGapRuleEvaluationInput;
  readonly metadata: CollectedDisplayMetadata;
}

const UNRESOLVED_CONFLICT_QUERY =
  'status=PENDING_REVIEW&status=NEEDS_REVALIDATION&status=REVOKED_WINNER&limit=100';

function toCaptureHeaders(
  headers: AiChatRequestHeaders,
): CaptureRequestHeaders {
  return {
    authorization: headers.authorization,
    cookie: headers.cookie,
    csrfToken: headers.csrfToken,
    organizationId: headers.organizationId,
    requestId: headers.requestId,
  };
}

function toHandoverHeaders(
  headers: AiChatRequestHeaders,
): HandoverRequestHeaders {
  return {
    authorization: headers.authorization,
    cookie: headers.cookie,
    csrfToken: headers.csrfToken,
    organizationId: headers.organizationId,
    expectedOrganizationId: headers.organizationId,
    requestId: headers.requestId,
  };
}

function normalizeSourceRefToFact(
  ref: ProjectedSourceRefDto,
  isRequired: boolean,
): CollectedHandoverSourceFact {
  const pinnedVersion = parseSourceVersionNumber(ref.version) ?? 1;
  const rawIndexState =
    ref.knowledgeIndexState ?? ref.knowledgeAvailability?.indexState;
  const isRevoked =
    rawIndexState === 'REVOKED' ||
    ref.knowledgeAvailability?.indexState === 'REVOKED';
  const currentVersion =
    typeof ref.knowledgeAvailability?.approvedVersion === 'number'
      ? ref.knowledgeAvailability.approvedVersion
      : typeof ref.knowledgeAvailability?.currentVersion === 'number'
        ? ref.knowledgeAvailability.currentVersion
        : null;
  const isCurrent =
    currentVersion !== null ? currentVersion <= pinnedVersion : true;
  return {
    kind: ref.kind,
    id: ref.id.toLowerCase(),
    pinnedVersion,
    currentVersion,
    isCurrent,
    isRevoked,
    eligible: !isRevoked,
    readable: !isRevoked,
    isRequired,
  };
}

function parseTaskListBody(body: unknown): Array<{
  id: string;
  key: string;
  title: string;
  status: string;
  priority: string | null;
  assigneeId: string | null;
}> {
  if (!body || typeof body !== 'object') return [];
  const items = (body as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  const result: Array<{
    id: string;
    key: string;
    title: string;
    status: string;
    priority: string | null;
    assigneeId: string | null;
  }> = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.toLowerCase() : '';
    if (!id) continue;
    result.push({
      id,
      key:
        typeof rec.key === 'string' && rec.key.trim()
          ? rec.key.trim()
          : id.slice(-6).toUpperCase(),
      title: typeof rec.title === 'string' ? rec.title : '',
      status: typeof rec.status === 'string' ? rec.status : 'TODO',
      priority: typeof rec.priority === 'string' ? rec.priority : null,
      assigneeId: typeof rec.assigneeId === 'string' ? rec.assigneeId : null,
    });
  }
  return result;
}

@Injectable()
export class KnowledgeGapDataCollector {
  constructor(
    @Optional()
    @Inject(forwardRef(() => HandoverWorkflowService))
    private readonly handoverWorkflow?: HandoverWorkflowService,
    @Optional() private readonly workNotes?: WorkNotesService,
    @Optional()
    private readonly captureSources?: HandoverCaptureSourceService,
    @Optional() private readonly taskWorkspace?: TaskWorkspaceService,
    @Optional()
    @Inject(AI_ENGINE_CLIENT)
    private readonly aiEngine?: AiEngineClient,
  ) {}

  async collectForProject(params: {
    headers: AiChatRequestHeaders;
    context: AiResolvedContext;
    scopedHandoverId?: string | null;
    evaluatedAt: string;
  }): Promise<CollectedKnowledgeGapBundle> {
    const { headers, context, evaluatedAt } = params;
    const scopedHandoverId = params.scopedHandoverId
      ? params.scopedHandoverId.toLowerCase()
      : null;

    const sourceAvailability: Record<
      KnowledgeGapRuleFamily,
      'AVAILABLE' | 'UNAVAILABLE'
    > = {
      HANDOVER: 'AVAILABLE',
      CAPTURE: 'AVAILABLE',
      CONFLICTS: 'AVAILABLE',
    };

    const taskLabels = new Map<string, string>();
    const handoverTitles = new Map<string, string>();
    const documentTitles = new Map<string, string>();
    const reportTitles = new Map<string, string>();
    const canRetryBySourceKey = new Map<string, boolean>();
    const readableHandoverIds = new Set<string>();

    // 1. Load Project Tasks (best-effort lookup map for priority/key/status)
    const tasksById = new Map<
      string,
      {
        id: string;
        key: string;
        title: string;
        status: string;
        priority: string | null;
        assigneeId: string | null;
      }
    >();
    if (this.taskWorkspace) {
      try {
        const res = await this.taskWorkspace.listProjectTasks({
          authorizationHeader: headers.authorization,
          cookieHeader: headers.cookie,
          headerOrgId: headers.organizationId,
          projectId: context.projectId,
          query: { limit: 100 },
        });
        for (const task of parseTaskListBody(res.body)) {
          tasksById.set(task.id, task);
          taskLabels.set(
            task.id,
            `${task.key}${task.title ? ` — ${task.title}` : ''}`,
          );
        }
      } catch {
        // Non-fatal: handover snapshots carry task keys/statuses too.
      }
    }

    // 2. Collect Handover family (reusing HandoverWorkflowService readiness & preflight!)
    const handovers: CollectedHandoverSnapshot[] = [];
    if (!this.handoverWorkflow) {
      sourceAvailability.HANDOVER = 'UNAVAILABLE';
    } else {
      try {
        const handoverHeaders = toHandoverHeaders(headers);
        let targetHandoverIds: string[] = [];
        if (scopedHandoverId) {
          targetHandoverIds = [scopedHandoverId];
        } else {
          const listRes = await this.handoverWorkflow.listHandovers(
            context.projectId,
            { limit: 50, status: 'OPEN' },
            handoverHeaders,
          );
          for (const summary of listRes.body.data) {
            const hId = summary.id.toLowerCase();
            readableHandoverIds.add(hId);
            handoverTitles.set(hId, summary.title);
            if (summary.status === 'OPEN') {
              targetHandoverIds.push(hId);
            }
          }
        }

        const viewer: HandoverSourceViewer = {
          organizationId: context.organizationId,
          projectId: context.projectId,
          userId: context.principal.userId,
          isProjectMember: true,
          isProjectLeader: context.principal.isLeader,
        };

        for (const hId of targetHandoverIds) {
          let detail: HandoverDetailDto;
          try {
            const detailRes = await this.handoverWorkflow.getHandover(
              context.projectId,
              hId,
              handoverHeaders,
            );
            detail = detailRes.body;
            readableHandoverIds.add(hId);
            handoverTitles.set(hId, detail.handover.title);
          } catch (err: unknown) {
            const status = (
              err as { getStatus?: () => number } | null
            )?.getStatus?.();
            if (status === 404 || status === 403) {
              continue;
            }
            throw err;
          }

          if (detail.handover.status !== 'OPEN') {
            continue;
          }

          const selectedTasks: CollectedHandoverTaskFact[] = [];
          const seenTaskIds = new Set<string>();
          const blockers: CollectedHandoverBlockerFact[] = [];
          const items: CollectedHandoverItemFact[] = [];
          const pinnedSources: CollectedHandoverSourceFact[] = [];

          // 2a. Post-acceptance workspace (authoritative readiness blockers + task note counts)
          if (detail.postAcceptanceWorkspace) {
            for (const code of detail.postAcceptanceWorkspace.blockers) {
              blockers.push({ code, source: 'COMPLETION_READINESS' });
            }
            for (const t of detail.postAcceptanceWorkspace.taskItems) {
              const tId = t.taskId.toLowerCase();
              seenTaskIds.add(tId);
              const known = tasksById.get(tId);
              if (!taskLabels.has(tId)) {
                taskLabels.set(
                  tId,
                  `${t.key}${t.title ? ` — ${t.title}` : ''}`,
                );
              }
              selectedTasks.push({
                taskId: tId,
                key: t.key,
                status: t.liveStatus ?? known?.status ?? 'IN_PROGRESS',
                priority: known?.priority ?? null,
                confirmedNoteCount: t.noteCount,
                assigneeId: known?.assigneeId ?? null,
              });
            }
          }

          // 2b. Participant view tasks (for departing A / successor B or pre-publish)
          if (detail.participantView) {
            for (const t of detail.participantView.tasks) {
              const tId = t.id.toLowerCase();
              if (seenTaskIds.has(tId)) continue;
              seenTaskIds.add(tId);
              const known = tasksById.get(tId);
              if (!taskLabels.has(tId)) {
                taskLabels.set(
                  tId,
                  `${t.key}${t.title ? ` — ${t.title}` : ''}`,
                );
              }
              selectedTasks.push({
                taskId: tId,
                key: t.key,
                status: t.status,
                priority: t.priority ?? known?.priority ?? null,
                confirmedNoteCount:
                  typeof t.noteCount === 'number'
                    ? t.noteCount
                    : t.hasNote
                      ? 1
                      : 0,
                assigneeId: known?.assigneeId ?? null,
              });
            }
          }

          // 2c. Preflight for OPEN handovers when Leader (captures pre-publish missing notes & hard blockers!)
          if (
            context.principal.isLeader &&
            (!detail.publishedRevision || selectedTasks.length === 0)
          ) {
            try {
              const preflightRes =
                await this.handoverWorkflow.preflightAutoBundle(
                  context.projectId,
                  hId,
                  {},
                  handoverHeaders,
                );
              const pf = preflightRes.body;
              for (const hb of pf.hardBlockers) {
                blockers.push({
                  code: hb.code,
                  source: 'PREFLIGHT_HARD_BLOCKER',
                  taskId: hb.taskId ?? null,
                  sourceKind: hb.sourceKind ?? null,
                  sourceId: hb.sourceId ?? null,
                });
              }
              for (const missingTask of pf.missingNoteTasks) {
                const tId = missingTask.taskId.toLowerCase();
                if (seenTaskIds.has(tId)) continue;
                seenTaskIds.add(tId);
                if (!taskLabels.has(tId)) {
                  taskLabels.set(
                    tId,
                    `${missingTask.key}${missingTask.title ? ` — ${missingTask.title}` : ''}`,
                  );
                }
                selectedTasks.push({
                  taskId: tId,
                  key: missingTask.key,
                  status: missingTask.status,
                  priority:
                    missingTask.priority ??
                    (missingTask.isCriticalOrHigh ? 'HIGH' : 'MEDIUM'),
                  confirmedNoteCount: 0,
                  assigneeId: tasksById.get(tId)?.assigneeId ?? null,
                });
              }
            } catch {
              // Non-fatal: handover may be closed or actor not permitted for preflight.
            }
          }

          // Backfill confirmedNoteCount from Capture if needed
          if (this.captureSources && selectedTasks.length > 0) {
            try {
              const noteCounts =
                await this.captureSources.countConfirmedNotesByTaskIds(
                  context.organizationId,
                  context.projectId,
                  selectedTasks.map((t) => t.taskId),
                );
              for (let i = 0; i < selectedTasks.length; i += 1) {
                const existingTask = selectedTasks[i];
                const liveCount = noteCounts.get(existingTask.taskId);
                if (typeof liveCount === 'number') {
                  selectedTasks[i] = {
                    ...existingTask,
                    confirmedNoteCount: liveCount,
                  };
                }
              }
            } catch {
              // Keep note counts from Handover detail if Capture note count fails.
            }
          }

          // 2d. Published revision items + live source version/revocation check
          const rawItemSourceRefs: Array<{
            kind: 'PROJECT_DOCUMENT' | 'WORK_REPORT' | 'TASK_NOTE';
            id: string;
            version: number;
          }> = [];
          if (detail.publishedRevision) {
            for (const item of detail.publishedRevision.items) {
              if (item.access !== 'AVAILABLE') continue;
              for (const s of item.sources) {
                if (s.kind === 'KNOWLEDGE_OBJECT') continue;
                const verNum = parseSourceVersionNumber(s.version);
                if (verNum !== null) {
                  rawItemSourceRefs.push({
                    kind: s.kind,
                    id: s.id.toLowerCase(),
                    version: verNum,
                  });
                }
              }
            }
          }

          const liveEvaluatedByKey = new Map<
            string,
            {
              eligible: boolean;
              readable: boolean;
              isCurrent: boolean;
              currentVersion: number | null;
              isRevoked: boolean;
            }
          >();
          if (this.captureSources && rawItemSourceRefs.length > 0) {
            try {
              const evaluatedList =
                await this.captureSources.evaluateSourcesBatch(
                  viewer,
                  rawItemSourceRefs,
                );
              for (const ev of evaluatedList) {
                const k = `${ev.kind}:${ev.id.toLowerCase()}:${ev.version}`;
                liveEvaluatedByKey.set(k, {
                  eligible: ev.eligible,
                  readable: ev.readable,
                  isCurrent: ev.isCurrent,
                  currentVersion: ev.currentVersion,
                  isRevoked: Boolean(
                    ev.isRevoked ||
                    ev.knowledgeIndexState === 'REVOKED' ||
                    ev.knowledgeAvailability?.indexState === 'REVOKED',
                  ),
                });
              }
            } catch {
              // Fall back to projected source metadata when batch lookup fails.
            }
          }

          if (detail.publishedRevision) {
            for (const item of detail.publishedRevision.items) {
              if (item.access !== 'AVAILABLE') continue;
              const itemSources: CollectedHandoverSourceFact[] =
                item.sources.map((src) => {
                  const base = normalizeSourceRefToFact(src, item.isRequired);
                  const live = liveEvaluatedByKey.get(
                    `${src.kind}:${src.id.toLowerCase()}:${base.pinnedVersion}`,
                  );
                  if (live) {
                    return {
                      ...base,
                      eligible: live.eligible,
                      readable: live.readable,
                      isCurrent: live.isCurrent,
                      currentVersion:
                        live.currentVersion ?? base.currentVersion,
                      isRevoked: live.isRevoked,
                    };
                  }
                  return {
                    ...base,
                    isCurrent:
                      item.sourceState === 'CHANGED' ? false : base.isCurrent,
                  };
                });

              items.push({
                itemId: item.itemId.toLowerCase(),
                isRequired: item.isRequired,
                evidenceRequired: item.evidenceRequired,
                contentReview: item.contentReview,
                acknowledgement: item.acknowledgement,
                evidenceReview: item.evidenceReview,
                sourceState: item.sourceState,
                sources: itemSources,
              });
            }
          }

          if (detail.participantView?.sources) {
            for (const src of detail.participantView.sources) {
              const base = normalizeSourceRefToFact(src, true);
              pinnedSources.push({
                ...base,
                isCurrent:
                  src.isCurrent !== undefined ? src.isCurrent : base.isCurrent,
              });
            }
          }

          // 2e. Handover follow-ups (GAP-09)
          const followUps: CollectedHandoverFollowUpFact[] = [];
          try {
            const fuRes = await this.handoverWorkflow.listHandoverFollowUps(
              context.projectId,
              hId,
              { limit: 100 },
              handoverHeaders,
            );
            for (const fu of fuRes.body.data) {
              followUps.push({
                id: fu.id.toLowerCase(),
                handoverId: hId,
                revisionId: fu.revisionId.toLowerCase(),
                itemId: fu.itemId.toLowerCase(),
                ownerUserId: fu.ownerUserId,
                dueAt: fu.dueAt,
                status: fu.status,
                isRequired: true,
              });
            }
          } catch {
            // Non-fatal: follow-up list may be unavailable for some callers.
          }

          handovers.push({
            handoverId: hId,
            status: detail.handover.status,
            departingUserId: detail.handover.departingUserId,
            successorUserId: detail.handover.successorUserId,
            assignedLeaderId: detail.handover.assignedLeaderId,
            publishedRevisionId: detail.handover.publishedRevisionId,
            publishedRevisionNumber: detail.publishedRevision?.number ?? null,
            canComplete: detail.canComplete,
            selectedTasks,
            items,
            pinnedSources,
            followUps,
            blockers,
          });
        }
      } catch {
        sourceAvailability.HANDOVER = 'UNAVAILABLE';
      }
    }

    // 3. Collect Capture Sources (Documents, Work Reports, Pending Task Notes — Wave 2 Knowledge Availability)
    const captureSources: CollectedCaptureDocumentFact[] = [];
    const pendingTaskNotes: CollectedPendingTaskNoteFact[] = [];
    if (!this.workNotes) {
      sourceAvailability.CAPTURE = 'UNAVAILABLE';
    } else if (!scopedHandoverId) {
      try {
        const captureHeaders = toCaptureHeaders(headers);
        const [
          docsPage,
          memberReportsPage,
          leaderReportsPage,
          pendingNotesPage,
        ] = await Promise.all([
          this.workNotes.listDocuments(
            captureHeaders,
            context.projectId,
            1,
            100,
          ),
          this.workNotes.listWorkReports(
            captureHeaders,
            context.projectId,
            1,
            100,
            undefined,
            'MEMBER',
          ),
          this.workNotes
            .listWorkReports(
              captureHeaders,
              context.projectId,
              1,
              100,
              undefined,
              'LEADER',
            )
            .catch(() => ({ data: [] as WorkReportRecord[] })),
          this.workNotes
            .listProjectTaskNotes(captureHeaders, context.projectId, 1, 100, {
              reviewStatus: 'PENDING_REVIEW',
            })
            .catch(() => ({ data: [] })),
        ]);

        for (const doc of docsPage.data) {
          const dId = doc.id.toLowerCase();
          documentTitles.set(dId, doc.title);
          if (doc.knowledgeAvailability) {
            canRetryBySourceKey.set(
              `PROJECT_DOCUMENT:${dId}`,
              doc.knowledgeAvailability.canRetry,
            );
          }
          captureSources.push({
            kind: 'PROJECT_DOCUMENT',
            id: dId,
            status: doc.status,
            currentVersion: doc.version,
            approvedVersion: doc.approvedVersion ?? null,
            knowledgeAvailability: doc.knowledgeAvailability ?? null,
            createdAt: doc.createdAt,
            updatedAt: doc.updatedAt,
          });
        }

        const seenReports = new Set<string>();
        for (const rep of [
          ...(memberReportsPage.data ?? []),
          ...(leaderReportsPage.data ?? []),
        ] as WorkReportRecord[]) {
          const rId = rep.id.toLowerCase();
          if (seenReports.has(rId)) continue;
          seenReports.add(rId);
          reportTitles.set(
            rId,
            rep.title || `Work Report (${rep.periodStart.slice(0, 10)})`,
          );
          if (rep.knowledgeAvailability) {
            canRetryBySourceKey.set(
              `WORK_REPORT:${rId}`,
              rep.knowledgeAvailability.canRetry,
            );
          }
          captureSources.push({
            kind: 'WORK_REPORT',
            id: rId,
            status: rep.status,
            currentVersion: rep.currentVersionNumber ?? 1,
            approvedVersion:
              rep.status === 'APPROVED'
                ? (rep.currentVersionNumber ?? 1)
                : null,
            knowledgeAvailability: rep.knowledgeAvailability ?? null,
            createdAt: rep.createdAt,
            updatedAt: rep.updatedAt,
          });
        }

        for (const note of pendingNotesPage.data ?? []) {
          if (note.reviewStatus === 'PENDING_REVIEW') {
            pendingTaskNotes.push({
              id: note.id.toLowerCase(),
              taskId: note.taskId.toLowerCase(),
              reviewStatus: note.reviewStatus,
              updatedAt: note.updatedAt,
            });
          }
        }
      } catch {
        sourceAvailability.CAPTURE = 'UNAVAILABLE';
      }
    }

    // 4. Collect Unresolved SAG Conflicts (GAP-07) using exact AiConflictsController BFF scope headers (#171)
    const conflicts: CollectedConflictFact[] = [];
    if (!this.aiEngine) {
      sourceAvailability.CONFLICTS = 'UNAVAILABLE';
    } else if (!scopedHandoverId) {
      try {
        const res = await this.aiEngine.request({
          path: `/api/v1/projects/${encodeURIComponent(context.projectId)}/conflicts?${UNRESOLVED_CONFLICT_QUERY}`,
          method: 'GET',
          headers: {
            'X-Continuum-User-Id': context.principal.userId,
            'X-Continuum-Organization-Id': context.organizationId,
            'X-Continuum-Tenant-Id': context.organizationId,
            'X-Continuum-Project-Id': context.projectId,
            'X-Continuum-Security-Partition': context.projectId,
          },
        });
        if (res.status < 200 || res.status >= 300) {
          sourceAvailability.CONFLICTS = 'UNAVAILABLE';
        } else {
          const items = (res.body as { items?: unknown } | null)?.items;
          if (Array.isArray(items)) {
            for (const raw of items) {
              if (!raw || typeof raw !== 'object') continue;
              const rec = raw as Record<string, unknown>;
              const id = typeof rec.id === 'string' ? rec.id : '';
              if (!id) continue;
              const sideA = (rec.side_a ?? null) as Record<
                string,
                unknown
              > | null;
              const sideB = (rec.side_b ?? null) as Record<
                string,
                unknown
              > | null;
              conflicts.push({
                id,
                status:
                  typeof rec.status === 'string'
                    ? rec.status
                    : 'PENDING_REVIEW',
                conflictSubtype:
                  typeof rec.conflict_subtype === 'string'
                    ? rec.conflict_subtype
                    : 'DIRECT_CONTRADICTION',
                sideADocumentId:
                  typeof sideA?.document_id === 'string'
                    ? sideA.document_id
                    : null,
                sideAVersionNo:
                  typeof sideA?.version_no === 'number'
                    ? sideA.version_no
                    : null,
                sideBDocumentId:
                  typeof sideB?.document_id === 'string'
                    ? sideB.document_id
                    : null,
                sideBVersionNo:
                  typeof sideB?.version_no === 'number'
                    ? sideB.version_no
                    : null,
                updatedAt:
                  typeof rec.updated_at === 'string'
                    ? rec.updated_at
                    : evaluatedAt,
              });
            }
          }
        }
      } catch {
        sourceAvailability.CONFLICTS = 'UNAVAILABLE';
      }
    }

    return {
      input: {
        organizationId: context.organizationId,
        projectId: context.projectId,
        scopedHandoverId,
        evaluatedAt,
        sourceAvailability,
        handovers,
        captureSources,
        pendingTaskNotes,
        conflicts,
      },
      metadata: {
        taskLabels,
        handoverTitles,
        documentTitles,
        reportTitles,
        canRetryBySourceKey,
        readableHandoverIds,
      },
    };
  }
}
