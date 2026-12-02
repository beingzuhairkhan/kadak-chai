jest.mock('@nestjs/mongoose', () => ({
  InjectModel: () => () => undefined,
}));
jest.mock('@nestjs/schedule', () => ({
  Cron: () => () => undefined,
  CronExpression: { EVERY_5_MINUTES: '0 */5 * * * *' },
}));
jest.mock('../entries/entry.schema', () => ({
  Entry: class Entry {},
}));
jest.mock('./moderation.service', () => ({
  ModerationService: class ModerationService {},
}));

import { Logger } from '@nestjs/common';
import { Model, Types } from 'mongoose';
import type { EntryDocument } from '../entries/entry.schema';
import { ModerationRecoveryService } from './moderation-recovery.service';
import { ModerationService } from './moderation.service';

function makeQuery(entries: Array<{ _id: Types.ObjectId }>) {
  const query = {
    select: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(entries),
  };
  return query;
}

describe('ModerationRecoveryService', () => {
  it('scans pending entries in keyset batches and re-enqueues each one', async () => {
    const firstBatch = Array.from({ length: 100 }, () => ({
      _id: new Types.ObjectId(),
    }));
    const secondBatch = [{ _id: new Types.ObjectId() }];
    const find = jest
      .fn()
      .mockReturnValueOnce(makeQuery(firstBatch))
      .mockReturnValueOnce(makeQuery(secondBatch))
      .mockReturnValueOnce(makeQuery([]));
    const entryModel = { find } as unknown as Model<EntryDocument>;
    const enqueue = jest.fn().mockResolvedValue(true);
    const moderationService = {
      enqueue,
    } as unknown as ModerationService;
    const recoveryService = new ModerationRecoveryService(
      entryModel,
      moderationService,
    );

    await recoveryService.recoverPendingStories();

    expect(find).toHaveBeenCalledTimes(3);
    expect(find).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        status: 'pending_review',
        aiProcessedAt: null,
        _id: { $gt: firstBatch[99]._id },
      }),
    );
    expect(enqueue).toHaveBeenCalledTimes(101);
  });

  it('uses inline moderation when enqueueing fails and continues through the batch', async () => {
    const entries = [
      { _id: new Types.ObjectId() },
      { _id: new Types.ObjectId() },
    ];
    const find = jest
      .fn()
      .mockReturnValueOnce(makeQuery(entries))
      .mockReturnValueOnce(makeQuery([]));
    const entryModel = { find } as unknown as Model<EntryDocument>;
    const enqueue = jest
      .fn()
      .mockRejectedValueOnce(new Error('Redis unavailable'))
      .mockResolvedValueOnce(false);
    const processInline = jest.fn().mockResolvedValue({ status: 'approved' });
    const moderationService = {
      enqueue,
      processInline,
    } as unknown as ModerationService;
    const recoveryService = new ModerationRecoveryService(
      entryModel,
      moderationService,
    );

    await recoveryService.recoverPendingStories();

    expect(processInline).toHaveBeenCalledTimes(1);
    expect(processInline).toHaveBeenCalledWith(entries[1]._id.toString());
  });

  it('logs database failures without rejecting the scheduled execution', async () => {
    const query = makeQuery([]);
    query.exec.mockRejectedValue(new Error('database unavailable'));
    const entryModel = {
      find: jest.fn().mockReturnValue(query),
    } as unknown as Model<EntryDocument>;
    const enqueue = jest.fn();
    const moderationService = {
      enqueue,
    } as unknown as ModerationService;
    const recoveryService = new ModerationRecoveryService(
      entryModel,
      moderationService,
    );
    const errorLog = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    await expect(
      recoveryService.recoverPendingStories(),
    ).resolves.toBeUndefined();

    expect(errorLog).toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    errorLog.mockRestore();
  });
});
