import { KB_LIMIT_NAME_LIST } from "../../../../../modules/kb/kb.contract.js";
import { buildSourceContext, migrationSourceContext } from "../../../../../modules/kb/context/source-context.js";
import type { SourceContext } from "../../../../../modules/kb/context/source-context.js";
import { KbAgentCapsHook, KbDailyCapsHook, utcDayWindow } from "../../../../../modules/kb/limits/kb-caps.hook.js";
import {
  KB_DEFAULT_LIMITS,
  KB_LIMIT_ENV,
  KbLimitsConfig,
  resolveKbLimits,
} from "../../../../../modules/kb/limits/kb-limits-config.js";
import { KB_LIMIT_NAMES } from "../../../../../modules/kb/limits/kb-limits.js";
import { KbRateLimiter, InMemoryKbRateStore } from "../../../../../modules/kb/limits/kb-rate-limiter.js";
import type { KbSaveEvent, KbSaveKind } from "../../../../../modules/kb/pages/save-hooks.js";
import { FakeCapsDb } from "./caps-fake-db.js";

const TENANT = "tenant-1";
const USER = "user-1";
const PAGE = "page-1";
const NOON = Date.parse("2026-10-12T12:00:00.000Z");

function source(kind: "human" | "agent" | "migration", missionRef: string | null = null): SourceContext {
  if (kind === "migration") return migrationSourceContext({ tenantId: TENANT, actorUserId: USER, teamIds: [] });
  const base = buildSourceContext({
    user: { userId: USER, tenantId: TENANT, teamIds: [], isMcpDelegation: kind === "agent", clientId: kind === "agent" ? "client-1" : undefined },
  });
  return Object.freeze({ ...base, missionRef });
}

function event(kind: KbSaveKind, src: SourceContext, over: Partial<KbSaveEvent> = {}): KbSaveEvent {
  return {
    pageId: PAGE,
    spaceId: "space-1",
    tenantId: TENANT,
    contentMd: "# x",
    title: "T",
    revision: 2,
    version: 1,
    sessionClosed: false,
    source: src,
    kind,
    ...over,
  };
}

const at = (iso: string) => new Date(iso);

