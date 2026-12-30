'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { healthUrl, releaseOf, waitForHealth } = require('./wait-for-health.cjs');

function outputFile() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'allye-health-')), 'out');
  fs.writeFileSync(file, '');
  return file;
}

const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('health URL comes from HEALTH_URL or the origin of OAUTH_ISSUER_URL', () => {
  assert.equal(healthUrl({ OAUTH_ISSUER_URL: 'https://api.allye.app/oauth/v2' }), 'https://api.allye.app/health');
  assert.equal(healthUrl({ HEALTH_URL: 'https://x.example/health', OAUTH_ISSUER_URL: 'https://y.example/o' }), 'https://x.example/health');
  assert.equal(healthUrl({}), null);
  assert.equal(releaseOf({ data: { status: 'ok', release: 'sha' } }), 'sha');
  assert.equal(releaseOf({ status: 'ok', release: 'sha2' }), 'sha2');
  assert.equal(releaseOf(null), undefined);
});

test('skips gracefully (exit 0, healthy=false, warning) when no URL can be derived', async () => {
  const out = outputFile();
  const logs = [];
  assert.equal(await waitForHealth({ GITHUB_OUTPUT: out, OAUTH_ISSUER_URL: '' }, { log: l => logs.push(l) }), 0);
  assert.equal(fs.readFileSync(out, 'utf8'), 'healthy=false\n');
  assert.match(logs.join('\n'), /::warning.*post-deploy migrations are skipped/);
});

test('waits until the new release is reported (enveloped payload)', async () => {
  const out = outputFile();
  const replies = [new Error('ECONNREFUSED'), response(200, { data: { status: 'ok', release: 'old' } }), response(503, null), response(200, { data: { status: 'ok', release: 'new' } })];
  let calls = 0;
  const code = await waitForHealth(
    { GITHUB_OUTPUT: out, OAUTH_ISSUER_URL: 'https://api.example/oauth/v2', EXPECTED_RELEASE: 'new', HEALTH_INTERVAL_SECONDS: '0' },
    {
      fetchImpl: async url => {
        assert.equal(url, 'https://api.example/health');
        const reply = replies[calls++];
        if (reply instanceof Error) throw reply;
        return reply;
      },
      sleep: async () => undefined,
      log: () => undefined,
    },
  );
  assert.equal(code, 0);
  assert.equal(calls, 4);
  assert.equal(fs.readFileSync(out, 'utf8'), 'healthy=true\n');
});

test('fails (exit 1, healthy=false) when the release never shows up before the timeout', async () => {
  const out = outputFile();
  const logs = [];
  const code = await waitForHealth(
    { GITHUB_OUTPUT: out, HEALTH_URL: 'https://api.example/health', EXPECTED_RELEASE: 'new', HEALTH_TIMEOUT_SECONDS: '0' },
    { fetchImpl: async () => response(200, { status: 'ok', release: 'old' }), sleep: async () => undefined, log: l => logs.push(l) },
  );
  assert.equal(code, 1);
  assert.equal(fs.readFileSync(out, 'utf8'), 'healthy=false\n');
  assert.match(logs.join('\n'), /::error.*did not report release new/);
});
