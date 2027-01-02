/** ALY-377 BR-06: the daily job that embeds the endpoints an import left without an embedding. */
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { ENDPOINT_EMBEDDING_BATCH, ENDPOINT_EMBEDDING_MAX_BATCHES, EndpointEmbeddingJob } from '../../../../modules/api-catalog/endpoint-embedding.job.js';
import { TenantEmbeddingCapHttpException } from '../../../../modules/llm/infrastructure/ai-budget.js';

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `e${i}`, path: '/x', method: 'get', tags: [], deprecated: false }));

function build(pending: Record<string, number>) {
  const catalog = {
    listTenantsWithPendingEmbeddings: jest.fn(async () => Object.keys(pending)),
    claimPendingEmbeddings: jest.fn(async (tenantId: string, limit: number) => {
      const n = Math.min(limit, pending[tenantId]);
      pending[tenantId] -= n;
      return rows(n);
    }),
    embedPendingEndpoints: jest.fn(async (_tenantId: string, endpoints: unknown[]) => endpoints.length),
  };
  const job = new EndpointEmbeddingJob(catalog as never);
  jest.spyOn(job as unknown as { pause: () => Promise<void> }, 'pause').mockResolvedValue(undefined);
  const batchesOf = (tenantId: string) => catalog.embedPendingEndpoints.mock.calls.filter(([id]) => id === tenantId).length;
  return { catalog, job, batchesOf };
}

describe('EndpointEmbeddingJob (ALY-377 BR-06)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('embeds every organization in batches, at most a fixed number of batches each', async () => {
    const { job, batchesOf } = build({ a: 120, b: 10, c: ENDPOINT_EMBEDDING_BATCH * (ENDPOINT_EMBEDDING_MAX_BATCHES + 5) });
    const max = ENDPOINT_EMBEDDING_BATCH * ENDPOINT_EMBEDDING_MAX_BATCHES;
    await expect(job.run()).resolves.toEqual({ organizations: 3, embedded: 130 + max, deferred: 0, failed: 0 });
    expect([batchesOf('a'), batchesOf('b'), batchesOf('c')]).toEqual([3, 1, ENDPOINT_EMBEDDING_MAX_BATCHES]);
  });

  it('an organization over its daily AI budget stops; the next one goes on', async () => {
    const { job, catalog, batchesOf } = build({ a: 200, b: 10 });
    catalog.embedPendingEndpoints.mockImplementation(async (tenantId, endpoints) => {
      if (tenantId === 'a') throw new TenantEmbeddingCapHttpException(new Date());
      return endpoints.length;
    });
    await expect(job.run()).resolves.toEqual({ organizations: 2, embedded: 10, deferred: 1, failed: 0 });
    expect(batchesOf('a')).toBe(1);
  });

  it('a failed batch is passed over; three failures in a row end the run', async () => {
    const one = build({ a: 120 });
    one.catalog.embedPendingEndpoints.mockRejectedValueOnce(new Error('x'));
    await expect(one.job.run()).resolves.toEqual({ organizations: 1, embedded: 70, deferred: 0, failed: 1 });

    const down = build({ a: 1000, b: 1000 });
    down.catalog.embedPendingEndpoints.mockRejectedValue(new Error('x'));
    await expect(down.job.run()).resolves.toEqual({ organizations: 1, embedded: 0, deferred: 0, failed: 3 });
  });

  it('stops when the process shuts down', async () => {
    const { job, catalog } = build({ a: 1000 });
    catalog.embedPendingEndpoints.mockImplementation(async (_tenantId, endpoints) => {
      job.onApplicationShutdown();
      return endpoints.length;
    });
    await expect(job.run()).resolves.toMatchObject({ embedded: ENDPOINT_EMBEDDING_BATCH });
  });

  it('the timer never throws and logs no message of an error', async () => {
    const { job, catalog } = build({ a: 1 });
    const error = jest.spyOn(LoggerService, 'logError').mockImplementation(() => {
      throw new Error('logger down');
    });
    catalog.listTenantsWithPendingEmbeddings.mockRejectedValue(new Error('secret text'));
    await expect(job.tick()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret text');
  });
});
