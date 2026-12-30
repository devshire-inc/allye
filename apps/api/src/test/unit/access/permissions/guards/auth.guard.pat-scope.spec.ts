import "reflect-metadata";
import { ExecutionContext, ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { METHOD_METADATA } from "@nestjs/common/constants.js";
import { Reflector } from "@nestjs/core";
import { AuthGuard } from "../../../../../access/permissions/guards/auth.guard.js";
import { registeredRouteFor } from "../../../../../access/permissions/mcp-delegation-routes.js";
import type { JwtService } from "../../../../../access/jwt/jwt.service.js";
import type { PatService } from "../../../../../access/pat/pat.service.js";
import type { PrismaService } from "../../../../../database/prisma.service.js";
import type { SupabaseService } from "../../../../../access/supabase/supabase.service.js";
import { PAT_LEGACY_DENIED_MESSAGE } from "../../../../../access/pat/pat-legacy.js";
import { routeKeyFor } from "../../../../../access/pat/pat-route-scopes.js";
import { LoggerService } from "../../../../../common/logging/logger.service.js";
import { resetPatScopeModeWarning, resetPatLegacyFullAccessUntilWarning } from "../../../../../config/environments.js";
import { SpecsController } from "../../../../../modules/specs/specs.controller.js";
import { EpicsController } from "../../../../../modules/epics/epics.controller.js";
import { ProjectsController } from "../../../../../modules/projects/projects.controller.js";
import { TasksController } from "../../../../../modules/tasks/tasks.controller.js";
import { MemoriesController } from "../../../../../modules/memories/memories.controller.js";
import { LiveController } from "../../../../../modules/live/live.controller.js";
import { UsersController } from "../../../../../modules/users/users.controller.js";
import { SkillsController } from "../../../../../modules/skills/skills.controller.js";

type Ctor = new (...args: never[]) => object;
type PatBearer = NonNullable<Awaited<ReturnType<PatService["resolveBearer"]>>>;

/** The real handler of `METHOD /api/path` on a real controller, found through the same metadata the guard reads. */
function handlerOf(controller: Ctor, key: string): (...args: never[]) => unknown {
  const proto = controller.prototype as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(proto)) {
    const fn = proto[name];
    if (typeof fn !== "function" || Reflect.getMetadata(METHOD_METADATA, fn) === undefined) continue;
    const route = registeredRouteFor({ getClass: () => controller, getHandler: () => fn } as unknown as ExecutionContext);
    if (route && `${route.method} ${route.route}` === key) return fn as (...args: never[]) => unknown;
  }
  throw new Error(`no handler for ${key} on ${controller.name}`);
}

const ROUTES = {
  specCreate: { controller: SpecsController, key: "POST /api/specs" },
  specGet: { controller: SpecsController, key: "GET /api/specs/:id" },
  specPatch: { controller: SpecsController, key: "PATCH /api/specs/:id" },
  specDeleteDep: { controller: SpecsController, key: "DELETE /api/specs/:id/dependencies/:dependsOnSpecId" },
  epicList: { controller: EpicsController, key: "GET /api/epics" },
  epicCreate: { controller: EpicsController, key: "POST /api/epics" },
  epicPatch: { controller: EpicsController, key: "PATCH /api/epics/:id" },
  projectList: { controller: ProjectsController, key: "GET /api/projects" },
  projectCreate: { controller: ProjectsController, key: "POST /api/projects" },
  projectPatch: { controller: ProjectsController, key: "PATCH /api/projects/:id" },
  taskList: { controller: TasksController, key: "GET /api/tasks" },
  taskCreate: { controller: TasksController, key: "POST /api/tasks" },
  taskPatch: { controller: TasksController, key: "PATCH /api/tasks/:id" },
  memSearch: { controller: MemoriesController, key: "POST /api/memories/search" },
  memSave: { controller: MemoriesController, key: "POST /api/memories/save" },
  memGet: { controller: MemoriesController, key: "GET /api/memories" },
  live: { controller: LiveController, key: "GET /api/live" },
  usersList: { controller: UsersController, key: "GET /api/users" },
  exportMerged: { controller: SkillsController, key: "GET /api/skills/export/merged" },
} as const;

