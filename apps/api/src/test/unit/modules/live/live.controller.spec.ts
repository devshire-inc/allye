import "reflect-metadata";
import { CanActivate, ExecutionContext, INestApplication, Injectable } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { ResponseEnvelopeInterceptor } from "../../../../common/http/response.interceptor.js";
import { THROTTLER_LIMIT, THROTTLER_TTL } from "@nestjs/throttler/dist/throttler.constants.js";
import { createValidationPipe } from "../../../../common/http/api-error.js";
import { GlobalExceptionsFilter } from "../../../../common/http/exceptions.filter.js";
import { LIVE_READ_PAT_SCOPE, LIVE_RESPONSE_SCHEMA, LiveController, LiveReadGuard } from "../../../../modules/live/live.controller.js";
import { LiveReadService } from "../../../../modules/live/live-read.service.js";
import { AGENT_BIND_MODES, AGENT_GATES, AGENT_SUBAGENT_ROLES } from "../../../../modules/agent-runs/agent-run-vocabulary.js";

const BASE = { userId: "user-1", tenantId: "tenant-1", teamId: "team-1", teamIds: ["team-1"] };
const PRINCIPALS: Record<string, Record<string, unknown>> = {
  jwt: { ...BASE, principal: "jwt" },
  "pat-scoped": { ...BASE, principal: "pat", isPat: true, patScopes: ["read:memories", LIVE_READ_PAT_SCOPE] },
  "pat-canonical": { ...BASE, principal: "pat", isPat: true, patScopes: ["read:agent_runs"] },
  "pat-legacy-empty": { ...BASE, principal: "pat", isPat: true, patScopes: [] },
  "pat-unscoped": { ...BASE, principal: "pat", isPat: true, patScopes: ["read:memories"] },
  "pat-noscopes": { ...BASE, principal: "pat", isPat: true },
  "pat-write-scope": { ...BASE, principal: "pat", isPat: true, patScopes: ["agent_runs:write"] },
  hook: { userId: "user-1", tenantId: "tenant-1", teamIds: [], scopes: ["agent_runs:write"], isHookCredential: true, principal: "hook" },
  delegation: { ...BASE, isMcpDelegation: true, scopes: [LIVE_READ_PAT_SCOPE], principal: "delegation" },
};

/** Stands in for AuthGuard: the principal comes from a test header, as the real chain would leave req.user. */
@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    req.user = { ...PRINCIPALS[String(req.headers["x-test-principal"] ?? "jwt")] };
    return true;
  }
}

