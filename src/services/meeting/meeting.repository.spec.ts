import { ServiceUnavailableException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Types } from 'mongoose';
import { MeetingRepository } from './meeting.repository';

describe('Meet disabled-infrastructure construction', () => {
  it('constructs without an IAM connection, but denies persistence access', async () => {
    const module = await Test.createTestingModule({
      providers: [MeetingRepository],
    }).compile();
    const repository = module.get(MeetingRepository);
    await expect(repository.find(new Types.ObjectId())).rejects.toThrow(
      ServiceUnavailableException,
    );
    await module.close();
  });
});

describe('Meet operation contention', () => {
  it('keeps retrying beyond the former one-second window and releases its own lease', async () => {
    jest.useFakeTimers();
    try {
      const id = new Types.ObjectId();
      const row = { _id: id };
      const collection = {
        findOneAndUpdate: jest.fn().mockResolvedValue(null),
        updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
      };
      for (let i = 0; i < 25; i++)
        collection.findOneAndUpdate.mockResolvedValueOnce(null);
      collection.findOneAndUpdate.mockResolvedValueOnce(row);
      const repository = new MeetingRepository({
        useDb: () => ({ db: { collection: () => collection } }),
      } as never);
      const result = repository.withLock(id, (current) =>
        Promise.resolve(current._id),
      );
      await jest.runAllTimersAsync();
      await expect(result).resolves.toEqual(id);
      expect(collection.findOneAndUpdate).toHaveBeenCalledTimes(26);
      expect(collection.updateOne).toHaveBeenCalledWith(
        expect.objectContaining({
          _id: id,
          operationOwner: expect.any(String) as unknown,
        }),
        { $set: { operationOwner: null, operationUntil: new Date(0) } },
      );
    } finally {
      jest.useRealTimers();
    }
  });
});
