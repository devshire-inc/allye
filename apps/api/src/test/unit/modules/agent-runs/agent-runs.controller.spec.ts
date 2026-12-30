import "reflect-metadata";
import { CanActivate, ExecutionContext, INestApplication, Injectable } from "@nestjs/common";
import { Global, Module } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PermissionsService } from "../../../../access/permissions/permissions.service.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { AgentRunsModule } from "../../../../modules/agent-runs/agent-runs.module.js";
import { AgentRunsSweeper } from "../../../../modules/agent-runs/agent-runs.sweeper.js";
import request from "supertest";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { REQUIRE_SUDO_KEY } from "../../../../access/permissions/decorators/sudo.decorator.js";
import { AUDITABLE_KEY } from "../../../../modules/audit/decorators/auditable.decorator.js";
import { createValidationPipe } from "../../../../common/http/api-error.js";
import { ResponseEnvelopeInterceptor } from "../../../../common/http/response.interceptor.js";
import { requestLogDetails } from "../../../../common/logging/redact-sensitive.js";
import { AgentRunsController } from "../../../../modules/agent-runs/agent-runs.controller.js";
import { AgentRunsService } from "../../../../modules/agent-runs/agent-runs.service.js";
import { HookOnlyGuard } from "../../../../modules/agent-runs/hook-only.guard.js";

const HASH = "a".repeat(64);
const SECRET_KEY = "SECRETKEY_7c1d";
const SECRET_VALUE = "HOSTILE_VALUE_42e9";

const HOOK_USER = { userId: "user-hook", tenantId: "tenant-hook", teamId: undefined, teamIds: [], hookCredentialId: "cred-1", scopes: ["agent_runs:write"], isHookCredential: true, principal: "hook" };
const JWT_USER = { userId: "user-jwt", tenantId: "tenant-jwt", teamId: "team-1", teamIds: ["team-1"] };

/** Stands in for AuthGuard: the principal comes from a test header, as the real chain would leave req.user. */
@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const kind = req.headers["x-test-principal"];
    req.user = kind === "jwt" ? { ...JWT_USER } : { ...HOOK_USER };
    return true;
  }
}

function event(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { seq: 1, at: "2026-10-23T12:00:00.000Z", type: "tool", tool: "Bash", ...over };
}
function body(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { client: { kind: "claude-code" }, session: { hash: HASH }, events: [event()], ...over };
}