describe("LiveController (ALY-202.2, AC-06)", () => {
  let app: INestApplication;
  const read = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [LiveController],
      providers: [LiveReadGuard, { provide: LiveReadService, useValue: { read } }],
    })
      .overrideGuard(AuthGuard)
      .useClass(FakeAuthGuard)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api");
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    read.mockReset();
    read.mockResolvedValue({ serverTime: "2026-10-23T12:00:00.000Z", runs: [], specs: [], events: [] });
  });
  const get = (principal: string, url = "/api/live") => request(app.getHttpServer()).get(url).set("X-Test-Principal", principal);

  it("serves a web JWT with no scope, inside the API envelope", async () => {
    const res = await get("jwt");
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ serverTime: "2026-10-23T12:00:00.000Z", runs: [], specs: [], events: [] });
  });

  it("serves a PAT with agent_runs:read", async () => {
    expect((await get("pat-scoped")).status).toBe(200);
  });

  it("serves a PAT with the canonical read:agent_runs (ALY-213 AC-04)", async () => {
    expect((await get("pat-canonical")).status).toBe(200);
  });

  it("keeps a legacy or malformed PAT (no scopes) out of Live and names read:agent_runs", async () => {
    const res = await get("pat-legacy-empty");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("PAT_SCOPE_REQUIRED");
    expect(res.body.message).toContain("read:agent_runs");
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["pat-unscoped", "pat-noscopes", "pat-write-scope"])("answers a PAT without the scope (%s) 403 PAT_SCOPE_REQUIRED", async (who) => {
    const res = await get(who);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("PAT_SCOPE_REQUIRED");
    expect(read).not.toHaveBeenCalled();
  });

  it("answers a hook credential 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN", async () => {
    const res = await get("hook");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("HOOK_CREDENTIAL_ROUTE_FORBIDDEN");
    expect(read).not.toHaveBeenCalled();
  });

  it("answers an MCP delegation 403 MCP_FORBIDDEN, even one carrying the scope", async () => {
    const res = await get("delegation");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("MCP_FORBIDDEN");
    expect(read).not.toHaveBeenCalled();
  });

  it("uses only the verified principal, ignoring header and query ids (BR-01)", async () => {
    const res = await get("jwt", "/api/live?userId=evil-user&tenantId=evil-tenant").set("X-User-Id", "evil-user").set("X-Tenant-Id", "evil-tenant");
    expect(res.status).toBe(200);
    expect(read).toHaveBeenCalledWith({ tenantId: "tenant-1", userId: "user-1", interactive: true });
  });

  it("marks only the interactive session (web JWT) as allowed to see texts; a PAT never is (ALY-257 AC-16, D-26)", async () => {
    await get("pat-scoped");
    await get("pat-canonical");
    expect(read).toHaveBeenNthCalledWith(1, { tenantId: "tenant-1", userId: "user-1", interactive: false });
    expect(read).toHaveBeenNthCalledWith(2, { tenantId: "tenant-1", userId: "user-1", interactive: false });
  });

  it("registers no write verb on the route", async () => {
    expect((await request(app.getHttpServer()).post("/api/live").set("X-Test-Principal", "jwt")).status).toBe(404);
    expect((await request(app.getHttpServer()).delete("/api/live").set("X-Test-Principal", "jwt")).status).toBe(404);
  });

  describe("Swagger schema pins closed enums and shapes", () => {
    const schema = LIVE_RESPONSE_SCHEMA as any;
    const run = schema.properties.runs.items.properties;

    it("is closed at every object level", () => {
      expect(schema.additionalProperties).toBe(false);
      expect(schema.properties.runs.items.additionalProperties).toBe(false);
      expect(schema.properties.runs.items.properties.subagents.items.additionalProperties).toBe(false);
      expect(schema.properties.specs.items.properties.tasks.items.additionalProperties).toBe(false);
      expect(schema.properties.events.items.additionalProperties).toBe(false);
    });

    it("declares every ALY-257 field of the read model, closed (AC-01, AC-02, AC-08, D-06)", () => {
      const sub = run.subagents.items.properties;
      for (const k of ["desc", "summary", "attempt", "next", "checks", "findings", "gate"]) expect(sub[k]).toBeDefined();
      expect(sub.desc.oneOf[0].maxLength).toBe(140);
      expect(sub.checks.oneOf[0].additionalProperties).toBe(false);
      expect(Object.keys(sub.findings.oneOf[0].properties)).toEqual(["critical", "high", "medium", "low", "info"]);
      expect(run.specKeys.maxItems).toBe(8);
      const spec = schema.properties.specs.items;
      expect(spec.properties.projectKey).toBeDefined();
      expect(spec.properties.tasks.items.properties.refs.maxItems).toBe(12);
      const ev = schema.properties.events.items;
      expect(ev.properties.kind.enum).toEqual(["state", "sub_start", "sub_stop", "gate", "bind", "task"]);
      for (const k of ["createdAt", "subId", "role", "outcomeCode", "from", "to", "desc", "summary", "attempt", "next", "checks", "findings"]) {
        expect(ev.properties[k]).toBeDefined();
      }
      expect(ev.required).toEqual(["id", "at", "createdAt", "runId", "kind", "taskKey"]);
    });

    it("pins role, mode, gates, subagent role, outcome, end reason and note code", () => {
      expect(run.role.enum).toEqual(["bridge", "session"]);
      expect(run.mode.oneOf[0].enum).toEqual([...AGENT_BIND_MODES]);
      expect(run.mode.oneOf[0].enum).toHaveLength(9);
      expect(run.gates.items.enum).toEqual([...AGENT_GATES]);
      expect(run.subagents.items.properties.role.oneOf[0].enum).toEqual([...AGENT_SUBAGENT_ROLES]);
      expect(run.subagents.items.properties.outcome.oneOf[0].enum).toEqual(["pass", "fail", "blocked", "unknown"]);
      expect(run.endReason.oneOf[0].enum).toEqual(
        ["clear", "resume", "logout", "prompt_input_exit", "live_off", "other", "expired", "revoked", "superseded"],
      );
      expect(run.noteCode.oneOf[0].enum).toContain("frontier_blocked");
      expect(run.binding.oneOf[2].properties.source.enum).toEqual(["skill", "mcp", "env", "branch"]);
      expect(run.shortId.oneOf.map((o: { type: string }) => o.type)).toEqual(["string", "null"]);
    });
  });
});