describe("AuthGuard PAT scope enforcement (ALY-213.4)", () => {
  const savedEnv = { mode: process.env.PAT_SCOPE_MODE, until: process.env.PAT_LEGACY_FULL_ACCESS_UNTIL };
  let guard: AuthGuard;
  let jwt: { verifyBearer: jest.Mock; verifySkillDistributionExecutionBearer: jest.Mock };
  let pats: { resolveBearer: jest.Mock };
  let warn: jest.SpyInstance;
  let seq = 0;

  beforeEach(() => {
    jwt = { verifyBearer: jest.fn(), verifySkillDistributionExecutionBearer: jest.fn().mockResolvedValue(null) };
    pats = { resolveBearer: jest.fn() };
    guard = new AuthGuard(
      jwt as unknown as JwtService,
      pats as unknown as PatService,
      {} as PrismaService,
      {} as SupabaseService,
      { getAllAndOverride: jest.fn() } as unknown as Reflector,
    );
    warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    delete process.env.PAT_SCOPE_MODE;
    delete process.env.PAT_LEGACY_FULL_ACCESS_UNTIL;
    resetPatScopeModeWarning();
    resetPatLegacyFullAccessUntilWarning();
    seq += 1;
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    for (const [name, value] of [["PAT_SCOPE_MODE", savedEnv.mode], ["PAT_LEGACY_FULL_ACCESS_UNTIL", savedEnv.until]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const enforce = () => { process.env.PAT_SCOPE_MODE = "enforce"; };

  function pat(scopes: string[], scopeState: PatBearer["scopeState"] = "scoped", patId = `pat-${seq}`): PatBearer {
    return { ownerId: "owner-1", patId, tenantId: "tenant-1", teamIds: ["team-1"], scopes, scopeState };
  }

  function contextFor(route: { controller: Ctor; key: string } | null, method?: string): ExecutionContext {
    const req = {
      headers: { authorization: "Bearer fnx_throwaway-test-value" },
      query: {},
      method: method ?? route?.key.split(" ")[0] ?? "GET",
      originalUrl: "/api/unmapped",
    };
    return {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => (route ? handlerOf(route.controller, route.key) : {}),
      getClass: () => (route ? route.controller : AuthGuard),
    } as unknown as ExecutionContext;
  }

  async function call(bearer: PatBearer, route: keyof typeof ROUTES | null, method?: string): Promise<boolean> {
    pats.resolveBearer.mockResolvedValue(bearer);
    return guard.canActivate(contextFor(route ? ROUTES[route] : null, method));
  }

  async function denial(bearer: PatBearer, route: keyof typeof ROUTES | null) {
    try {
      await call(bearer, route);
    } catch (e) {
      expect(e).toBeInstanceOf(ForbiddenException);
      return (e as ForbiddenException).getResponse() as Record<string, unknown>;
    }
    throw new Error("expected a 403");
  }

  describe("route keys of the real handlers match the table (the census contract)", () => {
    it.each(Object.entries(ROUTES))("%s", (_name, route) => {
      const registered = registeredRouteFor({ getClass: () => route.controller, getHandler: () => handlerOf(route.controller, route.key) } as unknown as ExecutionContext);
      expect(routeKeyFor(registered!.method, registered!.route)).toBe(route.key);
    });
  });

  describe("AC-01 enforce: missing scope", () => {
    it("answers 403 PAT_SCOPE_REQUIRED per D-07 before the handler", async () => {
      enforce();
      const body = await denial(pat(["read:projects"]), "specCreate");
      expect(body).toEqual({
        code: "PAT_SCOPE_REQUIRED",
        message: "This token lacks the scope 'write:projects' required for POST /api/specs. Create a token with that scope in Settings → Tokens.",
        required_scope: "write:projects",
        route: "POST /api/specs",
        how_to_fix: "Create a token with the scope 'write:projects' in Settings → Tokens.",
      });
    });

    it("does not log would-deny in enforce mode and never logs token material", async () => {
      enforce();
      await denial(pat(["read:projects"]), "specCreate");
      expect(JSON.stringify(warn.mock.calls)).not.toContain("fnx_");
    });

    it("keeps a 403 (not a 401) from the PAT branch", async () => {
      enforce();
      pats.resolveBearer.mockResolvedValue(pat([]));
      await expect(guard.canActivate(contextFor(ROUTES.specCreate))).rejects.not.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe("AC-02 read:projects only", () => {
    beforeEach(enforce);
    it.each(["projectList", "epicList", "taskList", "specGet"] as const)("allows the read %s", async (route) => {
      await expect(call(pat(["read:projects"]), route)).resolves.toBe(true);
    });
    it("allows HEAD on the GET handler", async () => {
      await expect(call(pat(["read:projects"]), "specGet", "HEAD")).resolves.toBe(true);
    });
    it.each([
      "projectCreate", "projectPatch", "epicCreate", "epicPatch", "specCreate", "specPatch", "specDeleteDep", "taskCreate", "taskPatch",
    ] as const)("denies the mutation %s", async (route) => {
      expect((await denial(pat(["read:projects"]), route)).code).toBe("PAT_SCOPE_REQUIRED");
    });
    it("write covers read", async () => {
      await expect(call(pat(["write:projects"]), "specGet")).resolves.toBe(true);
      await expect(call(pat(["write:projects"]), "specCreate")).resolves.toBe(true);
    });
  });

  describe("AC-03 read:memories only", () => {
    beforeEach(enforce);
    it("allows POST /memories/search and the read, denies saving", async () => {
      await expect(call(pat(["read:memories"]), "memSearch")).resolves.toBe(true);
      await expect(call(pat(["read:memories"]), "memGet")).resolves.toBe(true);
      expect((await denial(pat(["read:memories"]), "memSave")).required_scope).toBe("write:memories");
    });
  });

  describe("AC-04 Live read", () => {
    beforeEach(enforce);
    it.each([["read:agent_runs"], ["agent_runs:read"]])("a PAT scoped %s reaches Live", async (scope) => {
      // resolveBearer returns normalized scopes; the alias spelling is also covered by scopeCovers
      await expect(call(pat([scope]), "live")).resolves.toBe(true);
    });
    it.each(Object.keys(ROUTES).filter((name) => !["live", "exportMerged"].includes(name)))("denies %s", async (name) => {
      await denial(pat(["read:agent_runs"]), name as keyof typeof ROUTES);
    });
  });

  describe("AC-05 deny and any-pat", () => {
    beforeEach(enforce);
    it("denies a deny route with a not-available message and a null required scope", async () => {
      const body = await denial(pat(["write:projects", "write:memories", "write:teams"]), "usersList");
      expect(body.code).toBe("PAT_SCOPE_REQUIRED");
      expect(body.required_scope).toBeNull();
      expect(body.route).toBe("GET /api/users");
      expect(String(body.message)).toContain("not available to tokens");
    });
    it("serves an any-pat route to any scoped PAT", async () => {
      await expect(call(pat(["read:todos"]), "exportMerged")).resolves.toBe(true);
    });
  });

  describe("AC-06 unmapped", () => {
    it("denies a route with no table entry (null route)", async () => {
      enforce();
      const body = await denial(pat(["write:projects"]), null);
      expect(body.code).toBe("PAT_SCOPE_REQUIRED");
      expect(body.required_scope).toBeNull();
    });
  });

  describe("AC-08 legacy", () => {
    beforeEach(() => {
      enforce();
      jest.useFakeTimers();
      jest.setSystemTime(new Date("2031-01-01T00:00:00Z"));
    });
    const legacyEvents = () => warn.mock.calls.filter(([message]) => message === "pat.legacy_full_access_used");

    it("allows every route, even deny routes, before the sunset", async () => {
      process.env.PAT_LEGACY_FULL_ACCESS_UNTIL = "2031-02-01T00:00:00Z";
      const legacy = pat([], "legacy");
      await expect(call(legacy, "specCreate")).resolves.toBe(true);
      await expect(call(legacy, "usersList")).resolves.toBe(true);
    });

    it("logs the use once per PAT per hour with patId and route, no token", async () => {
      process.env.PAT_LEGACY_FULL_ACCESS_UNTIL = "2031-02-01T00:00:00Z";
      const legacy = pat([], "legacy", "pat-legacy-1");
      await call(legacy, "specCreate");
      await call(legacy, "specGet");
      expect(legacyEvents()).toHaveLength(1);
      expect(legacyEvents()[0][1]).toMatchObject({ data: { patId: "pat-legacy-1", route: "POST /api/specs" } });
      expect(JSON.stringify(warn.mock.calls)).not.toContain("fnx_");
      jest.setSystemTime(new Date("2031-01-01T00:59:59Z"));
      await call(legacy, "specGet");
      expect(legacyEvents()).toHaveLength(1);
      jest.setSystemTime(new Date("2031-01-01T01:00:01Z"));
      await call(legacy, "specGet");
      expect(legacyEvents()).toHaveLength(2);
      await call(pat([], "legacy", "pat-legacy-2"), "specGet");
      expect(legacyEvents()).toHaveLength(3);
    });

    it("denies at or after the sunset with the exact message", async () => {
      process.env.PAT_LEGACY_FULL_ACCESS_UNTIL = "2031-01-01T00:00:00Z";
      const body = await denial(pat([], "legacy"), "specGet");
      expect(body.code).toBe("PAT_SCOPE_REQUIRED");
      expect(body.message).toBe(PAT_LEGACY_DENIED_MESSAGE);
      expect(body.required_scope).toBeNull();
    });

    it.each([undefined, "", "not-a-date"])("denies when the sunset is %p", async (value) => {
      if (value !== undefined) process.env.PAT_LEGACY_FULL_ACCESS_UNTIL = value;
      expect((await denial(pat([], "legacy"), "specGet")).message).toBe(PAT_LEGACY_DENIED_MESSAGE);
    });
  });

  describe("AC-09 malformed", () => {
    it("denies every route, including any-pat", async () => {
      enforce();
      process.env.PAT_LEGACY_FULL_ACCESS_UNTIL = "2099-01-01T00:00:00Z";
      for (const route of ["specGet", "exportMerged", "live"] as const) {
        expect((await denial(pat([], "malformed"), route)).code).toBe("PAT_SCOPE_REQUIRED");
      }
    });
  });

  describe("AC-11 log mode", () => {
    beforeEach(() => { process.env.PAT_SCOPE_MODE = "log"; });

    it.each(["log", " LOG "])("allows everything and logs the would-be denial (mode %p)", async (mode) => {
      process.env.PAT_SCOPE_MODE = mode;
      await expect(call(pat(["read:projects"], "scoped", "pat-log"), "specCreate")).resolves.toBe(true);
      expect(warn).toHaveBeenCalledWith(
        "pat.scope_would_deny",
        expect.objectContaining({
          data: expect.objectContaining({ patId: "pat-log", route: "POST /api/specs", requiredScope: "write:projects", reason: "scope" }),
        }),
      );
    });

    it.each([
      ["deny", pat(["read:projects"]), "usersList"],
      ["malformed", pat([], "malformed"), "specGet"],
      ["legacy_expired", pat([], "legacy"), "specGet"],
      ["unmapped", pat(["read:projects"]), null],
    ] as const)("logs reason %s without denying", async (reason, bearer, route) => {
      await expect(call(bearer, route)).resolves.toBe(true);
      expect(warn).toHaveBeenCalledWith("pat.scope_would_deny", expect.objectContaining({ data: expect.objectContaining({ reason }) }));
    });

    it("logs nothing for an allowed call", async () => {
      await call(pat(["read:projects"]), "specGet");
      expect(warn.mock.calls.filter(([m]) => m === "pat.scope_would_deny")).toHaveLength(0);
    });
  });

  describe("PAT_SCOPE_MODE unset, empty or invalid", () => {
    it.each([undefined, "", "enfroce"])("%p enforces", async (mode) => {
      if (mode !== undefined) process.env.PAT_SCOPE_MODE = mode;
      await denial(pat(["read:projects"]), "specCreate");
    });
  });

  describe("AC-12 other principals are untouched, even in enforce mode", () => {
    beforeEach(enforce);

    it("delegation", async () => {
      const req = { headers: {}, query: {}, method: "POST", mcpDelegation: { isMcpDelegation: true, userId: "u", tenantId: "t", teamId: "tm", teamIds: ["tm"], grantId: "g", clientId: "c", resource: "r", scopes: [] } };
      const context = { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => handlerOf(SpecsController, "POST /api/specs"), getClass: () => SpecsController } as unknown as ExecutionContext;
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(pats.resolveBearer).not.toHaveBeenCalled();
    });

    it("hook credential", async () => {
      const req = { headers: {}, query: {}, method: "POST", hookPrincipal: { credentialId: "h1", userId: "u", tenantId: "t", teamIds: [], scopes: [] } };
      const context = { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => handlerOf(SpecsController, "POST /api/specs"), getClass: () => SpecsController } as unknown as ExecutionContext;
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(pats.resolveBearer).toHaveBeenCalledTimes(0);
    });

    it("a bearer that is not a PAT (JWT path) never meets the scope table", async () => {
      pats.resolveBearer.mockResolvedValue(null);
      jwt.verifyBearer.mockRejectedValue(new UnauthorizedException("x"));
      await expect(guard.canActivate(contextFor(ROUTES.usersList))).rejects.toBeInstanceOf(UnauthorizedException);
      expect(warn.mock.calls.filter(([m]) => m === "pat.scope_would_deny")).toHaveLength(0);
    });

    it("execution claims", async () => {
      pats.resolveBearer.mockResolvedValue(null);
      jwt.verifySkillDistributionExecutionBearer.mockResolvedValue({ actor: "actor-1" });
      const reflector = { getAllAndOverride: jest.fn().mockReturnValue(true) };
      const g = new AuthGuard(jwt as unknown as JwtService, pats as unknown as PatService, {} as PrismaService, {} as SupabaseService, reflector as unknown as Reflector);
      await expect(g.canActivate(contextFor(ROUTES.usersList))).resolves.toBe(true);
    });
  });
});