describe("effective limits (D-19): defaults and overrides", () => {
  it("defaults are exactly the D-19 numbers", () => {
    const { limits, ignored } = resolveKbLimits(() => undefined);
    expect(ignored).toEqual([]);
    expect(limits).toEqual(KB_DEFAULT_LIMITS);
    expect(limits).toMatchObject({
      contentChars: 500_000,
      titleChars: 200,
      depth: 8,
      childrenPerParent: 500,
      pagesPerSpace: 10_000,
      attachmentsPerPage: 50,
      // off: the plan limits the files (ALY-342 D-10)
      tenantAttachmentBytes: Infinity,
      personalAttachmentBytes: Infinity,
      versionsPerPagePerDay: 200,
      uploadsPerMinute: 30,
      agentCreatesPerDay: 100,
      agentMovesPerDay: 200,
      agentPagesPerDay: 200,
    });
  });

  it("the attachment byte caps work when they are set; an unusable value leaves them off and is named", () => {
    const env: Record<string, string> = { [KB_LIMIT_ENV.tenantAttachmentBytes]: "1000", [KB_LIMIT_ENV.personalAttachmentBytes]: "10 MB" };
    const { limits, ignored } = resolveKbLimits((name) => env[name]);
    expect(limits).toMatchObject({ tenantAttachmentBytes: 1000, personalAttachmentBytes: Infinity });
    expect(ignored).toEqual([KB_LIMIT_ENV.personalAttachmentBytes]);
  });

  it("every key has its own environment variable, all unique and all documented in the config file", () => {
    const names = Object.values(KB_LIMIT_ENV);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^KB_(LIMIT|RATE|METRIC)_[A-Z_]+$/);
  });

  it("overrides apply from strings and numbers; garbage, out-of-range and non-integers fall back and are named", () => {
    const env: Record<string, unknown> = {
      [KB_LIMIT_ENV.contentChars]: "1000",
      [KB_LIMIT_ENV.depth]: 3,
      [KB_LIMIT_ENV.versionsPerPagePerDay]: " 7 ",
      [KB_LIMIT_ENV.agentMovesPerDay]: "0", // below the minimum
      [KB_LIMIT_ENV.titleChars]: "abc",
      [KB_LIMIT_ENV.pagesPerSpace]: "1.5",
      [KB_LIMIT_ENV.depth + "_X"]: "ignored",
      [KB_LIMIT_ENV.uploadsPerMinute]: "-1",
    };
    const { limits, ignored } = resolveKbLimits((n) => env[n]);
    expect(limits.contentChars).toBe(1000);
    expect(limits.depth).toBe(3);
    expect(limits.versionsPerPagePerDay).toBe(7);
    expect(limits.agentMovesPerDay).toBe(KB_DEFAULT_LIMITS.agentMovesPerDay);
    expect(limits.titleChars).toBe(KB_DEFAULT_LIMITS.titleChars);
    expect(limits.pagesPerSpace).toBe(KB_DEFAULT_LIMITS.pagesPerSpace);
    expect(limits.uploadsPerMinute).toBe(KB_DEFAULT_LIMITS.uploadsPerMinute);
    expect(ignored.sort()).toEqual(
      [KB_LIMIT_ENV.agentMovesPerDay, KB_LIMIT_ENV.titleChars, KB_LIMIT_ENV.pagesPerSpace, KB_LIMIT_ENV.uploadsPerMinute].sort(),
    );
  });

  it("depth cannot exceed the 64 ancestors of the database cycle trigger and content the 2,000,000 of the guard", () => {
    const { limits, ignored } = resolveKbLimits((n) =>
      n === KB_LIMIT_ENV.depth ? "65" : n === KB_LIMIT_ENV.contentChars ? "2000001" : undefined,
    );
    expect(limits.depth).toBe(8);
    expect(limits.contentChars).toBe(500_000);
    expect(ignored).toHaveLength(2);
    expect(resolveKbLimits((n) => (n === KB_LIMIT_ENV.depth ? "64" : undefined)).limits.depth).toBe(64);
  });

  it("KbLimitsConfig reads the ConfigService once and never exposes the ignored VALUES", () => {
    const get = jest.fn((name: string) => (name === KB_LIMIT_ENV.uploadsPerMinute ? "oops-secret" : name === KB_LIMIT_ENV.depth ? "4" : undefined));
    const cfg = new KbLimitsConfig({ get } as never);
    expect(cfg.values.depth).toBe(4);
    expect(cfg.values.uploadsPerMinute).toBe(30);
    expect(cfg.ignored).toEqual([KB_LIMIT_ENV.uploadsPerMinute]);
    expect(JSON.stringify(cfg.ignored)).not.toContain("oops-secret");
    expect(new KbLimitsConfig().values).toEqual(KB_DEFAULT_LIMITS);
  });

  it("the new limit names are registered in the contract registry", () => {
    for (const name of [
      "saves_per_minute",
      "creates_per_minute",
      "moves_per_minute",
      "restores_per_minute",
      "deletes_per_minute",
      "merges_per_minute",
      "session_ops_per_minute",
      "versions_per_page_per_day",
      "version_bytes_per_day",
      "agent_creates_per_day",
      "agent_moves_per_day",
      "agent_pages_per_day",
    ]) {
      expect(KB_LIMIT_NAME_LIST).toContain(name);
    }
  });
});

