// Every app checks and builds with TypeScript 7, while `typescript` stays 6 for the tools that need its JavaScript API.
// Needs bun on PATH and an install. Run: node --test scripts/typescript-version.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const manifest = app => JSON.parse(fs.readFileSync(path.join(root, 'apps', app, 'package.json'), 'utf8'));
const apps = fs
  .readdirSync(path.join(root, 'apps'))
  .filter(app => Object.values(manifest(app).scripts ?? {}).some(script => /\btsc\b/.test(script)));

test('the apps that run tsc are found', () => {
  assert.deepEqual(apps.sort(), ['api', 'desktop', 'mcp', 'web']);
});

for (const app of apps) {
  test(`the tsc that apps/${app} runs is TypeScript 7`, () => {
    const result = spawnSync('bun', ['run', 'tsc', '--version'], { cwd: path.join(root, 'apps', app), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout.trim(), /^Version 7\./);
  });

  // An install with --filter, as for an image, brings only what the app itself declares.
  test(`apps/${app} declares the package that brings its tsc`, () => {
    assert.equal(manifest(app).devDependencies['@typescript/native'], 'catalog:');
  });
}
