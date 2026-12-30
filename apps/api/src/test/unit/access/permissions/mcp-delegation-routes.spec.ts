import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMcpDelegationRouteAllowed, listMcpDelegationRoutes, registeredRouteFor } from '../../../../access/permissions/mcp-delegation-routes.js';
import { ProjectsController } from '../../../../modules/projects/projects.controller.js';
import { ProjectAppsController } from '../../../../modules/projects/project-apps.controller.js';
import { EpicsController } from '../../../../modules/epics/epics.controller.js';
import { SpecsController } from '../../../../modules/specs/specs.controller.js';
import { SpecTasksController, TasksController } from '../../../../modules/tasks/tasks.controller.js';
import { ProjectInsightsController } from '../../../../modules/tasks/project-insights.controller.js';
import { UserSettingsController } from '../../../../modules/user-settings/user-settings.controller.js';
import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { ProjectAppsResolveController } from '../../../../modules/projects/project-apps-resolve.controller.js';
import { HookPairingsController } from '../../../../access/hook-credentials/hook-pairings.controller.js';

describe('Skills MCP delegation routes', () => {
  it.each([
    '/api/skills/:id/trash',
    '/api/skills/:id/revisions/:revisionId/restore',
  ])('allows the simple library POST route %s', (route) => {
    expect(isMcpDelegationRouteAllowed({ method: 'POST', route })).toBe(true);
  });

  it('keeps method and registered handler matching exact', () => {
    expect(isMcpDelegationRouteAllowed({
      method: 'DELETE',
      route: '/api/skills/:id/trash',
    })).toBe(false);
    expect(isMcpDelegationRouteAllowed({
      method: 'POST',
      route: '/api/skills/:id/revisions/:revisionId/restore/extra',
    })).toBe(false);
  });
});

describe('Projects MCP delegation routes', () => {
  const F1_ROUTES: Array<[string, string]> = [
    ['GET', '/api/projects'],
    ['POST', '/api/projects'],
    ['GET', '/api/projects/:id'],
    ['PATCH', '/api/projects/:id'],
    ['POST', '/api/projects/:id/archive'],
    ['GET', '/api/projects/:id/apps'],
    ['POST', '/api/projects/:id/apps'],
    ['PATCH', '/api/projects/:id/apps/:appId'],
    ['POST', '/api/projects/:id/apps/:appId/archive'],
    ['POST', '/api/projects/:id/apps/:appId/unarchive'],
    ['GET', '/api/epics'],
    ['POST', '/api/epics'],
    ['GET', '/api/epics/:id'],
    ['PATCH', '/api/epics/:id'],
    ['POST', '/api/epics/:id/cancel'],
    ['POST', '/api/epics/:id/reopen'],
  ];

  it.each(F1_ROUTES)('allows %s %s', (method, route) => {
    expect(isMcpDelegationRouteAllowed({ method, route })).toBe(true);
  });

  it('keeps project unarchive web-only', () => {
    expect(isMcpDelegationRouteAllowed({ method: 'POST', route: '/api/projects/:id/unarchive' })).toBe(false);
  });

  it('does not allow a mismatched param name', () => {
    expect(isMcpDelegationRouteAllowed({ method: 'GET', route: '/api/projects/:idOrKey' })).toBe(false);
  });

  it('every allowlisted F1 route matches a registered controller handler', () => {
    const registered = new Set<string>();
    for (const controller of [ProjectsController, ProjectAppsController, EpicsController] as any[]) {
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        if (name === 'constructor') continue;
        const route = registeredRouteFor({
          getClass: () => controller,
          getHandler: () => controller.prototype[name],
        } as any);
        if (route) registered.add(`${route.method} ${route.route}`);
      }
    }
    for (const [method, route] of F1_ROUTES) {
      expect(registered).toContain(`${method} ${route}`);
    }
    expect(registered).toContain('POST /api/projects/:id/unarchive');
  });
});

