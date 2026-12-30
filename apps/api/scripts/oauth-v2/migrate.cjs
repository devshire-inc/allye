const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { Pool } = require('pg');

const root = path.resolve(__dirname, '../..');
const migration = path.join(root, 'scripts/migrations/20260908_tema2292_oauth_v2');
const lockName = 'allye:oauth-v2:migration:20260908';

function poolOptions(connectionString) {
  const url = new URL(connectionString);
  const loopback = ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(url.hostname);
  const rejectUnauthorized = process.env.OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false';
  return {
    connectionString,
    connectionTimeoutMillis: 10000,
    max: 2,
    ...(loopback ? {} : { ssl: { rejectUnauthorized } }),
  };
}

async function migrationSql(direction) {
  return fs.readFile(path.join(migration, `${direction}.sql`), 'utf8');
}

async function apply(client, direction) {
  try {
    await client.query(await migrationSql(direction));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function snapshot(client, schema = 'public') {
  const columns = (await client.query(`SELECT table_name,column_name,data_type,udt_name,is_nullable,column_default,character_maximum_length,datetime_precision
    FROM information_schema.columns WHERE table_schema=$1 AND table_name IN ('oauth_grants','oauth_provider_artifacts')
    ORDER BY table_name,ordinal_position`, [schema])).rows;
  const indexes = (await client.query(`SELECT i.tablename,i.indexname,replace(i.indexdef,$1,'public') AS definition,
      x.indisvalid,x.indisready,x.indislive
    FROM pg_indexes i
    JOIN pg_namespace n ON n.nspname=i.schemaname
    JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=i.indexname
    JOIN pg_index x ON x.indexrelid=c.oid
    WHERE i.schemaname=$1 AND i.tablename IN ('oauth_grants','oauth_provider_artifacts')
    ORDER BY i.tablename,i.indexname`, [schema])).rows;
  const constraints = (await client.query(`SELECT t.relname,c.conname,replace(pg_get_constraintdef(c.oid),$1 || '.', 'public.') AS definition
    FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=$1 AND t.relname IN ('oauth_grants','oauth_provider_artifacts') ORDER BY t.relname,c.conname`, [schema])).rows;
  return { columns, indexes, constraints };
}

async function verifySchemaWithClient(client) {
  const schema = `oauth_migration_check_${randomBytes(8).toString('hex')}`;
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}, public`);
    await apply(client, 'up');
    await client.query('SET search_path TO public');
    assert.deepEqual(await snapshot(client), await snapshot(client, schema), 'OAuth schema drift');
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.query('SET search_path TO public').catch(() => undefined);
    await client.query(`DROP TABLE IF EXISTS ${schema}.oauth_provider_artifacts`).catch(() => undefined);
    await client.query(`DROP TABLE IF EXISTS ${schema}.oauth_grants`).catch(() => undefined);
    await client.query(`DROP SCHEMA IF EXISTS ${schema}`).catch(() => undefined);
  }
}

async function verifySchema(pool) {
  const client = await pool.connect();
  try {
    await verifySchemaWithClient(client);
  } finally {
    client.release();
  }
}

async function migrateOAuthV2(pool) {
  const client = await pool.connect();
  let locked = false;
  let destroyConnection = false;
  try {
    await client.query("SET lock_timeout TO '30s'");
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [lockName]);
    locked = true;

    const prerequisites = (await client.query(`SELECT
      to_regclass('public.users') AS users,
      to_regclass('public.tenants') AS tenants`)).rows[0];
    if (!prerequisites.users || !prerequisites.tenants) {
      throw new Error('OAuth migration prerequisites are missing');
    }

    const state = (await client.query(`SELECT
      to_regclass('public.oauth_provider_artifacts') AS artifacts,
      to_regclass('public.oauth_grants') AS grants`)).rows[0];
    if (Boolean(state.artifacts) !== Boolean(state.grants)) {
      throw new Error('OAuth migration is partially applied');
    }

    let result = 'already-applied';
    if (!state.artifacts) {
      await apply(client, 'up');
      result = 'applied';
    }
    await verifySchemaWithClient(client);
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockName]);
      } catch {
        destroyConnection = true;
      }
    }
    client.release(destroyConnection);
  }
}

async function main() {
  const connectionString = process.env.OAUTH_DATABASE_URL;
  if (!connectionString) throw new Error('OAUTH_DATABASE_URL is required');
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.pathname.slice(1)) {
    throw new Error('OAUTH_DATABASE_URL must select a PostgreSQL database');
  }

  const pool = new Pool(poolOptions(connectionString));
  try {
    const result = await migrateOAuthV2(pool);
    console.log(`OAuth v2 migration: ${result}`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'OAuth migration failed');
    process.exitCode = 1;
  });
}

module.exports = { apply, migrateOAuthV2, poolOptions, snapshot, verifySchema };
