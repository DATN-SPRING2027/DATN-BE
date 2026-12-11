import { NotFoundException } from '@nestjs/common';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types, type Connection } from 'mongoose';
import type { WorkNotesAuthorizationService } from './work-notes-authorization.service';
import type { WorkNotesActor } from './work-notes.types';
import { WorkNotesService } from './work-notes.service';
import type { AuditService } from '../infrastructure/audit/audit.service';
import type { OutboxService } from '../infrastructure/outbox/outbox.service';
import type { ProjectDocumentStorage } from '../infrastructure/storage/project-document.storage';
import type { SagKnowledgeSyncTransport } from '../infrastructure/outbox/knowledge-outbox.consumer';

describe('Capture Work Notes Mongo workflows', () => {
  jest.setTimeout(120_000);

  let replicaSet: MongoMemoryReplSet;
  let connection: Connection;
  let service: WorkNotesService;
  let currentActor: WorkNotesActor;
  let authorization: Pick<
    WorkNotesAuthorizationService,
    'resolveProject' | 'resolveTask' | 'listActiveMembers'
  > &
    Partial<Pick<WorkNotesAuthorizationService, 'listActiveLeaders'>>;
  const organizationId = new Types.ObjectId().toHexString();
  const projectId = new Types.ObjectId().toHexString();
  const taskId = new Types.ObjectId().toHexString();
  const memberId = new Types.ObjectId().toHexString();
  const leaderId = new Types.ObjectId().toHexString();

  beforeAll(async () => {
    replicaSet = await MongoMemoryReplSet.create({
      binary: { version: '7.0.24' },
      replSet: {
        count: 1,
        name: 'test-rs-capture-work-notes',
        storageEngine: 'wiredTiger',
      },
    });
    connection = mongoose.createConnection(replicaSet.getUri(), {
      dbName: `capture_work_notes_${new Types.ObjectId().toHexString()}`,
      autoIndex: false,
      serverSelectionTimeoutMS: 10_000,
    });
    await connection.asPromise();
    for (const collection of [
      'work_notes',
      'project_documents',
      'project_document_versions',
      'work_reports',
      'work_report_settings',
      'outbox_events',
    ]) {
      await connection.createCollection(collection);
    }
    await connection
      .collection('project_document_versions')
      .createIndex({ documentId: 1, versionNumber: 1 }, { unique: true });
    await connection
      .collection('work_reports')
      .createIndex(
        { projectId: 1, memberUserId: 1, reportScope: 1, periodStart: 1 },
        { unique: true },
      );
    await connection
      .collection('work_report_settings')
      .createIndex(
        { projectId: 1, reportScope: 1, effectiveAt: 1 },
        { unique: true },
      );
  });

  beforeEach(async () => {
    await connection.dropDatabase();
    for (const collection of [
      'work_notes',
      'project_documents',
      'project_document_versions',
      'work_reports',
      'work_report_settings',
      'outbox_events',
    ]) {
      await connection.createCollection(collection);
    }
    await connection
      .collection('project_document_versions')
      .createIndex({ documentId: 1, versionNumber: 1 }, { unique: true });
    await connection
      .collection('work_reports')
      .createIndex(
        { projectId: 1, memberUserId: 1, reportScope: 1, periodStart: 1 },
        { unique: true },
      );
    await connection
      .collection('work_report_settings')
      .createIndex(
        { projectId: 1, reportScope: 1, effectiveAt: 1 },
        { unique: true },
      );
    currentActor = {
      userId: memberId,
      userName: 'Mina Member',
      organizationId,
      projectId,
      canReview: false,
      canConfigure: false,
      joinedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    };
    authorization = {
      resolveProject: jest.fn(() => Promise.resolve(currentActor)),
      resolveTask: jest.fn(() => Promise.resolve(currentActor)),
      listActiveMembers: jest.fn(() =>
        Promise.resolve([
          {
            userId: memberId,
            fullName: 'Mina Member',
            joinedAt: new Date().toISOString(),
          },
        ]),
      ),
    };
    const outbox = {
      append: async (
        event: {
          eventName: string;
          aggregateType: string;
          aggregateId: string;
          payload: Record<string, unknown>;
        },
        session?: mongoose.ClientSession,
      ) => {
        await connection
          .collection('outbox_events')
          .insertOne(
            { ...event, status: 'PENDING', occurredAt: new Date() },
            session ? { session } : undefined,
          );
      },
    };
    const objects = new Map<string, Buffer>();
    service = new WorkNotesService(
      authorization as WorkNotesAuthorizationService,
      connection,
      outbox as OutboxService,
      {
        append: jest.fn().mockResolvedValue(undefined),
      } as unknown as AuditService,
      {
        put: jest.fn((key: string, bytes: Buffer) => {
          objects.set(key, bytes);
          return Promise.resolve();
        }),
        get: jest.fn((key: string) =>
          Promise.resolve(objects.get(key) ?? Buffer.alloc(0)),
        ),
        delete: jest.fn((key: string) => {
          objects.delete(key);
          return Promise.resolve();
        }),
      } as unknown as ProjectDocumentStorage,
    );
  });

  afterAll(async () => {
    await connection?.close();
    await replicaSet?.stop();
  });

  it('persists and isolates structured Task Notes', async () => {
    const created = await service.createTaskNote({}, projectId, taskId, {
      title: 'Invitation endpoint',
      accomplishments: 'Added the invitation endpoint.',
      approach: 'Used a transaction and an outbox.',
      reason: 'Prevent duplicate invitations.',
    });

    expect(created.status).toBe('CONFIRMED');
    expect(created.permissions.canReview).toBe(false);
    expect(await connection.collection('work_notes').countDocuments()).toBe(1);
    expect(
      await service.getTaskNote({}, projectId, taskId, created.id),
    ).toMatchObject({
      id: created.id,
      taskId,
      accomplishments: 'Added the invitation endpoint.',
    });
    await expect(
      service.getTaskNote(
        {},
        new Types.ObjectId().toHexString(),
        taskId,
        created.id,
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(
      await service.getProjectTaskNote({}, projectId, created.id),
    ).toMatchObject({
      id: created.id,
      taskId,
      type: 'TASK_NOTE',
    });
    await expect(
      service.getProjectTaskNote(
        {},
        new Types.ObjectId().toHexString(),
        created.id,
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('returns only bounded AI Chat source references with a Task Note', async () => {
    const created = await service.createTaskNote({}, projectId, taskId, {
      title: 'AI summary',
      accomplishments: 'Reviewed the deployment plan.',
      approach: 'Compared the cited notes.',
      reason: 'Prepare a release decision.',
    });
    const source = {
      threadId: 'thread-1',
      messageId: 'message-1',
      citations: [
        {
          number: 1,
          sourceLabel: 'Release plan',
          documentId: new Types.ObjectId().toHexString(),
          documentName: 'Release Plan',
          snippet: 'must not be exposed',
          url: 'https://untrusted.example',
        },
      ],
      sessionCitations: [
        {
          ref: 'S1',
          groupId: 'group-1',
          turnIds: ['turn-1'],
          summaryExcerpt: 'private',
        },
      ],
    };
    await connection
      .collection('work_notes')
      .updateOne(
        { _id: new Types.ObjectId(created.id) },
        { $set: { provenance: { aiChatSource: source } } },
      );

    const note = await service.getTaskNote({}, projectId, taskId, created.id);
    expect(note.aiChatSource).toEqual({
      threadId: 'thread-1',
      messageId: 'message-1',
      citations: [
        {
          number: 1,
          sourceLabel: 'Release plan',
          documentId: source.citations[0].documentId,
          documentName: 'Release Plan',
        },
      ],
      sessionCitations: [
        { ref: 'S1', groupId: 'group-1', turnIds: ['turn-1'] },
      ],
    });
  });

  it('returns the whole-Project source summary while batching live SAG checks for approved versions', async () => {
    const readyDocumentId = new Types.ObjectId();
    const draftDocumentId = new Types.ObjectId();
    const archivedDocumentId = new Types.ObjectId();
    const verifiedAt = '2026-11-04T00:00:00.000Z';
    await connection.collection('project_documents').insertMany([
      {
        _id: readyDocumentId,
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        title: 'Architecture specification',
        documentType: 'ARCHITECTURE',
        currentVersionNumber: 1,
        latestApprovedVersionNumber: 1,
        status: 'APPROVED',
        updatedAt: new Date(verifiedAt),
      },
      {
        _id: draftDocumentId,
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        title: 'Draft note',
        documentType: 'OTHER',
        currentVersionNumber: 1,
        status: 'DRAFT',
        updatedAt: new Date(verifiedAt),
      },
      {
        _id: archivedDocumentId,
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        title: 'Archived guide',
        documentType: 'RESEARCH',
        currentVersionNumber: 2,
        latestApprovedVersionNumber: 1,
        status: 'ARCHIVED',
        updatedAt: new Date(verifiedAt),
      },
    ]);
    await connection.collection('project_document_versions').insertMany([
      {
        _id: new Types.ObjectId(),
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        documentId: readyDocumentId,
        versionNumber: 1,
        title: 'Architecture specification',
        documentType: 'ARCHITECTURE',
        content: 'Private source text',
        file: { name: 'architecture.pdf' },
        status: 'APPROVED',
        knowledgeSync: {
          version: 1,
          sagDocumentId: 'sag-doc-ready',
          sagVersionNo: 1,
        },
      },
      {
        _id: new Types.ObjectId(),
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        documentId: archivedDocumentId,
        versionNumber: 1,
        title: 'Archived guide',
        documentType: 'RESEARCH',
        file: { name: 'archived.pdf' },
        status: 'APPROVED',
        knowledgeSync: {
          version: 1,
          sagDocumentId: 'sag-doc-archived',
          sagVersionNo: 1,
        },
      },
    ]);
    const getProjectDocumentReadinessBatch = jest.fn().mockResolvedValue({
      items: [
        {
          documentId: 'sag-doc-ready',
          versionNo: 1,
          found: true,
          status: 'READY',
          searchStatus: 'SEARCH_READY',
          searchReady: true,
          documentStatus: 'READY',
          chunkCount: 8,
        },
      ],
      verifiedAt,
    });
    const sourceService = new WorkNotesService(
      authorization as WorkNotesAuthorizationService,
      connection,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        getProjectDocumentReadinessBatch,
      } as unknown as SagKnowledgeSyncTransport,
    );

    const result = await sourceService.listAiChatProjectSources(
      {},
      projectId,
      1,
      25,
    );

    expect(result.summary).toEqual({
      totalCount: 3,
      readyCount: 1,
      verificationStatus: 'VERIFIED',
      verifiedAt,
    });
    expect(result.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          documentId: readyDocumentId.toHexString(),
          readinessStatus: 'READY',
          fileName: 'architecture.pdf',
          approvedVersion: 1,
        }),
        expect.objectContaining({
          documentId: draftDocumentId.toHexString(),
          readinessStatus: 'NOT_APPROVED',
          approvedVersion: null,
        }),
        expect.objectContaining({
          documentId: archivedDocumentId.toHexString(),
          readinessStatus: 'ARCHIVED',
          approvedVersion: null,
        }),
      ]),
    );
    expect(result.data[0]).not.toHaveProperty('content');
    expect(result.data[0]).not.toHaveProperty('storageReference');
    expect(getProjectDocumentReadinessBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId,
        projectId,
        documents: [{ documentId: 'sag-doc-ready', versionNo: 1 }],
      }),
    );
  });

  it('reports live verification as unavailable instead of trusting stale ready metadata', async () => {
    const documentId = new Types.ObjectId();
    await connection.collection('project_documents').insertOne({
      _id: documentId,
      organizationId: new Types.ObjectId(organizationId),
      projectId: new Types.ObjectId(projectId),
      title: 'Ready only in stale metadata',
      documentType: 'ARCHITECTURE',
      currentVersionNumber: 1,
      latestApprovedVersionNumber: 1,
      status: 'APPROVED',
      knowledgeSync: {
        version: 1,
        sagDocumentId: 'sag-doc-offline',
        sagVersionNo: 1,
        status: 'READY',
        searchReady: true,
      },
      updatedAt: new Date(),
    });
    await connection.collection('project_document_versions').insertOne({
      _id: new Types.ObjectId(),
      organizationId: new Types.ObjectId(organizationId),
      projectId: new Types.ObjectId(projectId),
      documentId,
      versionNumber: 1,
      title: 'Ready only in stale metadata',
      documentType: 'ARCHITECTURE',
      status: 'APPROVED',
      knowledgeSync: {
        version: 1,
        sagDocumentId: 'sag-doc-offline',
        sagVersionNo: 1,
      },
    });
    const sourceService = new WorkNotesService(
      authorization as WorkNotesAuthorizationService,
      connection,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        getProjectDocumentReadinessBatch: jest
          .fn()
          .mockRejectedValue(new Error('SAG unavailable')),
      } as unknown as SagKnowledgeSyncTransport,
    );

    const result = await sourceService.listAiChatProjectSources(
      {},
      projectId,
      1,
      25,
    );

    expect(result.summary).toMatchObject({
      totalCount: 1,
      readyCount: null,
      verificationStatus: 'UNAVAILABLE',
      verifiedAt: null,
    });
    expect(result.data[0]?.readinessStatus).toBe('UNVERIFIED');

    const incompleteService = new WorkNotesService(
      authorization as WorkNotesAuthorizationService,
      connection,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        getProjectDocumentReadinessBatch: jest.fn().mockResolvedValue({
          items: [],
          verifiedAt: new Date().toISOString(),
        }),
      } as unknown as SagKnowledgeSyncTransport,
    );
    const incompleteResult = await incompleteService.listAiChatProjectSources(
      {},
      projectId,
      1,
      25,
    );

    expect(incompleteResult.summary).toMatchObject({
      readyCount: null,
      verificationStatus: 'UNAVAILABLE',
      verifiedAt: null,
    });
    expect(incompleteResult.data[0]?.readinessStatus).toBe('UNVERIFIED');
  });

  it('blocks lossy legacy writes to upgraded freeform notes', async () => {
    const input = {
      title: 'Canonical',
      accomplishments: 'Legacy',
      approach: 'Legacy',
      reason: 'Legacy',
    };
    const created = await service.createTaskNote({}, projectId, taskId, input);
    await connection.collection('work_notes').updateOne(
      { _id: new Types.ObjectId(created.id) },
      {
        $set: {
          contentSchemaVersion: 2,
          contentMarkdown: 'Freeform canonical',
          currentVersionNumber: 1,
        },
      },
    );
    await expect(
      service.updateTaskNote({}, projectId, taskId, created.id, input),
    ).rejects.toMatchObject({
      response: { code: 'NOTE_EDITOR_UPGRADE_REQUIRED' },
    });
    expect(
      (
        await service.listProjectTaskNotes({}, projectId, 1, 20, {
          search: 'Freeform canonical',
        })
      ).data,
    ).toHaveLength(1);
  });

  it('excludes legacy unlinked records from the Task Note taxonomy', async () => {
    await connection.collection('work_notes').insertOne({
      _id: new Types.ObjectId(),
      organizationId: new Types.ObjectId(organizationId),
      projectId: new Types.ObjectId(projectId),
      authorUserId: new Types.ObjectId(memberId),
      type: 'TASK_NOTE',
      title: 'Unlinked legacy note',
      whatDone: 'Old generic content',
      howSolved: 'Old generic content',
      whyThisWay: 'Old generic content',
      status: 'CONFIRMED',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await service.createTaskNote({}, projectId, taskId, {
      title: 'Linked note',
      accomplishments: 'Done',
      approach: 'Approach',
      reason: 'Reason',
    });

    const page = await service.listProjectTaskNotes({}, projectId, 1, 50);

    expect(page.data).toHaveLength(1);
    expect(page.data[0].taskId).toBe(taskId);
  });

  it('enforces per-task authorization, enriches task context, and filters/sorts project task notes', async () => {
    const secondTaskId = new Types.ObjectId().toHexString();
    const restrictedTaskId = new Types.ObjectId().toHexString();
    const otherAuthorId = new Types.ObjectId().toHexString();

    await service.createTaskNote({}, projectId, taskId, {
      title: 'Improved token validation',
      accomplishments: 'Added checks for expired access tokens.',
      approach: 'Reused authentication middleware.',
      reason: 'Prevent inconsistent session behavior.',
    });

    currentActor = {
      ...currentActor,
      userId: otherAuthorId,
      userName: 'Developer B',
    };
    await service.createTaskNote({}, projectId, secondTaskId, {
      title: 'Refactored sidebar navigation',
      accomplishments: 'Simplified navigation state.',
      approach: 'Consolidated route matchers.',
      reason: 'Fix active menu highlighting.',
    });
    await service.createTaskNote({}, projectId, restrictedTaskId, {
      title: 'Restricted task note',
      accomplishments: 'Should be hidden when task access is denied.',
      approach: 'Server-side task check.',
      reason: 'Zero privilege escalation.',
    });

    (authorization.resolveTask as jest.Mock).mockImplementation(
      (_headers: unknown, _projectId: string, candidateTaskId: string) => {
        if (candidateTaskId === restrictedTaskId) {
          return Promise.reject(new NotFoundException('Task not found'));
        }
        if (candidateTaskId === taskId) {
          return Promise.resolve({
            ...currentActor,
            taskKey: 'FE-12',
            taskTitle: 'Authentication & session handling',
          });
        }
        return Promise.resolve({
          ...currentActor,
          taskKey: 'FE-08',
          taskTitle: 'Dashboard navigation',
        });
      },
    );

    const allAccessible = await service.listProjectTaskNotes(
      {},
      projectId,
      1,
      50,
    );
    expect(allAccessible.data).toHaveLength(2);
    expect(allAccessible.pagination.totalItems).toBe(2);
    expect(
      allAccessible.data.map((item) => ({
        taskId: item.taskId,
        taskKey: item.taskKey,
        taskTitle: item.taskTitle,
      })),
    ).toEqual([
      {
        taskId: secondTaskId,
        taskKey: 'FE-08',
        taskTitle: 'Dashboard navigation',
      },
      {
        taskId,
        taskKey: 'FE-12',
        taskTitle: 'Authentication & session handling',
      },
    ]);

    const oldestFirst = await service.listProjectTaskNotes(
      {},
      projectId,
      1,
      50,
      { sort: 'oldest' },
    );
    expect(oldestFirst.data.map((item) => item.taskKey)).toEqual([
      'FE-12',
      'FE-08',
    ]);

    const byAuthor = await service.listProjectTaskNotes({}, projectId, 1, 50, {
      authorId: memberId,
    });
    expect(byAuthor.data).toHaveLength(1);
    expect(byAuthor.data[0].title).toBe('Improved token validation');

    const bySearch = await service.listProjectTaskNotes({}, projectId, 1, 50, {
      search: 'sidebar',
    });
    expect(bySearch.data).toHaveLength(1);
    expect(bySearch.data[0].title).toBe('Refactored sidebar navigation');
  });

  it('allows the author or reviewer to edit and archive a Task Note', async () => {
    const input = {
      title: 'Original',
      accomplishments: 'Done',
      approach: 'Method',
      reason: 'Reason',
    };
    const note = await service.createTaskNote({}, projectId, taskId, input);
    const ownerEdit = await service.updateTaskNote(
      {},
      projectId,
      taskId,
      note.id,
      { ...input, title: 'Owner edit' },
    );
    expect(ownerEdit.title).toBe('Owner edit');
    currentActor = {
      ...currentActor,
      userId: new Types.ObjectId().toHexString(),
    };
    await expect(
      service.updateTaskNote({}, projectId, taskId, note.id, input),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      service.deleteTaskNote({}, projectId, taskId, note.id),
    ).rejects.toMatchObject({ status: 404 });
    currentActor = { ...currentActor, userId: leaderId, canReview: true };
    const edited = await service.updateTaskNote(
      {},
      projectId,
      taskId,
      note.id,
      { ...input, title: 'Corrected' },
    );
    expect(edited.title).toBe('Corrected');
    await service.deleteTaskNote({}, projectId, taskId, note.id);
    await expect(
      service.getTaskNote({}, projectId, taskId, note.id),
    ).rejects.toMatchObject({ status: 404 });
    expect(
      await connection
        .collection('work_notes')
        .findOne({ _id: new Types.ObjectId(note.id) }),
    ).toMatchObject({ status: 'ARCHIVED' });
  });

  it('does not assign periods ending before a member joined', async () => {
    currentActor = { ...currentActor, canReview: true };
    // Align the join instant with the cadence boundary. Separate clock reads
    // can place the member just before it and legitimately include a fourth period.
    const anchor = Date.now();
    const joinedAt = new Date(anchor - 2 * 86_400_000).toISOString();
    (authorization.listActiveMembers as jest.Mock).mockResolvedValue([
      { userId: memberId, fullName: 'Mina Member', joinedAt },
    ]);
    await connection.collection('work_report_settings').insertOne({
      organizationId: new Types.ObjectId(organizationId),
      projectId: new Types.ObjectId(projectId),
      frequency: 'DAILY',
      effectiveAt: new Date(anchor - 10 * 86_400_000),
      createdByUserId: new Types.ObjectId(leaderId),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // BE-PERF-001: Obligations are provisioned via scheduled sync, never write-on-read GET.
    await service.ensureScheduledReportObligations({
      organizationId,
      projectId,
      projectCreatedBy: leaderId,
      members: [{ userId: memberId, joinedAt }],
      leaders: [],
    });
    await service.listWorkReports({}, projectId, 1, 100);
    const memberPeriods = await connection
      .collection('work_reports')
      .find({
        memberUserId: new Types.ObjectId(memberId),
        reportScope: 'MEMBER',
      })
      .toArray();
    expect(memberPeriods.length).toBeGreaterThan(0);
    expect(memberPeriods.length).toBeLessThanOrEqual(3);
    expect(
      memberPeriods.every(
        (row) =>
          new Date(row.periodEnd as Date).getTime() >= Date.parse(joinedAt),
      ),
    ).toBe(true);
  });

  it('creates overdue obligations and events without a page request', async () => {
    const now = Date.now();
    await connection.collection('work_report_settings').insertOne({
      organizationId: new Types.ObjectId(organizationId),
      projectId: new Types.ObjectId(projectId),
      frequency: 'DAILY',
      effectiveAt: new Date(now - 4 * 86_400_000),
      createdByUserId: new Types.ObjectId(leaderId),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const project = {
      organizationId,
      projectId,
      projectCreatedBy: leaderId,
      members: [
        {
          userId: memberId,
          joinedAt: new Date(now - 2 * 86_400_000).toISOString(),
        },
      ],
    };
    await service.ensureScheduledReportObligations(project);
    expect(await connection.collection('work_reports').countDocuments()).toBe(
      3,
    );
    expect(await service.sweepOverdueReports()).toBe(2);
    await service.ensureScheduledReportObligations(project);
    expect(await service.sweepOverdueReports()).toBe(0);
    expect(
      await connection
        .collection('outbox_events')
        .countDocuments({ eventName: 'WORK_REPORT_DUE' }),
    ).toBe(2);
  });

  it('keeps approved Document versions immutable through review and follow-up edits', async () => {
    const original = {
      title: 'Database design',
      type: 'DATABASE_DESIGN' as const,
      content: '# First version',
    };
    const created = await service.createDocument({}, projectId, original);
    const edited = await service.updateDocumentDraft(
      {},
      projectId,
      created.id,
      {
        ...original,
        content: '# Submitted version',
      },
    );
    await service.submitDocument({}, projectId, created.id);

    currentActor = {
      ...currentActor,
      userId: memberId,
      userName: 'Mina Member',
      canReview: true,
      canConfigure: true,
    };
    await expect(
      service.reviewDocument({}, projectId, created.id, 'APPROVED', {}),
    ).rejects.toMatchObject({ status: 403 });

    currentActor = {
      ...currentActor,
      userId: leaderId,
      userName: 'Lee Leader',
    };
    const changed = await service.reviewDocument(
      {},
      projectId,
      created.id,
      'CHANGES_REQUESTED',
      { comment: 'Add the migration rollback plan.' },
    );
    expect(changed.status).toBe('CHANGES_REQUESTED');

    currentActor = {
      ...currentActor,
      userId: memberId,
      userName: 'Mina Member',
      canReview: false,
      canConfigure: false,
    };
    await service.updateDocumentDraft({}, projectId, created.id, {
      ...original,
      content: '# Corrected version',
    });
    await service.submitDocument({}, projectId, created.id);
    currentActor = { ...currentActor, userId: leaderId, canReview: true };
    const approved = await service.reviewDocument(
      {},
      projectId,
      created.id,
      'APPROVED',
      {},
    );
    expect(approved.status).toBe('APPROVED');
    expect(approved.reviewHistory).toHaveLength(2);

    currentActor = { ...currentActor, userId: memberId, canReview: false };
    const nextVersion = await service.updateDocumentDraft(
      {},
      projectId,
      created.id,
      { ...original, content: '# Version two draft' },
    );
    expect(nextVersion.version).toBe(2);
    expect(nextVersion.status).toBe('DRAFT');
    expect(nextVersion.versions).toEqual([
      expect.objectContaining({ version: 1, status: 'APPROVED' }),
      expect.objectContaining({ version: 2, status: 'DRAFT' }),
    ]);
    expect(
      await connection.collection('project_document_versions').findOne({
        documentId: new Types.ObjectId(created.id),
        versionNumber: 1,
      }),
    ).toMatchObject({ content: '# Corrected version', status: 'APPROVED' });
    expect(
      await connection.collection('outbox_events').countDocuments({
        eventName: 'KNOWLEDGE_SOURCE_APPROVED',
      }),
    ).toBe(1);
    expect(edited.content).toBe('# Submitted version');

    await service.submitDocument({}, projectId, created.id);
    currentActor = { ...currentActor, userId: leaderId, canReview: true };
    const secondApproval = await service.reviewDocument(
      {},
      projectId,
      created.id,
      'APPROVED',
      {},
    );
    expect(secondApproval.version).toBe(2);
    expect(
      await connection
        .collection('outbox_events')
        .countDocuments({ eventName: 'KNOWLEDGE_SOURCE_REPLACED' }),
    ).toBe(1);
    await service.archiveDocument({}, projectId, created.id);
    expect(
      await connection
        .collection('outbox_events')
        .countDocuments({ eventName: 'KNOWLEDGE_SOURCE_REVOKED' }),
    ).toBe(1);
  });

  it('allows a Document owner to clear its optional description', async () => {
    const created = await service.createDocument({}, projectId, {
      title: 'API specification',
      description: 'Initial description',
      type: 'API_SPECIFICATION',
      content: '# Endpoints',
    });

    const updated = await service.updateDocumentDraft(
      {},
      projectId,
      created.id,
      {
        title: 'API specification',
        description: '',
        type: 'API_SPECIFICATION',
        content: '# Endpoints',
      },
    );

    expect(updated.description).toBe('');
    expect(
      await connection.collection('project_document_versions').findOne({
        documentId: new Types.ObjectId(created.id),
        versionNumber: 1,
      }),
    ).toMatchObject({ description: '' });
  });

  it('stores a private PDF reference per Document version and enforces Project scope', async () => {
    const objects = new Map<string, Buffer>();
    const storage = {
      put: jest.fn((key: string, bytes: Buffer) => {
        objects.set(key, bytes);
        return Promise.resolve();
      }),
      get: jest.fn((key: string) =>
        Promise.resolve(objects.get(key) ?? Buffer.alloc(0)),
      ),
      delete: jest.fn((key: string) => {
        objects.delete(key);
        return Promise.resolve();
      }),
    } as unknown as ProjectDocumentStorage;
    service = new WorkNotesService(
      authorization as WorkNotesAuthorizationService,
      connection,
      {
        append: async (
          event: Record<string, unknown>,
          session?: mongoose.ClientSession,
        ) => {
          await connection
            .collection('outbox_events')
            .insertOne(event, session ? { session } : undefined);
        },
      } as unknown as OutboxService,
      {
        append: jest.fn().mockResolvedValue(undefined),
      } as unknown as AuditService,
      storage,
    );
    const document = await service.createDocument({}, projectId, {
      title: 'RSR',
      type: 'RSR',
      content: '',
    });
    await expect(
      service.submitDocument({}, projectId, document.id),
    ).rejects.toMatchObject({ status: 409 });
    const pdf = Buffer.from('%PDF-1.4 test');
    const uploaded = await service.uploadDocumentFile(
      {},
      projectId,
      document.id,
      'rsr.pdf',
      'application/pdf',
      pdf,
    );
    expect(uploaded.file).toEqual({
      name: 'rsr.pdf',
      contentType: 'application/pdf',
      size: pdf.length,
    });
    expect(JSON.stringify(uploaded)).not.toContain('work-notes/');
    expect(
      (await service.downloadDocumentFile({}, projectId, document.id)).bytes,
    ).toEqual(pdf);
    const markdown = Buffer.from(
      '# RSR Specification\n\nDetailed requirements.',
    );
    const uploadedMarkdown = await service.uploadDocumentFile(
      {},
      projectId,
      document.id,
      'rsr-spec.md',
      '',
      markdown,
    );
    expect(uploadedMarkdown.file).toEqual({
      name: 'rsr-spec.md',
      contentType: 'text/markdown',
      size: markdown.length,
    });
    await expect(
      service.uploadDocumentFile(
        {},
        projectId,
        document.id,
        'malicious-binary.md',
        'text/markdown',
        Buffer.from([0x4d, 0x5a, 0x00, 0x90]),
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.downloadDocumentFile(
        {},
        new Types.ObjectId().toHexString(),
        document.id,
      ),
    ).rejects.toMatchObject({ status: 404 });
    await service.submitDocument({}, projectId, document.id);
  });

  it('creates one report per member period, reviews it, and emits overdue events once', async () => {
    const settings = await service.getWorkReportSettings({}, projectId);
    expect(settings.frequency).toBe('WEEKLY');
    currentActor = { ...currentActor, canReview: true, canConfigure: true };
    // BE-PERF-001: Provision scheduled obligations via scheduler entry point (no write-on-read GET).
    await service.ensureScheduledReportObligations({
      organizationId,
      projectId,
      projectCreatedBy: leaderId,
      members: [
        {
          userId: memberId,
          joinedAt: new Date(Date.now() - 86_400_000).toISOString(),
        },
      ],
      leaders: [],
    });
    const first = await service.listWorkReports({}, projectId, 1, 100);
    const second = await service.listWorkReports({}, projectId, 1, 100);
    expect(first.data).toHaveLength(1);
    expect(first.data[0].memberName).toBe('Mina Member');
    expect(Number.isFinite(Date.parse(first.data[0].createdAt))).toBe(true);
    expect(second.data[0].id).toBe(first.data[0].id);
    expect(await connection.collection('work_reports').countDocuments()).toBe(
      1,
    );

    currentActor = {
      ...currentActor,
      userId: memberId,
      canReview: false,
      canConfigure: false,
    };
    const saved = await service.saveCurrentWorkReportDraft({}, projectId, {
      accomplishments: 'Completed the API.',
      approach: 'Added validation and a transaction.',
      reason: 'Protect data integrity.',
      blockers: 'Waiting for review.',
      nextSteps: 'Add the FE integration.',
    });
    const submitted = await service.submitWorkReport({}, projectId, saved.id);
    expect(submitted.status).toBe('PENDING_REVIEW');

    currentActor = {
      ...currentActor,
      userId: leaderId,
      canReview: true,
      canConfigure: true,
    };
    const approved = await service.reviewWorkReport(
      {},
      projectId,
      saved.id,
      'APPROVED',
      {},
    );
    expect(approved.status).toBe('APPROVED');
    expect(
      await connection.collection('outbox_events').countDocuments({
        eventName: 'KNOWLEDGE_SOURCE_APPROVED',
      }),
    ).toBe(1);

    const overdueId = new Types.ObjectId();
    const now = new Date();
    await connection.collection('work_reports').insertOne({
      _id: overdueId,
      organizationId: new Types.ObjectId(organizationId),
      projectId: new Types.ObjectId(projectId),
      memberUserId: new Types.ObjectId(memberId),
      frequency: 'DAILY',
      periodStart: new Date(now.getTime() - 2 * 86_400_000),
      periodEnd: new Date(now.getTime() - 86_400_000),
      dueAt: new Date(now.getTime() - 86_400_000),
      status: 'DRAFT',
      reviewHistory: [],
      createdAt: now,
      updatedAt: now,
    });
    expect(await service.sweepOverdueReports()).toBe(1);
    expect(await service.sweepOverdueReports()).toBe(0);
    expect(
      await connection.collection('work_reports').findOne({ _id: overdueId }),
    ).toMatchObject({ status: 'OVERDUE' });
    expect(
      await connection.collection('outbox_events').countDocuments({
        eventName: 'WORK_REPORT_OVERDUE',
      }),
    ).toBe(1);
  });

  it('uses historical joinedAt for Member listWorkReports and blocks Leader draft creation', async () => {
    const now = Date.now();
    await connection.collection('work_report_settings').insertOne({
      organizationId: new Types.ObjectId(organizationId),
      projectId: new Types.ObjectId(projectId),
      frequency: 'DAILY',
      effectiveAt: new Date(now - 10 * 86_400_000),
      createdByUserId: new Types.ObjectId(leaderId),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const joinedAt = new Date(now - 2 * 86_400_000).toISOString();
    currentActor = {
      ...currentActor,
      userId: memberId,
      canReview: false,
      canConfigure: false,
      joinedAt,
    };

    // BE-PERF-001: Provision scheduled obligations via scheduler entry point (no write-on-read GET).
    await service.ensureScheduledReportObligations({
      organizationId,
      projectId,
      projectCreatedBy: leaderId,
      members: [{ userId: memberId, joinedAt }],
      leaders: [],
    });
    const memberReports = await service.listWorkReports({}, projectId, 1, 100);
    expect(memberReports.data.length).toBeGreaterThanOrEqual(2);
    expect(memberReports.data.length).toBeLessThanOrEqual(3);
    expect(memberReports.data[0].permissions.canCreate).toBe(true);

    currentActor = {
      ...currentActor,
      userId: leaderId,
      canReview: true,
      canConfigure: true,
      joinedAt: undefined,
    };
    const leaderReports = await service.listWorkReports({}, projectId, 1, 100);
    expect(leaderReports.data[0].permissions.canCreate).toBe(false);
    await expect(
      service.saveCurrentWorkReportDraft({}, projectId, {
        accomplishments: 'Leader draft',
        approach: 'Approach',
        reason: 'Reason',
      }),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'WORK_REPORT_MEMBER_ONLY' },
    });
  });

  it('preserves APPROVED filter visibility and archive revocation when a newer version is DRAFT or REJECTED', async () => {
    const created = await service.createDocument({}, projectId, {
      title: 'Architecture Blueprint',
      type: 'ARCHITECTURE',
      content: '# v1 approved content',
    });
    await service.submitDocument({}, projectId, created.id);
    currentActor = { ...currentActor, userId: leaderId, canReview: true };
    await service.reviewDocument({}, projectId, created.id, 'APPROVED', {});

    currentActor = { ...currentActor, userId: memberId, canReview: false };
    const draftV2 = await service.updateDocumentDraft(
      {},
      projectId,
      created.id,
      {
        title: 'Architecture Blueprint',
        type: 'ARCHITECTURE',
        content: '# v2 work in progress',
      },
    );
    expect(draftV2.version).toBe(2);
    expect(draftV2.status).toBe('DRAFT');

    const approvedList = await service.listDocuments(
      {},
      projectId,
      1,
      20,
      'APPROVED',
    );
    expect(approvedList.data).toEqual([
      expect.objectContaining({ id: created.id }),
    ]);

    currentActor = {
      ...currentActor,
      userId: leaderId,
      canReview: true,
      canConfigure: true,
    };
    await service.archiveDocument({}, projectId, created.id);

    const revokeEvent = await connection.collection('outbox_events').findOne({
      eventName: 'KNOWLEDGE_SOURCE_REVOKED',
      aggregateId: created.id,
    });
    expect(revokeEvent?.payload).toMatchObject({
      sourceId: created.id,
      version: 1,
    });
  });

  it('skips overdue transitions for members excluded from activeRosters', async () => {
    const departedMemberId = new Types.ObjectId().toHexString();
    const now = new Date();
    await connection.collection('work_reports').insertMany([
      {
        _id: new Types.ObjectId(),
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberId),
        frequency: 'DAILY',
        periodStart: new Date(now.getTime() - 2 * 86_400_000),
        periodEnd: new Date(now.getTime() - 86_400_000),
        dueAt: new Date(now.getTime() - 86_400_000),
        status: 'DRAFT',
        reviewHistory: [],
        createdAt: now,
        updatedAt: now,
      },
      {
        _id: new Types.ObjectId(),
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(departedMemberId),
        frequency: 'DAILY',
        periodStart: new Date(now.getTime() - 2 * 86_400_000),
        periodEnd: new Date(now.getTime() - 86_400_000),
        dueAt: new Date(now.getTime() - 86_400_000),
        status: 'DRAFT',
        reviewHistory: [],
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const swept = await service.sweepOverdueReports([
      {
        organizationId,
        projectId,
        projectCreatedBy: leaderId,
        members: [
          {
            userId: memberId,
            joinedAt: new Date(now.getTime() - 5 * 86_400_000).toISOString(),
          },
        ],
      },
    ]);
    expect(swept).toBe(1);
    expect(
      await connection.collection('work_reports').findOne({
        memberUserId: new Types.ObjectId(departedMemberId),
      }),
    ).toMatchObject({ status: 'DRAFT' });
  });

  it('rolls back the mutation transaction when audit append fails', async () => {
    const failingService = new WorkNotesService(
      authorization as WorkNotesAuthorizationService,
      connection,
      {
        append: async (
          event: Record<string, unknown>,
          session?: mongoose.ClientSession,
        ) => {
          await connection
            .collection('outbox_events')
            .insertOne(event, session ? { session } : undefined);
        },
      } as unknown as OutboxService,
      {
        append: jest.fn().mockRejectedValue(new Error('Audit write failure')),
      } as unknown as AuditService,
    );

    await expect(
      failingService.createTaskNote({}, projectId, taskId, {
        title: 'Transactional task note',
        accomplishments: 'Done',
        approach: 'Approach',
        reason: 'Reason',
      }),
    ).rejects.toThrow('Audit write failure');

    expect(await connection.collection('work_notes').countDocuments()).toBe(0);
    expect(await connection.collection('outbox_events').countDocuments()).toBe(
      0,
    );
  });

  it('supports flexible 1-7 day reporting cadences, Leader-to-Manager reporting, and report file uploads', async () => {
    const managerId = new Types.ObjectId().toHexString();
    const linkedDocId = new Types.ObjectId().toHexString();
    await connection.collection('project_documents').insertOne({
      _id: new Types.ObjectId(linkedDocId),
      organizationId: new Types.ObjectId(organizationId),
      projectId: new Types.ObjectId(projectId),
      title: 'Linked Sprint Doc',
      documentType: 'ARCHITECTURE',
      createdByUserId: new Types.ObjectId(leaderId),
      updatedByUserId: new Types.ObjectId(leaderId),
      currentVersionNumber: 1,
      status: 'APPROVED',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    currentActor = {
      ...currentActor,
      userId: leaderId,
      userName: 'Leo Leader',
      canReview: true,
      canConfigure: true,
      isLeader: true,
      isManager: false,
      joinedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    };

    const updatedTwoDays = await service.updateWorkReportSettings(
      {},
      projectId,
      'EVERY_2_DAYS',
      'MEMBER',
    );
    expect(updatedTwoDays.frequency).toBe('WEEKLY');
    expect(updatedTwoDays.nextFrequency).toBe('EVERY_2_DAYS');

    const updatedFiveDays = await service.updateWorkReportSettings(
      {},
      projectId,
      'EVERY_5_DAYS',
      'MEMBER',
    );
    expect(updatedFiveDays.frequency).toBe('WEEKLY');
    expect(updatedFiveDays.nextFrequency).toBe('EVERY_5_DAYS');
    const memberSettingsRows = await connection
      .collection('work_report_settings')
      .find({ projectId: new Types.ObjectId(projectId), reportScope: 'MEMBER' })
      .sort({ effectiveAt: 1 })
      .toArray();
    expect(memberSettingsRows).toHaveLength(2);
    expect(memberSettingsRows[0]).toMatchObject({ frequency: 'WEEKLY' });
    expect(memberSettingsRows[1]).toMatchObject({
      frequency: 'EVERY_5_DAYS',
    });
    expect(memberSettingsRows[1]?.effectiveAt).toEqual(
      new Date(updatedFiveDays.nextEffectiveAt!),
    );

    await expect(
      service.updateWorkReportSettings({}, projectId, 'EVERY_4_DAYS', 'LEADER'),
    ).rejects.toMatchObject({ status: 403 });

    currentActor = {
      ...currentActor,
      userId: managerId,
      userName: 'Morgan Manager',
      canReview: true,
      canConfigure: true,
      isManager: true,
      isLeader: false,
    };

    const leaderSettings = await service.updateWorkReportSettings(
      {},
      projectId,
      'EVERY_4_DAYS',
      'LEADER',
    );
    expect(leaderSettings.frequency).toBe('WEEKLY');
    expect(leaderSettings.nextFrequency).toBe('EVERY_4_DAYS');
    expect(leaderSettings.permissions.canConfigure).toBe(true);

    currentActor = {
      ...currentActor,
      userId: leaderId,
      userName: 'Leo Leader',
      canReview: true,
      canConfigure: true,
      isLeader: true,
      isManager: false,
      joinedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    };

    const leaderDraft = await service.saveCurrentWorkReportDraft(
      {},
      projectId,
      {
        accomplishments: 'Delivered sprint milestone and reviewed PRs.',
        approach: 'Coordinated FE and BE contracts.',
        reason: 'Keep release on track.',
        blockers: 'None.',
        nextSteps: 'Prepare UAT.',
        documentIds: [linkedDocId],
      },
      'LEADER',
    );
    expect(leaderDraft.reportScope).toBe('LEADER');
    expect(leaderDraft.documentIds).toEqual([linkedDocId]);

    const pdfBytes = Buffer.from('%PDF-1.4\nLeader report attachment');
    const withFile = await service.uploadWorkReportFile(
      {},
      projectId,
      leaderDraft.id,
      'leader-sprint-summary.pdf',
      'application/pdf',
      pdfBytes,
    );
    expect(withFile.file).toEqual({
      name: 'leader-sprint-summary.pdf',
      contentType: 'application/pdf',
      size: pdfBytes.length,
    });

    const submittedLeaderReport = await service.submitWorkReport(
      {},
      projectId,
      leaderDraft.id,
    );
    expect(submittedLeaderReport.status).toBe('PENDING_REVIEW');

    await expect(
      service.reviewWorkReport({}, projectId, leaderDraft.id, 'APPROVED', {}),
    ).rejects.toMatchObject({ status: 403 });

    currentActor = {
      ...currentActor,
      userId: managerId,
      userName: 'Morgan Manager',
      canReview: true,
      canConfigure: true,
      isManager: true,
      isLeader: false,
    };
    const downloaded = await service.downloadWorkReportFile(
      {},
      projectId,
      leaderDraft.id,
    );
    expect(downloaded.name).toBe('leader-sprint-summary.pdf');
    expect(downloaded.bytes.equals(pdfBytes)).toBe(true);

    const approvedLeaderReport = await service.reviewWorkReport(
      {},
      projectId,
      leaderDraft.id,
      'APPROVED',
      { comment: 'Great sprint summary.' },
    );
    expect(approvedLeaderReport.status).toBe('APPROVED');
    expect(approvedLeaderReport.reviewComment).toBe('Great sprint summary.');
  });

  it('keeps Leader and legacy Member reports distinct for the same author and period', async () => {
    currentActor = {
      ...currentActor,
      userId: leaderId,
      userName: 'Leo Leader',
      canReview: true,
      canConfigure: true,
      isLeader: true,
      joinedAt: new Date(Date.now() - 86_400_000).toISOString(),
    };
    const settings = await service.getWorkReportSettings({}, projectId);
    const periodStart = new Date(
      settings.leaderSettings?.effectiveAt ?? settings.effectiveAt,
    );
    await connection.collection('work_reports').insertOne({
      organizationId: new Types.ObjectId(organizationId),
      projectId: new Types.ObjectId(projectId),
      memberUserId: new Types.ObjectId(leaderId),
      periodStart,
      periodEnd: new Date(periodStart.getTime() + 7 * 86_400_000),
      dueAt: new Date(periodStart.getTime() + 7 * 86_400_000),
      frequency: 'WEEKLY',
      status: 'APPROVED',
      accomplishments: 'Legacy member report',
      approach: 'Legacy approach',
      reason: 'Legacy reason',
    });
    const draft = await service.saveCurrentWorkReportDraft(
      {},
      projectId,
      {
        accomplishments: 'Leader work',
        approach: 'Leader approach',
        reason: 'Leader reason',
      },
      'LEADER',
    );
    expect(draft.reportScope).toBe('LEADER');
    expect(
      await connection
        .collection('work_reports')
        .countDocuments({ memberUserId: new Types.ObjectId(leaderId) }),
    ).toBe(2);
  });

  it('schedules Leader cadence changes at the next period without changing the current draft', async () => {
    currentActor = {
      ...currentActor,
      userId: leaderId,
      canReview: true,
      canConfigure: true,
      isLeader: true,
      joinedAt: new Date(Date.now() - 86_400_000).toISOString(),
    };
    const earlier = await service.saveCurrentWorkReportDraft(
      {},
      projectId,
      {
        accomplishments: 'Earlier work',
        approach: 'Earlier approach',
        reason: 'Earlier reason',
      },
      'LEADER',
    );
    currentActor = {
      ...currentActor,
      userId: new Types.ObjectId().toHexString(),
      isLeader: false,
      isManager: true,
    };
    const changed = await service.updateWorkReportSettings(
      {},
      projectId,
      'DAILY',
      'LEADER',
    );
    expect(changed.frequency).toBe('WEEKLY');
    expect(changed.nextFrequency).toBe('DAILY');
    expect(new Date(changed.nextEffectiveAt!).toISOString()).toBe(
      new Date(earlier.periodEnd).toISOString(),
    );
    const leaderSettingsRows = await connection
      .collection('work_report_settings')
      .find({ projectId: new Types.ObjectId(projectId), reportScope: 'LEADER' })
      .sort({ effectiveAt: 1 })
      .toArray();
    expect(leaderSettingsRows).toHaveLength(2);
    expect(leaderSettingsRows[0]).toMatchObject({ frequency: 'WEEKLY' });
    expect(leaderSettingsRows[1]).toMatchObject({
      frequency: 'DAILY',
      effectiveAt: new Date(changed.nextEffectiveAt!),
    });
    const persistedEarlier = await connection
      .collection('work_reports')
      .findOne({ _id: new Types.ObjectId(earlier.id) });
    expect(persistedEarlier).toMatchObject({
      frequency: 'WEEKLY',
      status: 'DRAFT',
      accomplishments: 'Earlier work',
      approach: 'Earlier approach',
      reason: 'Earlier reason',
    });
    expect(persistedEarlier?.periodEnd).toEqual(new Date(earlier.periodEnd));
  });

  it('enforces Option A two-tier RBAC, blocks Co-Leader IDOR on LEADER reports, and supports Pure Manager fallback when 0 active leaders exist', async () => {
    const managerId = new Types.ObjectId().toHexString();
    const coLeaderId = new Types.ObjectId().toHexString();
    const dualManagerLeaderId = new Types.ObjectId().toHexString();
    const joinedAt = new Date(Date.now() - 86_400_000).toISOString();

    const objects = new Map<string, Buffer>();
    const storage = {
      put: jest.fn((key: string, bytes: Buffer) => {
        objects.set(key, bytes);
        return Promise.resolve();
      }),
      get: jest.fn((key: string) =>
        Promise.resolve(objects.get(key) ?? Buffer.alloc(0)),
      ),
      delete: jest.fn((key: string) => {
        objects.delete(key);
        return Promise.resolve();
      }),
    } as unknown as ProjectDocumentStorage;
    const emitSafe = jest.fn().mockResolvedValue([]);
    const roster = {
      listActiveProjectLeaderIds: jest
        .fn()
        .mockResolvedValue([leaderId, coLeaderId]),
      listActiveOrganizationManagerIds: jest
        .fn()
        .mockResolvedValue([managerId, dualManagerLeaderId]),
    };

    authorization.listActiveLeaders = jest.fn(() =>
      Promise.resolve([
        { userId: leaderId, fullName: 'Leo Leader', joinedAt },
        { userId: coLeaderId, fullName: 'Cara CoLeader', joinedAt },
        { userId: dualManagerLeaderId, fullName: 'Dana Dual', joinedAt },
      ]),
    );

    service = new WorkNotesService(
      authorization as WorkNotesAuthorizationService,
      connection,
      {
        append: async (
          event: Record<string, unknown>,
          session?: mongoose.ClientSession,
        ) => {
          await connection
            .collection('outbox_events')
            .insertOne(event, session ? { session } : undefined);
        },
      } as unknown as OutboxService,
      {
        append: jest.fn().mockResolvedValue(undefined),
      } as unknown as AuditService,
      storage,
      { emitSafe } as never,
      undefined,
      undefined,
      undefined,
      roster as never,
    );

    // 1. Member cannot view or configure LEADER scope
    currentActor = {
      userId: memberId,
      userName: 'Mina Member',
      organizationId,
      projectId,
      canReview: false,
      canConfigure: false,
      isManager: false,
      isLeader: false,
      joinedAt,
    };
    await expect(
      service.getWorkReportSettings({}, projectId, 'LEADER'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      service.listWorkReports({}, projectId, 1, 20, undefined, 'LEADER'),
    ).rejects.toMatchObject({ status: 403 });
    const memberViewSettings = await service.getWorkReportSettings(
      {},
      projectId,
      'MEMBER',
    );
    expect(memberViewSettings.leaderSettings).toBeUndefined();

    // 2. Member drafts and submits own MEMBER report -> notifies active Leaders with WORK_REPORT_SUBMITTED
    const memberDraft = await service.saveCurrentWorkReportDraft(
      {},
      projectId,
      {
        accomplishments: 'Implemented RBAC endpoints',
        approach: 'Added strict scope guards',
        reason: 'Protect two-tier governance',
      },
      'MEMBER',
    );
    await service.submitWorkReport({}, projectId, memberDraft.id);
    expect(emitSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'WORK_REPORT_SUBMITTED',
        recipients: [leaderId, coLeaderId],
      }),
    );

    // 3. Pure Manager (not TEAM_LEADER of project) is Read-only on MEMBER tier when active Leaders exist (Option A)
    currentActor = {
      userId: managerId,
      userName: 'Morgan Manager',
      organizationId,
      projectId,
      canReview: true,
      canConfigure: true,
      isManager: true,
      isLeader: false,
    };
    const pureManagerMemberSettings = await service.getWorkReportSettings(
      {},
      projectId,
      'MEMBER',
    );
    expect(pureManagerMemberSettings.permissions.canConfigure).toBe(false);
    expect(
      pureManagerMemberSettings.leaderSettings?.permissions.canConfigure,
    ).toBe(true);
    await expect(
      service.updateWorkReportSettings({}, projectId, 'EVERY_3_DAYS', 'MEMBER'),
    ).rejects.toMatchObject({ status: 403 });

    // SEC-AUTH-007: Per 04_WORK_NOTE_WORKFLOWS.md, Pure Manager CANNOT reconfigure MEMBER cadence
    // when active Leaders exist, but CAN review MEMBER reports alongside Leaders (never self-review).
    const managerMemberMonitor = await service.listWorkReports(
      {},
      projectId,
      1,
      20,
      undefined,
      'MEMBER',
      { period: 'CURRENT', search: 'RBAC' },
    );
    expect(managerMemberMonitor.data).toHaveLength(1);
    expect(managerMemberMonitor.data[0]?.permissions.canReview).toBe(true);
    expect(managerMemberMonitor.summary?.pendingReview).toBe(1);
    expect(managerMemberMonitor.roster).toEqual([
      expect.objectContaining({
        userId: memberId,
        status: 'PENDING_REVIEW',
      }),
    ]);

    // 4. Project Leader configures all 1..7 day cadences on MEMBER tier and reviews Member report
    currentActor = {
      userId: leaderId,
      userName: 'Leo Leader',
      organizationId,
      projectId,
      canReview: true,
      canConfigure: true,
      isManager: false,
      isLeader: true,
      joinedAt,
    };
    for (const freq of [
      'DAILY',
      'EVERY_2_DAYS',
      'EVERY_3_DAYS',
      'EVERY_4_DAYS',
      'EVERY_5_DAYS',
      'EVERY_6_DAYS',
      'WEEKLY',
    ] as const) {
      const updated = await service.updateWorkReportSettings(
        {},
        projectId,
        freq,
        'MEMBER',
      );
      expect(updated.frequency).toBe('WEEKLY');
      if (freq === 'WEEKLY') {
        expect(updated.nextFrequency).toBeUndefined();
      } else {
        expect(updated.nextFrequency).toBe(freq);
      }
    }
    const leaderReviewedMember = await service.reviewWorkReport(
      {},
      projectId,
      memberDraft.id,
      'APPROVED',
      { comment: 'Verified by Leader.' },
    );
    expect(leaderReviewedMember.status).toBe('APPROVED');
    expect(leaderReviewedMember.reviewHistory.at(-1)?.reviewerRole).toBe(
      'LEADER',
    );
    expect(emitSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'WORK_REPORT_APPROVED',
        recipients: [memberId],
      }),
    );

    // 5. Leader drafts, attaches file, and submits LEADER report -> Co-Leader is strictly blocked (IDOR 404)!
    const leoLeaderDraft = await service.saveCurrentWorkReportDraft(
      {},
      projectId,
      {
        accomplishments: 'Confidential Leader escalation summary',
        approach: 'Prepared milestone metrics',
        reason: 'Executive checkpoint',
      },
      'LEADER',
    );
    const pdfBytes = Buffer.from('%PDF-1.4\nConfidential leader attachment');
    await service.uploadWorkReportFile(
      {},
      projectId,
      leoLeaderDraft.id,
      'confidential-leader.pdf',
      'application/pdf',
      pdfBytes,
    );
    await service.submitWorkReport({}, projectId, leoLeaderDraft.id);
    expect(emitSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'WORK_REPORT_SUBMITTED',
        recipients: [managerId, dualManagerLeaderId],
      }),
    );

    // Switch to Co-Leader Cara -> cannot view, list, or download Leo's LEADER report!
    currentActor = {
      userId: coLeaderId,
      userName: 'Cara CoLeader',
      organizationId,
      projectId,
      canReview: true,
      canConfigure: true,
      isManager: false,
      isLeader: true,
      joinedAt,
    };
    await expect(
      service.getWorkReport({}, projectId, leoLeaderDraft.id),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.downloadWorkReportFile({}, projectId, leoLeaderDraft.id),
    ).rejects.toBeInstanceOf(NotFoundException);
    const caraLeaderList = await service.listWorkReports(
      {},
      projectId,
      1,
      20,
      undefined,
      'LEADER',
    );
    expect(
      caraLeaderList.data.some((report) => report.id === leoLeaderDraft.id),
    ).toBe(false);

    // 6. Dual-Role Manager + Project Leader can submit own LEADER report, review OTHER Leader's report, but CANNOT self-review!
    currentActor = {
      userId: dualManagerLeaderId,
      userName: 'Dana Dual',
      organizationId,
      projectId,
      canReview: true,
      canConfigure: true,
      isManager: true,
      isLeader: true,
      joinedAt,
    };
    const danaDualDraft = await service.saveCurrentWorkReportDraft(
      {},
      projectId,
      {
        accomplishments: 'Dual manager-leader delivery',
        approach: 'Direct governance',
        reason: 'Cross-team alignment',
      },
      'LEADER',
    );
    await service.submitWorkReport({}, projectId, danaDualDraft.id);
    await expect(
      service.reviewWorkReport({}, projectId, danaDualDraft.id, 'APPROVED', {}),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'SELF_REVIEW_NOT_ALLOWED' },
    });
    const managerReviewedLeo = await service.reviewWorkReport(
      {},
      projectId,
      leoLeaderDraft.id,
      'CHANGES_REQUESTED',
      { comment: 'Please include burn-down chart.' },
    );
    expect(managerReviewedLeo.status).toBe('CHANGES_REQUESTED');
    expect(managerReviewedLeo.reviewHistory.at(-1)?.reviewerRole).toBe(
      'MANAGER',
    );
    expect(emitSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'WORK_REPORT_CHANGES_REQUESTED',
        recipients: [leaderId],
      }),
    );

    // 7. Pure Manager fallback when project has 0 active Leaders
    (authorization.listActiveLeaders as jest.Mock).mockResolvedValueOnce([]);
    currentActor = {
      userId: managerId,
      userName: 'Morgan Manager',
      organizationId,
      projectId,
      canReview: true,
      canConfigure: true,
      isManager: true,
      isLeader: false,
    };
    const fallbackSettings = await service.updateWorkReportSettings(
      {},
      projectId,
      'EVERY_6_DAYS',
      'MEMBER',
    );
    expect(fallbackSettings.frequency).toBe('WEEKLY');
    expect(fallbackSettings.nextFrequency).toBe('EVERY_6_DAYS');
    expect(fallbackSettings.hasActiveLeaders).toBe(false);
    expect(fallbackSettings.permissions.canConfigure).toBe(true);
  });

  it('materializes and sweeps overdue LEADER obligations alongside MEMBER obligations in background scheduler runs', async () => {
    const now = Date.now();
    await connection.collection('work_report_settings').insertMany([
      {
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        reportScope: 'MEMBER',
        frequency: 'DAILY',
        effectiveAt: new Date(now - 2 * 86_400_000),
        createdByUserId: new Types.ObjectId(leaderId),
        updatedByUserId: new Types.ObjectId(leaderId),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        reportScope: 'LEADER',
        frequency: 'DAILY',
        effectiveAt: new Date(now - 2 * 86_400_000),
        createdByUserId: new Types.ObjectId(leaderId),
        updatedByUserId: new Types.ObjectId(leaderId),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const rosterEntry = {
      organizationId,
      projectId,
      projectCreatedBy: leaderId,
      members: [
        {
          userId: memberId,
          joinedAt: new Date(now - 2 * 86_400_000).toISOString(),
        },
      ],
      leaders: [
        {
          userId: leaderId,
          joinedAt: new Date(now - 2 * 86_400_000).toISOString(),
        },
      ],
    };

    await service.ensureScheduledReportObligations(rosterEntry);
    const sweptCount = await service.sweepOverdueReports([rosterEntry]);
    expect(sweptCount).toBe(4);
    expect(
      await connection.collection('work_reports').countDocuments({
        reportScope: 'LEADER',
        status: 'OVERDUE',
      }),
    ).toBe(2);
    expect(
      await connection.collection('work_reports').countDocuments({
        reportScope: 'MEMBER',
        status: 'OVERDUE',
      }),
    ).toBe(2);
  });

  it('persists reminders by project/tier without changing periods and enforces existing governance', async () => {
    await expect(
      service.updateWorkReportReminder({}, projectId, 60),
    ).rejects.toMatchObject({ status: 403 });
    currentActor = {
      ...currentActor,
      userId: leaderId,
      isLeader: true,
      isManager: false,
      canConfigure: true,
      canReview: true,
    };
    const before = await service.getWorkReportSettings({}, projectId);
    const reportCount = await connection
      .collection('work_reports')
      .countDocuments();
    const updated = await service.updateWorkReportReminder({}, projectId, 120);
    expect(updated.reminderLeadMinutes).toBe(120);
    expect(updated.frequency).toBe(before.frequency);
    expect(updated.history).toEqual(before.history);
    expect(updated.effectiveAt).toBe(before.effectiveAt);
    expect(await connection.collection('work_reports').countDocuments()).toBe(
      reportCount,
    );
    await expect(
      service.updateWorkReportReminder({}, projectId, 1440, 'LEADER'),
    ).rejects.toMatchObject({ status: 403 });
    await service.updateWorkReportSettings({}, projectId, 'EVERY_3_DAYS');
    expect(
      (await service.getWorkReportSettings({}, projectId)).reminderLeadMinutes,
    ).toBe(120);
    currentActor = { ...currentActor, isLeader: false, isManager: true };
    await service.updateWorkReportReminder({}, projectId, 2880, 'LEADER');
    expect(
      (await service.getWorkReportSettings({}, projectId, 'LEADER'))
        .reminderLeadMinutes,
    ).toBe(2880);
    expect(
      (await service.getWorkReportSettings({}, projectId, 'MEMBER'))
        .reminderLeadMinutes,
    ).toBe(120);
    await service.updateWorkReportReminder({}, projectId, null, 'LEADER');
    expect(
      (await service.getWorkReportSettings({}, projectId, 'LEADER'))
        .reminderLeadMinutes,
    ).toBeNull();
  });

  it('preserves authored v2 work report drafts during cadence changes, searches v2 report fields, and enforces peer-Leader privacy in editorSourceRecord', async () => {
    const now = new Date();
    const periodStart = new Date(now.getTime() - 86_400_000);
    const periodEnd = new Date(now.getTime() + 5 * 86_400_000);
    const otherLeaderId = new Types.ObjectId().toHexString();
    const authoredV2Id = new Types.ObjectId();
    const emptyShellId = new Types.ObjectId();
    const peerLeaderReportId = new Types.ObjectId();

    await connection.collection('work_report_settings').insertOne({
      organizationId: new Types.ObjectId(organizationId),
      projectId: new Types.ObjectId(projectId),
      reportScope: 'MEMBER',
      frequency: 'WEEKLY',
      effectiveAt: new Date(now.getTime() - 7 * 86_400_000),
      createdByUserId: new Types.ObjectId(leaderId),
      updatedByUserId: new Types.ObjectId(leaderId),
      createdAt: now,
      updatedAt: now,
    });

    await connection.collection('work_reports').insertMany([
      {
        _id: authoredV2Id,
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(memberId),
        reportScope: 'MEMBER',
        frequency: 'WEEKLY',
        periodStart,
        periodEnd,
        dueAt: periodEnd,
        status: 'DRAFT',
        title: 'Authored Freeform Sprint Report',
        contentMarkdown:
          'Detailed v2 investigation body with unique-token-xyz.',
        contentSchemaVersion: 2,
        currentVersionNumber: 1,
        reviewHistory: [],
        createdAt: periodStart,
        updatedAt: now,
      },
      {
        _id: emptyShellId,
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(),
        reportScope: 'MEMBER',
        frequency: 'WEEKLY',
        periodStart,
        periodEnd,
        dueAt: periodEnd,
        status: 'DRAFT',
        accomplishments: '',
        approach: '',
        reason: '',
        reviewHistory: [],
        createdAt: periodStart,
        updatedAt: periodStart,
      },
      {
        _id: peerLeaderReportId,
        organizationId: new Types.ObjectId(organizationId),
        projectId: new Types.ObjectId(projectId),
        memberUserId: new Types.ObjectId(otherLeaderId),
        reportScope: 'LEADER',
        frequency: 'WEEKLY',
        periodStart,
        periodEnd,
        dueAt: periodEnd,
        status: 'DRAFT',
        title: 'Confidential Peer Leader Report',
        contentMarkdown: 'Private escalation notes.',
        contentSchemaVersion: 2,
        currentVersionNumber: 1,
        reviewHistory: [],
        createdAt: periodStart,
        updatedAt: now,
      },
    ]);

    currentActor = {
      userId: leaderId,
      userName: 'Leo Leader',
      organizationId,
      projectId,
      canReview: true,
      canConfigure: true,
      isLeader: true,
      isManager: false,
    };

    await service.updateWorkReportSettings(
      {},
      projectId,
      'EVERY_3_DAYS',
      'MEMBER',
    );

    expect(
      await connection
        .collection('work_reports')
        .findOne({ _id: authoredV2Id }),
    ).toMatchObject({
      title: 'Authored Freeform Sprint Report',
      contentMarkdown: 'Detailed v2 investigation body with unique-token-xyz.',
      contentSchemaVersion: 2,
    });
    expect(
      await connection
        .collection('work_reports')
        .findOne({ _id: emptyShellId }),
    ).toMatchObject({ status: 'DRAFT', frequency: 'WEEKLY' });

    const searchByMarkdown = await service.listWorkReports(
      {},
      projectId,
      1,
      20,
      undefined,
      'MEMBER',
      { search: 'unique-token-xyz' },
    );
    expect(searchByMarkdown.data.map((r) => r.id)).toContain(
      String(authoredV2Id),
    );

    const searchByTitle = await service.listWorkReports(
      {},
      projectId,
      1,
      20,
      undefined,
      'MEMBER',
      { search: 'Freeform Sprint Report' },
    );
    expect(searchByTitle.data.map((r) => r.id)).toContain(String(authoredV2Id));

    await expect(
      service.editorSourceRecord(
        currentActor,
        'WORK_REPORT',
        String(peerLeaderReportId),
      ),
    ).rejects.toThrow(NotFoundException);
  });

  it('enforces strict post-approval .md upload & SHA-256 deduplication for Task Notes and Work Reports', async () => {
    const putSpy = jest.fn().mockResolvedValue(undefined);
    const storedObjects = new Map<string, Buffer>();
    putSpy.mockImplementation((key: string, bytes: Buffer) => {
      storedObjects.set(key, bytes);
      return Promise.resolve();
    });
    const customStorage = {
      put: putSpy,
      get: jest.fn((key: string) =>
        Promise.resolve(storedObjects.get(key) ?? Buffer.alloc(0)),
      ),
      delete: jest.fn((key: string) => {
        storedObjects.delete(key);
        return Promise.resolve();
      }),
    } as unknown as ProjectDocumentStorage;

    const outbox = {
      append: async (
        event: {
          eventName: string;
          aggregateType: string;
          aggregateId: string;
          payload: Record<string, unknown>;
        },
        session?: mongoose.ClientSession,
      ) => {
        await connection
          .collection('outbox_events')
          .insertOne(
            { ...event, status: 'PENDING', occurredAt: new Date() },
            session ? { session } : undefined,
          );
      },
    };

    const customService = new WorkNotesService(
      authorization as WorkNotesAuthorizationService,
      connection,
      outbox as OutboxService,
      {
        append: jest.fn().mockResolvedValue(undefined),
      } as unknown as AuditService,
      customStorage,
    );

    // 1. Member creates TaskNote -> PENDING_REVIEW, ZERO R2 puts, download blocked (404), direct SAG sync blocked (403)
    const memberNote = await customService.createTaskNote(
      {},
      projectId,
      taskId,
      {
        title: 'Cache invalidation runbook',
        accomplishments: 'Documented Redis key eviction flow.',
        approach: 'Tagged keys by project namespace.',
        reason: 'Avoid stale task board reads.',
      },
    );
    expect(memberNote.reviewStatus).toBe('PENDING_REVIEW');
    expect(memberNote.file).toBeUndefined();
    expect(memberNote.knowledgeSync).toBeUndefined();
    expect(putSpy).not.toHaveBeenCalled();

    await expect(
      customService.downloadTaskNoteFile({}, projectId, memberNote.id),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      customService.syncTaskNoteToSag({}, projectId, memberNote.id),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Member submits Periodic Work Report -> PENDING_REVIEW, ZERO R2 puts, download blocked (404)
    const memberReport = await customService.saveCurrentWorkReportDraft(
      {},
      projectId,
      {
        accomplishments: 'Completed cache invalidation runbook.',
        approach: 'Verified Redis TTL under load.',
        reason: 'Sprint reliability goal.',
      },
      'MEMBER',
    );
    await customService.submitWorkReport({}, projectId, memberReport.id);
    expect(putSpy).not.toHaveBeenCalled();
    await expect(
      customService.downloadWorkReportFile({}, projectId, memberReport.id),
    ).rejects.toBeInstanceOf(NotFoundException);

    // 3. Switch to Leader -> Approves Member TaskNote -> outbox queued & .md materialized on download
    currentActor = {
      ...currentActor,
      userId: leaderId,
      userName: 'Leo Leader',
      canReview: true,
      canConfigure: true,
      isLeader: true,
      isManager: false,
    };

    const approvedNote = await customService.reviewTaskNote(
      {},
      projectId,
      memberNote.id,
      'APPROVED',
      { comment: 'Ready for SAG indexing.' },
    );
    expect(approvedNote.reviewStatus).toBe('APPROVED');
    expect(approvedNote.knowledgeSync).toMatchObject({
      status: 'QUEUED_OUTBOX',
      progress: 5,
    });
    expect(
      await connection.collection('outbox_events').findOne({
        aggregateType: 'WORK_NOTE',
        aggregateId: memberNote.id,
        eventName: 'KNOWLEDGE_SOURCE_APPROVED',
      }),
    ).toBeTruthy();

    const downloadedNoteMd = await customService.downloadTaskNoteFile(
      {},
      projectId,
      memberNote.id,
    );
    expect(downloadedNoteMd.contentType).toBe('text/markdown');
    expect(downloadedNoteMd.name).toMatch(/\.md$/);
    expect(downloadedNoteMd.bytes.toString('utf-8')).toContain(
      '# Cache invalidation runbook',
    );
    expect(putSpy).toHaveBeenCalledTimes(1);

    // 4. BE-LOGIC-001: Leader creating own TaskNote starts in PENDING_REVIEW (self-approval forbidden!)
    const leaderCreatedNote = await customService.createTaskNote(
      {},
      projectId,
      taskId,
      {
        title: 'Leader architecture decision',
        accomplishments: 'Approved R2 + SAG pipeline reuse.',
        approach: 'Unified post-approval Markdown synthesis.',
        reason: 'Keep storage clean from unapproved drafts.',
      },
    );
    expect(leaderCreatedNote.reviewStatus).toBe('PENDING_REVIEW');
    await expect(
      customService.reviewTaskNote(
        {},
        projectId,
        leaderCreatedNote.id,
        'APPROVED',
        {},
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 5. Leader approves Member Work Report -> outbox queued & .md materialized on download
    const approvedReport = await customService.reviewWorkReport(
      {},
      projectId,
      memberReport.id,
      'APPROVED',
      { comment: 'Approved for SAG.' },
    );
    expect(approvedReport.status).toBe('APPROVED');
    expect(approvedReport.knowledgeSync).toMatchObject({
      status: 'QUEUED_OUTBOX',
      progress: 5,
    });

    const downloadedReportMd = await customService.downloadWorkReportFile(
      {},
      projectId,
      memberReport.id,
    );
    expect(downloadedReportMd.contentType).toBe('text/markdown');
    expect(downloadedReportMd.name).toMatch(/\.md$/);
    expect(downloadedReportMd.bytes.toString('utf-8')).toContain(
      'Completed cache invalidation runbook.',
    );
    expect(putSpy).toHaveBeenCalledTimes(2);
  });

  it('supports post-approval SAG controls, cross-collection R2 ref-counted purge/reopen, and bulk governance actions', async () => {
    const storedObjects = new Map<string, Buffer>();
    const deleteSpy = jest.fn((key: string) => {
      storedObjects.delete(key);
      return Promise.resolve();
    });
    const customStorage = {
      isDirectCloudEnabled: () => true,
      put: jest.fn((key: string, bytes: Buffer) => {
        storedObjects.set(key, bytes);
        return Promise.resolve();
      }),
      get: jest.fn((key: string) =>
        Promise.resolve(storedObjects.get(key) ?? Buffer.alloc(0)),
      ),
      delete: deleteSpy,
    } as unknown as ProjectDocumentStorage;

    const outbox = {
      append: async (
        event: {
          eventName: string;
          aggregateType: string;
          aggregateId: string;
          payload: Record<string, unknown>;
        },
        session?: mongoose.ClientSession,
      ) => {
        await connection
          .collection('outbox_events')
          .insertOne(
            { ...event, status: 'PENDING', occurredAt: new Date() },
            session ? { session } : undefined,
          );
      },
    };

    const revokeSpy = jest.fn().mockResolvedValue({
      documentId: 'sag-doc-shared',
      revoked: true,
    });
    const controlSpy = jest.fn().mockResolvedValue({
      documentId: 'sag-doc-shared',
      accepted: true,
      status: 'paused',
    });

    const customService = new WorkNotesService(
      authorization as WorkNotesAuthorizationService,
      connection,
      outbox as OutboxService,
      {
        append: jest.fn().mockResolvedValue(undefined),
      } as unknown as AuditService,
      customStorage,
      undefined,
      {
        uploadProjectDocument: jest.fn(),
        revokeProjectDocument: revokeSpy,
        controlProjectDocument: controlSpy,
      },
    );

    // Member creates 2 Task Notes + submits Periodic Work Report
    const note1 = await customService.createTaskNote({}, projectId, taskId, {
      title: 'Batch Note One',
      accomplishments: 'Implemented bulk bar.',
      approach: 'Multi-select checkboxes.',
      reason: 'Operational speed.',
    });
    const note2 = await customService.createTaskNote({}, projectId, taskId, {
      title: 'Batch Note Two',
      accomplishments: 'Implemented R2 purge modal.',
      approach: 'Cross-collection SHA-256 ref count.',
      reason: 'Safe storage lifecycle.',
    });
    const report = await customService.saveCurrentWorkReportDraft(
      {},
      projectId,
      {
        accomplishments: 'Delivered batch governance.',
        approach: 'Unified controller & gateway endpoints.',
        reason: 'Leader productivity.',
      },
      'MEMBER',
    );
    await customService.submitWorkReport({}, projectId, report.id);

    // Switch to Leader and batch-approve both Task Notes + batch-approve Work Report!
    currentActor = {
      ...currentActor,
      userId: leaderId,
      userName: 'Leo Leader',
      canReview: true,
      canConfigure: true,
      isLeader: true,
      isManager: false,
    };

    const bulkNotes = await customService.bulkTaskNoteAction({}, projectId, {
      ids: [note1.id, note2.id],
      action: 'APPROVE',
      comment: 'Batch approved by Leader.',
    });
    expect(bulkNotes.succeededIds).toEqual([note1.id, note2.id]);
    expect(bulkNotes.failed).toHaveLength(0);

    const bulkReports = await customService.bulkWorkReportAction(
      {},
      projectId,
      {
        ids: [report.id],
        action: 'APPROVE',
        comment: 'Batch report approved.',
      },
    );
    expect(bulkReports.succeededIds).toEqual([report.id]);

    // Materialize .md on R2 for note1 and report
    await customService.downloadTaskNoteFile({}, projectId, note1.id);
    await customService.downloadWorkReportFile({}, projectId, report.id);

    // Verify canControlKnowledge & canPurgeArtifact stay true AFTER approval even though canReview is false!
    const fetchedNote1 = await customService.getProjectTaskNote(
      {},
      projectId,
      note1.id,
    );
    expect(fetchedNote1.reviewStatus).toBe('APPROVED');
    expect(fetchedNote1.reviewerName).toBe('Leo Leader');
    expect(fetchedNote1.permissions.canReview).toBe(false);
    expect(fetchedNote1.permissions.canControlKnowledge).toBe(true);
    expect(fetchedNote1.permissions.canPurgeArtifact).toBe(true);
    expect(fetchedNote1.storageReference).toMatchObject({
      provider: 'CLOUDFLARE_R2',
      externalDocumentRefs: 0,
      willDeleteFromStorage: true,
    });

    // Pause & Resume SAG processing on approved Task Note
    await customService.controlTaskNoteKnowledge(
      {},
      projectId,
      note1.id,
      'PAUSE',
    );
    await customService.controlTaskNoteKnowledge(
      {},
      projectId,
      note1.id,
      'RESUME',
    );
    expect(controlSpy).toHaveBeenCalledTimes(2);

    // Simulate shared R2 key between note1 and note2 -> purging note1 retains shared R2 object!
    const note1Doc = await connection
      .collection('work_notes')
      .findOne({ _id: new mongoose.Types.ObjectId(note1.id) });
    const sharedMdFile = (
      note1Doc?.provenance as { mdFile?: Record<string, unknown> }
    )?.mdFile;
    await connection
      .collection('work_notes')
      .updateOne(
        { _id: new mongoose.Types.ObjectId(note2.id) },
        { $set: { 'provenance.mdFile': sharedMdFile } },
      );

    const sharedCheck = await customService.getProjectTaskNote(
      {},
      projectId,
      note1.id,
    );
    expect(sharedCheck.storageReference).toMatchObject({
      externalDocumentRefs: 1,
      willDeleteFromStorage: false,
    });

    const purgeShared = await customService.purgeTaskNoteArtifact(
      {},
      projectId,
      note1.id,
    );
    expect(purgeShared).toMatchObject({
      entityId: note1.id,
      status: 'APPROVED',
      sagRevoked: true,
      r2DeletedKeys: 0,
      r2RetainedSharedKeys: 1,
    });
    expect(deleteSpy).not.toHaveBeenCalled();

    // Now note2 is the sole owner of that R2 key -> deleting note2 deletes the R2 object!
    const deletedNote2 = await customService.deleteProjectTaskNote(
      {},
      projectId,
      note2.id,
    );
    expect(deletedNote2).toMatchObject({
      entityId: note2.id,
      status: 'ARCHIVED',
      sagRevoked: true,
      r2DeletedKeys: 1,
      r2RetainedSharedKeys: 0,
    });
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    // Purge Work Report R2 artifact with reopen=true -> revokes SAG, deletes R2 object, and transitions to CHANGES_REQUESTED
    const purgedReport = await customService.purgeWorkReportArtifact(
      {},
      projectId,
      report.id,
      { reopen: true, comment: 'Reopened to update Q4 metrics.' },
    );
    expect(purgedReport).toMatchObject({
      entityId: report.id,
      status: 'CHANGES_REQUESTED',
      sagRevoked: true,
      r2DeletedKeys: 1,
      r2RetainedSharedKeys: 0,
    });
    const reloadedReport = await customService.getWorkReport(
      {},
      projectId,
      report.id,
    );
    expect(reloadedReport.status).toBe('CHANGES_REQUESTED');
    expect(reloadedReport.file).toBeUndefined();
    expect(reloadedReport.reviewComment).toBe('Reopened to update Q4 metrics.');
  });
});
