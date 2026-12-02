import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Entry, EntryDocument } from '../entries/entry.schema';
import { ModerationService } from './moderation.service';
import { MODERATION_CLAIM_LEASE_MS } from './moderation.utils';

const RECOVERY_BATCH_SIZE = 100;

@Injectable()
export class ModerationRecoveryService {
  private readonly logger = new Logger(ModerationRecoveryService.name);

  constructor(
    @InjectModel(Entry.name) private readonly entryModel: Model<EntryDocument>,
    private readonly moderationService: ModerationService,
  ) {}

  @Cron('0 5 16 * * *', {
    name: 'recover-pending-stories',
    timeZone: 'Asia/Kolkata',
    waitForCompletion: true,
  })
  async recoverPendingStories() {
    this.logger.log('Starting pending-story recovery.');
    let scanned = 0;
    let enqueued = 0;
    let processedInline = 0;
    let failed = 0;
    let lastId: Types.ObjectId | undefined;
    const staleBefore = new Date(Date.now() - MODERATION_CLAIM_LEASE_MS);

    try {
      while (true) {
        const entries = await this.entryModel
          .find({
            status: 'pending_review',
            aiProcessedAt: null,
            $or: [
              { aiProcessingAt: null },
              { aiProcessingAt: { $lt: staleBefore } },
            ],
            ...(lastId ? { _id: { $gt: lastId } } : {}),
          })
          .select('_id')
          .sort({ _id: 1 })
          .limit(RECOVERY_BATCH_SIZE)
          .lean()
          .exec();

        if (entries.length === 0) break;

        for (const entry of entries) {
          lastId = entry._id;
          scanned += 1;
          try {
            if (await this.moderationService.enqueue(entry._id.toString())) {
              enqueued += 1;
            } else {
              await this.moderationService.processInline(entry._id.toString());
              processedInline += 1;
            }
          } catch {
            failed += 1;
          }
        }
      }

      this.logger.log(
        `Pending-story recovery finished: scanned=${scanned}, enqueued=${enqueued}, inline=${processedInline}, failed=${failed}.`,
      );
      if (failed > 0) {
        this.logger.warn(`Failed to recover ${failed} pending stories.`);
      }
    } catch (error) {
      this.logger.error(
        `Pending-story recovery failed after scanning ${scanned} entries.`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }
}