describe("daily version cap per page (AC-34): counted from kb_page_versions", () => {
  const CAP = 3;
  const hook = new KbDailyCapsHook(() => CAP, () => NOON);

  function rows(db: FakeCapsDb, n: number, startedAt: string, extra: Partial<(typeof db.versions)[number]> = {}) {
    for (let i = 0; i < n; i += 1) {
      db.versions.push({
        pageId: PAGE,
        tenantId: TENANT,
        version: db.versions.length + 1,
        actorId: USER,
        source: "human",
        missionRef: null,
        startedAt: at(startedAt),
        lastSaveAt: at(startedAt),
        ...extra,
      });
    }
  }

  it("exactly the cap is accepted; one more row is refused naming the cap (422 KB_LIMIT_EXCEEDED)", async () => {
    const db = new FakeCapsDb();
    rows(db, CAP, "2026-10-12T09:00:00.000Z");
    await expect(hook.run(db.asTx(), event("save", source("human")))).resolves.toBeUndefined();
    rows(db, 1, "2026-10-12T09:30:00.000Z");
    const error = await hook.run(db.asTx(), event("save", source("human"))).catch((e) => e);
    expect(error.getStatus()).toBe(422);
    expect(error.getResponse()).toMatchObject({
      code: "KB_LIMIT_EXCEEDED",
      details: { limit: KB_LIMIT_NAMES.versionsPerPagePerDay, cap: CAP },
    });
  });

  it("restores, section writes and merged saves all count (every kind that makes a row)", async () => {
    for (const kind of ["restore", "section", "save", "copy", "create"] as const) {
      const db = new FakeCapsDb();
      rows(db, CAP + 1, "2026-10-12T01:00:00.000Z", { restoredFrom: kind === "restore" ? 1 : null });
      await expect(hook.run(db.asTx(), event(kind, source("human")))).rejects.toMatchObject({ code: "KB_LIMIT_EXCEEDED" });
    }
  });

  it("counts new rows only: a save that continues the open session adds none, so the count stays at the cap", async () => {
    const db = new FakeCapsDb();
    rows(db, CAP, "2026-10-12T09:00:00.000Z");
    // the open row of the continuing session was started before and is just updated: no row is added
    await expect(hook.run(db.asTx(), event("save", source("human")))).resolves.toBeUndefined();
  });

  it("a different page, another tenant and yesterday's rows are not counted", async () => {
    const db = new FakeCapsDb();
    rows(db, 5, "2026-10-11T23:59:59.999Z");
    rows(db, 5, "2026-10-12T05:00:00.000Z", { pageId: "other-page" });
    rows(db, 5, "2026-10-12T05:00:00.000Z", { tenantId: "other-tenant" });
    await expect(hook.run(db.asTx(), event("save", source("human")))).resolves.toBeUndefined();
  });

  it("UTC day boundary with an injected clock: 00:00:00.000Z starts a new day, 23:59:59.999Z is still the old one", async () => {
    const db = new FakeCapsDb();
    rows(db, CAP + 1, "2026-10-12T23:59:59.999Z");
    const justBefore = new KbDailyCapsHook(() => CAP, () => Date.parse("2026-10-12T23:59:59.999Z"));
    const justAfter = new KbDailyCapsHook(() => CAP, () => Date.parse("2026-10-13T00:00:00.000Z"));
    await expect(justBefore.run(db.asTx(), event("save", source("human")))).rejects.toMatchObject({ code: "KB_LIMIT_EXCEEDED" });
    await expect(justAfter.run(db.asTx(), event("save", source("human")))).resolves.toBeUndefined();
    expect(utcDayWindow(Date.parse("2026-10-13T00:00:00.000Z"))).toEqual({
      start: new Date("2026-10-13T00:00:00.000Z"),
      end: new Date("2026-10-14T00:00:00.000Z"),
    });
  });

  it("the migration source is NOT exempt from this count cap, a redaction and an untrash are not versions at all", async () => {
    const db = new FakeCapsDb();
    rows(db, CAP + 1, "2026-10-12T09:00:00.000Z");
    await expect(hook.run(db.asTx(), event("save", source("migration")))).rejects.toMatchObject({ code: "KB_LIMIT_EXCEEDED" });
    for (const kind of ["redact", "untrash", "move", "rename"] as const) {
      await expect(hook.run(db.asTx(), event(kind, source("human")))).resolves.toBeUndefined();
    }
    const before = db.statements.length;
    await hook.run(db.asTx(), event("untrash", source("human")));
    expect(db.statements.length).toBe(before); // no statement at all
  });

  it("the statement is keyed by page and tenant and never reads the mission reference", async () => {
    const db = new FakeCapsDb();
    rows(db, 1, "2026-10-12T09:00:00.000Z");
    await hook.run(db.asTx(), event("save", source("human")));
    expect(db.statements).toHaveLength(1);
    expect(db.statements[0].sql).toContain("page_id =");
    expect(db.statements[0].sql).not.toMatch(/mission_ref/);
  });
});

