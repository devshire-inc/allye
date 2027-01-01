#!/usr/bin/env node
'use strict';

// The migration runner for the deploy workflows of the public repository (ALY-368 BR-09): the same commands as
// migrate.cjs, but it prints only migration ids, states and counts. An address, a user name or a text of the
// database never reaches the log; the full error stays in the Postgres log of the Supabase project.

const { main } = require('./migrate.cjs');

const FILE = String.raw`\d{12}_[a-z0-9_]+(?:\/[A-Za-z0-9_.-]+)?`;
const FILES = new RegExp(FILE, 'g');
const STATE = new RegExp(String.raw`^  (?:applied|pending|CHANGED|MISSING) +${FILE} \[(?:pre|post)\]`);
const KNOWN = [
  /^Ledger [a-z_.]+: (?:present|absent \(nothing applied yet; created on first apply\))$/,
  /^Created ledger [a-z_.]+$/,
  /^Summary: applied \d+, pending pre \d+, pending post \d+, changed \d+, missing \d+$/,
  new RegExp(String.raw`^Applying ${FILE} \[(?:pre|post)(?:, no-transaction)?\]$`),
  new RegExp(String.raw`^Verifying ${FILE} \(verify\.sql\)$`),
  /^  done in \d+ ms$/,
  /^No pending (?:pre|post|all) migrations\.$/,
  /^Applied \d+ file\(s\) for phase (?:pre|post|all)\.$/,
  /^No migrations in db\/migrations\.$/,
];

/** The part of a line that may be public, or null. A line it does not know is not shown. */
function publicLine(line) {
  if (KNOWN.some(pattern => pattern.test(line))) return line;
  const state = STATE.exec(line);
  if (state) return state[0];
  const files = line.startsWith('warning: ') && line.match(FILES);
  return files ? `warning about ${[...new Set(files)].join(', ')}` : null;
}

function publicError(error) {
  const text = error instanceof Error ? error.message : '';
  const state = /\(SQLSTATE ([0-9A-Z]{5})\)/.exec(text)?.[1];
  const code = /^[A-Z0-9_]{1,40}$/.test(error?.code ?? '') ? error.code : null;
  const facts = [...new Set(text.match(FILES))];
  if (state) facts.push(`SQLSTATE ${state}`);
  else if (code) facts.push(code);
  return `${facts.join(', ') || 'unknown error'}. The text is not shown in a public log: read the Postgres log of the Supabase project, or run "bun run db:migrate:status" from your own device.`;
}

if (require.main === module) {
  let hidden = 0;
  const log = text => {
    for (const line of String(text).split('\n')) {
      const shown = publicLine(line);
      if (shown === null) hidden += 1;
      else console.log(shown);
    }
  };
  // The step summary is public too and has the same details as the log, so it is not written.
  main(process.argv.slice(2), { ...process.env, GITHUB_STEP_SUMMARY: '' }, log)
    .then(code => { process.exitCode = code; })
    .catch(error => {
      console.error(`${process.env.GITHUB_ACTIONS === 'true' ? '::error title=DB migrations::' : ''}${publicError(error)}`);
      process.exitCode = 1;
    })
    .finally(() => { if (hidden) console.log(`${hidden} line(s) not shown in a public log.`); });
}

module.exports = { publicError, publicLine };
