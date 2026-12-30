import { createHash } from "node:crypto";
import { linkTargetsStub } from "../links/link-targets-stub.js";
import { HttpException } from "@nestjs/common";
import { buildSourceContext, migrationSourceContext } from "../../../../../modules/kb/context/source-context.js";
import { KbSaveHookRegistry } from "../../../../../modules/kb/pages/save-hooks.js";
import { IDLE_WINDOW_MS, KbVersionsService, runWithSessionRetry } from "../../../../../modules/kb/versions/kb-versions.service.js";
import { FakeVersionsRepo } from "./fake-versions-repo.js";

jest.mock("../../../../../modules/kb/content-guard/index.js", () => ({
  ...jest.requireActual("../../../../../modules/kb/content-guard/index.js"),
  validateContentIsolated: jest.fn(async () => null),
}));

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const web = (userId = "u1") => buildSourceContext({ user: { userId, tenantId: "t1", teamIds: [] } });
const agent = (userId = "u1", clientId = "claude-code") =>
  buildSourceContext({ user: { userId, tenantId: "t1", teamIds: [], isMcpDelegation: true, clientId } });

describe("KbVersionsService.applySave (sessions engine, BR-04, D-03, D-12)", () => {
  let repo: FakeVersionsRepo;
  let service: KbVersionsService;
  let hooks: KbSaveHookRegistry;
  let hookRun: jest.SpyInstance;
  let dirty: unknown[];
  const tx = {
    $executeRaw: jest.fn(async (...args: unknown[]) => {
      dirty.push(args);
      return 1;
    }),
  };

  const save = (source = web(), title = "T", contentMd = "body", over: Record<string, unknown> = {}) =>
    service.applySave(tx as never, { tenantId: "t1", pageId: "page-1", source, title, contentMd, ...over } as never);

  beforeEach(() => {
    dirty = [];
    repo = new FakeVersionsRepo();
    repo.seedPage();
    hooks = new KbSaveHookRegistry();
    hookRun = jest.spyOn(hooks, "run").mockResolvedValue(undefined);
    service = new KbVersionsService(repo as never, {} as never, {} as never, hooks, { withMissionRef: async (s: unknown) => s } as never, undefined, linkTargetsStub);
  });

  it("creates version 1 open on the first save and bumps revision", async () => {
    const result = await save(web(), "Title", "Hello");
    expect(result).toMatchObject({ version: 1, revision: 1, created: true, sessionClosed: false });
    expect(repo.versions).toHaveLength(1);
    expect(repo.versions[0]).toMatchObject({ version: 1, closedAt: null, actorId: "u1", source: "human", title: "Title", contentMd: "Hello" });
    expect(repo.pages.get("page-1")).toMatchObject({ version: 1, revision: 1, title: "Title", contentMd: "Hello" });
  });

  it("updates the open row for the same actor and source inside the idle window (AC-06)", async () => {
    await save(web(), "T", "one");
    repo.advance(IDLE_WINDOW_MS);
    const second = await save(web(), "T2", "two");
    expect(second).toMatchObject({ version: 1, revision: 2, created: false });
    expect(repo.versions).toHaveLength(1);
    expect(repo.versions[0]).toMatchObject({ title: "T2", contentMd: "two", closedAt: null });
    expect(repo.pages.get("page-1")).toMatchObject({ version: 1, revision: 2, contentMd: "two", title: "T2" });
    expect(repo.insertVersion).toHaveBeenCalledTimes(1);
  });

  it("closes an idle session at its last save and opens n+1 (idle measured from the last save)", async () => {
    await save(web(), "T", "one");
    const firstSave = repo.clock;
    repo.advance(IDLE_WINDOW_MS - 1_000);
    await save(web(), "T", "two"); // within the window: last_save_at moves
    const lastSave = repo.clock;
    repo.advance(IDLE_WINDOW_MS + 1);
    const third = await save(web(), "T", "three");
    expect(third).toMatchObject({ version: 2, revision: 3, created: true, sessionClosed: true });
    expect(repo.versions[0].closedAt).toBe(lastSave);
    expect(repo.versions[0].closedAt).toBeGreaterThan(firstSave);
    expect(repo.versions[1]).toMatchObject({ version: 2, closedAt: null, contentMd: "three" });
    expect(dirty).toHaveLength(1); // closing marks the page dirty in the same tx (AC-56)
  });

  it("A, B, A produces versions 1, 2, 3 and never rewrites a closed row (AC-07)", async () => {
    await save(web("a"), "T", "a1");
    repo.advance(1_000);
    await save(web("b"), "T", "b1");
    repo.advance(1_000);
    const third = await save(web("a"), "T", "a2");
    expect(third.version).toBe(3);
    expect(repo.versions.map((v) => [v.version, v.actorId, v.closedAt !== null, v.contentMd])).toEqual([
      [1, "a", true, "a1"],
      [2, "b", true, "b1"],
      [3, "a", false, "a2"],
    ]);
    expect(repo.updateOpenVersion).not.toHaveBeenCalled();
    expect(repo.versions.filter((v) => v.closedAt === null)).toHaveLength(1);
  });

  it("the same actor through another source closes the session first (web then agent)", async () => {
    await save(web(), "T", "w");
    repo.advance(500);
    const second = await save(agent(), "T", "g");
    expect(second).toMatchObject({ version: 2, sessionClosed: true });
    expect(repo.versions[0].closedAt).not.toBeNull();
    expect(repo.versions[1]).toMatchObject({ source: "agent", actorClient: "claude-code" });
  });

  it("keeps the client and mission reference of the first save of the session", async () => {
    const first = Object.freeze({ ...agent("u1", "client-a"), missionRef: "ALY-42.5" });
    const second = Object.freeze({ ...agent("u1", "client-b"), missionRef: "ALY-99" });
    await save(first, "T", "x");
    await save(second, "T", "y");
    expect(repo.versions).toHaveLength(1);
    expect(repo.versions[0]).toMatchObject({ actorClient: "client-a", missionRef: "ALY-42.5", contentMd: "y" });
    repo.advance(IDLE_WINDOW_MS + 5);
    await save(second, "T", "z");
    expect(repo.versions[1]).toMatchObject({ actorClient: "client-b", missionRef: "ALY-99" });
  });

  it("bumps version only on a new row and revision on every save, in lockstep with the latest row", async () => {
    for (let i = 0; i < 3; i += 1) await save(web(), "T", `c${i}`);
    await save(web("b"), "T", "other");
    const page = repo.pages.get("page-1")!;
    expect(page).toMatchObject({ version: 2, revision: 4, contentMd: "other" });
    expect(repo.latest).toMatchObject({ version: 2, contentMd: "other" });
  });

  it("appends the revision log with the sha256 of the normalized content and keeps the last 50", async () => {
    await save(web(), "T", "line  \r\nnext\r\n");
    expect(repo.revisions[0]).toEqual({ pageId: "page-1", revision: 1, contentSha256: sha("line\nnext\n") });
    for (let i = 0; i < 60; i += 1) await save(web(), "T", `c${i}`);
    const mine = repo.revisions.filter((r) => r.pageId === "page-1");
    expect(mine).toHaveLength(50);
    expect(Math.min(...mine.map((r) => r.revision))).toBe(12);
    expect(repo.pruneRevisions).toHaveBeenLastCalledWith(tx, "page-1", 50);
  });

  it("runs the save hooks in the same tx with the frozen event (kind save)", async () => {
    await save(web(), "T", "x");
    expect(hookRun).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ pageId: "page-1", spaceId: "space-1", tenantId: "t1", revision: 1, version: 1, kind: "save", sessionClosed: false, contentMd: "x" }),
    );
    // hooks run after the page row and the revision log are written
    const order = repo.calls;
    expect(order.indexOf("updatePage")).toBeLessThan(order.indexOf("insertRevision"));
  });

  it("refuses a trashed page with KB_INVALID_CONTENT and writes nothing (AC-22)", async () => {
    repo.pages.get("page-1")!.deletedAt = new Date();
    const error = await save().catch((e) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(422);
    expect(error.getResponse()).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.trashed" } });
    expect(error.getResponse().message).toContain("restore it");
    expect(repo.insertVersion).not.toHaveBeenCalled();
    expect(repo.updatePage).not.toHaveBeenCalled();
  });

  it("answers KB_NOT_FOUND for a missing page and rejects unstorable text before any SQL", async () => {
    const missing = await service.applySave(tx as never, { tenantId: "t1", pageId: "nope", source: web(), title: "T", contentMd: "" }).catch((e) => e);
    expect(missing.getStatus()).toBe(404);
    repo.lockPage.mockClear();
    const bad = await save(web(), "T", "a\u0000b").catch((e) => e);
    expect(bad.getResponse()).toMatchObject({ details: { rule: "content.unstorable_character" } });
    expect(repo.lockPage).not.toHaveBeenCalled();
  });

  it("restore inserts a CLOSED version with restored_from, closing the open session first (D-12)", async () => {
    await save(web(), "T", "current");
    const result = await service.applySave(tx as never, {
      tenantId: "t1",
      pageId: "page-1",
      source: web(),
      restore: { version: 1, load: async () => ({ title: "Old", contentMd: "old" }) },
    });
    expect(result).toMatchObject({ version: 2, created: true, sessionClosed: true });
    expect(repo.versions[0].closedAt).not.toBeNull();
    expect(repo.versions[1]).toMatchObject({ version: 2, restoredFrom: 1, contentMd: "old" });
    expect(repo.versions[1].closedAt).not.toBeNull();
    expect(repo.versions.filter((v) => v.closedAt === null)).toHaveLength(0);
    expect(hookRun).toHaveBeenLastCalledWith(tx, expect.objectContaining({ kind: "restore", sessionClosed: true }));
  });

  it("calls the recheck callback with the locked page before writing", async () => {
    const recheck = jest.fn(async () => {
      throw new HttpException("stop", 403);
    });
    await expect(save(web(), "T", "x", { recheck })).rejects.toThrow("stop");
    expect(recheck).toHaveBeenCalledWith(tx, expect.objectContaining({ id: "page-1", spaceId: "space-1" }));
    expect(repo.insertVersion).not.toHaveBeenCalled();
  });

  const restore = (title: string, contentMd: string, over: Record<string, unknown> = {}) =>
    service.applySave(tx as never, {
      tenantId: "t1",
      pageId: "page-1",
      source: web("b"),
      restore: { version: 1, load: async () => ({ title, contentMd }) },
      ...over,
    } as never);

  it("a restore of the current text creates nothing but still closes the open session and marks the page (AC-09)", async () => {
    await save(web(), "T", "same");
    dirty.length = 0;
    repo.insertVersion.mockClear();
    const result = await restore("T", "same");
    expect(result).toMatchObject({ created: false, version: 1, revision: 1, sessionClosed: true });
    expect(repo.insertVersion).not.toHaveBeenCalled();
    expect(repo.updatePage).toHaveBeenCalledTimes(1); // only the first save
    expect(repo.versions[0].closedAt).not.toBeNull();
    expect(dirty).toHaveLength(1);
  });

  it("a no-op restore with no open session writes and marks nothing", async () => {
    repo.pages.get("page-1")!.contentMd = "x";
    repo.pages.get("page-1")!.title = "T";
    const result = await restore("T", "x");
    expect(result).toMatchObject({ created: false, sessionClosed: false });
    expect(dirty).toHaveLength(0);
  });

  it("loads the restore text AFTER the page lock and uses what the locked read returned", async () => {
    await save(web(), "T", "current");
    repo.calls.length = 0;
    const load = jest.fn(async () => {
      repo.calls.push("load");
      return { title: "Locked", contentMd: "from the locked read" };
    });
    await service.applySave(tx as never, { tenantId: "t1", pageId: "page-1", source: web("b"), restore: { version: 1, load } } as never);
    expect(repo.calls.indexOf("lockPage")).toBeGreaterThanOrEqual(0);
    expect(repo.calls.indexOf("lockPage")).toBeLessThan(repo.calls.indexOf("load"));
    expect(repo.pages.get("page-1")).toMatchObject({ title: "Locked", contentMd: "from the locked read" });
  });

  it("answers KB_STALE_REVISION when base_revision differs from the locked revision, and writes nothing", async () => {
    await save(web(), "T", "current"); // revision 1
    const error = await restore("Old", "old", { baseRevision: 7 }).catch((e) => e);
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse()).toMatchObject({ code: "KB_STALE_REVISION", details: { revision: 1, content_md: "current" } });
    expect(repo.insertVersion).toHaveBeenCalledTimes(1);
    const ok = await restore("Old", "old", { baseRevision: 1 });
    expect(ok.created).toBe(true);
  });

  it("treats base_revision null as absent (no spurious 409)", async () => {
    await save(web(), "T", "current");
    const ok = await restore("Old", "old", { baseRevision: null });
    expect(ok.created).toBe(true);
  });

  it("runs the policy re-check BEFORE the trash check: a caller who lost access gets 403, not 422", async () => {
    repo.pages.get("page-1")!.deletedAt = new Date();
    const recheck = jest.fn(async () => {
      throw new HttpException("lost access", 403);
    });
    const error = await save(web(), "T", "x", { recheck }).catch((e) => e);
    expect(error.getStatus()).toBe(403);
    const trashed = await save(web(), "T", "x").catch((e) => e);
    expect(trashed.getResponse()).toMatchObject({ details: { rule: "page.trashed" } });
  });

  it("a retried transaction that finds the session already closed by the sweeper produces exactly one new version", async () => {
    await save(web(), "T", "one");
    repo.advance(IDLE_WINDOW_MS + 10);
    let attempt = 0;
    const result = await runWithSessionRetry(async () => {
      attempt += 1;
      if (attempt === 1) {
        // the sweeper committed first: the session is closed at its last save, then this tx lost on 23505
        repo.versions[0].closedAt = repo.versions[0].lastSaveAt;
        throw Object.assign(new Error("dup"), { code: "P2010", meta: { code: "23505" } });
      }
      return save(web(), "T", "two");
    });
    expect(attempt).toBe(2);
    expect(result).toMatchObject({ version: 2, created: true, sessionClosed: false });
    expect(repo.versions.map((v) => [v.version, v.closedAt !== null])).toEqual([[1, true], [2, false]]);
  });

  describe("agent saves are searchable without a session close (ALY-54 AC-09, BR-04, D-02)", () => {
    /** SQL text of every dirty-mark statement the save issued on its transaction. */
    const marks = (): string[] => dirty.map((args) => String((args as [{ sql?: string }])[0]?.sql ?? ""));
    const preserving = (sql: string) => /index_dirty_at IS NULL/i.test(sql);

    it("an agent save inside its session marks the page in the same tx, backoff-preserving, and keeps the session open", async () => {
      const result = await save(agent(), "T", "agent text");
      expect(result).toMatchObject({ version: 1, created: true, sessionClosed: false });
      expect(repo.versions[0]).toMatchObject({ source: "agent", closedAt: null });
      expect(marks()).toHaveLength(1);
      expect(marks()[0]).toMatch(/UPDATE kb_pages/i);
      expect(marks()[0]).toMatch(/index_attempts = 0/i);
      expect(preserving(marks()[0])).toBe(true);
      expect(hookRun).toHaveBeenCalledWith(tx, expect.objectContaining({ source: expect.objectContaining({ source: "agent" }), sessionClosed: false }));
    });

    it("every agent re-save of the open session marks again with the preserving statement only (never the resetting one)", async () => {
      await save(agent(), "T", "one");
      repo.advance(1_000);
      await save(agent(), "T", "two");
      repo.advance(1_000);
      const third = await save(agent(), "T", "three");
      expect(third).toMatchObject({ version: 1, created: false, sessionClosed: false });
      expect(marks()).toHaveLength(3);
      expect(marks().every(preserving)).toBe(true);
    });

    it("an agent section write (decide, kind section) marks the page the same way; a no-op write marks nothing", async () => {
      const section = (contentMd: string, noop = false) =>
        service.applySave(tx as never, {
          tenantId: "t1",
          pageId: "page-1",
          source: agent(),
          saveKind: "section",
          decide: async () => ({ title: "T", contentMd, noop }),
        } as never);
      await section("# A\n\nnew\n", true);
      expect(marks()).toHaveLength(0);
      await section("# A\n\nnew\n");
      expect(hookRun).toHaveBeenLastCalledWith(tx, expect.objectContaining({ kind: "section", sessionClosed: false }));
      expect(marks()).toHaveLength(1);
      expect(preserving(marks()[0])).toBe(true);
    });

    it("a web save inside its session marks nothing (unchanged: the session close marks it)", async () => {
      await save(web(), "T", "one");
      repo.advance(1_000);
      await save(web(), "T", "two");
      expect(marks()).toHaveLength(0);
    });

    it("an agent save that closes a session keeps the resetting AC-56 close mark, once (close path unchanged)", async () => {
      await save(web(), "T", "w");
      repo.advance(500);
      const second = await save(agent(), "T", "g");
      expect(second).toMatchObject({ version: 2, sessionClosed: true });
      expect(marks()).toHaveLength(1);
      expect(preserving(marks()[0])).toBe(false);
    });

    it("commitPageState of an agent redaction issues no mark of its own: the redaction service marks the page (or subtree) once, itself", async () => {
      const page = await repo.lockPage(tx, "t1", "page-1");
      const commit = (kind: "redact" | "save") =>
        service.commitPageState(tx as never, {
          page: page!,
          tenantId: "t1",
          pageId: "page-1",
          source: agent(),
          title: "T",
          contentMd: `redacted ${kind}`,
          version: 1,
          kind,
          sessionClosed: false,
        });
      await commit("redact");
      expect(marks()).toEqual([]);
      // the same call for an agent save does mark (contrast)
      await commit("save");
      expect(marks()).toHaveLength(1);
      expect(preserving(marks()[0])).toBe(true);
    });

    it("an agent restore (born closed) keeps the resetting close mark, once", async () => {
      await save(agent(), "T", "current");
      dirty.length = 0;
      const result = await service.applySave(tx as never, {
        tenantId: "t1",
        pageId: "page-1",
        source: agent(),
        restore: { version: 1, load: async () => ({ title: "Old", contentMd: "old" }) },
      });
      expect(result).toMatchObject({ created: true, sessionClosed: true });
      expect(marks()).toHaveLength(1);
      expect(preserving(marks()[0])).toBe(false);
    });
  });
});

