import {
  ConflictException,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Types, type Connection } from 'mongoose';
import { IAM_PERSISTENCE } from '../iam/infrastructure/persistence';
import {
  MEETING_COLLECTION,
  MEETING_DATABASE_NAME,
  type MeetingDocument,
} from './meeting.types';

@Injectable()
export class MeetingRepository {
  constructor(
    @Optional()
    @InjectConnection(IAM_PERSISTENCE.databaseName)
    private readonly connection?: Connection,
  ) {}

  private collection() {
    const db = this.connection?.useDb(MEETING_DATABASE_NAME, {
      useCache: true,
    }).db;
    if (!db)
      throw new ServiceUnavailableException({
        code: 'MEETING_UNAVAILABLE',
        message: 'Meeting persistence is unavailable.',
      });
    return db.collection<MeetingDocument>(MEETING_COLLECTION);
  }

  async insert(document: MeetingDocument): Promise<void> {
    await this.collection().insertOne(document);
  }
  async find(id: Types.ObjectId): Promise<MeetingDocument | null> {
    return this.collection().findOne({ _id: id });
  }
  findByRoom(roomName: string): Promise<MeetingDocument | null> {
    return this.collection().findOne({ roomName });
  }
  async list(
    organizationId: Types.ObjectId,
    projectId: Types.ObjectId,
    limit: number,
    afterId?: Types.ObjectId,
    status?: 'OPEN' | 'ENDED',
  ): Promise<MeetingDocument[]> {
    return this.collection()
      .find({
        organizationId,
        projectId,
        ...(status ? { status } : {}),
        ...(afterId ? { _id: { $lt: afterId } } : {}),
      })
      .sort({ _id: -1 })
      .limit(limit + 1)
      .toArray();
  }

  async withLock<T>(
    id: Types.ObjectId,
    action: (
      row: MeetingDocument,
      save: (changes: Partial<MeetingDocument>) => Promise<MeetingDocument>,
    ) => Promise<T>,
  ): Promise<T> {
    const owner = randomUUID();
    let row: MeetingDocument | null = null;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const now = new Date();
      row = await this.collection().findOneAndUpdate(
        { _id: id, operationUntil: { $lte: now } },
        {
          $set: {
            operationOwner: owner,
            operationUntil: new Date(now.getTime() + 60_000),
          },
        },
        { returnDocument: 'after' },
      );
      if (row) break;
      // Spread competing requests across instances instead of retrying in lockstep.
      await delay(
        Math.min(
          25 + Math.floor(Math.random() * 50),
          Math.max(0, deadline - Date.now()),
        ),
      );
    }
    if (!row)
      throw new ConflictException({
        code: 'MEETING_BUSY',
        message: 'The meeting is being updated. Please retry.',
      });
    const save = async (changes: Partial<MeetingDocument>) => {
      const updated = await this.collection().findOneAndUpdate(
        { _id: id, operationOwner: owner, operationUntil: { $gt: new Date() } },
        { $set: changes, $inc: { version: 1 } },
        { returnDocument: 'after' },
      );
      if (!updated)
        throw new ConflictException({
          code: 'MEETING_BUSY',
          message: 'Meeting operation expired. Please retry.',
        });
      return updated;
    };
    try {
      return await action(row, save);
    } finally {
      await this.collection().updateOne(
        { _id: id, operationOwner: owner },
        { $set: { operationOwner: null, operationUntil: new Date(0) } },
      );
    }
  }
}