describe("LiveController GET /api/live/runs/:id/events (ALY-257.7, AC-10, AC-16, D-08, D-27)", () => {
  let app: INestApplication;
  const readEventsPage = jest.fn();
  const RUN = "0f8fad5b-d9cb-469f-a165-70867728950e";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [LiveController],
      providers: [LiveReadGuard, { provide: LiveReadService, useValue: { read: jest.fn(), readEventsPage } }],
    })
      .overrideGuard(AuthGuard)
      .useClass(FakeAuthGuard)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api");
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    readEventsPage.mockReset();
    readEventsPage.mockResolvedValue({ events: [], nextBefore: null });
  });
  const get = (principal: string, url = `/api/live/runs/${RUN}/events`) => request(app.getHttpServer()).get(url).set("X-Test-Principal", principal);

  it("serves the owner's web session with only the verified principal and the parsed query", async () => {
    const res = await get("jwt", `/api/live/runs/${RUN}/events?limit=20&before=abc`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ events: [], nextBefore: null });
    expect(readEventsPage).toHaveBeenCalledWith({ tenantId: "tenant-1", userId: "user-1", interactive: true }, RUN, { before: "abc", limit: 20 });
  });

  it("passes no limit when none is given (the service defaults it to 50)", async () => {
    await get("jwt");
    expect(readEventsPage).toHaveBeenCalledWith(expect.anything(), RUN, { before: undefined, limit: undefined });
  });

  it("ignores header and query identities (BR-01)", async () => {
    await get("jwt", `/api/live/runs/${RUN}/events`).set("X-User-Id", "evil");
    expect(readEventsPage.mock.calls[0][0]).toEqual({ tenantId: "tenant-1", userId: "user-1", interactive: true });
  });

  it("answers a non-UUID id 400 before the service is called", async () => {
    const res = await get("jwt", "/api/live/runs/not-a-uuid/events");
    expect(res.status).toBe(400);
    expect(readEventsPage).not.toHaveBeenCalled();
  });

  it.each(["0", "101", "-1", "1.5", "abc", "5abc", ""])("answers limit=%s 400 naming limit", async (limit) => {
    const res = await get("jwt", `/api/live/runs/${RUN}/events?limit=${limit}`);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("limit");
    expect(readEventsPage).not.toHaveBeenCalled();
  });

  it.each(["1", "50", "100"])("accepts limit=%s", async (limit) => {
    expect((await get("jwt", `/api/live/runs/${RUN}/events?limit=${limit}`)).status).toBe(200);
    expect(readEventsPage.mock.calls[0][2]).toEqual({ before: undefined, limit: Number(limit) });
  });

  it("rejects an unknown query parameter", async () => {
    expect((await get("jwt", `/api/live/runs/${RUN}/events?userId=x`)).status).toBe(400);
  });

  it.each(["pat-scoped", "pat-canonical", "pat-legacy-empty", "pat-unscoped", "pat-noscopes", "pat-write-scope"])(
    "never serves a PAT (%s): no texts, no page (AC-16)",
    async (who) => {
      const res = await get(who);
      expect(res.status).toBe(403);
      expect(readEventsPage).not.toHaveBeenCalled();
    },
  );

  it("answers a hook credential 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN and an MCP delegation 403 MCP_FORBIDDEN", async () => {
    const hook = await get("hook");
    expect([hook.status, hook.body.code ?? hook.body.error?.message?.code]).toEqual([403, "HOOK_CREDENTIAL_ROUTE_FORBIDDEN"]);
    const mcp = await get("delegation");
    expect([mcp.status, mcp.body.code ?? mcp.body.error?.message?.code]).toEqual([403, "MCP_FORBIDDEN"]);
    expect(readEventsPage).not.toHaveBeenCalled();
  });

  it("registers no write verb", async () => {
    expect((await request(app.getHttpServer()).post(`/api/live/runs/${RUN}/events`).set("X-Test-Principal", "jwt")).status).toBe(404);
  });

  it("is throttled per route at 60 per minute, under the 300 per minute platform default (D-27)", () => {
    const handler = LiveController.prototype.readEvents;
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, handler)).toBe(60);
    expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, handler)).toBe(60000);
  });
});
