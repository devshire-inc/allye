import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const { discover } = require('../../../../scripts/db/lib/discover.cjs');

/**
 * ALY-304: the migration files read as text, with no database. The behavior on real rows is in
 * src/test/integration/access/access-manager-groups-every-right.db.integration.spec.ts.
 */
const ID = '202612242040_access_manager_groups_every_right';
const MIGRATIONS = join(__dirname, '..', '..', '..', '..', 'db', 'migrations');
const code = (file: string) =>
  readFileSync(join(MIGRATIONS, ID, file), 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

type Folder = { id: string; steps: Array<{ fileName: string; phase: string }>; verify: string | null; down: string | null };

describe('db/migrations access_manager_groups_every_right (ALY-304)', () => {
  const folders = discover(MIGRATIONS) as Folder[];
  const folder = folders.find((f) => f.id === ID);

  it('is one pre file with verify.sql, down.sql and a README (D-01)', () => {
    expect(folder?.steps.map((step) => [step.fileName, step.phase])).toEqual([['00_grant_every_right.sql', 'pre']]);
    expect(folder?.verify).not.toBeNull();
    expect(folder?.down).not.toBeNull();
    expect(existsSync(join(MIGRATIONS, ID, 'README.md'))).toBe(true);
  });

  it('only adds rows and keeps the ones that exist (BR-02, AC-02)', () => {
    const sql = code('00_grant_every_right.sql');
    expect(sql.match(/\bINSERT INTO\b/gi)).toHaveLength(1);
    expect(sql).toMatch(/ON CONFLICT \(group_id, module, action\) DO NOTHING;/);
    expect(sql).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|DROP|ALTER)\b/i);
  });

  it('down.sql writes nothing (D-03)', () => {
    expect(code('down.sql').trim()).toBe('SELECT 1;');
  });

  it('checks the result in its own transaction, like verify.sql, and names no group, person or organization (AC-05)', () => {
    const check = (file: string) => code(file).slice(code(file).indexOf('DO $$')).trim();
    expect(check('00_grant_every_right.sql')).toBe(check('verify.sql'));
    const raise = code('verify.sql').split('\n').filter((line) => line.includes('RAISE'));
    expect(raise).toHaveLength(1);
    expect(raise[0]).toMatch(/still missing in groups that manage access', missing;$/);
    expect(code('verify.sql')).toMatch(/SELECT count\(\*\) INTO missing/);
  });
});