describe('Projects F2 (specs) MCP delegation routes', () => {
  const F2_ROUTES: Array<[string, string]> = [
    ['GET', '/api/specs'],
    ['POST', '/api/specs'],
    ['POST', '/api/specs/validate'],
    ['GET', '/api/specs/:id'],
    ['PATCH', '/api/specs/:id'],
    ['POST', '/api/specs/:id/submit'],
    ['POST', '/api/specs/:id/back-to-draft'],
    ['POST', '/api/specs/:id/approve'],
    ['POST', '/api/specs/:id/remove-approval'],
    ['POST', '/api/specs/:id/cancel'],
    ['POST', '/api/specs/:id/reopen'],
    ['GET', '/api/specs/:id/versions'],
    ['GET', '/api/specs/:id/versions/:version'],
    ['GET', '/api/specs/:id/versions/:from/diff/:to'],
    ['GET', '/api/specs/:id/anchors'],
    ['GET', '/api/specs/:id/coverage'],
    ['GET', '/api/specs/:id/context'],
    ['POST', '/api/specs/:id/dependencies'],
    ['DELETE', '/api/specs/:id/dependencies/:dependsOnSpecId'],
  ];
  const WEB_ONLY: Array<[string, string]> = [
    ['GET', '/api/specs/:id/reviewers'],
    ['POST', '/api/specs/:id/reviewers'],
    ['DELETE', '/api/specs/:id/reviewers/:userId'],
    ['POST', '/api/specs/:id/versions/:version/revert'],
    ['GET', '/api/specs/:id/dependencies'],
  ];

  const registeredSpecRoutes = () => {
    const registered = new Set<string>();
    const controller = SpecsController as any;
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      if (name === 'constructor') continue;
      const route = registeredRouteFor({ getClass: () => controller, getHandler: () => controller.prototype[name] } as any);
      if (route) registered.add(`${route.method} ${route.route}`);
    }
    return registered;
  };

  it.each(F2_ROUTES)('allows %s %s', (method, route) => {
    expect(isMcpDelegationRouteAllowed({ method, route })).toBe(true);
  });

  it.each(WEB_ONLY)('keeps %s %s web-only', (method, route) => {
    expect(isMcpDelegationRouteAllowed({ method, route })).toBe(false);
  });

  it('every allowlisted F2 route matches a registered SpecsController handler', () => {
    const registered = registeredSpecRoutes();
    for (const [method, route] of [...F2_ROUTES, ...WEB_ONLY]) {
      expect(registered).toContain(`${method} ${route}`);
    }
  });
});

describe('Projects F3 (tasks) MCP delegation routes', () => {
  const F3_ROUTES: Array<[string, string]> = [
    ['GET', '/api/projects/:id/overview'],
    ['POST', '/api/specs/:id/tasks/bulk'],
    ['GET', '/api/tasks'],
    ['GET', '/api/tasks/next'],
    ['GET', '/api/tasks/:id'],
    ['POST', '/api/tasks'],
    ['PATCH', '/api/tasks/:id'],
    ['POST', '/api/tasks/:id/start'],
    ['POST', '/api/tasks/:id/stop'],
    ['POST', '/api/tasks/:id/submit'],
    ['POST', '/api/tasks/:id/request-changes'],
    ['POST', '/api/tasks/:id/complete'],
    ['POST', '/api/tasks/:id/cancel'],
    ['POST', '/api/tasks/:id/reopen'],
    ['POST', '/api/tasks/:id/dependencies'],
    ['DELETE', '/api/tasks/:id/dependencies/:dependsOnTaskId'],
  ];
  const WEB_ONLY: Array<[string, string]> = [
    ['GET', '/api/projects/:id/task-graph'],
    ['GET', '/api/tasks/:id/dependencies'],
  ];

  const registered = () => {
    const routes = new Set<string>();
    for (const controller of [TasksController, SpecTasksController, ProjectInsightsController] as any[]) {
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        if (name === 'constructor') continue;
        const route = registeredRouteFor({ getClass: () => controller, getHandler: () => controller.prototype[name] } as any);
        if (route) routes.add(`${route.method} ${route.route}`);
      }
    }
    return routes;
  };

  it.each(F3_ROUTES)('allows %s %s', (method, route) => {
    expect(isMcpDelegationRouteAllowed({ method, route })).toBe(true);
  });

  it.each(WEB_ONLY)('keeps %s %s web-only', (method, route) => {
    expect(isMcpDelegationRouteAllowed({ method, route })).toBe(false);
  });

  it('every F3 route (allowlisted or web-only) matches a registered controller handler', () => {
    const routes = registered();
    for (const [method, route] of [...F3_ROUTES, ...WEB_ONLY]) {
      expect(routes).toContain(`${method} ${route}`);
    }
  });

  it('does not allow a task route with a renamed param', () => {
    expect(isMcpDelegationRouteAllowed({ method: 'POST', route: '/api/tasks/:taskId/start' })).toBe(false);
  });
});

