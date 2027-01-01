// The patch of fd-slicer lets Electron be unpacked on Node 26. Without it, or with half of it, the install of Electron
// ends early and still reports success. Run: node --test scripts/unpack.test.mjs (needs `bun install`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';

/** A zip with files that are stored without compression, as some files of Electron are. */
function zip(files) {
  const locals = [];
  const entries = [];
  let offset = 0;
  for (const [name, data] of files) {
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    local.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    entries.push(entry, Buffer.from(name));
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(entries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test('a zip with files stored without compression is unpacked to its last file', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allye-unpack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = path.join(dir, 'a.zip');
  fs.writeFileSync(archive, zip([['first', Buffer.from('8 bytes!')], ['large', Buffer.alloc(300_000, 1)], ['last', Buffer.from('end')]]));
  const code = "require('extract-zip')(process.argv[1], { dir: process.argv[2] }).then(() => console.log('done'))";
  const run = spawnSync(process.execPath, ['-e', code, archive, path.join(dir, 'out')], { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.stdout.trim(), 'done', run.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'out', 'last'), 'utf8'), 'end');
});
