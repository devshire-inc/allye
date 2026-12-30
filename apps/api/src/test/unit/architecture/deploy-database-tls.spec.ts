import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

/** ALY-339 AC-08: no workflow switches the certificate check of the database off. */
const DIR = join(__dirname, '../../../../../../.github/workflows');
const FILES = readdirSync(DIR).filter((name) => /\.ya?ml$/.test(name)).sort();
const read = (name: string) => readFileSync(join(DIR, name), 'utf8');

describe('certificate check of the database in the workflows', () => {
  it('covers every workflow of the repository', () => {
    // Every workflow file, so also a new one; the two that use the database must be among them.
    expect(FILES).toEqual(expect.arrayContaining(['api-hml.yml', 'api-prod.yml']));
  });

  it.each(FILES)('%s never switches the check off and is still valid', (file) => {
    const yml = read(file);
    // The scripts check by default: the variable has no reason to be here at all, not even in a comment.
    expect(yml).not.toContain('MIGRATION_DATABASE_SSL_REJECT_UNAUTHORIZED');
    expect(yml).not.toMatch(/NODE_TLS_REJECT_UNAUTHORIZED|no-verify|accept_invalid_certs|sslmode=disable/);
    expect(yml).not.toMatch(/self-signed|skips?(ped)? (certificate )?verification/i);

    const { jobs } = parse(yml) as { jobs: Record<string, { env?: unknown; steps?: Array<Record<string, unknown>> }> };
    for (const job of Object.values(jobs)) {
      for (const step of [job, ...(job.steps ?? [])]) {
        if ('env' in step) expect(Object.keys(step.env as object).length).toBeGreaterThan(0);
      }
    }
  });

  it.each(['api-hml.yml', 'api-prod.yml'])('%s writes the check as "true" on the service', (file) => {
    const lines = read(file).split('\n').filter((line) => line.includes('OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED'));
    expect(lines.map((line) => line.trim())).toEqual(['set_variable OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED "true"']);
  });
});
