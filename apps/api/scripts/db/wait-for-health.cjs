#!/usr/bin/env node
'use strict';

// Waits until the freshly deployed build answers GET /health with release === EXPECTED_RELEASE,
// so post-deploy migrations never run while the previous build is still serving traffic.
//
// Env:
//   HEALTH_URL            explicit health URL, or
//   OAUTH_ISSUER_URL      the API's OAuth issuer (existing workflow config); /health on its origin is used
//   EXPECTED_RELEASE      commit SHA stamped into the Railway variable APP_RELEASE_SHA before the deploy
//   HEALTH_TIMEOUT_SECONDS default 600; HEALTH_INTERVAL_SECONDS default 10
// Writes healthy=true|false to $GITHUB_OUTPUT. Exit codes: 0 healthy or skipped (no URL), 1 timeout.

const fs = require('node:fs');

function output(env, name, value) {
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function healthUrl(env) {
  if (env.HEALTH_URL) return new URL(env.HEALTH_URL).href;
  if (env.OAUTH_ISSUER_URL) return new URL('/health', new URL(env.OAUTH_ISSUER_URL).origin).href;
  return null;
}

function releaseOf(body) {
  if (!body || typeof body !== 'object') return undefined;
  if (typeof body.release === 'string') return body.release;
  if (body.data && typeof body.data.release === 'string') return body.data.release;
  return undefined;
}

async function waitForHealth(env = process.env, { fetchImpl = fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), log = console.log } = {}) {
  let url;
  try {
    url = healthUrl(env);
  } catch {
    url = null;
  }
  if (!url) {
    log('::warning title=DB migrations::No health URL could be derived (HEALTH_URL / OAUTH_ISSUER_URL empty); post-deploy migrations are skipped and stay pending until a later deploy.');
    output(env, 'healthy', 'false');
    return 0;
  }
  const expected = env.EXPECTED_RELEASE;
  if (!expected) throw new Error('EXPECTED_RELEASE is required');
  const timeoutMs = Number(env.HEALTH_TIMEOUT_SECONDS || 600) * 1000;
  const intervalMs = Number(env.HEALTH_INTERVAL_SECONDS || 10) * 1000;
  const deadline = Date.now() + timeoutMs;
  log(`Waiting for ${url} to report release ${expected}`);
  let last = 'no response yet';
  for (;;) {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(10000), headers: { accept: 'application/json' } });
      const body = await response.json().catch(() => null);
      const release = releaseOf(body);
      if (response.ok && release === expected) {
        log(`Healthy: ${url} reports release ${expected}`);
        output(env, 'healthy', 'true');
        return 0;
      }
      last = `HTTP ${response.status}, release ${release === undefined ? '(absent)' : release}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() >= deadline) break;
    log(`  not yet (${last})`);
    await sleep(intervalMs);
  }
  output(env, 'healthy', 'false');
  log(`::error title=DB migrations::${url} did not report release ${expected} within ${timeoutMs / 1000}s (last: ${last}). Post-deploy migrations were not applied; check the Railway deployment, then re-run the workflow.`);
  return 1;
}

if (require.main === module) {
  waitForHealth()
    .then(code => { process.exitCode = code; })
    .catch(error => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}

module.exports = { healthUrl, releaseOf, waitForHealth };
