import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';
import {
  buildMemoryEmbeddingText,
  embeddedTextHash,
} from '../../../../modules/embeddings/infrastructure/embeddings.repository';

const SRC = join(__dirname, '../../../../');
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * A5: every hash-guarded writer must embed exactly the text embeddedTextHash identifies.
 * The only way to guarantee that is one builder; inline `${title}\n\n${content}` is banned
 * in the writers (rerank text of smart-memory is not an embedding input).
 */
describe('A5: embedded text comes from the shared builders only', () => {
  const WRITERS = [
    'modules/memories/memories.service.ts',
    'modules/memories/smart-memory.service.ts',
    'modules/embeddings/embeddings.controller.ts',
    'modules/embeddings/backfill.service.ts',
    'modules/memories/relocation.service.ts',
  ];

  it.each(WRITERS)('%s has no inline title/content concatenation with a blank line', (file) => {
    const lines = readFileSync(join(SRC, file), 'utf8').split('\n');
    const offenders = lines
      .map((text, i) => ({ text, n: i + 1 }))
      .filter(({ text }) => /`[^`]*\$\{[^}]*\}\\n\\n\$\{[^}]*\}[^`]*`/.test(text))
      .filter(({ text }) => !/rerank/i.test(text));
    expect(offenders).toEqual([]);
  });

  it('no non-test source outside the builders concatenates a title and content with a blank line', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
          if (name !== 'test') walk(full);
        } else if (full.endsWith('.ts')) files.push(full);
      }
    };
    walk(SRC);
    const offenders: string[] = [];
    for (const f of files) {
      if (f.endsWith('infrastructure/embeddings.repository.ts')) continue; // the builders
      readFileSync(f, 'utf8').split('\n').forEach((text, i) => {
        const t = text.trim();
        if (t.startsWith('*') || t.startsWith('//') || t.startsWith('/*')) return;
        if (!/`[^`]*\$\{[^}]*title[^}]*\}\\n\\n\$\{[^}]*\}[^`]*`/i.test(text)) return;
        if (/rerank/i.test(text)) return; // rerank input is not an embedding input
        offenders.push(`${f.slice(SRC.length)}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('the hash is the sha256 of the builder output (title null or not)', () => {
    expect(embeddedTextHash('T', 'C')).toBe(sha(buildMemoryEmbeddingText('T', 'C')));
    expect(embeddedTextHash(null, 'C')).toBe(sha(buildMemoryEmbeddingText(null, 'C')));
  });
});
