import 'reflect-metadata';
import { MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { AppModule } from '../../../app.module.js';

/**
 * ALY-172 AC-01 / AC-05: walks the module graph registered in AppModule (static imports,
 * dynamic modules and forwardRef) and reflects every controller handler path. No registered
 * route lives under the former core-documents or user-core-documents prefixes, so those routes answer 404.
 */
type AnyModule = { module?: unknown; imports?: unknown[]; controllers?: unknown[]; forwardRef?: () => unknown };

function collectControllers(root: unknown): Function[] {
  const seen = new Set<unknown>();
  const controllers = new Set<Function>();
  const visit = (entry: unknown) => {
    if (!entry) return;
    const resolved = (entry as AnyModule).forwardRef ? (entry as AnyModule).forwardRef!() : entry;
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    const dynamic = resolved as AnyModule;
    const cls = typeof resolved === 'function' ? resolved : dynamic.module;
    const imports = [
      ...((cls && Reflect.getMetadata(MODULE_METADATA.IMPORTS, cls as object)) ?? []),
      ...(typeof resolved === 'function' ? [] : dynamic.imports ?? []),
    ];
    const ctrls = [
      ...((cls && Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, cls as object)) ?? []),
      ...(typeof resolved === 'function' ? [] : dynamic.controllers ?? []),
    ];
    for (const c of ctrls) controllers.add(c as Function);
    for (const i of imports) visit(i);
  };
  visit(root);
  return [...controllers];
}

const asList = (p: unknown): string[] => (Array.isArray(p) ? p : [p]).filter((x) => typeof x === 'string');
const trim = (p: string) => p.replace(/^\/+|\/+$/g, '');

describe('AppModule routes (ALY-172 AC-01)', () => {
  const controllers = collectControllers(AppModule);
  const routes = controllers.flatMap((ctrl) => {
    const bases = asList(Reflect.getMetadata(PATH_METADATA, ctrl));
    const proto = ctrl.prototype as Record<string, unknown>;
    const handlers = Object.getOwnPropertyNames(proto)
      .filter((n) => n !== 'constructor' && typeof proto[n] === 'function')
      .flatMap((n) => asList(Reflect.getMetadata(PATH_METADATA, proto[n] as object)));
    return bases.flatMap((b) => (handlers.length ? handlers : ['']).map((h) => [trim(b), trim(h)].filter(Boolean).join('/')));
  });

  it('reflects the real controller graph (guards the walk itself)', () => {
    expect(controllers.length).toBeGreaterThan(20);
    expect(routes).toEqual(expect.arrayContaining(['memories/save', 'embeddings/index/memories']));
  });

  it('no registered controller or handler path starts with core-documents or user-core-documents', () => {
    expect(routes.filter((r) => /^(user-)?core-documents(\/|$)/.test(r))).toEqual([]);
    const names = controllers.map((c) => c.name);
    expect(names).not.toContain('CoreDocumentsController');
    expect(names).not.toContain('UserCoreDocumentsController');
  });

  it('keeps the profile route registered', () => {
    expect(routes).toContain('auth/profile');
  });
});
