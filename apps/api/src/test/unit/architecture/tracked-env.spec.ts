import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

/** A file that may hold keys, by its name in any folder and any case. */
function isKeyFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  if (name.endsWith('.example')) return false;
  // .env, prod.env, .envrc, .env.local, .env-production, .env_prod
  if (name.endsWith('.env') || name === '.envrc' || /^\.env[._-]/.test(name)) return true;
  // env.production, but not a source file such as env.ts
  return /^env[._-]/.test(name) && !/\.(ts|js|cjs|mjs)$/.test(name);
}

/** ALY-199 AC-09: no environment file is ever tracked. Names only, the content is never read. */
describe('tracked environment files', () => {
  it.each([
    '.env',
    '.ENV',
    '.envrc',
    '.env.local',
    '.env.production',
    '.env-production',
    '.env_prod',
    'env.production',
    'prod.env',
    'apps/web/.Env.Local',
    'deploy/PROD.ENV',
  ])('refuses %s', (file) => {
    expect(isKeyFile(file)).toBe(true);
  });

  it.each([
    'env.example',
    'env.development.example',
    '.env.example',
    'src/config/environments.ts',
    'src/config/env.ts',
    'src/test/unit/architecture/tracked-env.spec.ts',
    'docs/environment.md',
    'package.json',
  ])('allows %s', (file) => {
    expect(isKeyFile(file)).toBe(false);
  });

  it('git tracks none', () => {
    const root = resolve(__dirname, '../../../../../..');
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
      .split('\0')
      .filter(Boolean);
    expect(tracked).toEqual(expect.arrayContaining(['package.json', 'apps/api/package.json']));
    expect(tracked.filter(isKeyFile)).toEqual([]);
  });
});
