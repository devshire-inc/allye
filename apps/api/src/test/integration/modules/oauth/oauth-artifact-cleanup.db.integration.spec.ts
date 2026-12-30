import { randomBytes } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { OAuthTransactionService } from '../../../../modules/oauth/infrastructure/oauth-transaction.service.js';
import { OAuthArtifactCleanupService } from '../../../../modules/oauth/oauth-artifact-cleanup.service.js';
import { describeDb } from '../projects/projects-db.harness.js';

const { testDatabaseUrl } = require('../../../../../scripts/oauth-v2/fixtures.cjs');

/** ALY-337 AC-13 on real PostgreSQL: which records go is decided by the database. Needs the disposable database. */
describeDb('daily cleanup of AI tool connection records (ALY-337 AC-13)', () => {
  const model = `cleanup-${randomBytes(4).toString('hex')}`;
  let pool: Pool;
  let tx: OAuthTransactionService;
  let cleanup: OAuthArtifactCleanupService;
  let info: jest.SpyInstance;

  beforeAll(() => {
    pool = new Pool({ connectionString: testDatabaseUrl() });
    tx = new OAuthTransactionService(new ConfigService({ OAUTH_DATABASE_URL: testDatabaseUrl() }));
    cleanup = new OAuthArtifactCleanupService(tx);
  });
  beforeEach(() => { info = jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined); });
  afterEach(async () => {
    jest.restoreAllMocks();
    await pool.query('DELETE FROM oauth_provider_artifacts WHERE model=$1', [model]);
  });
  afterAll(async () => {
    await tx.onModuleDestroy();
    await pool.end();
  });

  /** `count` records whose end is `age` ago; null has no end. */
  const add = (name: string, age: string | null, count = 1) =>
    pool.query(`INSERT INTO oauth_provider_artifacts(model,id_hash,payload_ciphertext,expires_at)
      SELECT $1, $2 || n, 'sealed', (clock_timestamp() AT TIME ZONE 'UTC') - $3::interval FROM generate_series(1,$4::int) n`, [model, name, age, count]);
  const left = async () =>
    (await pool.query<{ id: string }>('SELECT trim(id_hash) AS id FROM oauth_provider_artifacts WHERE model=$1 ORDER BY 1', [model])).rows.map((row) => row.id);

  it('removes what expired more than 24 hours ago, keeps the rest and logs only the number', async () => {
    await add('old-', '24 hours 1 minute', 2001); // more than two batches
    await add('recent-', '23 hours 59 minutes');
    await add('valid-', '-1 hour');
    await add('endless-', null);

    await cleanup.tick();

    expect(await left()).toEqual(['endless-1', 'recent-1', 'valid-1']);
    expect(info.mock.calls).toEqual([['oauth artifact cleanup', { service: 'OAuthArtifactCleanupService', method: 'tick', data: { removed: 2001 } }]]);
  });

  it('two instances at once: a record the other one holds is passed over, without waiting', async () => {
    await add('held-', '2 days');
    await add('free-', '2 days');
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`SELECT 1 FROM oauth_provider_artifacts WHERE model=$1 AND id_hash='held-1' FOR UPDATE`, [model]);
      expect(await cleanup.removeExpired()).toBe(1);
      expect(await left()).toEqual(['held-1']);
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  });

  it('stops after 50 batches, and the rest follows the next day', async () => {
    const query = jest.fn(async () => ({ rowCount: 1000 }));
    expect(await new OAuthArtifactCleanupService({ query } as never).removeExpired()).toBe(50_000);
    expect(query).toHaveBeenCalledTimes(50);
  });

  it('a failure never leaves the timer, and only a code is logged', async () => {
    const error = jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
    const failing = { query: async () => { throw Object.assign(new Error('row text'), { code: '57014' }); } };
    await expect(new OAuthArtifactCleanupService(failing as never).tick()).resolves.toBeUndefined();
    expect(error.mock.calls).toEqual([['oauth artifact cleanup failed', { service: 'OAuthArtifactCleanupService', method: 'tick', data: { code: '57014' } }]]);
  });
});
