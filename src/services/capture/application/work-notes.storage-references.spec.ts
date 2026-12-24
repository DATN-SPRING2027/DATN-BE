import { Types, type Connection } from 'mongoose';
import type { WorkNotesAuthorizationService } from './work-notes-authorization.service';
import { WorkNotesService } from './work-notes.service';

describe('WorkNotesService document list storage references', () => {
  const orgId = '651a2b3c4d5e6f7a8b9c0d1e';
  const projectId = '651a2b3c4d5e6f7a8b9c0d1f';
  const userId = '651a2b3c4d5e6f7a8b9c0d20';
  const documentId = new Types.ObjectId();
  const otherDocumentId = new Types.ObjectId();
  const key = 'work-notes/shared-object';
  const now = new Date('2026-12-25T00:00:00.000Z');

  type FindCall = {
    filter: Record<string, unknown>;
    options?: { projection?: Record<string, number> };
  };

  const setup = (failing?: string) => {
    const lookups: Record<string, FindCall[]> = {};
    let inFlight = 0;
    let maxInFlight = 0;
    const versionRow = {
      _id: new Types.ObjectId(),
      documentId,
      versionNumber: 1,
      status: 'APPROVED',
      title: 'Runbook',
      createdAt: now,
      file: {
        key,
        name: 'runbook.pdf',
        contentType: 'application/pdf',
        size: 1,
        sha256: 'a'.repeat(64),
      },
    };
    const references: Record<string, unknown[]> = {
      project_document_versions: [
        { documentId, file: { key } },
        { documentId: otherDocumentId, file: { key } },
      ],
      work_notes: [
        { _id: new Types.ObjectId(), provenance: { mdFile: { key } } },
      ],
      work_reports: [{ _id: new Types.ObjectId(), file: { key } }],
    };
    const database = {
      collection: (name: string) => ({
        countDocuments: () => Promise.resolve(1),
        find: (
          filter: Record<string, unknown>,
          options?: FindCall['options'],
        ) => {
          if (name === 'project_documents') {
            const cursor = {
              sort: () => cursor,
              skip: () => cursor,
              limit: () => cursor,
              toArray: () =>
                Promise.resolve([
                  {
                    _id: documentId,
                    organizationId: new Types.ObjectId(orgId),
                    projectId: new Types.ObjectId(projectId),
                    title: 'Runbook',
                    status: 'APPROVED',
                    currentVersionNumber: 1,
                    latestApprovedVersionNumber: 1,
                    createdByUserId: new Types.ObjectId(userId),
                    createdAt: now,
                    updatedAt: now,
                  },
                ]),
            };
            return cursor;
          }
          if (name === 'outbox_events')
            return { toArray: () => Promise.resolve([]) };
          const isLookup =
            'file.key' in filter || 'provenance.mdFile.key' in filter;
          if (!isLookup) {
            return { toArray: () => Promise.resolve([versionRow]) };
          }
          (lookups[name] ??= []).push({ filter, options });
          return {
            toArray: async () => {
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              await new Promise((resolve) => setImmediate(resolve));
              inFlight -= 1;
              if (name === failing) throw new Error('unavailable');
              return references[name] ?? [];
            },
          };
        },
      }),
    };
    const connection = {
      db: database,
      useDb: () => ({ db: database }),
    } as unknown as Connection;
    const service = new WorkNotesService(
      {
        resolveProject: jest.fn().mockResolvedValue({
          userId,
          userName: 'Member',
          organizationId: orgId,
          projectId,
          canReview: true,
          canConfigure: true,
        }),
      } as unknown as WorkNotesAuthorizationService,
      connection,
    );
    return { service, lookups, maxInFlight: () => maxInFlight };
  };

  it('reads only ids and object keys, scoped to the project, in one parallel round', async () => {
    const { service, lookups, maxInFlight } = setup();

    const page = await service.listDocuments({}, projectId, 1, 20);

    expect(page.data[0].storageReference).toMatchObject({
      sharedObjectCount: 1,
      deletableObjectCount: 0,
      externalDocumentRefs: 3,
    });
    expect(lookups.project_document_versions[0].options).toEqual({
      projection: { documentId: 1, 'file.key': 1 },
    });
    expect(lookups.work_notes[0].options).toEqual({
      projection: { 'provenance.mdFile.key': 1 },
    });
    expect(lookups.work_reports[0].options).toEqual({
      projection: { 'file.key': 1 },
    });
    for (const [lookup] of Object.values(lookups)) {
      expect(String(lookup.filter.organizationId)).toBe(orgId);
      expect(String(lookup.filter.projectId)).toBe(projectId);
    }
    expect(maxInFlight()).toBe(3);
  });

  it('keeps the other references when one lookup is unavailable', async () => {
    const { service } = setup('work_reports');

    const page = await service.listDocuments({}, projectId, 1, 20);

    expect(page.data[0].storageReference).toMatchObject({
      sharedObjectCount: 1,
      externalDocumentRefs: 2,
    });
  });
});
