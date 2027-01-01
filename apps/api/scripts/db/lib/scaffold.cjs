'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { FOLDER_PATTERN } = require('./discover.cjs');

function timestamp(date) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}`;
}

function scaffold(migrationsDir, slug, now = new Date()) {
  const id = `${timestamp(now)}_${slug}`;
  if (!slug || !FOLDER_PATTERN.test(id)) throw new Error('Slug must be snake_case: lowercase letters, digits and underscores');
  const folder = path.join(migrationsDir, id);
  if (fs.existsSync(folder)) throw new Error(`${folder} already exists`);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'README.md'), `# ${id}

## Purpose

TODO: what this migration changes and why (link the task).

## Rollout

- Phase pre (before the new build): additive, backward-compatible DDL only.
- Phase post (\`NN_<name>.post.sql\`, after the new build is healthy): data that the old build cannot read.
- Rollback: forward fix by default; \`down.sql\` is manual only (\`node scripts/db/migrate.cjs rollback ${id} --yes\`).
`);
  fs.writeFileSync(path.join(folder, '00_schema.sql'), `-- ${id}: phase pre, runs in its own transaction before the deploy.
-- Directives (optional, must be in this leading comment block):
--   -- allye:lock-timeout=10s   -- allye:statement-timeout=5min   -- allye:no-transaction
-- Paste the output of: bunx prisma migrate diff --from-schema-datamodel <base.prisma> --to-schema-datamodel prisma/schema.prisma --script
-- and harden it (precondition guards that RAISE EXCEPTION, ADD VALUE IF NOT EXISTS, ...).

`);
  fs.writeFileSync(path.join(folder, 'down.sql'), `-- ${id}: manual rollback only, never run by CI. Must undo every pre/post file of this folder.

`);
  return { id, folder };
}

module.exports = { scaffold, timestamp };