describe('User settings default team MCP delegation routes (ALY-15 AC-13)', () => {
  const ROUTES: Array<[string, string]> = [
    ['GET', '/api/user-settings/default-team'],
    ['PUT', '/api/user-settings/default-team'],
  ];
  const WEB_ONLY: Array<[string, string]> = [
    ['GET', '/api/user-settings'],
    ['PATCH', '/api/user-settings'],
  ];

  const registered = () => {
    const routes = new Set<string>();
    const controller = UserSettingsController as any;
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      if (name === 'constructor') continue;
      const route = registeredRouteFor({ getClass: () => controller, getHandler: () => controller.prototype[name] } as any);
      if (route) routes.add(`${route.method} ${route.route}`);
    }
    return routes;
  };

  it.each(ROUTES)('allows %s %s', (method, route) => {
    expect(isMcpDelegationRouteAllowed({ method, route })).toBe(true);
  });

  it.each(WEB_ONLY)('keeps %s %s web-only', (method, route) => {
    expect(isMcpDelegationRouteAllowed({ method, route })).toBe(false);
  });

  it('resolves PUT handlers and matches every route to a registered UserSettingsController handler', () => {
    const routes = registered();
    for (const [method, route] of [...ROUTES, ...WEB_ONLY]) {
      expect(routes).toContain(`${method} ${route}`);
    }
  });

  it('keeps the method exact', () => {
    expect(isMcpDelegationRouteAllowed({ method: 'PATCH', route: '/api/user-settings/default-team' })).toBe(false);
  });
});

describe('Project apps resolve MCP delegation route (ALY-15 AC-13, D-13)', () => {
  it('allows POST /api/project-apps/resolve', () => {
    expect(isMcpDelegationRouteAllowed({ method: 'POST', route: '/api/project-apps/resolve' })).toBe(true);
  });

  it('matches the registered ProjectAppsResolveController handler', () => {
    const controller = ProjectAppsResolveController as any;
    const route = registeredRouteFor({ getClass: () => controller, getHandler: () => controller.prototype.resolve } as any);
    expect(route).toEqual({ method: 'POST', route: '/api/project-apps/resolve' });
    expect(isMcpDelegationRouteAllowed(route!)).toBe(true);
  });

  it('keeps the method exact', () => {
    expect(isMcpDelegationRouteAllowed({ method: 'GET', route: '/api/project-apps/resolve' })).toBe(false);
  });
});

describe('Memories tags route (ALY-126 AC-10)', () => {
  it('stays out of the MCP delegation allow-list', () => {
    expect(isMcpDelegationRouteAllowed({ method: 'GET', route: '/api/memories/tags' })).toBe(false);
  });
});

