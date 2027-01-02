import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** ALY-337 BR-11, BR-12: the fixed security settings each deploy sends to Railway. */
const workflow = (name: string) => readFileSync(join(__dirname, '../../../../../../.github/workflows', name), 'utf8');
/** Every line that sets the variable; a condition or a second line would show here. */
const settings = (yml: string, name: string) =>
  yml.split('\n').filter((line) => !line.trim().startsWith('#') && line.includes(name)).map((line) => line.trim());

describe('deploy security settings', () => {
  it.each([
    ['api-prod.yml', 'https://allye.app'],
    ['api-hml.yml', '$WEB_ORIGIN,http://localhost:3000'],
  ])('AC-15: %s allows browser calls only from %s', (file, origins) => {
    expect(settings(workflow(file), 'CORS_ORIGIN')).toEqual([`set_variable CORS_ORIGIN "${origins}"`]);
  });

  it.each(['api-prod.yml', 'api-hml.yml'])('AC-16: %s enforces the permissions for memories', (file) => {
    expect(settings(workflow(file), 'MEMORY_SCOPE_ENFORCEMENT')).toEqual(['set_variable MEMORY_SCOPE_ENFORCEMENT "on"']);
  });
});

/** ALY-404 D-14: passkeys belong to one exact host, the one of the web app; the word "unset" keeps them off. */
// The host of staging is not public, so it is a secret there: GitHub masks a secret in the logs, never a variable.
describe.each([
  ['api-prod.yml', 'allye.app', {}, 'PASSKEY_RP_ID', 'vars.PASSKEY_RP_ID'],
  ['api-hml.yml', 'web.staging.example', { WEB_ORIGIN: 'https://web.staging.example' }, 'PASSKEY_RP_ID_HML', 'secrets.PASSKEY_RP_ID_HML'],
])('%s: the host of the passkeys', (file, host, env, name, source) => {
  const yml = workflow(file);
  const start = yml.indexOf('- name: Check the passkey host setting');
  const step = start < 0 ? '' : yml.slice(start, yml.indexOf('\n      - name:', start));
  const check = (value?: string) => {
    const script = step.slice(step.indexOf('run: |\n') + 'run: |\n'.length).replace(/^ {10}/gm, '');
    const own = value === undefined ? {} : { PASSKEY_RP_ID: value };
    const { status, stdout, stderr } = spawnSync('bash', ['-ec', script], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env, ...own } });
    return { status, output: stdout + stderr };
  };

  it('comes from the GitHub environment and is sent to the API only when it has a value', () => {
    const lines = settings(yml, 'PASSKEY_RP_ID');
    expect(lines.filter((line) => line.startsWith('PASSKEY_RP_ID:'))).toEqual(Array(2).fill(`PASSKEY_RP_ID: \${{ ${source} }}`));
    expect(lines.filter((line) => line.includes('set_'))).toEqual(['if [ -n "$PASSKEY_RP_ID" ]; then set_variable PASSKEY_RP_ID "$PASSKEY_RP_ID"; fi']);
    // In the list of the settings that must be there, where "unset" becomes empty.
    expect(yml).toMatch(/for setting in \\\n[^;]*\bPASSKEY_RP_ID\b[^;]*; do/);
  });

  it('is checked before the first migration', () => {
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(yml.indexOf('- name: "DB migrations: status"'));
  });

  it.each([host, 'unset'])('goes on with %s', (value) => {
    expect(check(value)).toEqual({ status: 0, output: '' });
  });

  it.each([undefined, '', 'example', `login.${host}`, host.slice(host.indexOf('.') + 1), `https://${host}`, `${host}/`, host.toUpperCase(), `${host} `, '*'])(
    'stops the deploy with %j and names only the setting',
    (value) => {
      const { status, output } = check(value);
      expect(status).toBe(1);
      expect(output).toMatch(new RegExp(`^::error::${name} must be [^\\n]*\\n$`));
      if (file === 'api-hml.yml') expect(output).not.toContain(host);
      if (value === 'example') expect(output).not.toContain(value);
    },
  );
});
