import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { LoggerService } from '../../common/logging/logger.service.js';
import { OAuthTransactionService } from './infrastructure/oauth-transaction.service.js';

const BATCH = 1000;
/** Bounds one run; the rest follows the next day. */
const MAX_BATCHES = 50;

/**
 * Removes the records of AI tool connections that expired more than 24 hours ago (ALY-337 BR-09, D-09). Every read already
 * asks for an end in the future, so nothing needs them any more; a record without an end stays. Each batch is its own
 * transaction and passes over rows another instance holds, so two instances at once are harmless.
 */
@Injectable()
export class OAuthArtifactCleanupService {
  constructor(private readonly tx: OAuthTransactionService) {}

  /** Returns how many records were removed. */
  async removeExpired(): Promise<number> {
    let removed = 0;
    for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
      // The column holds UTC without a zone
      const result = await this.tx.query(`DELETE FROM oauth_provider_artifacts WHERE (model,id_hash) IN (
        SELECT model,id_hash FROM oauth_provider_artifacts
        WHERE expires_at < (clock_timestamp() AT TIME ZONE 'UTC') - INTERVAL '24 hours'
        LIMIT $1 FOR UPDATE SKIP LOCKED)`, [BATCH]);
      const count = result.rowCount ?? 0;
      removed += count;
      if (count < BATCH) break;
    }
    return removed;
  }

  /** Once a day. Never throws out of the timer; logs the number or a code only. */
  @Cron('41 3 * * *', { timeZone: 'UTC' })
  async tick(): Promise<void> {
    try {
      const removed = await this.removeExpired();
      LoggerService.logInfo('oauth artifact cleanup', { service: 'OAuthArtifactCleanupService', method: 'tick', data: { removed } });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      try {
        LoggerService.logError('oauth artifact cleanup failed', {
          service: 'OAuthArtifactCleanupService',
          method: 'tick',
          data: { code: typeof code === 'string' ? code : 'OAUTH_ARTIFACT_CLEANUP_FAILED' },
        });
      } catch {
        // logging must never throw out of the timer either
      }
    }
  }
}
