import 'reflect-metadata';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, Get, Post, UseGuards } from '@nestjs/common';
import { AppModule } from '../../../app.module.js';
import { RequirePermissions } from '../../../access/permissions/decorators/permissions.decorator.js';
import {
  buildInventory,
  collectControllers,
  diffInventory,
  isEmptyDiff,
  labelsOf,
  mergeInventory,
  serializeInventory,
  type RouteInventoryEntry,
} from '../../support/route-census.js';

/**
 * ALY-95.1 (AC-06, BR-02, D-05): the approved route inventory census. The live metadata walk over AppModule
 * (METHOD, full path with the `api` prefix, controller, guards, permission keys) must equal
 * src/test/fixtures/route-inventory.json; a difference fails and names the added, removed and changed routes.
 *
 * Regenerate after an intentional route change (reviewable diff, preserves reviewed dispositions):
 *   UPDATE_ROUTE_INVENTORY=1 bunx jest --maxWorkers=4 --testPathPatterns=test/unit/architecture/route-inventory.census
 * Disposition, reason and coverageId are human-owned (ALY-95.2); regeneration merges them by key and never clears them.
 */

const INVENTORY_PATH = join(__dirname, '../../fixtures/route-inventory.json');
const readApproved = (): RouteInventoryEntry[] => (existsSync(INVENTORY_PATH) ? JSON.parse(readFileSync(INVENTORY_PATH, 'utf8')) : []);

const describeDiff = (d: ReturnType<typeof diffInventory>) =>
  ['added', 'removed', 'changed'].flatMap((k) => (d[k as keyof typeof d].length ? [`${k}:`, ...d[k as keyof typeof d].map((x) => `  ${x}`)] : [])).join('\n');

const entry = (over: Partial<RouteInventoryEntry>): RouteInventoryEntry => ({
  key: 'GET /api/a',
  controller: 'AController',
  handler: 'get',
  guards: ['AuthGuard'],
  permissions: [],
  sudo: false,
  skillDistributionToken: false,
  disposition: null,
  reason: null,
  coverageId: null,
  ...over,
});

describe('Route inventory census (ALY-95.1)', () => {
  const live = buildInventory(collectControllers(AppModule));

  it('AC-06 the live route table equals the approved inventory file', () => {
    if (process.env.UPDATE_ROUTE_INVENTORY === '1') {
      writeFileSync(INVENTORY_PATH, serializeInventory(mergeInventory(live, readApproved())));
    }
    const diff = diffInventory(readApproved(), live);
    if (!isEmptyDiff(diff)) {
      throw new Error(`Route inventory differs from src/test/fixtures/route-inventory.json (regenerate with UPDATE_ROUTE_INVENTORY=1):\n${describeDiff(diff)}`);
    }
  });

  it('BR-02 walks the real graph and keys every route once per METHOD and path', () => {
    expect(live.length).toBeGreaterThan(100);
    const keys = live.map((e) => e.key);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
    expect(keys).toContain('GET /health');
    expect(keys.filter((k) => k.startsWith('GET /api/health'))).toEqual([]);
    expect(live.map((e) => e.key)).toEqual([...keys].sort());
  });

  it('is deterministic: the file is the serialization of a sorted walk, with null dispositions until ALY-95.2', () => {
    expect(serializeInventory(live)).toBe(serializeInventory(buildInventory(collectControllers(AppModule))));
    expect(JSON.stringify(live)).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  describe('red fixtures (pure, synthetic inputs)', () => {
    const base = [entry({}), entry({ key: 'POST /api/b', controller: 'BController', handler: 'post' })];

    it('names an added route', () => {
      const diff = diffInventory(base, [...base, entry({ key: 'DELETE /api/c', controller: 'CController', handler: 'del' })]);
      expect(diff).toEqual({ added: ['DELETE /api/c [CController.del]'], removed: [], changed: [] });
    });

    it('names a removed route', () => {
      const diff = diffInventory(base, [base[0]]);
      expect(diff).toEqual({ added: [], removed: ['POST /api/b [BController.post]'], changed: [] });
    });

    it('names a changed route (guards, permissions, sudo)', () => {
      const changed = [entry({ guards: [], permissions: ['any:projects:select'], sudo: true }), base[1]];
      const diff = diffInventory(base, changed);
      expect(diff.added).toEqual([]);
      expect(diff.removed).toEqual([]);
      expect(diff.changed).toHaveLength(1);
      expect(diff.changed[0]).toContain('GET /api/a [AController.get]');
      expect(diff.changed[0]).toContain('guards ["AuthGuard"] -> []');
      expect(diff.changed[0]).toContain('permissions [] -> ["any:projects:select"]');
      expect(diff.changed[0]).toContain('sudo false -> true');
    });

    it('reports a moved handler as changed and ignores the human-owned fields', () => {
      const moved = diffInventory(base, [entry({ controller: 'A2Controller' }), base[1]]);
      expect(moved).toEqual({ added: [], removed: [], changed: ['GET /api/a: moved AController.get -> A2Controller.get'] });
      expect(isEmptyDiff(diffInventory(base, [entry({ disposition: 'public', reason: 'x', coverageId: 'c' }), base[1]]))).toBe(true);
    });

    it('merge preserves reviewed dispositions and drops nothing from the live walk', () => {
      const reviewed = [entry({ disposition: 'public', reason: 'why', coverageId: 'case-1' })];
      const merged = mergeInventory([entry({ guards: [] }), base[1]], reviewed);
      expect(merged[0]).toMatchObject({ guards: [], disposition: 'public', reason: 'why', coverageId: 'case-1' });
      expect(merged[1].disposition).toBeNull();
    });

    it('merge and serialize carry coverageIds (sorted) and omit them when empty (ALY-95.2)', () => {
      const reviewed = [entry({ coverageId: 'a:GET /api/a', coverageIds: ['z:GET /api/a', 'b:GET /api/a'] })];
      const merged = mergeInventory([entry({}), base[1]], reviewed);
      expect(merged[0].coverageIds).toEqual(['b:GET /api/a', 'z:GET /api/a']);
      expect(merged[1].coverageIds).toBeUndefined();
      const parsed = JSON.parse(serializeInventory(merged));
      expect(parsed[0].coverageIds).toEqual(['b:GET /api/a', 'z:GET /api/a']);
      expect('coverageIds' in parsed[1]).toBe(false);
      expect(JSON.parse(serializeInventory([entry({ coverageIds: [] })]))[0]).not.toHaveProperty('coverageIds');
    });

    it('handles array PATH_METADATA and a real decorated controller', () => {
      @Controller(['alpha', 'beta'])
      class ArrayController {
        @UseGuards(class FakeGuard {})
        @RequirePermissions({ module: 'projects' as never, action: 'select' as never })
        @Get(['x', '/y/'])
        read() {}

        @Post()
        write() {}
      }
      expect(labelsOf(ArrayController, ArrayController.prototype.read)).toEqual([
        'GET /api/alpha/x',
        'GET /api/alpha/y',
        'GET /api/beta/x',
        'GET /api/beta/y',
      ]);
      const built = buildInventory([ArrayController]);
      expect(built.map((e) => e.key)).toEqual([
        'GET /api/alpha/x', 'GET /api/alpha/y', 'GET /api/beta/x', 'GET /api/beta/y',
        'POST /api/alpha', 'POST /api/beta',
      ]);
      expect(built[0]).toMatchObject({ guards: ['FakeGuard'], permissions: ['any:projects:select'] });
    });
  });
});
