import { GUARDS_METADATA } from '@nestjs/common/constants';
import {
  INDEX_ROUTES_SCOPE,
  MEMORY_ROUTE_SCOPES,
  isMemoryTableRoute,
  listControllerRoutes,
  routeKeyOf,
} from '../../../../modules/memories/memory-route-scopes.js';
import { MemoryScopeGuard } from '../../../../modules/memories/memory-scope.guard.js';
import { MemoriesController } from '../../../../modules/memories/memories.controller.js';
import { EmbeddingsController } from '../../../../modules/embeddings/embeddings.controller.js';
import { SkillsController } from '../../../../modules/skills/skills.controller.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { isMemoryRoute } from '../../../../modules/memories/team-header.guard.js';
import { INDEX_MEMORIES_LIMIT } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { isMcpDelegationRouteAllowed } from '../../../../access/permissions/mcp-delegation-routes.js';

/**
 * ALY-36.16 (AC-22 reflection, AC-34): the table is diffed against the REAL controllers in both
 * directions. A new memory/index handler without an entry fails "missing"; an entry whose handler
 * is gone fails "stale".
 */

describe('memory route-to-scope table (reflection)', () => {
  const memoryRoutes = listControllerRoutes(MemoriesController);
  const embeddingRoutes = listControllerRoutes(EmbeddingsController);
  const indexRoutes = embeddingRoutes.filter((r) => r.key.startsWith('POST /api/embeddings/index/'));

  it('discovers the real handlers (guards the reflection itself)', () => {
    expect(memoryRoutes.length).toBeGreaterThanOrEqual(19);
    expect(indexRoutes.map((r) => r.key).sort()).toEqual([
      'POST /api/embeddings/index/memories',
    ]);
  });

  it('every memories controller handler has a declared scope', () => {
    const missing = memoryRoutes.filter((r) => !(r.key in MEMORY_ROUTE_SCOPES)).map((r) => r.key);
    expect(missing).toEqual([]);
  });

  it('every embeddings handler has a declared scope', () => {
    const unexpected = embeddingRoutes
      .map((r) => r.key)
      .filter((k) => !(k in MEMORY_ROUTE_SCOPES));
    expect(unexpected).toEqual([]);
    expect(indexRoutes.every((r) => r.key in MEMORY_ROUTE_SCOPES)).toBe(true);
  });

  it('has no stale entry: every table route has a real handler', () => {
    const real = new Set([
      ...memoryRoutes,
      ...embeddingRoutes,
      ...listControllerRoutes(SkillsController),
    ].map((r) => r.key));
    const stale = Object.keys(MEMORY_ROUTE_SCOPES).filter((k) => !real.has(k));
    expect(stale).toEqual([]);
  });

  it('every scope is read or write', () => {
    for (const entry of Object.values(MEMORY_ROUTE_SCOPES)) {
      expect(['read', 'write']).toContain(entry.scope);
    }
  });

  it('write routes are the mutations; reads are the GETs and search (search/get cause access counts but stay read)', () => {
    const writes = Object.entries(MEMORY_ROUTE_SCOPES).filter(([, e]) => e.scope === 'write').map(([k]) => k);
    for (const [key, entry] of Object.entries(MEMORY_ROUTE_SCOPES)) {
      const method = key.split(' ')[0];
      if (method === 'GET') expect(entry.scope).toBe('read');
      if (['PATCH', 'DELETE', 'PUT'].includes(method)) expect(entry.scope).toBe('write');
    }
    expect(MEMORY_ROUTE_SCOPES['POST /api/memories/search'].scope).toBe('read');
    expect(MEMORY_ROUTE_SCOPES['GET /api/memories/:id'].scope).toBe('read');
    for (const k of [
      'POST /api/memories/save',
      'POST /api/memories/:id/access',
      'POST /api/memories/relocation-candidates/apply',
      'POST /api/memories/relocation-candidates/dismiss',
      'POST /api/memories/:id/skill-links',
    ]) {
      expect(writes).toContain(k);
    }
  });

  describe('AC-34: index routes', () => {
    it('are in the table with the write scope, a limit and the actor', () => {
      expect(MEMORY_ROUTE_SCOPES['POST /api/embeddings/index/memories']).toEqual({
        scope: 'write', limit: INDEX_MEMORIES_LIMIT, actor: 'userId',
      });
      expect(INDEX_ROUTES_SCOPE).toBe('write');
      expect(INDEX_MEMORIES_LIMIT).toBe(100);
    });

    it('every index handler carries MemoryScopeGuard after the class-level AuthGuard', () => {
      expect(Reflect.getMetadata(GUARDS_METADATA, EmbeddingsController)).toEqual([AuthGuard]);
      for (const r of indexRoutes) {
        expect(Reflect.getMetadata(GUARDS_METADATA, r.handler)).toEqual([MemoryScopeGuard]);
      }
    });
  });

  it('the memories controller runs AuthGuard first, then MemoryScopeGuard', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, MemoriesController)).toEqual([AuthGuard, MemoryScopeGuard]);
  });

  describe('one source of truth with the team-header hook (isMemoryRoute)', () => {
    const concrete = (key: string) =>
      key.split(' ')[1].replace(/:\w+/g, 'abc');

    it('isMemoryRoute matches exactly the table routes the table calls memory routes', () => {
      for (const key of Object.keys(MEMORY_ROUTE_SCOPES)) {
        expect([key, isMemoryRoute({ originalUrl: concrete(key) })]).toEqual([key, isMemoryTableRoute(key)]);
        expect([key, isMemoryRoute({ originalUrl: `${concrete(key)}?x=1`.replace('/api', '') })]).toEqual([key, isMemoryTableRoute(key)]);
      }
    });

    it('deliberate differences: scoped routes that are not memory routes for the team-header hook', () => {
      const diff = Object.keys(MEMORY_ROUTE_SCOPES).filter((k) => !isMemoryTableRoute(k));
      expect(diff.sort()).toEqual([
        'GET /api/skills/:id/memory-links',
        'POST /api/embeddings/generate',
        'POST /api/embeddings/generate/batch',
        'POST /api/embeddings/search',
      ]);
    });

    it('no non-table memory route exists: every memories handler is a memory route', () => {
      for (const r of memoryRoutes) expect(isMemoryRoute({ originalUrl: r.key.split(' ')[1] })).toBe(true);
    });
  });

  describe('documented exclusions and MCP', () => {
    it('GET /skills/:id/memory-links is in the table (read) and its handler carries MemoryScopeGuard', () => {
      const route = listControllerRoutes(SkillsController).find((r) => r.key === 'GET /api/skills/:id/memory-links');
      expect(route).toBeDefined();
      expect(MEMORY_ROUTE_SCOPES['GET /api/skills/:id/memory-links']).toEqual({ scope: 'read' });
      expect(Reflect.getMetadata(GUARDS_METADATA, route!.handler)).toEqual([MemoryScopeGuard]);
      expect(Reflect.getMetadata(GUARDS_METADATA, SkillsController)[0]).toBe(AuthGuard);
    });

    it('POST /embeddings/search is read-scoped and guarded', () => {
      const route = listControllerRoutes(EmbeddingsController).find((r) => r.key === 'POST /api/embeddings/search');
      expect(MEMORY_ROUTE_SCOPES['POST /api/embeddings/search']).toEqual({ scope: 'read' });
      expect(Reflect.getMetadata(GUARDS_METADATA, route!.handler)).toEqual([MemoryScopeGuard]);
    });

    it.each(['POST /api/embeddings/generate', 'POST /api/embeddings/generate/batch'])('%s spends the AI budget: write-scoped and guarded', (key) => {
      const route = listControllerRoutes(EmbeddingsController).find((r) => r.key === key);
      expect(MEMORY_ROUTE_SCOPES[key]).toEqual({ scope: 'write' });
      expect(Reflect.getMetadata(GUARDS_METADATA, route!.handler)).toEqual([MemoryScopeGuard]);
    });

    it('every MCP-delegable memory route is in the table', () => {
      const memoryMcp = [
        'GET /api/memories', 'GET /api/memories/:id', 'GET /api/memories/:id/graph',
        'GET /api/memories/:id/relations', 'GET /api/memories/preferences',
        'GET /api/memories/relocation-candidates', 'PATCH /api/memories/:id',
        'POST /api/memories/:id/access', 'POST /api/memories/relocation-candidates/apply',
        'POST /api/memories/relocation-candidates/dismiss', 'POST /api/memories/save',
        'POST /api/memories/search',
      ];
      for (const key of memoryMcp) {
        const [method, route] = key.split(' ');
        expect(isMcpDelegationRouteAllowed({ method, route })).toBe(true);
        expect(MEMORY_ROUTE_SCOPES[key]).toBeDefined();
      }
    });

    it('GET /api/memories/tags is read-scoped, guarded and not MCP-delegable (ALY-126 AC-10)', () => {
      const route = listControllerRoutes(MemoriesController).find((r) => r.key === 'GET /api/memories/tags');
      expect(route).toBeDefined();
      expect(MEMORY_ROUTE_SCOPES['GET /api/memories/tags']).toEqual({ scope: 'read' });
      expect(isMcpDelegationRouteAllowed({ method: 'GET', route: '/api/memories/tags' })).toBe(false);
    });

    it('routeKeyOf returns null for a non-route function', () => {
      expect(routeKeyOf(MemoriesController, () => undefined)).toBeNull();
    });
  });
});
