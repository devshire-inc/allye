import { Controller, Delete, Get, Post, Put, type ExecutionContext } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { McpDelegationGuard } from "../../../../access/permissions/guards/mcp-delegation.guard.js";
import type { McpDelegationService } from "../../../../access/permissions/mcp-delegation.service.js";
import { isMcpDelegationRouteAllowed, registeredRouteFor } from "../../../../access/permissions/mcp-delegation-routes.js";
import { KB_API_PREFIX, KB_ROUTE_LIST, kbAllRouteKeys, kbDelegatedRouteKeys, KbHttpMethod } from "../../../../modules/kb/kb.contract.js";
import { kbDelegatedRoutePatterns } from "../../../../modules/kb/kb.delegation.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { KbAttachmentsController } from "../../../../modules/kb/attachments/attachments.controller.js";
import { KbPagesController } from "../../../../modules/kb/pages/kb-pages.controller.js";
import { KbCopyController } from "../../../../modules/kb/pages/copy.controller.js";
import { KbCaptureController } from "../../../../modules/kb/personal/capture.controller.js";
import { KbUsageController } from "../../../../modules/kb/usage/kb-usage.controller.js";
import { KbTenantSettingsController } from "../../../../modules/kb/search/tenant-settings.controller.js";
import { KbSectionsController } from "../../../../modules/kb/sections/kb-sections.controller.js";
import { KbMoveController } from "../../../../modules/kb/move/move.controller.js";
import { KbTrashPurgeController } from "../../../../modules/kb/trash/trash-purge.controller.js";
import { KbTrashController } from "../../../../modules/kb/trash/trash.controller.js";
import { KbLinksController } from "../../../../modules/kb/links/kb-links.controller.js";
import { KbSearchController } from "../../../../modules/kb/search/search.controller.js";
import { KbPresenceController } from "../../../../modules/kb/presence/presence.controller.js";
import { KbVersionsController } from "../../../../modules/kb/versions/kb-versions.controller.js";
import { KbSpaceActivityController } from "../../../../modules/kb/spaces/kb-space-activity.controller.js";
import { KbSpacesController } from "../../../../modules/kb/spaces/kb-spaces.controller.js";

// ALY-42.19: AC-36 (delegation allowlist generated from the contract), AC-37 (tenant from the token).

const CONTROLLERS = [
  KbSpacesController, KbSpaceActivityController, KbPagesController, KbUsageController, KbVersionsController, KbPresenceController,
  KbMoveController, KbSectionsController, KbTrashController, KbTrashPurgeController, KbLinksController, KbSearchController, KbAttachmentsController,
  KbCopyController, KbCaptureController, KbTenantSettingsController,
];

const principal = {
  userId: "user-1", tenantId: "tenant-1", teamId: "team-1", teamIds: ["team-1"],
  grantId: "grant-1", clientId: "claude-code", resource: "https://mcp.example.test/mcp", scopes: ["mcp:tools"],
  isMcpDelegation: true,
};

function makeGuard() {
  const delegation = {
    isCandidate: jest.fn().mockReturnValue(true),
    authenticateService: jest.fn().mockReturnValue({ clientId: "svc" }),
    resolveVerified: jest.fn().mockResolvedValue(principal),
  };
  return { guard: new McpDelegationGuard(delegation as unknown as McpDelegationService), delegation };
}

function delegatedRequest(method: string): Record<string, unknown> {
  return {
    method,
    requestId: "req-1",
    headers: { authorization: "Bearer service", "x-allye-grant-id": "grant-1", "x-allye-mcp-resource": "https://mcp.example.test/mcp" },
    rawHeaders: ["authorization", "Bearer service"],
    query: {},
  };
}

