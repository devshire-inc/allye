// One Node, one Bun and one lockfile, with stand-in repositories. Needs bun and npm on PATH.
// Run: node --test scripts/check-tools.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const manifest = JSON.parse(read('package.json'));
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'allye-tools-'));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
const { npm_config_user_agent: _, ...clean } = process.env;

let count = 0;
/** A repository with this check, the real settings of Bun, no dependency, and `files` on top. */
function repo(files = {}, changes = {}) {
  const cwd = path.join(base, String(++count));
  const { packageManager, devEngines } = manifest;
  const all = {
    'scripts/check-tools.mjs': read('scripts/check-tools.mjs'),
    '.node-version': read('.node-version'),
    'bunfig.toml': read('bunfig.toml'),
    'package.json': JSON.stringify({ name: 'copy', private: true, workspaces: ['apps/*'], packageManager, devEngines, scripts: { preinstall: manifest.scripts.preinstall, show: 'node -p process.env.MARKER' }, ...changes }),
    'apps/api/package.json': JSON.stringify({ name: 'api', version: '1.0.0', scripts: { show: 'node -p process.env.MARKER' } }),
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), text);
  }
  const run = (command, args, env = {}, folder = '.') => {
    const r = spawnSync(command, args, { cwd: path.join(cwd, folder), env: { ...clean, ...env }, encoding: 'utf8' });
    assert.equal(r.error, undefined);
    return { status: r.status, out: r.stdout + r.stderr };
  };
  return { cwd, run, check: (args = [], env = {}) => run(process.execPath, ['scripts/check-tools.mjs', ...args], env) };
}
const NODE = read('.node-version').trim();
const BUN = manifest.packageManager.slice('bun@'.length);

test('the versions are exact, and only one file has each', () => {
  assert.match(NODE, /^\d+\.\d+\.\d+$/);
  assert.match(BUN, /^\d+\.\d+\.\d+$/);
  assert.equal(process.versions.node.split('.')[0], NODE.split('.')[0], 'this test runs on the Node of the repository');
});

test('an install with the right tools passes, with another Node major or Bun version it stops and names the right one', () => {
  assert.equal(repo().check([], { npm_config_user_agent: `bun/${BUN} npm/? node/v${NODE}` }).status, 0);
  const node = repo({ '.node-version': '25.1.0\n' }).check();
  assert.equal(node.status, 1);
  assert.match(node.out, /needs Node 25\.1\.0, this is Node .*Run: mise install/);

  const other = repo({}, { packageManager: 'bun@1.4.9', dependencies: { api: 'workspace:*' } });
  const bun = other.run('bun', ['install']);
  assert.notEqual(bun.status, 0);
  assert.ok(bun.out.includes(`needs Bun 1.4.9, this is bun ${BUN}. Run: mise install`), bun.out);
});

test('npm install stops before it installs anything and names Bun, also inside an app', () => {
  for (const folder of ['.', 'apps/api']) {
    const copy = repo();
    const r = copy.run('npm', ['install', '--offline', '--no-audit', '--no-fund'], { npm_config_cache: path.join(copy.cwd, 'cache') }, folder);
    assert.notEqual(r.status, 0, folder);
    assert.match(r.out, /bun/i, folder);
    for (const made of ['node_modules', 'apps/api/node_modules', 'package-lock.json', 'apps/api/package-lock.json']) assert.ok(!fs.existsSync(path.join(copy.cwd, made)), `${folder}: ${made}`);
  }
  assert.match(repo().check([], { npm_config_user_agent: 'npm/10.9.2 node/v26.15.1 linux x64' }).out, new RegExp(`needs Bun ${BUN.replaceAll('.', '\\.')}, this is npm 10\\.9\\.2`));
});

test('a local .env does not reach the scripts of the root or of an app', () => {
  const copy = repo({ '.env': 'MARKER=root-value\n', 'apps/api/.env': 'MARKER=api-value\n' });
  for (const args of [['run', 'show'], ['run', '--cwd', 'apps/api', 'show'], ['run', '--filter', 'api', 'show']]) {
    const r = copy.run('bun', args);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /undefined/, args.join(' '));
    assert.doesNotMatch(r.out, /(root|api)-value/, args.join(' '));
  }
  assert.match(copy.run('bun', ['-p', 'process.env.MARKER']).out, /undefined/, 'bunfig.toml switches it off for Bun itself');
});