describe("AgentRunsController (ALY-201.8)", () => {
  let app: INestApplication;
  let ingest: jest.Mock;

  beforeAll(async () => {
    ingest = jest.fn();
    const moduleRef = await Test.createTestingModule({
      controllers: [AgentRunsController],
      providers: [HookOnlyGuard, { provide: AgentRunsService, useValue: { ingest } }],
    })
      .overrideGuard(AuthGuard)
      .useClass(FakeAuthGuard)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api");
    // The real global pipe is installed: the route must not let it echo unknown property names (AC-02).
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    ingest.mockReset();
    ingest.mockResolvedValue({ accepted: 1, ignored: 0, dropped: 0, shortId: "ab12", bound: false });
  });

  const http = () => request(app.getHttpServer());

  it("accepts a valid body with 202 and the result under data", async () => {
    const res = await http().post("/api/agent-runs/events").send(body());
    expect(res.status).toBe(202);
    expect(res.body.data).toEqual({ accepted: 1, ignored: 0, dropped: 0, shortId: "ab12", bound: false });
  });

  it("serializes a null shortId as is", async () => {
    ingest.mockResolvedValue({ accepted: 0, ignored: 0, dropped: 1, shortId: null, bound: false });
    const res = await http().post("/api/agent-runs/events").send(body());
    expect(res.status).toBe(202);
    expect(res.body.data.shortId).toBeNull();
  });

  it("builds the principal only from the verified hook principal, ignoring header, query and body ids", async () => {
    const res = await http()
      .post("/api/agent-runs/events?tenantId=evil-tenant&userId=evil-user&hookCredentialId=evil-cred")
      .set("X-Tenant-Id", "evil-tenant")
      .set("X-User-Id", "evil-user")
      .set("X-Team-Id", "evil-team")
      .send(body());
    expect(res.status).toBe(202);
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest.mock.calls[0][0]).toEqual({ userId: "user-hook", tenantId: "tenant-hook", hookCredentialId: "cred-1" });
  });

  it("refuses ids in the body as unknown fields instead of using them", async () => {
    const res = await http().post("/api/agent-runs/events").send(body({ userId: "evil-user", tenantId: "evil-tenant" }));
    expect(res.status).toBe(400);
    expect(ingest).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).not.toContain("evil");
  });

  it("answers a JWT or PAT principal 403 HOOK_CREDENTIAL_REQUIRED without calling the service", async () => {
    const res = await http().post("/api/agent-runs/events").set("X-Test-Principal", "jwt").send(body());
    expect(res.status).toBe(403);
    // No GlobalExceptionsFilter in this harness: Nest answers the exception body as is.
    expect(res.body.code).toBe("HOOK_CREDENTIAL_REQUIRED");
    expect(ingest).not.toHaveBeenCalled();
  });

  describe("AC-02 over HTTP with the real global ValidationPipe", () => {
    it.each([
      ["top level", body({ [SECRET_KEY]: SECRET_VALUE })],
      ["under events.0", body({ events: [event({ [SECRET_KEY]: SECRET_VALUE })] })],
      ["under client", body({ client: { kind: "claude-code", [SECRET_KEY]: SECRET_VALUE } })],
    ])("refuses an unknown key %s with 400 and never echoes the key or the value", async (_label, payload) => {
      const res = await http().post("/api/agent-runs/events").send(payload);
      expect(res.status).toBe(400);
      const text = JSON.stringify(res.body) + JSON.stringify(res.headers);
      expect(text).not.toContain(SECRET_KEY);
      expect(text).not.toContain(SECRET_VALUE);
      expect(text).toContain("VALIDATION_FAILED");
      expect(ingest).not.toHaveBeenCalled();
    });

    it("never echoes a hostile value in a known field", async () => {
      const res = await http().post("/api/agent-runs/events").send(body({ events: [event({ tool: SECRET_VALUE, type: SECRET_VALUE })] }));
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain(SECRET_VALUE);
    });

    it("refuses a missing body with 400", async () => {
      const res = await http().post("/api/agent-runs/events");
      expect(res.status).toBe(400);
    });
  });

  describe("shape of the route (D-10, AC-16)", () => {
    const handler = AgentRunsController.prototype.ingest;

    it("has AuthGuard first, then HookOnlyGuard, and no sudo, audit or public metadata", () => {
      expect(Reflect.getMetadata("__guards__", AgentRunsController)).toEqual([AuthGuard, HookOnlyGuard]);
      expect(Reflect.getMetadata(REQUIRE_SUDO_KEY, handler)).toBeFalsy();
      expect(Reflect.getMetadata(REQUIRE_SUDO_KEY, AgentRunsController)).toBeFalsy();
      expect(Reflect.getMetadata(AUDITABLE_KEY, handler)).toBeUndefined();
      for (const target of [handler, AgentRunsController] as object[]) {
        expect(Reflect.getMetadataKeys(target).filter((key) => /public|audit|sudo/i.test(String(key)))).toEqual([]);
      }
    });

    it("carries the 360 per minute ingest throttle (ALY-216 D-12, AC-15)", () => {
      expect(Reflect.getMetadata("THROTTLER:LIMITdefault", handler)).toBe(360);
      expect(Reflect.getMetadata("THROTTLER:TTLdefault", handler)).toBe(60_000);
    });

    it("exposes only the ingest handler (no read endpoint for runs or history)", () => {
      const names = Object.getOwnPropertyNames(AgentRunsController.prototype).filter((n) => n !== "constructor");
      expect(names).toEqual(["ingest"]);
    });

    it("logs only a byte count for a body with markers", () => {
      const details = requestLogDetails({ url: "/api/agent-runs/events", params: {}, query: {} } as never, "/api/agent-runs/events", 1234);
      expect(details.bodyBytes).toBe(1234);
      expect(JSON.stringify(details)).not.toContain(SECRET_VALUE);
      expect(Object.keys(details).sort()).toEqual(["bodyBytes", "params", "query"]);
    });
  });
});

describe("AgentRunsModule dependency injection (ALY-201.8)", () => {
  @Global()
  @Module({ providers: [{ provide: PermissionsService, useValue: {} }], exports: [PermissionsService] })
  class PermissionsDouble {}

  it("compiles with the controller, service, sweeper and guard resolved (Prisma and permissions doubled)", async () => {
    const moduleRef = await Test.createTestingModule({ imports: [PermissionsDouble, AgentRunsModule] })
      .overrideProvider(PrismaService)
      .useValue({})
      .overrideGuard(AuthGuard)
      .useClass(FakeAuthGuard)
      .compile();
    expect(moduleRef.get(AgentRunsController)).toBeInstanceOf(AgentRunsController);
    expect(moduleRef.get(AgentRunsSweeper)).toBeDefined();
    expect(moduleRef.get(HookOnlyGuard)).toBeInstanceOf(HookOnlyGuard);
    await moduleRef.close();
  });
});