// A synthetic controller with the table's own route: used for rows no controller implements.
function syntheticContext(method: KbHttpMethod, path: string, request: Record<string, unknown>): ExecutionContext {
  const decorator = { GET: Get, POST: Post, PUT: Put, DELETE: Delete, PATCH: Get }[method];
  class Synthetic {
    handler(): void { /* route metadata only */ }
  }
  Controller("kb")(Synthetic);
  decorator(path)(Synthetic.prototype, "handler", Object.getOwnPropertyDescriptor(Synthetic.prototype, "handler")!);
  return {
    getClass: () => Synthetic,
    getHandler: () => Synthetic.prototype.handler,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

async function decide(context: ExecutionContext): Promise<"allowed" | string> {
  const { guard } = makeGuard();
  try {
    await guard.canActivate(context);
    return "allowed";
  } catch (error) {
    return (error as { getResponse?: () => { code?: string } }).getResponse?.().code ?? "error";
  }
}

describe("kb delegation allowlist (AC-36, generated from KB_ROUTES)", () => {
  it("the generated patterns are exactly the delegated rows, in the file's 'METHOD /api/<path>' format", () => {
    const expected = KB_ROUTE_LIST.filter((r) => r.delegated).map((r) => `${r.method} ${KB_API_PREFIX}/${r.path}`).sort();
    expect([...kbDelegatedRoutePatterns()].sort()).toEqual(expected);
    expect(kbDelegatedRoutePatterns()).toEqual(kbDelegatedRouteKeys());
    expect(expected.length).toBeGreaterThan(0);
    for (const key of expected) expect(key).toMatch(/^(GET|POST|PUT|PATCH|DELETE) \/api\/kb\/[a-z:/\-A-Z]+$/);
  });

  it("the allowlist holds exactly the generated /kb strings: no extras, none missing", () => {
    const allKeys = [...kbAllRouteKeys()];
    const allowedAmongTable = allKeys.filter((key) => {
      const [method, route] = key.split(" ");
      return isMcpDelegationRouteAllowed({ method, route });
    });
    expect(allowedAmongTable.sort()).toEqual([...kbDelegatedRoutePatterns()].sort());
    // nothing under /api/kb outside the table is allowlisted either (probe unknown and near-miss routes)
    for (const probe of [
      "GET /api/kb", "GET /api/kb/pages", "DELETE /api/kb/pages/:page", "POST /api/kb/pages/:page/redact",
      "GET /api/kb/pages/:id", "PUT /api/kb/pages", "GET /api/kb/search/extra", "POST /api/kb/pages/:page/move/extra",
    ]) {
      const [method, route] = probe.split(" ");
      expect({ probe, allowed: isMcpDelegationRouteAllowed({ method, route }) }).toEqual({
        probe,
        allowed: kbDelegatedRoutePatterns().includes(probe),
      });
    }
  });

  it("keeps the method exact for every delegated row", () => {
    for (const key of kbDelegatedRoutePatterns()) {
      const [method, route] = key.split(" ");
      const other = method === "GET" ? "POST" : "GET";
      expect(isMcpDelegationRouteAllowed({ method: other, route })).toBe(
        kbDelegatedRoutePatterns().includes(`${other} ${route}`),
      );
    }
  });

  describe("through the real McpDelegationGuard, one case per table row", () => {
    it.each(KB_ROUTE_LIST.map((r) => [r.name, r] as const))("%s", async (_name, row) => {
      const request = delegatedRequest(row.method);
      const outcome = await decide(syntheticContext(row.method, row.path, request));
      expect(outcome).toBe(row.delegated ? "allowed" : "MCP_FORBIDDEN");
    });

    it("a delegated row yields req.user as the human user with isMcpDelegation (AC-36 'authorize as the user')", async () => {
      const { guard, delegation } = makeGuard();
      const row = KB_ROUTE_LIST.find((r) => r.delegated)!;
      const request = delegatedRequest(row.method);
      await expect(guard.canActivate(syntheticContext(row.method, row.path, request))).resolves.toBe(true);
      expect(request.user).toEqual({
        userId: "user-1", tenantId: "tenant-1", teamId: "team-1", teamIds: ["team-1"],
        grantId: "grant-1", clientId: "claude-code", resource: "https://mcp.example.test/mcp",
        scopes: ["mcp:tools"], isMcpDelegation: true,
      });
      expect(delegation.resolveVerified).toHaveBeenCalledWith(
        expect.objectContaining({ method: row.method, route: `${KB_API_PREFIX}/${row.path}` }),
      );
    });

    it("a refused row never resolves the grant (the user's rights are not even loaded)", async () => {
      const { guard, delegation } = makeGuard();
      const row = KB_ROUTE_LIST.find((r) => !r.delegated)!;
      await expect(guard.canActivate(syntheticContext(row.method, row.path, delegatedRequest(row.method)))).rejects.toMatchObject({ status: 403 });
      expect(delegation.resolveVerified).not.toHaveBeenCalled();
    });
  });

  describe("real controller decorators correspond to the table", () => {
    const handlers = CONTROLLERS.flatMap((controller) =>
      Object.getOwnPropertyNames(controller.prototype)
        .filter((name) => Reflect.getMetadata(METHOD_METADATA, (controller.prototype as unknown as Record<string, object>)[name]) !== undefined)
        .map((name) => ({ controller, name })),
    );

    it("every real handler is allowlisted iff its row is delegated (the guard's own route derivation)", () => {
      const rows = new Map(KB_ROUTE_LIST.map((r) => [`${r.method} ${KB_API_PREFIX}/${r.path}`, r]));
      const seen = new Set<string>();
      for (const { controller, name } of handlers) {
        const handler = (controller.prototype as unknown as Record<string, object>)[name];
        const registered = registeredRouteFor({ getClass: () => controller, getHandler: () => handler } as unknown as ExecutionContext)!;
        const key = `${registered.method} ${registered.route}`;
        const row = rows.get(key);
        expect({ key, row: !!row }).toEqual({ key, row: true });
        expect({ key, allowed: isMcpDelegationRouteAllowed(registered) }).toEqual({ key, allowed: row!.delegated });
        seen.add(key);
      }
      expect(Reflect.getMetadata(PATH_METADATA, KbPagesController)).toBe("kb");
      expect(seen.size).toBe(handlers.length);
    });

    it("reports table rows no controller implements yet: an allowlisted row without a handler is documented, not a failure", () => {
      const handled = new Set<string>();
      for (const { controller, name } of handlers) {
        const handler = (controller.prototype as unknown as Record<string, object>)[name];
        const r = registeredRouteFor({ getClass: () => controller, getHandler: () => handler } as unknown as ExecutionContext)!;
        handled.add(`${r.method} ${r.route}`);
      }
      const allowlistedWithoutController = kbDelegatedRoutePatterns().filter((key) => !handled.has(key));
      // Allowlist comes from the TABLE (AC-36): a row owned by a later spec is allowed before its
      // controller exists (a request to it is a plain 404 after the guard). Today none is pending.
      expect(allowlistedWithoutController).toEqual([]);
    });
  });
});

describe("kb delegated requests are the human user acting through an agent (AC-36, BR-10)", () => {
  it("the principal service builds the human user's rights from req.user and keeps the delegation context", async () => {
    const permissions = { getPermissionsAsStrings: jest.fn().mockResolvedValue(["documentation_items:select"]) };
    const prisma = { tenantUser: { findFirst: jest.fn().mockResolvedValue({ id: "tu" }) } };
    const service = new KbPrincipalService(permissions as never, prisma as never);
    const req = { user: { ...principal } };
    const built = await service.fromRequest(req);
    expect(permissions.getPermissionsAsStrings).toHaveBeenCalledWith("user-1", "tenant-1");
    expect(built).toMatchObject({ userId: "user-1", tenantId: "tenant-1", active: true, isMcpDelegation: true, clientId: "claude-code" });
    expect([...built.permissions]).toEqual(["documentation_items:select"]);
  });

  it("the source is agent with the user as actor; the tenant comes from the token, never the body (AC-37)", () => {
    const ctx = buildSourceContext({
      user: { ...principal },
      body: { tenant_id: "other-tenant", source: "human", actor_user_id: "someone-else" },
    } as never);
    expect(ctx).toMatchObject({ source: "agent", actorUserId: "user-1", tenantId: "tenant-1", actorClient: "claude-code" });
  });
});
