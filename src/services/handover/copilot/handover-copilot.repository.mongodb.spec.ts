import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import mongoose, { Types } from 'mongoose';
import { HandoverCopilotRepository } from './handover-copilot.repository';
import {
  createHandoverCopilotPlanSchema,
  HANDOVER_COPILOT_PLANS_COLLECTION,
} from './handover-copilot.schema';
import type { StoredCopilotPlanDoc } from './handover-copilot.types';

const integration =
  process.env.MONGODB_INTEGRATION === 'true' ? describe : describe.skip;

integration(
  'HandoverCopilotRepository B01 atomicity & single ACTIVE plan on MongoDB replica set',
  () => {
    it('enforces exactly 1 ACTIVE plan across 8 concurrent writers, idempotency retry, and failed insert rollback', async () => {
      if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required');
      const databaseName = `copilot_b01_${randomUUID().replaceAll('-', '').slice(0, 22)}`;
      const connection = mongoose.createConnection(process.env.MONGODB_URI, {
        dbName: databaseName,
        autoIndex: false,
        serverSelectionTimeoutMS: 5000,
      });
      let createdDatabase = false;
      try {
        await connection.asPromise();
        const db = connection.db;
        if (!db || db.databaseName !== databaseName) {
          throw new Error('Wrong integration database');
        }
        createdDatabase = true;

        await db.createCollection(HANDOVER_COPILOT_PLANS_COLLECTION);
        const model = connection.model<StoredCopilotPlanDoc>(
          `continuum_handover_${HANDOVER_COPILOT_PLANS_COLLECTION}`,
          createHandoverCopilotPlanSchema(),
        );
        await model.createIndexes();

        const repository = new HandoverCopilotRepository(connection);
        const collection = db.collection(HANDOVER_COPILOT_PLANS_COLLECTION);
        const organizationId = new Types.ObjectId();
        const projectId = new Types.ObjectId();
        const handoverId = new Types.ObjectId();
        const revisionId = new Types.ObjectId();
        const actorId = new Types.ObjectId().toHexString();

        const makePlan = (
          idempotencyKey: string,
          overrides: Partial<
            Omit<StoredCopilotPlanDoc, '_id' | 'createdAt' | 'updatedAt'>
          > = {},
        ): Omit<StoredCopilotPlanDoc, '_id' | 'createdAt' | 'updatedAt'> => ({
          schemaVersion: 1,
          organizationId,
          projectId,
          handoverId,
          revisionId,
          revisionNumber: 1,
          assignmentVersion: 1,
          successorUserId: null,
          planVersion: 1,
          status: 'ACTIVE',
          idempotencyKey,
          generatedByUserId: actorId,
          generatedByRole: 'COORDINATOR',
          generatedAt: new Date(),
          configIdentity: {
            policyVersion: 'v1',
            generationMode: 'DETERMINISTIC',
            modelConfig: null,
            sagAssistUsed: false,
            g09Integrated: false,
          },
          evidenceDeps: [],
          evidenceFingerprint: 'a'.repeat(64),
          readingSteps: [],
          review: {
            status: 'NOT_REVIEWED',
            reviewedByUserId: null,
            reviewedAt: null,
            reviewNote: null,
            reviewedPlanVersion: null,
          },
          reviewHistory: [],
          ...overrides,
        });

        const countActive = () =>
          collection.countDocuments({
            organizationId,
            projectId,
            handoverId,
            status: 'ACTIVE',
          });

        // 1. 8 concurrent writers with 8 distinct idempotency keys -> exactly 1 ACTIVE, 7 SUPERSEDED
        const eightResults = await Promise.all(
          Array.from({ length: 8 }, (_, idx) =>
            repository.createPlanAndSupersedePrior(makePlan(`unique-${idx}`)),
          ),
        );
        expect(eightResults).toHaveLength(8);
        expect(await countActive()).toBe(1);
        expect(
          await collection.countDocuments({
            organizationId,
            projectId,
            handoverId,
            status: 'SUPERSEDED',
          }),
        ).toBe(7);

        // 2. Same idempotency key: concurrent race & direct repository retry after
        //    both prechecks missed must keep winner ACTIVE and return the winner!
        const [dupA, dupB] = await Promise.all([
          repository.createPlanAndSupersedePrior(makePlan('same-key-race')),
          repository.createPlanAndSupersedePrior(makePlan('same-key-race')),
        ]);
        expect(String(dupA._id)).toBe(String(dupB._id));
        expect(dupA.status).toBe('ACTIVE');
        expect(dupB.status).toBe('ACTIVE');
        expect(await countActive()).toBe(1);

        const retried = await repository.createPlanAndSupersedePrior(
          makePlan('same-key-race'),
        );
        expect(String(retried._id)).toBe(String(dupA._id));
        expect(retried.status).toBe('ACTIVE');
        expect(await countActive()).toBe(1);

        // 3. Failed insert inside transaction (schema/write error) must roll back
        //    updateMany so the prior ACTIVE plan remains ACTIVE (never 0 ACTIVE!).
        const winnerBeforeFailure = await collection.findOne({
          organizationId,
          projectId,
          handoverId,
          status: 'ACTIVE',
        });
        expect(winnerBeforeFailure).not.toBeNull();
        await expect(
          repository.createPlanAndSupersedePrior(
            makePlan('failing-insert', {
              evidenceFingerprint: 'NOT_A_VALID_SHA256',
            }),
          ),
        ).rejects.toThrow();

        expect(await countActive()).toBe(1);
        const winnerAfterFailure = await collection.findOne({
          organizationId,
          projectId,
          handoverId,
          status: 'ACTIVE',
        });
        expect(String(winnerAfterFailure?._id)).toBe(
          String(winnerBeforeFailure?._id),
        );
      } finally {
        if (createdDatabase && connection.db?.databaseName === databaseName) {
          await connection.dropDatabase();
        }
        await connection.close();
      }
    });
  },
);