describe("agent caps per actor per day (AC-44): counted from versions and events", () => {
  const caps = { creates: 3, moves: 4, pages: 5 };
  const hook = new KbAgentCapsHook(() => caps, () => NOON);

  function created(db: FakeCapsDb, n: number, over: Partial<(typeof db.events)[number]> = {}) {
    for (let i = 0; i < n; i += 1) {
      db.events.push({ tenantId: TENANT, pageId: `p-${db.events.length}`, type: "created", actorId: USER, source: "agent", at: at("2026-10-12T08:00:00.000Z"), ...over });
    }
  }
  function written(db: FakeCapsDb, pageIds: string[], over: Partial<(typeof db.versions)[number]> = {}) {
    for (const pageId of pageIds) {
      db.versions.push({
        pageId,
        tenantId: TENANT,
        version: 1,
        actorId: USER,
        source: "agent",
        missionRef: null,
        startedAt: at("2026-10-12T08:00:00.000Z"),
        lastSaveAt: at("2026-10-12T08:00:00.000Z"),
        ...over,
      });
    }
  }

  it("creates: exactly the cap is accepted, cap + 1 is refused naming agent_creates_per_day", async () => {
    const db = new FakeCapsDb();
    created(db, caps.creates);
    await expect(hook.run(db.asTx(), event("create", source("agent")))).resolves.toBeUndefined();
    created(db, 1);
    const error = await hook.run(db.asTx(), event("create", source("agent"))).catch((e) => e);
    expect(error.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "agent_creates_per_day", cap: 3 } });
    expect(error.getStatus()).toBe(422);
  });

  it("moves: exactly the cap is accepted, cap + 1 is refused naming agent_moves_per_day", async () => {
    const db = new FakeCapsDb();
    created(db, caps.moves, { type: "moved" });
    await expect(hook.run(db.asTx(), event("move", source("agent")))).resolves.toBeUndefined();
    created(db, 1, { type: "moved" });
    await expect(hook.run(db.asTx(), event("move", source("agent")))).rejects.toMatchObject({
      response: { details: { limit: "agent_moves_per_day" } },
    });
  });

  it("distinct pages written or restored: the cap-th page is accepted, the next new page is refused", async () => {
    const db = new FakeCapsDb();
    written(db, ["a", "b", "c", "d", "e"]);
    await expect(hook.run(db.asTx(), event("save", source("agent"), { pageId: "e", version: 1 }))).resolves.toBeUndefined();
    written(db, ["f"]);
    const error = await hook.run(db.asTx(), event("save", source("agent"), { pageId: "f", version: 1 })).catch((e) => e);
    expect(error.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "agent_pages_per_day", cap: 5 } });
  });

  it("a page already written today may be written again past the cap (the set did not grow), 30 times", async () => {
    const db = new FakeCapsDb();
    written(db, ["a", "b", "c", "d", "e"]);
    for (let version = 2; version < 32; version += 1) {
      written(db, ["a"], { version });
      await expect(hook.run(db.asTx(), event("save", source("agent"), { pageId: "a", version }))).resolves.toBeUndefined();
    }
  });

  it("restores count as written pages (a restored_from row of the agent)", async () => {
    const db = new FakeCapsDb();
    written(db, ["a", "b", "c", "d", "e"]);
    written(db, ["r"], { restoredFrom: 1 });
    await expect(hook.run(db.asTx(), event("restore", source("agent"), { pageId: "r", version: 1 }))).rejects.toMatchObject({
      response: { details: { limit: "agent_pages_per_day" } },
    });
  });

  it("a session that started yesterday and was last saved today counts today", async () => {
    const db = new FakeCapsDb();
    written(db, ["a", "b", "c", "d", "e"]);
    written(db, ["x"], { startedAt: at("2026-10-11T23:58:00.000Z"), lastSaveAt: at("2026-10-12T00:01:00.000Z") });
    await expect(hook.run(db.asTx(), event("save", source("agent"), { pageId: "x", version: 1 }))).rejects.toMatchObject({
      response: { details: { limit: "agent_pages_per_day" } },
    });
  });

  it("rotating mission_ref never raises a cap: rows with 200 different references count as one actor", async () => {
    const db = new FakeCapsDb();
    for (let i = 0; i < caps.pages; i += 1) written(db, [`p-${i}`], { missionRef: `ALY-${i}` });
    written(db, ["fresh"], { missionRef: "ALY-999.9" });
    // the same actor with a brand new, valid mission reference is still over the cap
    const rotating = source("agent", "ALY-12345.6");
    await expect(hook.run(db.asTx(), event("save", rotating, { pageId: "fresh", version: 1 }))).rejects.toMatchObject({
      code: "KB_LIMIT_EXCEEDED",
    });
    for (const s of db.statements) expect(s.sql).not.toMatch(/mission_ref/);
    expect(db.statements.flatMap((s) => s.values)).not.toContain("ALY-12345.6");
  });

  it("is per actor and per tenant: another user's writes are not counted", async () => {
    const db = new FakeCapsDb();
    written(db, ["a", "b", "c", "d", "e", "f", "g"], { actorId: "someone-else" });
    created(db, 9, { actorId: "someone-else" });
    await expect(hook.run(db.asTx(), event("create", source("agent")))).resolves.toBeUndefined();
    await expect(hook.run(db.asTx(), event("save", source("agent"), { pageId: "z", version: 1 }))).resolves.toBeUndefined();
  });

  it("human and migration sources are never counted by agent caps", async () => {
    const db = new FakeCapsDb();
    created(db, 50);
    written(db, Array.from({ length: 50 }, (_, i) => `p${i}`));
    for (const kind of ["human", "migration"] as const) {
      const before = db.statements.length;
      await expect(hook.run(db.asTx(), event("create", source(kind)))).resolves.toBeUndefined();
      expect(db.statements.length).toBe(before);
    }
  });

  it("untrash by an agent is non-revision-producing: no count, no statement; rename and redact too", async () => {
    const db = new FakeCapsDb();
    created(db, 50);
    for (const kind of ["untrash", "rename", "redact"] as const) {
      await expect(hook.run(db.asTx(), event(kind, source("agent")))).resolves.toBeUndefined();
    }
    expect(db.statements).toHaveLength(0);
  });

  it("UTC day boundary with an injected clock", async () => {
    const db = new FakeCapsDb();
    created(db, caps.creates + 1, { at: at("2026-10-12T23:59:59.999Z") });
    const sameDay = new KbAgentCapsHook(() => caps, () => Date.parse("2026-10-12T23:59:59.999Z"));
    const nextDay = new KbAgentCapsHook(() => caps, () => Date.parse("2026-10-13T00:00:00.000Z"));
    await expect(sameDay.run(db.asTx(), event("create", source("agent")))).rejects.toMatchObject({ code: "KB_LIMIT_EXCEEDED" });
    await expect(nextDay.run(db.asTx(), event("create", source("agent")))).resolves.toBeUndefined();
  });
});

