'use strict';

// File-level directives live in the leading comment block of a migration file:
//   -- allye:no-transaction
//   -- allye:statement-timeout=15min
//   -- allye:lock-timeout=5s

const DEFAULT_LOCK_TIMEOUT = '10s';
const DEFAULT_STATEMENT_TIMEOUT = '5min';
const TIMEOUT_PATTERN = /^\d+(ms|s|min|h)?$/;

function parseDirectives(sql, fileLabel = 'migration file') {
  const directives = {
    transaction: true,
    lockTimeout: DEFAULT_LOCK_TIMEOUT,
    statementTimeout: DEFAULT_STATEMENT_TIMEOUT,
  };
  for (const rawLine of sql.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    if (!line.startsWith('--')) break;
    const match = /^--\s*allye:([a-z-]+)(?:=(.*))?$/.exec(line);
    if (!match) continue;
    const [, name, rawValue] = match;
    const value = rawValue === undefined ? undefined : rawValue.trim();
    if (name === 'no-transaction' && value === undefined) {
      directives.transaction = false;
    } else if ((name === 'lock-timeout' || name === 'statement-timeout') && value && TIMEOUT_PATTERN.test(value)) {
      directives[name === 'lock-timeout' ? 'lockTimeout' : 'statementTimeout'] = value;
    } else {
      throw new Error(`${fileLabel}: invalid directive "${line}"`);
    }
  }
  return directives;
}

// Splits SQL into top-level statements, respecting quotes, dollar quotes and comments.
// Used only for -- allye:no-transaction files: a multi-statement query string is one implicit
// transaction in PostgreSQL, which would break CREATE INDEX CONCURRENTLY and friends.
function splitStatements(sql) {
  const statements = [];
  let current = '';
  let meaningful = false;
  let i = 0;
  const n = sql.length;
  const push = () => {
    if (meaningful) statements.push(current.trim());
    current = '';
    meaningful = false;
  };
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? n : end + 1;
      current += sql.slice(i, stop);
      i = stop;
    } else if (ch === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth += 1; j += 2; }
        else if (sql[j] === '*' && sql[j + 1] === '/') { depth -= 1; j += 2; }
        else j += 1;
      }
      if (depth > 0) throw new Error('Unterminated block comment');
      current += sql.slice(i, j);
      i = j;
    } else if (ch === "'" || ch === '"') {
      const escapeBackslash = ch === "'" && /[eE]$/.test(current) && !/[A-Za-z0-9_][eE]$/.test(current);
      let j = i + 1;
      for (;;) {
        if (j >= n) throw new Error('Unterminated quoted string');
        if (escapeBackslash && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      current += sql.slice(i, j);
      meaningful = true;
      i = j;
    } else if (ch === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag && !/[A-Za-z0-9_]$/.test(current)) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        if (end === -1) throw new Error(`Unterminated dollar-quoted string ${tag[0]}`);
        const stop = end + tag[0].length;
        current += sql.slice(i, stop);
        meaningful = true;
        i = stop;
      } else {
        current += ch;
        meaningful = true;
        i += 1;
      }
    } else if (ch === ';') {
      current += ch;
      i += 1;
      push();
    } else {
      current += ch;
      if (!/\s/.test(ch)) meaningful = true;
      i += 1;
    }
  }
  push();
  return statements;
}

const TRANSACTION_CONTROL = /^(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|END|ABORT|SAVEPOINT|RELEASE|PREPARE\s+TRANSACTION)\b/i;
const LEADING_COMMENTS = /^(\s+|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)*/;

// The runner wraps transactional files in its own BEGIN/COMMIT together with the ledger insert.
// A file that issues its own transaction control would silently break that atomicity.
// After splitting, a top-level statement can only start with BEGIN/END when it is transaction
// control (PL/pgSQL blocks are always inside dollar quotes).
function findTransactionControl(sql) {
  for (const statement of splitStatements(sql)) {
    const match = TRANSACTION_CONTROL.exec(statement.replace(LEADING_COMMENTS, ''));
    if (match) return match[1].replace(/\s+/g, ' ').toUpperCase();
  }
  return null;
}

module.exports = {
  DEFAULT_LOCK_TIMEOUT,
  DEFAULT_STATEMENT_TIMEOUT,
  findTransactionControl,
  parseDirectives,
  splitStatements,
};
