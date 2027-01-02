import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

/**
 * BR-08 / AC-15 (ALY-145.6): spec, project, epic and activity resources never list, count or mention todos, and
 * nothing outside the todo module reaches the todo services. A static inventory of the sources (no database).
 * The Prisma back-relation `Spec.linked_todo_items` must never be selected, included or serialized.
 */
const SRC = join(__dirname, '..', '..', '..');
const MODULES = join(SRC, 'modules');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

/** Source without comments and string-free line/block comments, so prose cannot hide or fake a match. */
const stripComments = (code: string): string => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

const PROJECT_AREAS = ['specs', 'epics', 'projects', 'activity-events', 'comments'];
const areaFiles = PROJECT_AREAS.flatMap((area) => walk(join(MODULES, area))).filter((f) => f.endsWith('.ts'));
const controllersOutsideTodos = walk(MODULES).filter((f) => f.endsWith('.controller.ts') && !f.includes(`${join('modules', 'todo-items')}`));
const rel = (f: string) => relative(SRC, f);

describe('todos are invisible to spec, project, epic and activity resources (BR-08, AC-15)', () => {
  it('discovers the real files (guards the scan itself)', () => {
    expect(areaFiles.length).toBeGreaterThan(30);
    expect(controllersOutsideTodos.map(rel)).toEqual(expect.arrayContaining([join('modules', 'specs', 'specs.controller.ts'), join('modules', 'epics', 'epics.controller.ts')]));
  });

  it('no route path of the spec, project, epic or activity controllers mentions todos', () => {
    const offending: string[] = [];
    for (const file of areaFiles.filter((f) => f.endsWith('.controller.ts'))) {
      const code = stripComments(readFileSync(file, 'utf8'));
      const decorators = code.match(/@(Controller|Get|Post|Put|Patch|Delete|All)\(([^)]*)\)/g) ?? [];
      for (const d of decorators) if (/todo/i.test(d)) offending.push(`${rel(file)}: ${d}`);
    }
    expect(offending).toEqual([]);
  });

  it('no code of the spec, project, epic and activity modules (DTOs, mappers, services, repositories) mentions todos', () => {
    const offending = areaFiles.filter((f) => /todo/i.test(stripComments(readFileSync(f, 'utf8')))).map(rel);
    expect(offending).toEqual([]);
  });

  it('no controller outside todo-items injects or imports the todo services, repositories or resolver', () => {
    const offending = controllersOutsideTodos
      .filter((f) => /todo-items|Todo(Items|Checklist|Position|Views|SpecLink)\w*/.test(stripComments(readFileSync(f, 'utf8'))))
      .map(rel);
    expect(offending).toEqual([]);
  });

  it('only the module wiring, the delegation allow-list, the route tables, the team interceptor and user deletion (users repository, account deletion) touch todo code outside the module', () => {
    const touching = walk(SRC)
      .filter((f) => f.endsWith('.ts') && !f.startsWith(join(SRC, 'test')) && !f.startsWith(join(MODULES, 'todo-items')))
      .filter((f) => /todo-items|TodoItem|todoItem/.test(stripComments(readFileSync(f, 'utf8'))))
      .map(rel)
      .sort();
    expect(touching).toEqual(
      [
        'app.module.ts',
        'main.ts',
        join('access', 'permissions', 'mcp-delegation-routes.ts'),
        join('access', 'permissions', 'team-header-route-classes.ts'),
        join('access', 'permissions', 'read-only-routes.ts'),
        join('access', 'pat', 'pat-route-scopes.ts'),
        join('modules', 'account', 'account.repository.ts'),
        join('modules', 'account', 'data-inventory.ts'),
        join('access', 'permissions', 'interceptors', 'team-required.interceptor.ts'),
        join('modules', 'users', 'infrastructure', 'users.repository.ts'),
      ].sort(),
    );
  });

  it('Spec.linked_todo_items is never selected, included or serialized anywhere in src', () => {
    const offending = walk(SRC)
      .filter((f) => f.endsWith('.ts'))
      .filter((f) => /linked_todo_items|"TodoSpecLink"|'TodoSpecLink'/.test(stripComments(readFileSync(f, 'utf8'))))
      .filter((f) => !f.startsWith(join(SRC, 'test')))
      .map(rel);
    expect(offending).toEqual([]);
  });

  it('the todo resolver reads specs only through id, key, title, status, tenant, deleted_at and the project key/team', () => {
    const code = readFileSync(join(MODULES, 'todo-items', 'todo-spec-link.resolver.ts'), 'utf8');
    const select = code.slice(code.indexOf('const SPEC_SELECT'), code.indexOf('} as const;'));
    expect(select).not.toMatch(/content|owner|created_by|linked/);
  });
});
