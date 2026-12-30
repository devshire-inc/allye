import { existsSync, readFileSync, readdirSync } from 'fs';
import { join, relative, sep } from 'path';
import { LEGACY_CORE_DOCUMENTS_DDL } from '../../integration/migrations/helpers/legacy-core-documents-fixture.js';

const { discover, STEP_PATTERN } = require('../../../../scripts/db/lib/discover.cjs');

/**
 * ALY-173 AC-09 / D-02: the DDL of public.core_documents and public.user_core_documents exists only as a
 * test fixture (src/test/integration/migrations/helpers/legacy-core-documents-fixture.ts). It must never
 * become a migration step or reach the runner: the drift gate (scripts/db/lib/check.cjs) runs with no
 * legacy step, and the tables never come back in a real database.
 */
const ROOT = join(__dirname, '..', '..', '..', '..');
const MIGRATIONS_DIR = join(ROOT, 'db', 'migrations');
const FIXTURE = join(ROOT, 'src', 'test', 'integration', 'migrations', 'helpers', 'legacy-core-documents-fixture.ts');
const rel = (path: string) => relative(ROOT, path).split(sep).join('/');
const LEGACY_CREATE = /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?(?:user_)?core_documents"?\s*[(]/i;

describe('the legacy core documents DDL is a test fixture only (ALY-173 AC-09, D-02)', () => {
  const folders = discover(MIGRATIONS_DIR) as Array<{ id: string; steps: Array<{ path: string; sql: string }> }>;

  it('the fixture exists and creates both legacy tables', () => {
    expect(existsSync(FIXTURE)).toBe(true);
    expect(LEGACY_CORE_DOCUMENTS_DDL).toMatch(/CREATE TABLE IF NOT EXISTS public\."core_documents"/);
    expect(LEGACY_CORE_DOCUMENTS_DDL).toMatch(/CREATE TABLE IF NOT EXISTS public\."user_core_documents"/);
  });

  it('the fixture is not under db/migrations and its path cannot match a migration step', () => {
    const path = rel(FIXTURE);
    expect(path.startsWith('db/migrations/')).toBe(false);
    expect(path.startsWith('src/test/')).toBe(true);
    // The runner only reads db/migrations/<id>/NN_<name>[.post].sql.
    expect(path.split('/').pop()).not.toMatch(STEP_PATTERN);
  });

  it('the runner discovers no step that creates a legacy table, and none of its steps is the fixture', () => {
    expect(folders.length).toBeGreaterThan(0);
    const steps = folders.flatMap((folder) => folder.steps);
    expect(steps.map((step) => rel(step.path))).not.toContain(rel(FIXTURE));
    expect(steps.filter((step) => LEGACY_CREATE.test(step.sql)).map((step) => rel(step.path))).toEqual([]);
    expect(steps.filter((step) => step.sql.includes('core_documents_pkey')).map((step) => rel(step.path))).toEqual([]);
  });

  it('no migration folder holds a fixture copy (only down.sql may recreate the tables, and it is never run by CI)', () => {
    const offenders = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => readdirSync(join(MIGRATIONS_DIR, entry.name)).map((name) => `${entry.name}/${name}`))
      .filter((file) => /legacy.*fixture|fixture/i.test(file));
    expect(offenders).toEqual([]);
  });

  it('the drift gate and the workflows know nothing about the legacy tables or the fixture', () => {
    expect(readFileSync(join(ROOT, 'scripts', 'db', 'lib', 'check.cjs'), 'utf8')).not.toMatch(/core_documents|legacy-core-documents/);
    const workflows = join(ROOT, '..', '..', '.github', 'workflows');
    const referencing = readdirSync(workflows)
      .filter((name) => /legacy-core-documents-fixture/.test(readFileSync(join(workflows, name), 'utf8')));
    expect(referencing).toEqual([]);
  });
});
