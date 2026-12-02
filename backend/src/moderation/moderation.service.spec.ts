jest.mock('@nestjs/config', () => ({
  ConfigService: class ConfigService {},
}));
jest.mock('@nestjs/mongoose', () => ({
  InjectModel: () => () => undefined,
}));
jest.mock('../ai/ai.service', () => ({
  AiService: class AiService {},
}));
jest.mock('../entries/entry.schema', () => ({
  Entry: class Entry {},
}));

import type { ConfigService } from '@nestjs/config';
import type { Model } from 'mongoose';
import { Types } from 'mongoose';
import type { AiService } from '../ai/ai.service';
import type { EntryDocument } from '../entries/entry.schema';
import { ModerationService } from './moderation.service';
import { classifyRedisFailure, isHeapPressure } from './moderation.utils';

describe('moderation queue safety checks', () => {
  it('skips queue work at or above the configured heap pressure threshold', () => {
    expect(isHeapPressure(84, 100)).toBe(false);
    expect(isHeapPressure(85, 100)).toBe(true);
  });

  it('classifies Redis OOM, timeout, and connection failures', () => {
    expect(
      classifyRedisFailure(
        new Error("OOM command not allowed when used memory > 'maxmemory'"),
      ),
    ).toBe('oom');
    expect(
      classifyRedisFailure(
        Object.assign(new Error('connect failed'), { code: 'ETIMEDOUT' }),
      ),
    ).toBe('timeout');
    expect(
      classifyRedisFailure(
        Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }),
      ),
    ).toBe('unavailable');
  });

  it('uses the shared moderation path for inline processing', async () => {
    const entry = { _id: new Types.ObjectId(), story: 'chai story' };
    const claim = jest.fn().mockReturnValue({
      exec: jest.fn().mockResolvedValue(entry),
    });
    const update = jest.fn().mockReturnValue({
      exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    });
    const entryModel = {
      findOneAndUpdate: claim,
      updateOne: update,
    } as unknown as Model<EntryDocument>;
    const analyzeStory = jest.fn().mockResolvedValue({
      ok: true,
      data: {
        decision: 'approved',
        reason: null,
        category: 'wholesome',
        caption: 'A perfect chai break.',
      },
      provider: 'mock',
      attempts: 1,
      latencyMs: 1,
      raw: '{}',
    });
    const aiService = { analyzeStory } as unknown as AiService;
    const config = { get: jest.fn() } as unknown as ConfigService;
    const service = new ModerationService(entryModel, aiService, config);

    await expect(service.processInline(entry._id.toString())).resolves.toEqual({
      status: 'approved',
    });

    expect(claim).toHaveBeenCalledTimes(1);
    expect(analyzeStory).toHaveBeenCalledWith(entry.story);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('does not run AI when the atomic claim is unavailable', async () => {
    const claim = jest.fn().mockReturnValue({
      exec: jest.fn().mockResolvedValue(null),
    });
    const entryModel = {
      findOneAndUpdate: claim,
      updateOne: jest.fn(),
    } as unknown as Model<EntryDocument>;
    const analyzeStory = jest.fn();
    const aiService = { analyzeStory } as unknown as AiService;
    const config = { get: jest.fn() } as unknown as ConfigService;
    const service = new ModerationService(entryModel, aiService, config);

    await expect(
      service.processInline(new Types.ObjectId().toString()),
    ).resolves.toEqual({
      skipped: 'entry_missing_or_claimed',
    });

    expect(analyzeStory).not.toHaveBeenCalled();
  });
});