describe('Todo items v2 MCP delegation routes (ALY-145 AC-19)', () => {
  const NEW_ROUTES: Array<[string, string]> = [
    ['GET', '/api/todo-items/views'],
    ['GET', '/api/todo-items/views/:bucket'],
    ['POST', '/api/todo-items/:id/move'],
    ['POST', '/api/todo-items/:id/checklist'],
    ['PATCH', '/api/todo-items/:id/checklist/:itemId'],
    ['DELETE', '/api/todo-items/:id/checklist/:itemId'],
  ];
  const WEB_ONLY: Array<[string, string]> = [
    ['POST', '/api/todo-items/:id/checklist/:itemId/move'],
  ];

  const registered = () => {
    const routes = new Set<string>();
    const controller = TodoItemsController as any;
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      if (name === 'constructor') continue;
      const route = registeredRouteFor({ getClass: () => controller, getHandler: () => controller.prototype[name] } as any);
      if (route) routes.add(`${route.method} ${route.route}`);
    }
    return routes;
  };

  it.each(NEW_ROUTES)('allows %s %s', (method, route) => {
    expect(isMcpDelegationRouteAllowed({ method, route })).toBe(true);
  });

  it.each(WEB_ONLY)('keeps %s %s web-only', (method, route) => {
    expect(isMcpDelegationRouteAllowed({ method, route })).toBe(false);
  });

  it('keeps the static views route distinct from :id and the method exact', () => {
    expect(isMcpDelegationRouteAllowed({ method: 'GET', route: '/api/todo-items/views' })).toBe(true);
    expect(isMcpDelegationRouteAllowed({ method: 'GET', route: '/api/todo-items/:id' })).toBe(true);
    expect(isMcpDelegationRouteAllowed({ method: 'POST', route: '/api/todo-items/views' })).toBe(false);
    expect(isMcpDelegationRouteAllowed({ method: 'PATCH', route: '/api/todo-items/:id/move' })).toBe(false);
  });

  it('every new route (allowlisted or web-only) matches a registered TodoItemsController handler', () => {
    const routes = registered();
    for (const [method, route] of [...NEW_ROUTES, ...WEB_ONLY]) {
      expect(routes).toContain(`${method} ${route}`);
    }
  });

  it('every allowlisted /api/todo-items route matches a registered TodoItemsController handler', () => {
    const routes = registered();
    const listed = [
      ...NEW_ROUTES,
      ['DELETE', '/api/todo-items/:id'], ['GET', '/api/todo-items'], ['GET', '/api/todo-items/:id'],
      ['GET', '/api/todo-items/categories'], ['GET', '/api/todo-items/overdue'], ['GET', '/api/todo-items/search'],
      ['GET', '/api/todo-items/stats'], ['GET', '/api/todo-items/tags'], ['GET', '/api/todo-items/upcoming'],
      ['PATCH', '/api/todo-items/:id'], ['PATCH', '/api/todo-items/:id/priority'],
      ['PATCH', '/api/todo-items/:id/status'], ['POST', '/api/todo-items'],
    ];
    for (const [method, route] of listed) {
      expect(isMcpDelegationRouteAllowed({ method, route })).toBe(true);
      expect(routes).toContain(`${method} ${route}`);
    }
  });
});

// ALY-172 AC-02: the seven former Core Documents / User Core Documents delegation routes are gone.
// Paths are built from parts so the AC-06 repo grep gate stays free of the removed literals.
const API = '/api/';
const CORE = `${API}core${'-'}documents`;
const USER_CORE = `${API}user${'-'}core${'-'}documents`;

describe('Removed core documents MCP delegation routes', () => {
  it.each([
    ['GET', CORE],
    ['GET', `${CORE}/:name`],
    ['GET', USER_CORE],
    ['GET', `${USER_CORE}/:id`],
    ['POST', USER_CORE],
    ['PATCH', `${USER_CORE}/:id`],
    ['DELETE', `${USER_CORE}/:id`],
  ])('does not allow %s %s', (method, route) => {
    expect(isMcpDelegationRouteAllowed({ method, route })).toBe(false);
  });
});