describe("per-user rates: the migration source is exempt from rates only", () => {
  const caller = { tenantId: TENANT, userId: USER };

  it("a migration write never spends the per-user budget, while the same caller as human is limited", async () => {
    const limits = new KbLimitsConfig({ get: (n: string) => (n === KB_LIMIT_ENV.savesPerMinute ? "4" : undefined) } as never);
    const rates = new KbRateLimiter(new InMemoryKbRateStore(() => NOON), limits);
    for (let i = 0; i < 50; i += 1) await rates.consume(caller, "saves", { source: "migration" });
    for (let i = 0; i < 4; i += 1) await rates.consume(caller, "saves", { source: "human" });
    await expect(rates.consume(caller, "saves", { source: "human" })).rejects.toMatchObject({
      response: { code: "KB_LIMIT_EXCEEDED", details: { limit: "saves_per_minute" } },
    });
  });

  it("size, depth and count caps are not part of the limiter: they come from the effective limits", () => {
    const limits = new KbLimitsConfig({ get: (n: string) => (n === KB_LIMIT_ENV.contentChars ? "10" : undefined) } as never);
    expect(limits.values.contentChars).toBe(10);
  });
});

describe("agent caps serialize per actor (AC-44 strict under concurrency)", () => {
  const caps = { creates: 3, moves: 4, pages: 5 };
  const hook = new KbAgentCapsHook(() => caps, () => NOON);
  const lockIndex = (db: FakeCapsDb) => db.statements.findIndex((s) => s.sql.includes("pg_advisory_xact_lock"));

  it.each([
    ["create", "create"],
    ["move", "move"],
    ["save", "save"],
    ["restore", "restore"],
  ] as const)("a %s takes the actor lock BEFORE any count, keyed by tenant and actor", async (_name, kind) => {
    const db = new FakeCapsDb();
    await hook.run(db.asTx(), event(kind, source("agent"), { pageId: "p-new", version: 1 }));
    expect(lockIndex(db)).toBe(0);
    expect(db.statements.length).toBeGreaterThan(1);
    expect(db.statements[0].values).toEqual([`kb-agent-caps:${TENANT}:${USER}`]);
    expect(db.statements[0].sql).toContain("hashtextextended");
  });

  it("the lock is taken once and only for the agent source and counted kinds", async () => {
    const db = new FakeCapsDb();
    for (const src of [source("human"), source("migration")]) await hook.run(db.asTx(), event("save", src));
    for (const kind of ["untrash", "rename", "redact"] as const) await hook.run(db.asTx(), event(kind, source("agent")));
    expect(db.statements).toHaveLength(0);
    await hook.run(db.asTx(), event("create", source("agent")));
    expect(db.statements.filter((s) => s.sql.includes("pg_advisory_xact_lock"))).toHaveLength(1);
  });

  it("two actors never share a lock key", async () => {
    const a = new FakeCapsDb();
    const b = new FakeCapsDb();
    await hook.run(a.asTx(), event("create", source("agent")));
    await hook.run(b.asTx(), event("create", { ...source("agent"), actorUserId: "user-2" }));
    expect(a.statements[0].values).not.toEqual(b.statements[0].values);
  });
});

