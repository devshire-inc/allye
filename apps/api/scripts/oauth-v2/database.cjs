const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Pool } = require('pg');
const { testDatabaseUrl, seed } = require('./fixtures.cjs');
const { apply, migrateOAuthV2, snapshot, verifySchema } = require('./migrate.cjs');
const root = path.resolve(__dirname, '../..');

async function verifyInvalidIndexDetection(pool) {
  const index = 'oauth_provider_artifacts_model_uid_hash_key';
  await pool.query(`DROP INDEX ${index}`);
  await pool.query(`INSERT INTO oauth_provider_artifacts(model,id_hash,payload_ciphertext,uid_hash)
    VALUES ('Session',repeat('a',64),'cipher-a',repeat('c',64)),
           ('Session',repeat('b',64),'cipher-b',repeat('c',64))`);
  try {
    await assert.rejects(pool.query(`CREATE UNIQUE INDEX CONCURRENTLY ${index}
      ON oauth_provider_artifacts(model,uid_hash) WHERE uid_hash IS NOT NULL`));
    await assert.rejects(verifySchema(pool), /OAuth schema drift/);
  } finally {
    await pool.query(`DELETE FROM oauth_provider_artifacts WHERE id_hash IN (repeat('a',64),repeat('b',64))`);
    await pool.query(`DROP INDEX IF EXISTS ${index}`);
    await pool.query(`CREATE UNIQUE INDEX ${index}
      ON oauth_provider_artifacts(model,uid_hash) WHERE uid_hash IS NOT NULL`);
  }
  await verifySchema(pool);
}

async function main() {
  const connectionString = testDatabaseUrl();
  const command = process.argv[2];
  if (!['prepare', 'seed', 'check-migration'].includes(command)) throw new Error('Expected prepare, seed, or check-migration');
  if (command === 'prepare') {
    const adminUrl = new URL(connectionString);
    const database = adminUrl.pathname.slice(1);
    adminUrl.pathname = '/postgres';
    const admin = new Pool({ connectionString: adminUrl.href, connectionTimeoutMillis: 5000 });
    try {
      if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount) await admin.query(`CREATE DATABASE "${database}"`);
    } finally { await admin.end(); }
  }
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  try {
    await pool.query('SELECT 1');
    if (command === 'prepare') {
      await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
      const tables = await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname='public'`);
      if (tables.rowCount === 0) {
        const result = spawnSync(process.execPath, [path.join(root, 'node_modules/prisma/build/index.js'), 'db', 'push', '--skip-generate'], { cwd: root, env: { ...process.env, DATABASE_URL: connectionString }, stdio: 'inherit' });
        if (result.status !== 0) throw new Error('Disposable schema initialization failed');
      }
      const exists = (await pool.query(`SELECT to_regclass('public.oauth_grants') AS name`)).rows[0].name;
      if (exists && tables.rowCount === 0) await apply(pool, 'down');
      await migrateOAuthV2(pool);
    } else if (command === 'seed') {
      await seed(pool);
    } else {
      const before = await snapshot(pool);
      assert(before.columns.length > 0, 'OAuth migration must already be applied');
      await verifySchema(pool);
      await verifyInvalidIndexDetection(pool);
      await apply(pool, 'down');
      await apply(pool, 'up');
      assert.deepEqual(await snapshot(pool), before);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('CREATE TABLE oauth_rollback_probe(id text)');
        await assert.rejects(client.query('SELECT 1 / 0'));
        await client.query('ROLLBACK');
        assert.equal((await client.query(`SELECT to_regclass('public.oauth_rollback_probe') AS name`)).rows[0].name, null);
      } finally { client.release(); }
      await pool.query(`INSERT INTO audit_logs(id,action,entity,resource) VALUES('oauth-test-down-audit','OAUTH_GRANT_REVOKED','oauth_grant','http://127.0.0.1:35891/mcp')`);
      try { await assert.rejects(apply(pool, 'down'), /OAuth history/); }
      finally { await pool.query(`DELETE FROM audit_logs WHERE id='oauth-test-down-audit'`); }
    }
    console.log(`${command}: passed (isolated PostgreSQL)`);
  } finally { await pool.end(); }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { apply, snapshot };
