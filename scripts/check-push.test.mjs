// Which checks a push needs. Stand-ins replace bun and python; each one only writes down its call.
// Run: node --test scripts/check-push.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'allye-push-'));
test.after(() => fs.rmSync(folder, { recursive: true, force: true }));

let count = 0;
const TOOLS = 'repo: bun run --silent node scripts/check-tools.mjs';
/** A clone whose origin/develop is the first commit; `files` are the change on top of it. */
function clone(files, { develop = true, fail = '' } = {}) {
  const base = path.join(folder, String(++count));
  const repo = path.join(base, 'repo');
  const bin = path.join(base, 'bin');
  const log = path.join(base, 'log');
  fs.mkdirSync(bin, { recursive: true });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  for (const name of ['bun', 'python3', 'node']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh
echo "$(basename "$PWD"): ${name} $*" >> "${log}"
[ "${name} $*" != "${fail}" ]
`, { mode: 0o755 });
  }
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: base, GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  for (const app of ['api', 'desktop', 'mcp', 'mcp-py', 'mobile', 'web']) write(`apps/${app}/package.json`, '{}');
  write('scripts/check-push.sh', fs.readFileSync(path.join(root, 'scripts/check-push.sh'), 'utf8'));
  write('scripts/check-push.test.mjs', '');
  git('init', '-q', '-b', 'work');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  if (develop) git('update-ref', 'refs/remotes/origin/develop', 'HEAD');
  for (const file of files) write(file, 'changed');
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'change');
  const script = (args = [], input = '') => spawnSync('bash', ['scripts/check-push.sh', ...args], { cwd: repo, env, input, encoding: 'utf8' });
  const sha = git('rev-parse', 'HEAD');
  return {
    check: () => script(),
    push: () => script(['verify'], `refs/heads/work ${sha} refs/heads/work ${'0'.repeat(40)}\n`),
    parts: () => script(['parts', 'HEAD^']).stdout.split('\n').filter(Boolean),
    apps: () => [...new Set(fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(line => line && line !== TOOLS).map(line => line.split(':')[0]) : [])].sort(),
    // Every check first asks for the versions of Node and Bun, in the root.
    calls: () => fs.readFileSync(log, 'utf8'),
  };
}

// repo: the tests of scripts/, which run in the root.
const EVERY = ['api', 'desktop', 'mcp', 'mcp-py', 'repo', 'web'];
for (const [files, apps] of [
  [['apps/api/src/a.ts'], ['api']],
  [['apps/api/docs/a.md'], ['api']],
  [['apps/mcp/src/a.ts'], ['mcp']],
  [['apps/mcp/Dockerfile'], ['mcp']],
  [['apps/mcp/package.json'], ['mcp', 'repo']],
  // The Python recorder writes the contract and its tests read it; the TypeScript tests read a fixture of Python.
  [['apps/mcp/contract/calls.json'], ['mcp', 'mcp-py']],
  [['apps/mcp-py/tests/fixtures/a.json'], ['mcp', 'mcp-py']],
  [['apps/mcp-py/allye_mcp/a.py'], ['mcp-py']],
  [['apps/web/src/a.ts'], ['web']],
  [['apps/web/package.json'], ['repo', 'web']],
  [['apps/desktop/src-electron/a.ts'], ['desktop', 'repo', 'web']],
  [['apps/mobile/package.json'], ['repo']],
  ...['package.json', 'bun.lock', 'bunfig.toml', '.node-version', 'tsconfig.base.json', 'turbo.json', 'eslint.config.js', 'scripts/check-tools.mjs', 'scripts/patches/a.patch', '.github/workflows/api-hml.yml', 'packages/a/index.ts']
    .map(file => [[file], EVERY]),
  [['.dockerignore'], ['api', 'mcp', 'repo']],
  [['.railwayignore'], ['api', 'mcp', 'repo']],
  [['scripts/a.sh'], ['repo']],
  [['apps/api/src/a.ts', 'apps/web/src/a.ts', 'docs/a.md'], ['api', 'web']],
]) {
  test(`${files.join(' and ')}: checks ${apps.join(' and ')}, then the push passes`, () => {
    const c = clone(files);
    assert.equal(c.push().status, 1, 'refused before the check');
    const r = c.check();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(c.apps(), apps);
    assert.equal(c.push().status, 0);
    // check.yml asks for the same parts.
    const folders = { scripts: 'repo' };
    assert.deepEqual(c.parts().map(part => folders[part] ?? part).sort(), apps);
  });
}

test('only docs: the push passes without a check', () => {
  const c = clone(['docs/a.md', 'README.md', 'apps/mcp/docs/a.md', 'apps/mcp/README.md', 'apps/mcp-py/docs/a.md', 'apps/mcp-py/README.md']);
  assert.equal(c.push().status, 0);
  assert.deepEqual(c.apps(), []);
});

test('without origin/develop every part is checked, the web app with its whole suite', () => {
  const c = clone(['docs/a.md'], { develop: false });
  assert.equal(c.push().status, 1);
  assert.equal(c.check().status, 0);
  assert.deepEqual(c.apps(), EVERY);
  assert.match(c.calls(), /^web: bun run test$/m);
  assert.match(c.calls(), /^repo: bun run --silent node scripts\/check-tools\.mjs --repository$/m);
  assert.match(c.calls(), /^repo: bun run --silent node --test scripts\/.*check-push\.test\.mjs/m);
});

test('the MCP server: lint, types, tests and build, and each one that fails refuses the push', () => {
  const c = clone(['apps/mcp/src/a.ts']);
  assert.equal(c.check().status, 0);
  const commands = ['bun run lint', 'bun run typecheck', 'bun run test', 'bun run build'];
  assert.deepEqual(c.calls().split('\n').filter(line => line.startsWith('mcp: ')), commands.map(command => `mcp: ${command}`));
  for (const fail of commands) {
    const broken = clone(['apps/mcp/src/a.ts'], { fail });
    assert.notEqual(broken.check().status, 0, fail);
    assert.equal(broken.push().status, 1, fail);
  }
});

test('a check that fails in one part, also not the last one, refuses the push', () => {
  for (const fail of [TOOLS.slice('repo: '.length), 'bun run build', 'bun run test:unit', 'bun run lint', 'bun run compile', 'python3 -m flake8 allye_mcp tests', 'bun run --silent node scripts/check-tools.mjs --repository']) {
    const c = clone(['scripts/a.sh', 'apps/api/src/a.ts', 'apps/desktop/src-electron/a.ts', 'apps/mcp-py/allye_mcp/a.py', 'apps/web/src/a.ts'], { fail });
    assert.notEqual(c.check().status, 0, fail);
    assert.equal(c.push().status, 1, fail);
  }
});
