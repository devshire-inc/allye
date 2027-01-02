// The API loads patched versions of the packages that its frameworks bring, without an override in package.json. Read from the
// installed packages.
// Run: node --test scripts/api-overrides.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const api = path.resolve(import.meta.dirname, '../apps/api/package.json');

/** The folder of the package `name` that code in the file `from` loads. */
function folder(name, from) {
  for (const place of createRequire(from).resolve.paths(name)) {
    const found = path.join(place, name, 'package.json');
    if (fs.existsSync(found)) return fs.realpathSync(found);
  }
  assert.fail(`${name} is not installed for ${from}`);
}
const version = file => JSON.parse(fs.readFileSync(file, 'utf8')).version.split('.').map(Number);

for (const [name, chain, least] of [
  ['express', [], '5.2.1'],
  ['express', ['@nestjs/platform-express'], '5.2.1'],
  ['body-parser', ['@nestjs/platform-express', 'express'], '2.4.0'],
  ['multer', ['@nestjs/platform-express'], '2.5.0'],
  ['path-to-regexp', ['@nestjs/platform-express'], '8.4.2'],
  ['path-to-regexp', ['@nestjs/platform-express', 'express', 'router'], '8.4.2'],
  ['lodash', ['@nestjs/config'], '4.18.1'],
  ['lodash', ['@nestjs/swagger'], '4.18.1'],
  ['js-yaml', ['@nestjs/swagger'], '5.5.0'],
]) {
  test(`${['the API', ...chain].join(' > ')} loads ${name} ${least} or a newer one of the same major`, () => {
    const file = folder(name, chain.reduce((from, parent) => folder(parent, from), api));
    const [major, minor, patch] = version(file);
    const [first, second, third] = least.split('.').map(Number);
    assert.equal(major, first);
    assert.ok(minor > second || (minor === second && patch >= third), `${major}.${minor}.${patch}`);
  });
}

test('no override replaces a version that a NestJS package pins', () => {
  const { overrides } = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8'));
  assert.deepEqual(Object.keys(overrides).filter(name => name.startsWith('@nestjs/')), []);
});
