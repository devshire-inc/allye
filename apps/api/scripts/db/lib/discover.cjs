'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { findTransactionControl, parseDirectives } = require('./directives.cjs');

const FOLDER_PATTERN = /^\d{12}_[a-z0-9]+(?:_[a-z0-9]+)*$/;
const STEP_PATTERN = /^(\d{2})_[a-z0-9]+(?:_[a-z0-9]+)*(\.post)?\.sql$/;
const RESERVED_SQL = new Set(['down.sql', 'verify.sql', 'inventory.sql']);

function checksum(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function phaseOf(fileName) {
  return fileName.endsWith('.post.sql') ? 'post' : 'pre';
}

function optionalFile(folderPath, name) {
  const file = path.join(folderPath, name);
  return fs.existsSync(file) ? file : null;
}

// Reads db/migrations and returns folders sorted by id, each with its executable steps sorted by name.
// Fails closed on anything that looks like a migration but does not follow the conventions.
function discover(migrationsDir) {
  if (!fs.existsSync(migrationsDir)) return [];
  const entries = fs.readdirSync(migrationsDir, { withFileTypes: true });
  const folders = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!FOLDER_PATTERN.test(entry.name)) {
      throw new Error(`Invalid migration folder name "${entry.name}" (expected YYYYMMDDHHmm_<snake_case_slug>)`);
    }
    const folderPath = path.join(migrationsDir, entry.name);
    const names = fs.readdirSync(folderPath).sort();
    if (!names.includes('README.md')) {
      throw new Error(`Migration ${entry.name} is missing README.md`);
    }
    const steps = [];
    for (const fileName of names) {
      if (!fileName.endsWith('.sql') || RESERVED_SQL.has(fileName)) continue;
      if (!STEP_PATTERN.test(fileName)) {
        throw new Error(`Invalid migration file name ${entry.name}/${fileName} (expected NN_<name>.sql or NN_<name>.post.sql)`);
      }
      const filePath = path.join(folderPath, fileName);
      const buffer = fs.readFileSync(filePath);
      const sql = buffer.toString('utf8');
      const label = `${entry.name}/${fileName}`;
      if (sql.trim() === '') throw new Error(`${label} is empty`);
      const directives = parseDirectives(sql, label);
      if (directives.transaction) {
        const control = findTransactionControl(sql);
        if (control) {
          throw new Error(`${label} contains transaction control (${control}); the runner manages transactions. Remove it or use -- allye:no-transaction`);
        }
      }
      steps.push({
        migrationId: entry.name,
        fileName,
        phase: phaseOf(fileName),
        path: filePath,
        sql,
        checksum: checksum(buffer),
        directives,
      });
    }
    if (steps.length === 0) throw new Error(`Migration ${entry.name} has no executable .sql files`);
    folders.push({
      id: entry.name,
      path: folderPath,
      steps,
      verify: optionalFile(folderPath, 'verify.sql'),
      down: optionalFile(folderPath, 'down.sql'),
      inventory: optionalFile(folderPath, 'inventory.sql'),
    });
  }
  return folders.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

module.exports = { FOLDER_PATTERN, STEP_PATTERN, checksum, discover, phaseOf };