describe("runWithSessionRetry (AC-08)", () => {
  const unique = (code: string) => Object.assign(new Error("x"), { code: "P2010", meta: { code } });

  it.each(["23505", "40P01"])("retries once on SQLSTATE %s and returns the second result", async (code) => {
    const run = jest.fn().mockRejectedValueOnce(unique(code)).mockResolvedValueOnce("ok");
    await expect(runWithSessionRetry(run)).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("gives up after the single retry and rethrows the error", async () => {
    const run = jest.fn().mockRejectedValue(unique("23505"));
    await expect(runWithSessionRetry(run)).rejects.toMatchObject({ meta: { code: "23505" } });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("recognises the Prisma unique code and does not retry other errors", async () => {
    const run = jest.fn().mockRejectedValueOnce(Object.assign(new Error("u"), { code: "P2002" })).mockResolvedValueOnce(1);
    await expect(runWithSessionRetry(run)).resolves.toBe(1);
    const other = jest.fn().mockRejectedValue(new Error("boom"));
    await expect(runWithSessionRetry(other)).rejects.toThrow("boom");
    expect(other).toHaveBeenCalledTimes(1);
  });
});

describe("KbVersionsService.importVersion (migration)", () => {
  let repo: FakeVersionsRepo;
  let service: KbVersionsService;
  const tx = { $executeRaw: jest.fn(async () => 1) };
  const migration = migrationSourceContext({ tenantId: "t1", actorUserId: "mig", teamIds: [] });
  const base = {
    tenantId: "t1",
    pageId: "page-1",
    source: migration,
    title: "Old title",
    contentMd: "historic",
    startedAt: new Date("2026-01-01T10:00:00.000Z"),
    lastSaveAt: new Date("2026-01-01T10:05:00.000Z"),
    closedAt: new Date("2026-01-01T10:10:00.000Z"),
  };
  const run = (over: Record<string, unknown>) => service.importVersion(tx as never, { ...base, ...over } as never);

  beforeEach(() => {
    repo = new FakeVersionsRepo();
    repo.seedPage({ version: 3, revision: 3, contentMd: "current", title: "Current" });
    repo.versions.push({
      id: "v-3", tenantId: "t1", pageId: "page-1", version: 3, title: "Current", contentMd: "current", source: "human",
      actorId: "u1", actorClient: null, missionRef: null, startedAt: 1, lastSaveAt: 1, closedAt: 1, restoredFrom: null, redactedAt: null,
    });
    service = new KbVersionsService(repo as never, {} as never, {} as never, new KbSaveHookRegistry(), { withMissionRef: async (s: unknown) => s } as never, undefined, linkTargetsStub);
  });

  it("inserts a closed historical row and leaves the page untouched", async () => {
    const result = await run({ version: 2 });
    expect(result).toEqual({ version: 2, latest: false });
    expect(repo.versions.find((v) => v.version === 2)).toMatchObject({ source: "migration", actorId: "mig" });
    expect(repo.updatePage).not.toHaveBeenCalled();
    expect(repo.revisions).toHaveLength(0);
  });

  it("updates the page (title, content, version, revision, log) only for the latest version", async () => {
    const result = await run({ version: 4 });
    expect(result).toEqual({ version: 4, latest: true });
    expect(repo.pages.get("page-1")).toMatchObject({ version: 4, revision: 4, contentMd: "historic", title: "Old title" });
    expect(repo.revisions).toHaveLength(1);
  });

  it.each([
    ["a duplicate version", { version: 3 }, "version.duplicate"],
    ["a non-positive version", { version: 0 }, "version.invalid_input"],
    ["a version above the int range", { version: 2 ** 31 }, "version.invalid_input"],
    ["closed before started", { version: 2, closedAt: new Date("2025-01-01T00:00:00Z") }, "version.invalid_input"],
    ["last save after close", { version: 2, lastSaveAt: new Date("2026-02-01T00:00:00Z") }, "version.invalid_input"],
  ])("rejects %s", async (_n, over, rule) => {
    const error = await run(over).catch((e) => e);
    expect(error.getResponse()).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule } });
  });

  it("rejects timestamps in the future", async () => {
    const future = new Date(repo.clock + 60_000);
    const error = await run({ version: 2, startedAt: future, lastSaveAt: future, closedAt: future }).catch((e) => e);
    expect(error.getResponse()).toMatchObject({ details: { rule: "version.invalid_input" } });
  });

  it("refuses any source other than migration and unstorable content", async () => {
    await expect(run({ version: 2, source: web() })).rejects.toThrow();
    const error = await run({ version: 2, contentMd: "a\u0000" }).catch((e) => e);
    expect(error.getResponse()).toMatchObject({ details: { rule: "content.unstorable_character" } });
  });
});
