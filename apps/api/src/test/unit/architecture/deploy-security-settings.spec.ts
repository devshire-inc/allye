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
