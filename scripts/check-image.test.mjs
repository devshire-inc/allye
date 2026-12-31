// Which files the image of the API may hold. Run: node --test scripts/check-image.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { problems, runtimePackages } from './check-image.mjs';

const root = path.resolve(import.meta.dirname, '..');
const right = [
  'etc/ssl/certs/a.pem', 'app/node_modules/.prisma/client/libquery_engine.so.node', 'app/node_modules/express/package.json', 'app/node_modules/express/test/a.js',
  'app/node_modules/@nestjs/core/node_modules/iterare/package.json', 'app/node_modules/pg/lib/key.pem',
  'app/apps/api/package.json', 'app/apps/api/dist/main.js', 'app/apps/api/certs/supabase-root-2021.cer', 'app/apps/api/src/common/disposable-domains.json', 'app/apps/api/src/i18n/locales/en-US.json',
];

test('the packages that the API needs at run time, without the ones for development', () => {
  const names = runtimePackages();
  for (const name of ['@nestjs/core', '@prisma/client', 'express', 'rxjs', 'pg', 'dotenv']) assert.ok(names.has(name), name);
  for (const name of ['jest', 'typescript', 'prisma', 'eslint', '@railway/cli', 'wrangler', 'react', 'electron', '@types/jest']) assert.ok(!names.has(name), name);
});

test('a package below another one is read from the nearest copy', () => {
  const lock = { workspaces: { 'apps/api': { dependencies: { a: '1' } } }, packages: { a: ['a@1', '', { dependencies: { b: '2' } }], b: ['b@1', '', { dependencies: { old: '1' } }], 'a/b': ['b@2', '', { peerDependencies: { c: '1', d: '1' }, optionalPeers: ['d'] }], c: ['c@1', '', {}], d: ['d@1', '', {}], old: ['old@1', '', {}] } };
  assert.deepEqual([...runtimePackages(lock)].sort(), ['a', 'b', 'c']);
});

test('an image with only the needed files passes; each file that must stay out is named', () => {
  assert.deepEqual(problems(right), []);
  for (const file of [
    'app/.git/config', 'app/.env', 'app/apps/api/.env', 'app/apps/api/.env.local', 'app/apps/api/certs/marker.pem', 'app/apps/api/src/marker.key', 'app/apps/api/dist/test/mocks.js', 'app/apps/api/dist/a.spec.js',
    'app/node_modules/jest/package.json', 'app/node_modules/@types/jest/package.json', 'app/node_modules/express/node_modules/typescript/package.json',
  ]) {
    const [found, ...more] = problems([...right, file]);
    assert.deepEqual(more, []);
    assert.ok(found?.includes(/node_modules\/(.*\/node_modules\/)?(.+)\/package\.json$/.exec(file)?.[2] ?? file), `${file}: ${found}`);
  }
});

test('the build of the image removes what the API does not need, with the command of the Dockerfile', () => {
  // `bun install --production` also installs optional peers that the lockfile holds: prisma and typescript, with all they bring.
  const [, command] = /--production.*&& (node scripts\/check-image\.mjs --prune [^&\n]+)$/m.exec(fs.readFileSync(path.join(root, 'apps/api/Dockerfile'), 'utf8')) ?? [];
  assert.ok(command, 'the stage of the dependencies removes packages after the install');
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'allye-image-'));
  try {
    const write = (file, text = '{}') => {
      fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
      fs.writeFileSync(path.join(app, file), text);
    };
    for (const file of ['bun.lock', 'scripts/check-image.mjs']) write(file, fs.readFileSync(path.join(root, file), 'utf8'));
    // More than any install brings: every package of the lockfile, where Bun puts it.
    const { packages } = JSON.parse(fs.readFileSync(path.join(root, 'bun.lock'), 'utf8').replace(/,(\s*[}\]])/g, '$1'));
    const place = key => {
      const own = key.startsWith('@allye-core/api/');
      return `${own ? 'apps/api/' : ''}node_modules/${(own ? key.slice('@allye-core/api/'.length) : key).match(/(?:@[^/]+\/)?[^/]+/g).join('/node_modules/')}`;
    };
    for (const key of Object.keys(packages).filter(item => !/^@allye-core\/(?!api\/)/.test(item))) write(`${place(key)}/package.json`);
    write('apps/api/node_modules/marked/package.json');
    write('apps/api/index.js', 'the app itself');
    const link = (target, file) => {
      fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
      fs.symlinkSync(target, path.join(app, file));
    };
    link('../../apps/api', 'node_modules/@allye-core/api');
    link('../prisma/package.json', 'node_modules/.bin/prisma');
    link('../semver/package.json', 'node_modules/.bin/semver');
    write('node_modules/.prisma/client/index.js');

    const list = () => fs.readdirSync(app, { recursive: true }).map(file => `app/${file}`);
    const extra = () => problems(list()).filter(item => item.startsWith('a package'));
    assert.ok(extra().some(item => item.endsWith(': prisma')) && extra().some(item => item.endsWith(': typescript')), 'they are there before');
    const r = spawnSync('bash', ['-ec', command], { cwd: app, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);

    assert.deepEqual(extra(), []);
    for (const name of runtimePackages()) assert.ok(list().some(file => file.endsWith(`node_modules/${name}/package.json`)), `${name} stays`);
    for (const file of ['apps/api/index.js', 'apps/api/node_modules/marked/package.json', 'node_modules/.prisma/client/index.js', 'node_modules/.bin/semver']) assert.ok(fs.existsSync(path.join(app, file)), file);
    for (const file of ['node_modules/.bin/prisma', 'node_modules/@allye-core', 'node_modules/@prisma/engines']) assert.throws(() => fs.lstatSync(path.join(app, file)), { code: 'ENOENT' }, file);
  } finally {
    fs.rmSync(app, { recursive: true, force: true });
  }
});

test('a missing file that the API reads by path is named', () => {
  for (const file of right.filter(item => /certs\/|main\.js|domains|locales|\.prisma/.test(item) && item.startsWith('app/'))) assert.equal(problems(right.filter(item => item !== file)).length, 1, file);
});
