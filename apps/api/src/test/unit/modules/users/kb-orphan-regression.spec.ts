import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Regression guard (BR-15, AC-57, D-127): the users module may only ORPHAN personal spaces, through
 * `orphanPersonalSpacesInTx`. Coming back (status back to active, a new invite, its
 * acceptance) must never write kb_spaces: the only way to clear `orphaned_at` is the audited
 * support runbook through the `kb.support_unorphan` GUC, outside the application.
 */
const USERS_DIR = join(__dirname, '../../../../modules/users');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : full.endsWith('.ts') ? [full] : [];
  });
}

describe('users module and kb_spaces (never un-orphan)', () => {
  const files = walk(USERS_DIR);
  const sources = files.map((f) => ({ file: f, text: readFileSync(f, 'utf8') }));

  it('finds the users module sources', () => {
    expect(files.some((f) => f.endsWith('users.repository.ts'))).toBe(true);
  });

  it('no file writes kb_spaces directly or touches the un-orphan GUCs', () => {
    for (const { file, text } of sources) {
      expect({ file, hit: /kb_spaces/i.test(text) }).toEqual({ file, hit: false });
      expect({ file, hit: /kb\.support_unorphan|kb\.purge/.test(text) }).toEqual({ file, hit: false });
      expect({ file, hit: /\bkbSpace\b/.test(text) }).toEqual({ file, hit: false });
    }
  });

  it('the only kb import is the orphaning function and it is called only in removal (partial and full) and non-active status', () => {
    const kbImports = sources.flatMap(({ file, text }) =>
      [...text.matchAll(/from\s+["']([^"']*\/kb\/[^"']*)["']/g)].map((m) => ({ file, spec: m[1] })),
    );
    for (const imp of kbImports) expect(imp.spec).toMatch(/kb\/spaces\/kb-space-orphaning\.js$/);

    const repo = sources.find((s) => s.file.endsWith('users.repository.ts'))!.text;
    // non-active status, partial removal (ALY-214.2) and full removal
    expect(repo.match(/orphanPersonalSpacesInTx\(/g)).toHaveLength(3);
    const start = repo.indexOf('async writePendingMembership(');
    const end = repo.indexOf('async anonymizeAndDetach(');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const reactivate = repo.slice(start, end);
    expect(reactivate.length).toBeGreaterThan(100);
    expect(reactivate).not.toMatch(/orphan|kb|hookCredential/i);
  });
});
