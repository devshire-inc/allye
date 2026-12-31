'use strict';

const { TestEnvironment } = require('jest-environment-node');
const { Pool } = require('pg');

/**
 * Gives every integration and e2e test file its own copy of the test database. Some files add triggers and checks that
 * other files do not expect, so in one shared database the result depended on the order of the files.
 * It acts only on a disposable loopback database whose name ends in _oauth_test (scripts/oauth-v2/fixtures.cjs has the
 * same rule) and only when DATABASE_URL and OAUTH_DATABASE_URL are the same address. Prepare that database first with
 * scripts/oauth-v2/database.cjs; no other program may be connected to it.
 */
const FOLDERS = /[\\/]src[\\/]test[\\/](integration|e2e)[\\/]/;

/** The address as a URL when both settings name the same disposable database, else null. */
function disposableDatabase(address, databaseUrl) {
  if (!address || address !== databaseUrl) return null;
  let url;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const local = ['postgres:', 'postgresql:'].includes(url.protocol) && ['127.0.0.1', '[::1]'].includes(url.hostname);
  return local && /^\/[a-z0-9_]+_oauth_test$/.test(url.pathname) ? url : null;
}

module.exports = class DatabaseEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    this.source = FOLDERS.test(context.testPath) ? disposableDatabase(process.env.OAUTH_DATABASE_URL, process.env.DATABASE_URL) : null;
  }

  async admin(sql) {
    const url = new URL(this.source);
    url.pathname = '/postgres';
    const pool = new Pool({ connectionString: url.href, connectionTimeoutMillis: 5000, max: 1 });
    try {
      await pool.query(sql);
    } finally {
      await pool.end();
    }
  }

  async setup() {
    await super.setup();
    if (!this.source) return;
    const original = this.source.pathname.slice(1);
    // Postgres cuts names at 63 characters.
    this.copy = `${original.slice(0, 20)}_${process.pid}_${Date.now()}_oauth_test`;
    await this.admin(`CREATE DATABASE "${this.copy}" TEMPLATE "${original}"`);
    const url = new URL(this.source);
    url.pathname = `/${this.copy}`;
    this.global.process.env.DATABASE_URL = url.href;
    this.global.process.env.OAUTH_DATABASE_URL = url.href;
  }

  async teardown() {
    if (this.copy) await this.admin(`DROP DATABASE IF EXISTS "${this.copy}" WITH (FORCE)`);
    await super.teardown();
  }
};
module.exports.disposableDatabase = disposableDatabase;
