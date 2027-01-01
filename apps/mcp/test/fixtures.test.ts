import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('reads no fixture from the Python server, which will be removed', () => {
  const folder = fileURLToPath(new URL('.', import.meta.url));
  const reading = readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .filter((file) => /new URL\(\s*['"`][^'"`]*mcp-py/.test(readFileSync(`${folder}/${file}`, 'utf8')));
  expect(reading).toEqual([]);
});
