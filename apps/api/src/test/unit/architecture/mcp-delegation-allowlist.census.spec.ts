import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AppModule } from '../../../app.module.js';
import { AuthGuard } from '../../../access/permissions/guards/auth.guard.js';
import { isMcpDelegationRouteAllowed, registeredRouteFor } from '../../../access/permissions/mcp-delegation-routes.js';
import { kbDelegatedRoutePatterns } from '../../../modules/kb/kb.delegation.js';
import { collectControllers, handlersOf } from '../../support/route-census.js';

/**
 * ALY-95 AC-07 (D-06): MCP delegation allowlist census. Every allowlist entry (static + kb-derived) must have a
 * registered handler, and every registered allowlisted handler must run AuthGuard (class or handler guards).
 * The static entries are parsed from the source text of mcp-delegation-routes.ts (no src export needed).
 */
const ROUTES_FILE = resolve(__dirname, '../../../access/permissions/mcp-delegation-routes.ts');

export function staticLiteralSlice(source: string): string {
  const start = source.indexOf('STATIC_MCP_DELEGATION_ROUTES');
  const open = source.indexOf('= {', start);
  const close = source.indexOf('\n};', open);
  if (start < 0 || open < 0 || close < 0) throw new Error('STATIC_MCP_DELEGATION_ROUTES literal not found');
  return source.slice(open, close);
}

export function parseStaticEntries(source: string): string[] {
  const entries: string[] = [];
  for (const line of staticLiteralSlice(source).split('\n')) {
    const m = /^\s*'((?:GET|POST|PUT|PATCH|DELETE) \/api\/[^']*)':\s*true,\s*$/.exec(line);
    if (m) entries.push(m[1]);
  }
  return entries;
}

export interface CensusHandler {
  key: string;
  hasAuthGuard: boolean;
}

/** Pure checker: names every offending entry. */
export function checkAllowlist(entries: string[], handlers: CensusHandler[]): string[] {
  const problems: string[] = [];
  const byKey = new Map<string, CensusHandler[]>();
  for (const h of handlers) byKey.set(h.key, [...(byKey.get(h.key) ?? []), h]);
  for (const entry of entries) {
    const found = byKey.get(entry);
    if (!found) problems.push(`no registered handler: ${entry}`);
    else if (found.some((h) => !h.hasAuthGuard)) problems.push(`handler without AuthGuard: ${entry}`);
  }
  return problems;
}

/** Reverse check: names production-allowed handler keys that the parsed list omits. */
export function checkParserOmissions(allowedHandlerKeys: string[], entries: string[]): string[] {
  const set = new Set(entries);
  return allowedHandlerKeys.filter((k) => !set.has(k)).map((k) => `allowed by production but omitted by parser: ${k}`);
}

/** Allowlist entries known to have no registered handler. Each needs a reason; shrink, never grow. */
const KNOWN_STALE_ALLOWLIST: ReadonlyArray<{ entry: string; reason: string }> = [];

const controllers = collectControllers(AppModule);
const handlers: CensusHandler[] = controllers.flatMap((ctrl) =>
  handlersOf(ctrl).flatMap(({ fn }) => {
    const route = registeredRouteFor({ getClass: () => ctrl, getHandler: () => fn } as unknown as ExecutionContext);
    if (!route) return [];
    const guards = [...(Reflect.getMetadata(GUARDS_METADATA, ctrl) ?? []), ...(Reflect.getMetadata(GUARDS_METADATA, fn) ?? [])];
    return [{ key: `${route.method} ${route.route}`, hasAuthGuard: guards.includes(AuthGuard) }];
  }),
);

const staticEntries = parseStaticEntries(readFileSync(ROUTES_FILE, 'utf8'));
const kbEntries = [...kbDelegatedRoutePatterns()];
const allEntries = [...new Set([...staticEntries, ...kbEntries])];
const allowedHandlers = handlers.filter((h) => {
  const [method, route] = [h.key.slice(0, h.key.indexOf(' ')), h.key.slice(h.key.indexOf(' ') + 1)];
  return isMcpDelegationRouteAllowed({ method, route });
});
const allowedKeys = [...new Set(allowedHandlers.map((h) => h.key))];
const known = new Set(KNOWN_STALE_ALLOWLIST.map((k) => k.entry));

describe('MCP delegation allowlist census (ALY-95 AC-07)', () => {
  it('parser drift guard: parsed entries are all allowed by isMcpDelegationRouteAllowed and exceed 100', () => {
    const literalCount = (staticLiteralSlice(readFileSync(ROUTES_FILE, 'utf8')).match(/': true/g) ?? []).length;
    expect(staticEntries.length).toBe(literalCount);
    expect(staticEntries.length).toBeGreaterThan(100);
    const notAllowed = staticEntries.filter((e) => {
      const [method, route] = e.split(' ');
      return !isMcpDelegationRouteAllowed({ method, route });
    });
    expect(notAllowed).toEqual([]);
    expect(new Set(staticEntries).size).toBe(staticEntries.length);
    expect(kbEntries.length).toBeGreaterThan(0);
  });

  it('reflects the real controller graph', () => {
    expect(controllers.length).toBeGreaterThan(20);
    expect(handlers.length).toBeGreaterThan(100);
  });

  it('every allowlist entry has a registered handler that runs AuthGuard (names offenders)', () => {
    const problems = checkAllowlist([...new Set([...allEntries, ...allowedKeys])], handlers).filter((p) => !known.has(p.replace(/^[^:]+: /, '')));
    expect(problems).toEqual([]);
  });

  it('reverse check: every registered handler allowed by production is in the parsed or kb entries', () => {
    expect(allowedKeys.length).toBeGreaterThan(100);
    expect(checkParserOmissions(allowedKeys, allEntries)).toEqual([]);
  });

  it('KNOWN_STALE_ALLOWLIST holds only entries that are still stale', () => {
    const stillStale = new Set(checkAllowlist(allEntries, handlers).map((p) => p.replace(/^[^:]+: /, '')));
    expect(KNOWN_STALE_ALLOWLIST.filter((k) => !stillStale.has(k.entry)).map((k) => k.entry)).toEqual([]);
    expect(KNOWN_STALE_ALLOWLIST.every((k) => k.reason.length > 10)).toBe(true);
  });

  describe('mutation probes', () => {
    const ok: CensusHandler = { key: 'GET /api/x', hasAuthGuard: true };
    it('fails naming an entry with no registered handler', () => {
      expect(checkAllowlist(['GET /api/x', 'GET /api/bogus/:id'], [ok])).toEqual(['no registered handler: GET /api/bogus/:id']);
    });
    it('fails naming an allowlisted handler without AuthGuard', () => {
      expect(checkAllowlist(['GET /api/x'], [{ key: 'GET /api/x', hasAuthGuard: false }])).toEqual([
        'handler without AuthGuard: GET /api/x',
      ]);
    });
    it('reverse check fails naming an entry omitted by the parser', () => {
      expect(checkParserOmissions(['GET /api/x', 'GET /api/y'], ['GET /api/x'])).toEqual([
        'allowed by production but omitted by parser: GET /api/y',
      ]);
    });
    it('passes a clean pair', () => {
      expect(checkAllowlist(['GET /api/x'], [ok])).toEqual([]);
    });
  });
});