test('no script starts a program on the Bun runtime, which would read the .env of its folder', () => {
  for (const file of ['package.json', ...fs.readdirSync(path.join(root, 'apps')).map(app => `apps/${app}/package.json`).filter(item => fs.existsSync(path.join(root, item)))]) {
    for (const [name, command] of Object.entries(JSON.parse(read(file)).scripts ?? {})) {
      assert.doesNotMatch(command, /--bun\b|\bbunx\b|\bbun\s+(?!run\b|install\b)/, `${file}: ${name}`);
    }
  }
});

test('install scripts run only for the packages of this list', () => {
  // The engines of Prisma, the Railway command and Electron download their program in it. The scripts of prisma,
  // @prisma/client, esbuild, @swc/core and workerd only check or speed up what the lockfile already brings.
  assert.deepEqual(manifest.trustedDependencies, ['@prisma/engines', '@railway/cli', 'electron']);
  assert.deepEqual(Object.keys(manifest.patchedDependencies), ['fd-slicer@1.1.0'], 'without it Electron is not unpacked on Node 26');
});

test('a missing program of an install script is named; a package that is not installed is not missed', () => {
  assert.equal(repo().check(['--installed']).status, 0);
  const packages = { 'node_modules/@prisma/client/package.json': '{}', 'node_modules/prisma/package.json': '{}', 'node_modules/electron/package.json': '{}' };
  const missing = repo(packages).check(['--installed']);
  assert.equal(missing.status, 1);
  assert.match(missing.out, /@prisma\/engines/);
  assert.match(missing.out, /install script of electron/);
  assert.equal(repo({ ...packages, 'node_modules/.prisma/client/schema.prisma': '', 'node_modules/electron/path.txt': 'electron', 'node_modules/electron/dist/electron': '' }).check(['--installed']).status, 0);
});

/** Runs the check of the whole repository with these files added. */
function scan(files) {
  const copy = repo(files);
  assert.equal(copy.run('git', ['init', '-q']).status, 0);
  return copy.check(['--repository']);
}

test('the repository sets a Node or Bun version nowhere else', () => {
  const right = scan({
    'Dockerfile': `FROM oven/bun:${BUN}-slim@sha256:1 AS bun\nFROM node:${NODE}-slim@sha256:2\n`,
    '.github/workflows/a.yml': `container: node:${NODE}-slim\nsteps:\n  - with:\n      node-version-file: .node-version\n      bun-version-file: package.json\n  - run: node -e 'require("node:fs")'\n`,
    'README.md': `Node ${NODE} and Bun ${BUN}, or Node 26. Electron 33 ships Node 20.\n`,
    'mise.toml': read('mise.toml'),
    'apps/mcp-py/Dockerfile': 'FROM python:3.12-slim\n',
  });
  assert.equal(right.status, 0, right.out);
  for (const [file, text] of [
    ['apps/api/package-lock.json', '{}'], ['yarn.lock', ''], ['apps/web/bun.lock', '{}'], ['apps/api/.node-version', '26.15.1'], ['.nvmrc', '26'],
    ['apps/web/package.json', '{"engines":{"node":">=26"}}'], ['apps/web/package.json', '{"packageManager":"bun@1.5.0"}'], ['apps/web/package.json', '{"volta":{"node":"26.15.1"}}'],
    ['mise.toml', '[tools]\nnode = "26.15.1"\n'],
    ['.github/workflows/a.yml', 'steps:\n  - with:\n      node-version: 22\n'], ['.github/workflows/a.yml', 'steps:\n  - with: \n      node-version-file: "apps/api/package.json" # old\n'],
    ['.github/workflows/a.yml', 'steps:\n  - with:\n      bun-version: 1.5.0\n'],
    ['.github/workflows/a.yml', 'jobs:\n  a:\n    container: node:22\n'], ['.github/workflows/a.yml', 'jobs:\n  a:\n    services:\n      b:\n        image: node:22-slim\n'],
    ['.github/workflows/a.yml', 'jobs:\n  a:\n    container:\n      image: "oven/bun:1.4.0"\n'],
    ['Dockerfile', 'FROM node:26.1.0-slim\n'], ['apps/api/Dockerfile', 'FROM node:22-slim\n'], ['Dockerfile.dev', 'FROM oven/bun:1.4.0\n'], ['Dockerfile', `FROM x\nARG NODE_VERSION=22\n`],
    ['README.md', 'Needs **Node 22** and npm.\n'], ['docs/a.md', '| Node.js | >=22.12.0 <23 |\n'], ['docs/a.md', '**bun 1.3.8** for the web app\n'],
  ]) {
    const r = scan({ [file]: text });
    assert.equal(r.status, 1, `${file}: ${text}`);
    assert.ok(r.out.startsWith(`${file}:`), r.out);
  }
});
