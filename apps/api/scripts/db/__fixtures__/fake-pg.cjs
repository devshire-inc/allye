'use strict';

// In-memory stand-in for a pg client, just smart enough for the runner's query shapes:
// transactions (snapshot/restore), session advisory lock with lock_timeout, the ledger table,
// and "migration SQL" whose effects are recorded in state.executed.
//   FAIL_HERE in a statement  -> throws a syntax error (SQLSTATE 42601)
//   SLEEP_MS=<n> in a statement -> waits n ms before completing

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const clone = state => ({ ledger: state.ledger && state.ledger.map(row => ({ ...row })), executed: [...state.executed] });

function toMs(value) {
  const match = /^(\d+)(ms|s|min|h)?$/.exec(value || '');
  if (!match) return 0;
  const n = Number(match[1]);
  return { ms: n, s: n * 1000, min: n * 60000, h: n * 3600000 }[match[2] || 'ms'];
}

const ok = () => ({ rows: [], rowCount: 0, fields: [] });

class FakeServer {
  constructor() {
    this.state = { ledger: null, executed: [] };
    this.lockHolder = null;
    this.queries = [];
    this.bootstraps = 0;
  }

  client(name = 'client') {
    return new FakeClient(this, name);
  }

  get ledger() {
    return this.state.ledger;
  }

  get executed() {
    return this.state.executed;
  }
}

class FakeClient {
  constructor(server, name) {
    this.server = server;
    this.name = name;
    this.snapshot = null;
    this.readOnly = false;
    this.settings = {};
    this.localSettings = {};
  }

  endTransaction() {
    this.snapshot = null;
    this.readOnly = false;
    this.localSettings = {};
  }

  async query(text, params = []) {
    const server = this.server;
    const sql = text.trim();
    server.queries.push({ client: this.name, sql, params, inTransaction: this.snapshot !== null });
    let match;

    if (/^BEGIN\b/i.test(sql)) {
      this.snapshot = clone(server.state);
      this.readOnly = /READ ONLY/i.test(sql);
      return ok();
    }
    if (sql === 'COMMIT') { this.endTransaction(); return ok(); }
    if (sql === 'ROLLBACK') {
      if (this.snapshot) server.state = this.snapshot;
      this.endTransaction();
      return ok();
    }
    if ((match = /^SET LOCAL (\w+) = '([^']+)'$/.exec(sql))) { this.localSettings[match[1]] = match[2]; return ok(); }
    if ((match = /^SET (\w+) = '([^']+)'$/.exec(sql))) { this.settings[match[1]] = match[2]; return ok(); }
    if ((match = /^RESET (\w+)$/.exec(sql))) { delete this.settings[match[1]]; return ok(); }

    if (sql.includes('pg_advisory_lock(')) {
      const timeout = toMs(this.settings.lock_timeout);
      const started = Date.now();
      while (server.lockHolder && server.lockHolder !== this) {
        if (timeout && Date.now() - started >= timeout) {
          throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
        }
        await delay(2);
      }
      server.lockHolder = this;
      return { rows: [{ pg_advisory_lock: '' }], rowCount: 1 };
    }
    if (sql.includes('pg_advisory_unlock(')) {
      const held = server.lockHolder === this;
      if (held) server.lockHolder = null;
      return { rows: [{ pg_advisory_unlock: held }], rowCount: 1 };
    }

    if (sql.includes("to_regclass('allye_ops.schema_migrations')")) {
      return { rows: [{ present: server.state.ledger !== null }], rowCount: 1 };
    }
    if (sql.startsWith('/* allye:ledger-bootstrap */')) {
      server.bootstraps += 1;
      if (!server.state.ledger) server.state.ledger = [];
      return ok();
    }
    const missingLedger = () => Object.assign(new Error('relation "allye_ops.schema_migrations" does not exist'), { code: '42P01' });
    if (/^SELECT migration_id/.test(sql)) {
      if (!server.state.ledger) throw missingLedger();
      return { rows: server.state.ledger.map(row => ({ ...row })), rowCount: server.state.ledger.length };
    }
    if (/^INSERT INTO allye_ops\.schema_migrations/.test(sql)) {
      if (!server.state.ledger) throw missingLedger();
      const [migration_id, file_name, phase, checksum, applied_by, git_sha, duration_ms] = params;
      if (server.state.ledger.some(r => r.migration_id === migration_id && r.file_name === file_name)) {
        throw Object.assign(new Error('duplicate key value violates unique constraint "schema_migrations_pkey"'), { code: '23505' });
      }
      server.state.ledger.push({ migration_id, file_name, phase, checksum, applied_at: new Date(), applied_by, git_sha, duration_ms });
      return { rows: [], rowCount: 1 };
    }
    if (/^DELETE FROM allye_ops\.schema_migrations/.test(sql)) {
      const before = server.state.ledger.length;
      server.state.ledger = server.state.ledger.filter(row => row.migration_id !== params[0]);
      return { rows: [], rowCount: before - server.state.ledger.length };
    }

    // Anything else is migration / verify / inventory / down SQL.
    if ((match = /SLEEP_MS=(\d+)/.exec(sql))) await delay(Number(match[1]));
    if (sql.includes('FAIL_HERE')) {
      throw Object.assign(new Error('syntax error at or near "FAIL_HERE"'), { code: '42601', position: String(sql.indexOf('FAIL_HERE') + 1) });
    }
    if (this.readOnly) return { rows: [{ total: server.state.executed.length }], rowCount: 1, fields: [{ name: 'total' }] };
    server.state.executed.push(sql);
    return ok();
  }

  release() {
    this.released = true;
  }
}

module.exports = { FakeServer };
