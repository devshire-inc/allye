const { Pool } = require('pg');

function testDatabaseUrl() {
  const value = process.env.OAUTH_DATABASE_URL;
  if (!value || process.env.DATABASE_URL !== value) throw new Error('Explicit matching test database URLs are required');
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) || !/^\/[a-z0-9_]+_oauth_test$/.test(url.pathname)) {
    throw new Error('Refusing non-loopback or non-disposable database');
  }
  return value;
}

const ids = Object.freeze({ user: 'oauth-test-user-1', otherUser: 'oauth-test-user-2', plan: 'oauth-test-plan', tenantA: 'oauth-test-tenant-a', tenantB: 'oauth-test-tenant-b', teamA1: 'oauth-test-team-a1', teamA2: 'oauth-test-team-a2', teamB1: 'oauth-test-team-b1' });

async function seed(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [id, email, name] of [[ids.user, 'oauth-test-1@example.invalid', 'OAuth Test One'], [ids.otherUser, 'oauth-test-2@example.invalid', 'OAuth Test Two']]) {
      await client.query(`INSERT INTO users(id,email,name,type) VALUES($1,$2,$3,'enterprise') ON CONFLICT(id) DO NOTHING`, [id, email, name]);
    }
    await client.query(`INSERT INTO bko_plans(id,name,type) VALUES($1,'OAuth test free plan','free') ON CONFLICT(id) DO NOTHING`, [ids.plan]);
    for (const [id, name] of [[ids.tenantA, 'OAuth Tenant A'], [ids.tenantB, 'OAuth Tenant B']]) {
      await client.query(`INSERT INTO tenants(id,user_id,name,type,plan_id) VALUES($1,$2,$3,'enterprise',$4) ON CONFLICT(id) DO NOTHING`, [id, ids.user, name, ids.plan]);
      await client.query(`INSERT INTO tenant_users(id,tenant_id,user_id,email,name) VALUES($1,$2,$3,'oauth-test-1@example.invalid','OAuth Test One') ON CONFLICT(id) DO NOTHING`, [`${id}-member`, id, ids.user]);
    }
    for (const [id, tenant, name, prefix] of [[ids.teamA1, ids.tenantA, 'OAuth Team A1', 'OA1'], [ids.teamA2, ids.tenantA, 'OAuth Team A2', 'OA2'], [ids.teamB1, ids.tenantB, 'OAuth Team B1', 'OB1']]) {
      await client.query(`INSERT INTO teams(id,tenant_id,name,prefix) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING`, [id, tenant, name, prefix]);
      await client.query(`INSERT INTO team_members(id,user_id,team_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING`, [`${id}-member`, ids.user, id]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

function pool() { return new Pool({ connectionString: testDatabaseUrl(), connectionTimeoutMillis: 5000 }); }
module.exports = { ids, pool, seed, testDatabaseUrl };
