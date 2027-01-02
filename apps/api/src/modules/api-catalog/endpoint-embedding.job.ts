import { Injectable, type OnApplicationShutdown } from '@nestjs/common'
import { Cron } from '@nestjs/schedule'
import { LoggerService } from '../../common/logging/logger.service.js'
import { isAiBudgetRefusal } from '../embeddings/embeddings.service.js'
import { ApiCatalogRepository } from './infrastructure/api-catalog.repository.js'

export const ENDPOINT_EMBEDDING_BATCH = 50
/** Bounds one organization and one run; the rest follows the next day. */
export const ENDPOINT_EMBEDDING_MAX_BATCHES = 20
const MAX_RUN_MS = 30 * 60_000
/** Keeps the calls below the request limit of the provider, as the import does. */
const PAUSE_MS = 2_000
/** Failures in a row, over all organizations, that end the run: the provider is down. */
const MAX_FAILURES = 3

export interface EndpointEmbeddingRun {
  organizations: number
  embedded: number
  /** Organizations that stopped at their daily AI budget. */
  deferred: number
  failed: number
}

/**
 * Embeds the catalog endpoints an import left without an embedding (ALY-377 BR-06): an import stops at the daily AI
 * budget, and the budget starts again at 00:00 UTC. It is background work under the same budget. Each batch is claimed,
 * so two instances at once never pay for the same rows.
 */
@Injectable()
export class EndpointEmbeddingJob implements OnApplicationShutdown {
  private stopped = false

  constructor(private readonly catalog: ApiCatalogRepository) {}

  onApplicationShutdown(): void {
    this.stopped = true
  }

  async run(): Promise<EndpointEmbeddingRun> {
    const result: EndpointEmbeddingRun = { organizations: 0, embedded: 0, deferred: 0, failed: 0 }
    const endsAt = Date.now() + MAX_RUN_MS
    let failuresInRow = 0
    const over = () => this.stopped || Date.now() >= endsAt || failuresInRow >= MAX_FAILURES

    for (const tenantId of await this.catalog.listTenantsWithPendingEmbeddings()) {
      if (over()) break
      result.organizations += 1
      for (let batch = 0; batch < ENDPOINT_EMBEDDING_MAX_BATCHES && !over(); batch += 1) {
        const endpoints = await this.catalog.claimPendingEmbeddings(tenantId, ENDPOINT_EMBEDDING_BATCH)
        if (endpoints.length === 0) break
        try {
          result.embedded += await this.catalog.embedPendingEndpoints(tenantId, endpoints)
          failuresInRow = 0
        } catch (error) {
          if (isAiBudgetRefusal(error)) {
            result.deferred += 1
            break
          }
          result.failed += 1
          failuresInRow += 1
        }
        if (endpoints.length < ENDPOINT_EMBEDDING_BATCH) break
        await this.pause(PAUSE_MS)
      }
    }
    return result
  }

  /**
   * Once a day, more than an hour after the budget starts again: the job passes over rows younger than an hour, and an
   * import that stopped just before midnight must be in. Never throws out of the timer; logs counts or a code only.
   */
  @Cron('10 1 * * *', { timeZone: 'UTC' })
  async tick(): Promise<void> {
    try {
      const data = await this.run()
      LoggerService.logInfo('endpoint embedding job', { service: 'EndpointEmbeddingJob', method: 'tick', data: { ...data } })
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      try {
        LoggerService.logError('endpoint embedding job failed', {
          service: 'EndpointEmbeddingJob',
          method: 'tick',
          data: { code: typeof code === 'string' ? code : 'ENDPOINT_EMBEDDING_JOB_FAILED' },
        })
      } catch {
        // logging must never throw out of the timer either
      }
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}