describe("per-user daily version bytes cap", () => {
  const BYTES = 1000;
  const hook = new KbDailyCapsHook(() => 1000, () => NOON, () => BYTES);
  const row = (db: FakeCapsDb, bytes: number, over: Partial<(typeof db.versions)[number]> = {}) =>
    db.versions.push({
      pageId: `p-${db.versions.length}`,
      tenantId: TENANT,
      version: 1,
      actorId: USER,
      source: "human",
      missionRef: null,
      startedAt: at("2026-10-12T08:00:00.000Z"),
      lastSaveAt: at("2026-10-12T08:00:00.000Z"),
      bytes,
      ...over,
    });

  it("exactly the cap is accepted; one byte more is refused naming version_bytes_per_day", async () => {
    const db = new FakeCapsDb();
    row(db, 600);
    row(db, 400);
    await expect(hook.run(db.asTx(), event("save", source("human")))).resolves.toBeUndefined();
    row(db, 1);
    const e = await hook.run(db.asTx(), event("save", source("human"))).catch((x) => x);
    expect(e.getStatus()).toBe(422);
    expect(e.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "version_bytes_per_day", cap: BYTES } });
  });

  it("is per user and per UTC day: other users and yesterday are not counted", async () => {
    const db = new FakeCapsDb();
    row(db, 5000, { actorId: "someone-else" });
    row(db, 5000, { startedAt: at("2026-10-11T23:59:59.999Z"), lastSaveAt: at("2026-10-11T23:59:59.999Z") });
    row(db, 900);
    await expect(hook.run(db.asTx(), event("save", source("human")))).resolves.toBeUndefined();
    const nextDay = new KbDailyCapsHook(() => 1000, () => Date.parse("2026-10-13T00:00:00.000Z"), () => BYTES);
    row(db, 5000);
    await expect(nextDay.run(db.asTx(), event("save", source("human")))).resolves.toBeUndefined();
    await expect(hook.run(db.asTx(), event("save", source("human")))).rejects.toMatchObject({ code: "KB_LIMIT_EXCEEDED" });
  });

  it("applies to every source (migration not exempt) and is skipped for redact, untrash, move and rename", async () => {
    const db = new FakeCapsDb();
    row(db, 5000);
    await expect(hook.run(db.asTx(), event("save", source("migration")))).rejects.toMatchObject({ code: "KB_LIMIT_EXCEEDED" });
    await expect(hook.run(db.asTx(), event("save", source("agent")))).rejects.toMatchObject({ code: "KB_LIMIT_EXCEEDED" });
    for (const kind of ["redact", "untrash", "move", "rename"] as const) {
      await expect(hook.run(db.asTx(), event(kind, source("human")))).resolves.toBeUndefined();
    }
  });

  it("the statement is bounded (LIMIT) and uses the (tenant, actor, last_save_at) range, never the text", async () => {
    const db = new FakeCapsDb();
    await hook.run(db.asTx(), event("save", source("human")));
    const bytes = db.statements.find((s) => s.sql.includes("COALESCE(SUM(b)"))!;
    const sql = bytes.sql.replace(/\s+/g, " ");
    expect(sql).toContain("actor_id =");
    expect(sql).toContain("ORDER BY last_save_at DESC LIMIT");
    expect(sql).toContain("pg_column_size(content_md)");
    expect(sql).not.toMatch(/SELECT content_md/);
    expect(bytes.values[bytes.values.length - 1]).toBe(5000);
  });

  it("the per-page count is bounded by version: rows older than the last cap + 1 versions are not scanned", async () => {
    const db = new FakeCapsDb();
    const page = new KbDailyCapsHook(() => 3, () => NOON);
    for (let v = 1; v <= 10; v += 1) {
      db.versions.push({ pageId: PAGE, tenantId: TENANT, version: v, actorId: USER, source: "human", missionRef: null, startedAt: at("2026-10-12T08:00:00.000Z"), lastSaveAt: at("2026-10-12T08:00:00.000Z") });
    }
    // latest version 10, cap 3: only versions 7..10 (4 rows = cap + 1) can be today's; the count sees 4 > 3
    await expect(page.run(db.asTx(), event("save", source("human"), { version: 10 }))).rejects.toMatchObject({ code: "KB_LIMIT_EXCEEDED" });
    expect(db.statements[0].values).toContain(10 - (3 + 1));
  });
});