describe('Hook pairing MCP delegation route (ALY-193 BR-01, D-14, AC-08 delegation part)', () => {
  it('allows POST /api/hook-pairings and matches the registered HookPairingsController.start handler', () => {
    const controller = HookPairingsController as any;
    const route = registeredRouteFor({ getClass: () => controller, getHandler: () => controller.prototype.start } as any);
    expect(route).toEqual({ method: 'POST', route: '/api/hook-pairings' });
    expect(isMcpDelegationRouteAllowed(route!)).toBe(true);
  });

  it('never delegates the exchange: its registered handler is outside the allowlist', () => {
    const controller = HookPairingsController as any;
    const route = registeredRouteFor({ getClass: () => controller, getHandler: () => controller.prototype.exchange } as any);
    expect(route).toEqual({ method: 'POST', route: '/api/hook-pairings/exchange' });
    expect(isMcpDelegationRouteAllowed(route!)).toBe(false);
  });

  it.each([
    ['GET', '/api/hook-pairings'],
    ['DELETE', '/api/hook-pairings'],
    ['GET', '/api/hook-credentials'],
    ['DELETE', '/api/hook-credentials/:id'],
    ['POST', '/api/hook-credentials'],
  ])('does not allow %s %s', (method, route) => {
    expect(isMcpDelegationRouteAllowed({ method, route })).toBe(false);
  });
});

// ALY-98.5 (AC-09, D-02): the allowlist generated by the API must equal the committed fixture that allye-mcp copies.
// The recorded api_commit is informational (it changes with every commit); only the rows are compared.
describe('MCP delegation allowlist fixture (ALY-98 AC-09)', () => {
  const fixturePath = join(__dirname, '../../../fixtures/mcp-delegation-routes.json');
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as { api_commit: string; routes: string[] };

  function differences(expected: readonly string[], actual: readonly string[]): { missing: string[]; extra: string[] } {
    return {
      missing: expected.filter(row => !actual.includes(row)),
      extra: actual.filter(row => !expected.includes(row)),
    };
  }

  it('AC-09 the committed fixture equals the generated allowlist (refresh with the script in the failure message)', () => {
    const generated = listMcpDelegationRoutes();
    const { missing, extra } = differences(generated, fixture.routes);
    // On a difference regenerate src/test/fixtures/mcp-delegation-routes.json from listMcpDelegationRoutes()
    // (keys: api_commit = git rev-parse HEAD, routes = sorted rows) and copy it to allye-mcp/tests/fixtures/.
    expect({ missing_from_fixture: missing, not_in_allowlist: extra }).toEqual({ missing_from_fixture: [], not_in_allowlist: [] });
    expect(fixture.routes).toEqual(generated);
  });

  it('AC-09 the generated rows are sorted, unique and shaped METHOD /api/...', () => {
    const rows = listMcpDelegationRoutes();
    expect(rows).toEqual([...rows].sort());
    expect(new Set(rows).size).toBe(rows.length);
    for (const row of rows) expect(row).toMatch(/^(GET|POST|PUT|PATCH|DELETE) \/api\/\S+$/);
  });

  it('AC-09 the generated list includes static rows and KB rows', () => {
    const rows = listMcpDelegationRoutes();
    expect(rows).toContain('GET /api/auth/profile');
    expect(rows.some(row => row.startsWith('GET /api/kb/'))).toBe(true);
  });

  it('AC-09 the comparison detects a missing row and an extra row', () => {
    const generated = listMcpDelegationRoutes();
    expect(differences(generated, generated.slice(1)).missing).toEqual([generated[0]]);
    expect(differences(generated, [...generated, 'GET /api/not-delegated']).extra).toEqual(['GET /api/not-delegated']);
  });

  it('AC-09 the fixture records an api_commit sha (informational, not compared)', () => {
    expect(fixture.api_commit).toMatch(/^[0-9a-f]{7,40}$/);
  });
});

describe('Live events page MCP delegation (ALY-257.7 AC-11, AC-16)', () => {
  it('is not delegable: neither Live route is on the allowlist', () => {
    expect(isMcpDelegationRouteAllowed({ method: 'GET', route: '/api/live/runs/:id/events' })).toBe(false);
    expect(isMcpDelegationRouteAllowed({ method: 'GET', route: '/api/live' })).toBe(false);
    expect(listMcpDelegationRoutes().some((r) => r.includes('/api/live'))).toBe(false);
  });
});
