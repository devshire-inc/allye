import { ExecutionContext } from "@nestjs/common";
import { ROUTE_ARGS_METADATA } from "@nestjs/common/constants";
import {
  MISSION_REF_MAX_LENGTH,
  Source,
  buildSourceContext,
  isMissionRefShape,
  migrationSourceContext,
} from "../../../../modules/kb/context/source-context.js";

const user = { userId: "u1", tenantId: "t1", teamId: "team-a", teamIds: ["team-a", "team-b"] };

describe("buildSourceContext (AC-10, BR-10)", () => {
  it("is human for a web or PAT request", () => {
    expect(buildSourceContext({ user })).toEqual({
      source: "human",
      actorUserId: "u1",
      actorClient: null,
      missionRef: null,
      tenantId: "t1",
      teamIds: ["team-a", "team-b"],
    });
  });

  it("is agent with the delegation client id for the authenticated MCP route", () => {
    const ctx = buildSourceContext({ user: { ...user, isMcpDelegation: true, clientId: "claude-code" } });
    expect(ctx.source).toBe("agent");
    expect(ctx.actorClient).toBe("claude-code");
  });

  it("agent without a client id records null; an over-long client id is cut to the 100 character column", () => {
    expect(buildSourceContext({ user: { ...user, isMcpDelegation: true } }).actorClient).toBeNull();
    const long = buildSourceContext({ user: { ...user, isMcpDelegation: true, clientId: "c".repeat(300) } });
    expect(long.actorClient).toHaveLength(100);
  });

  it("only isMcpDelegation === true makes an agent (truthy strings do not)", () => {
    expect(buildSourceContext({ user: { ...user, isMcpDelegation: "true", clientId: "x" } }).source).toBe("human");
  });

  it("ignores body, query and headers completely (no way to set or clear the source)", () => {
    const req = {
      user,
      body: { source: "migration", actor_client: "evil", mission_ref: "ALY-1", tenantId: "other" },
      query: { source: "agent" },
      headers: { "x-source": "agent", "x-actor-client": "evil" },
    };
    const ctx = buildSourceContext(req);
    expect(ctx.source).toBe("human");
    expect(ctx.actorClient).toBeNull();
    expect(ctx.missionRef).toBeNull();
    expect(ctx.tenantId).toBe("t1");
    const agent = buildSourceContext({ ...req, user: { ...user, isMcpDelegation: true, clientId: "real" } });
    expect(agent.actorClient).toBe("real");
  });

  it("uses membership only: a missing teamIds is empty, the active team is never consulted", () => {
    expect(buildSourceContext({ user: { userId: "u", tenantId: "t", teamId: "x" } }).teamIds).toEqual([]);
    expect(buildSourceContext({ user: { userId: "u", tenantId: "t" } }).teamIds).toEqual([]);
  });

  it("throws for a request without an authenticated user", () => {
    expect(() => buildSourceContext({})).toThrow();
    expect(() => buildSourceContext({ user: { userId: "u" } })).toThrow();
  });

  it("returns a frozen object so a service cannot rewrite the channel", () => {
    const ctx = buildSourceContext({ user });
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen(ctx.teamIds)).toBe(true);
  });
});

describe("migrationSourceContext", () => {
  it("is the only way to get source migration, from explicit internal arguments", () => {
    const ctx = migrationSourceContext({ tenantId: "t1", actorUserId: "u1", teamIds: ["a"] });
    expect(ctx).toEqual({
      source: "migration",
      actorUserId: "u1",
      actorClient: null,
      missionRef: null,
      tenantId: "t1",
      teamIds: ["a"],
    });
    expect(Object.isFrozen(ctx)).toBe(true);
  });
});

describe("isMissionRefShape (D-21)", () => {
  it.each(["ALY-42", "ALY-42.4", "AB-1", "ABCDEFGHIJ-999.12"])("accepts %s", (v) => {
    expect(isMissionRefShape(v)).toBe(true);
  });
  it.each([
    "aly-42",
    "A-1",
    "ALY42",
    "ALY-42.",
    "ALY-42.4.1",
    "ALY-42 ",
    "ALY-42\n",
    "ABCDEFGHIJK-1",
    "ALY-" + "9".repeat(MISSION_REF_MAX_LENGTH),
    "",
    "<script>",
  ])("rejects %j", (v) => {
    expect(isMissionRefShape(v)).toBe(false);
  });
  it("rejects non strings", () => {
    expect(isMissionRefShape(42)).toBe(false);
    expect(isMissionRefShape(null)).toBe(false);
    expect(isMissionRefShape({})).toBe(false);
  });
});

describe("@Source()", () => {
  it("is a param decorator that reads only req.user", () => {
    class Controller {
      handler(@Source() _source: unknown) {}
    }
    const meta = Reflect.getMetadata(ROUTE_ARGS_METADATA, Controller, "handler");
    const entry = Object.values(meta)[0] as { factory: (data: unknown, ctx: ExecutionContext) => unknown };
    const request = { user: { ...user, isMcpDelegation: true, clientId: "c1" }, body: { source: "human" } };
    const ctx = { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
    expect(entry.factory(undefined, ctx)).toMatchObject({ source: "agent", actorClient: "c1" });
  });
});
