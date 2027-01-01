// The API loads the patched versions of the packages that its frameworks pin to older ones. Read from the installed packages.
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
  ['express', [], '4.22.3'],
  ['express', ['@nestjs/platform-express'], '4.22.3'],
  ['body-parser', ['@nestjs/platform-express'], '1.20.9'],
  ['body-parser', ['@nestjs/platform-express', 'express'], '1.20.9'],
  ['multer', ['@nestjs/platform-express'], '2.5.0'],
  ['lodash', ['@nestjs/config'], '4.18.1'],
  ['lodash', ['@nestjs/swagger'], '4.18.1'],
  ['js-yaml', ['@nestjs/swagger'], '4.3.2'],
]) {
  test(`${['the API', ...chain].join(' > ')} loads ${name} ${least} or a newer one of the same major`, () => {
    const file = folder(name, chain.reduce((from, parent) => folder(parent, from), api));
    const [major, minor, patch] = version(file);
    const [first, second, third] = least.split('.').map(Number);
    assert.equal(major, first);
    assert.ok(minor > second || (minor === second && patch >= third), `${major}.${minor}.${patch}`);
  });
}
