// Which files the image of the API may hold. Run: node --test scripts/check-image.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { problems, runtimePackages } from './check-image.mjs';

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

test('a missing file that the API reads by path is named', () => {
  for (const file of right.filter(item => /certs\/|main\.js|domains|locales|\.prisma/.test(item) && item.startsWith('app/'))) assert.equal(problems(right.filter(item => item !== file)).length, 1, file);
});