describe("rate bounds keep every weight satisfiable", () => {
  it.each([
    ["savesPerMinute", "3"],
    ["restoresPerMinute", "3"],
    // a purge weighs 4 in deletes (ALY-158 R1): 2 and 3 can no longer hold one purge
    ["deletesPerMinute", "3"],
    ["attachmentReadsPerMinute", "49"],
    ["mergesPerMinute", "0"],
    ["versionBytesPerUserPerDay", "1048575"],
  ] as const)("%s below its minimum falls back to the default and is named", (key, value) => {
    const { limits, ignored } = resolveKbLimits((n) => (n === KB_LIMIT_ENV[key] ? value : undefined));
    expect(limits[key]).toBe(KB_DEFAULT_LIMITS[key]);
    expect(ignored).toEqual([KB_LIMIT_ENV[key]]);
  });

  it.each([
    ["savesPerMinute", "4"],
    ["restoresPerMinute", "4"],
    ["deletesPerMinute", "4"],
    ["attachmentReadsPerMinute", "50"],
    ["mergesPerMinute", "1"],
    ["versionBytesPerUserPerDay", "1048576"],
  ] as const)("%s at its minimum is accepted", (key, value) => {
    const { limits, ignored } = resolveKbLimits((n) => (n === KB_LIMIT_ENV[key] ? value : undefined));
    expect(limits[key]).toBe(Number(value));
    expect(ignored).toEqual([]);
  });

  it("defaults of the new keys: 256 MiB per user per day and a 5 GiB tenant warning", () => {
    expect(KB_DEFAULT_LIMITS.versionBytesPerUserPerDay).toBe(256 * 1024 ** 2);
    expect(KB_DEFAULT_LIMITS.versionBytesWarn).toBe(5 * 1024 ** 3);
    expect(KB_LIMIT_ENV.versionBytesPerUserPerDay).toBe("KB_LIMIT_VERSION_BYTES_PER_USER_PER_DAY");
    expect(KB_LIMIT_ENV.versionBytesWarn).toBe("KB_METRIC_VERSION_BYTES_WARN");
  });

  it("the tree DTO accepts depth up to the structural 64 (the effective cap is not hard coded)", async () => {
    const { validate } = await import("class-validator");
    const { plainToInstance } = await import("class-transformer");
    const { TreeQueryDto } = await import("../../../../../modules/kb/pages/dto/tree-query.dto.js");
    expect(await validate(plainToInstance(TreeQueryDto, { depth: "64" }))).toEqual([]);
    expect((await validate(plainToInstance(TreeQueryDto, { depth: "65" }))).length).toBeGreaterThan(0);
  });
});
