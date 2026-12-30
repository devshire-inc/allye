import { HttpException } from "@nestjs/common";
import { linkTargetsStub } from "../links/link-targets-stub.js";
import * as guard from "../../../../../modules/kb/content-guard/index.js";
import { buildSourceContext } from "../../../../../modules/kb/context/source-context.js";
import { KbContentValidationGate } from "../../../../../modules/kb/content/content-validation-gate.js";
import { KbPageResolver } from "../../../../../modules/kb/pages/kb-page-resolver.js";
import { KbSaveHookRegistry } from "../../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";
import { KbVersionsService, parseVersionNumber } from "../../../../../modules/kb/versions/kb-versions.service.js";
import { assertMatchesExample } from "../contract-examples.source.js";
import { FakeVersionsRepo } from "./fake-versions-repo.js";

jest.mock("../../../../../modules/kb/content-guard/index.js", () => {
  const actual = jest.requireActual("../../../../../modules/kb/content-guard/index.js");
  return {
    ...actual,
    validateContentIsolated: jest.fn(async () => null),
    splitBlocksIsolated: jest.fn(),
    __realParse: actual.parseMarkdown,
  };
});
const syncSplit = async (md: string) => ({
  blocks: (guard as unknown as { __realParse: (m: string) => Array<{ type: string; start: number; end: number }> })
    .__realParse(md)
    .map((b) => ({ type: b.type, start: b.start, end: b.end })),
});
const validateIsolated = guard.validateContentIsolated as jest.Mock;
const splitIsolated = guard.splitBlocksIsolated as unknown as jest.Mock;

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const RW = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
const principal = (perms: string[] = RW, over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1", tenantId: "t1", teamIds: [], permissions: new Set(perms), active: true, ...over,
});
const descriptor = {
  kind: "company" as const, tenantId: "t1", projectId: null, projectTeamId: null, projectArchived: false,
  projectDeleted: false, teamDeleted: false, ownerUserId: null, orphanedAt: null, deletedAt: null,
};
const space = { id: SPACE_ID, projectKey: null, projectName: null, descriptor };
const web = buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: [] } });

describe("KbVersionsService history and restore (AC-09, D-04)", () => {
  let repo: FakeVersionsRepo;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pagesRepo: Record<string, any>;
  let service: KbVersionsService;
  let pageRow: { deletedAt: Date | null };
  let order: string[];
  const tx = { $executeRaw: jest.fn(async () => 1) };

  const addRow = (version: number, title: string, contentMd: string, over: Record<string, unknown> = {}) => {
    repo.versions.push({
      id: `v${version}`, tenantId: "t1", pageId: PAGE_ID, version, title, contentMd, source: "human", actorId: "u1",
      actorClient: null, missionRef: null, startedAt: Date.parse("2026-10-11T10:00:00Z") + version * 1000,
      lastSaveAt: Date.parse("2026-10-11T10:00:00Z") + version * 1000, closedAt: Date.parse("2026-10-11T10:00:00Z") + version * 1000,
      restoredFrom: null, redactedAt: null, ...over,
    } as never);
  };

  beforeEach(() => {
    order = [];
    repo = new FakeVersionsRepo();
    repo.seedPage({ id: PAGE_ID, version: 3, revision: 5, title: "Three", contentMd: "three\n" });
    addRow(1, "One", "# One\n\nfirst\n");
    addRow(2, "Two", "# One\n\nsecond\n");
    addRow(3, "Three", "three\n", { closedAt: null });
    pageRow = { deletedAt: null };
    const findVersionRow = repo.findVersionRow;
    repo.findVersionRow = jest.fn(async (...a: unknown[]) => {
      order.push("findVersionRow");
      return (findVersionRow as (...x: unknown[]) => unknown)(...a);
    }) as never;
    pagesRepo = {
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) =>
        by.id === PAGE_ID || by.shortId === SHORT
          ? {
              page: {
                id: PAGE_ID, tenantId: "t1", spaceId: SPACE_ID, parentId: null, position: "a0", shortId: SHORT,
                title: "Three", contentMd: null, version: 3, revision: 5, deletedAt: pageRow.deletedAt,
                createdBy: "u1", createdAt: new Date(), updatedBy: "u1", updatedAt: new Date(),
              },
              space,
            }
          : null,
      ),
      findSpaceById: jest.fn(async () => space),
      setLockTimeout: jest.fn(async () => undefined),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => {
        order.push("tx");
        return fn(tx);
      }),
      client: { __client: true },
    };
    (repo as unknown as { client: unknown }).client = { __client: true };
    (repo as unknown as { listVersions: jest.Mock }).listVersions = jest.fn(
      async (_db: unknown, a: { pageId: string; before: number | null; limit: number }) =>
        repo.versions
          .filter((v) => v.pageId === a.pageId && (a.before === null || v.version < a.before))
          .sort((x, y) => y.version - x.version)
          .slice(0, a.limit)
          .map((v) => ({
            id: v.id, version: v.version, title: v.title, source: v.source, actorId: v.actorId, actorClient: v.actorClient,
            missionRef: v.missionRef, startedAt: new Date(v.startedAt), lastSaveAt: new Date(v.lastSaveAt),
            closedAt: v.closedAt === null ? null : new Date(v.closedAt), restoredFrom: v.restoredFrom,
            redactedAt: v.redactedAt === null ? null : new Date(v.redactedAt),
          })),
    );
    // the engine's own reads go through the same fake
    const resolver = new KbPageResolver(pagesRepo as never);
    service = new KbVersionsService(repo as never, pagesRepo as never, resolver, new KbSaveHookRegistry(), { withMissionRef: async (s: unknown) => s } as never, undefined, linkTargetsStub);
    validateIsolated.mockReset().mockResolvedValue(null);
    splitIsolated.mockReset().mockImplementation(syncSplit);
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const notFound = async (p: Promise<unknown>): Promise<any> => {
    const e: any = await p.catch((x) => x);
    expect(e).toBeInstanceOf(HttpException);
    expect(e.getStatus()).toBe(404);
    expect(e.getResponse()).toEqual({ code: "KB_NOT_FOUND", message: expect.any(String) });
    return e;
  };

  describe("listVersions", () => {
    it("lists newest first without content, with page identity (AC-50)", async () => {
      const list = await service.listVersions(principal(), PAGE_ID);
      expect(list.items.map((i) => i.version)).toEqual([3, 2, 1]);
      expect(list).toMatchObject({ id: PAGE_ID, short_id: SHORT, space_kind: "company", next_cursor: null });
      expect(list.url_path).toBe("/kb/_company/three-k7Xp3mQ9ab");
      expect(JSON.stringify(list)).not.toContain("second");
      expect(list.items[0].closed_at).toBeNull();
      assertMatchesExample("KbVersionList", list);
    });

    it("paginates with a cursor and a bounded limit", async () => {
      const first = await service.listVersions(principal(), PAGE_ID, { limit: "2" });
      expect(first.items.map((i) => i.version)).toEqual([3, 2]);
      expect(first.next_cursor).toBe("2");
      const second = await service.listVersions(principal(), PAGE_ID, { limit: 2, cursor: first.next_cursor });
      expect(second.items.map((i) => i.version)).toEqual([1]);
      expect(second.next_cursor).toBeNull();
      const big = await service.listVersions(principal(), PAGE_ID, { limit: "9999" });
      expect((repo as never as { listVersions: jest.Mock }).listVersions).toHaveBeenLastCalledWith(
        expect.anything(), expect.objectContaining({ limit: 101 }),
      );
      expect(big.items).toHaveLength(3);
      await service.listVersions(principal(), PAGE_ID, { limit: "abc" });
      expect((repo as never as { listVersions: jest.Mock }).listVersions).toHaveBeenLastCalledWith(
        expect.anything(), expect.objectContaining({ limit: 51 }),
      );
    });

    it("answers one KB_NOT_FOUND body for unknown, malformed, unreadable and malformed cursor", async () => {
      const bodies = [
        await notFound(service.listVersions(principal(), "nope")),
        await notFound(service.listVersions(principal(), "../etc")),
        await notFound(service.listVersions(principal([]), PAGE_ID)),
        await notFound(service.listVersions(principal(), PAGE_ID, { cursor: "x1" })),
        await notFound(service.listVersions(principal(), PAGE_ID, { cursor: "99999999999" })),
      ].map((e) => JSON.stringify(e.getResponse()));
      expect(new Set(bodies).size).toBe(1);
    });

    it("hides a trashed page from callers who cannot write and shows it to writers", async () => {
      pageRow.deletedAt = new Date();
      await notFound(service.listVersions(principal(["documentation_items:select"]), PAGE_ID));
      await expect(service.listVersions(principal(), PAGE_ID)).resolves.toMatchObject({ id: PAGE_ID });
    });
  });

  describe("getVersion", () => {
    it("returns title and content of that version", async () => {
      const v = await service.getVersion(principal(), SHORT, "2");
      expect(v).toMatchObject({ version: 2, title: "Two", content_md: "# One\n\nsecond\n", restored_from: null });
      assertMatchesExample("KbVersion", v);
    });

    it.each(["0", "-1", "1.5", "abc", "2147483648", "99999999999999", "", "1e3", " 1", "007", "0000000001", "01"])("answers KB_NOT_FOUND for version %p", async (raw) => {
      await notFound(service.getVersion(principal(), PAGE_ID, raw));
    });

    it("answers KB_NOT_FOUND for a version that does not exist on the page", async () => {
      await notFound(service.getVersion(principal(), PAGE_ID, "9"));
    });
  });

  describe("diffVersions", () => {
    it("diffs two versions of the page by top-level block", async () => {
      const diff = await service.diffVersions(principal(), PAGE_ID, { from: "1", to: "2" });
      expect(diff).toMatchObject({ from_version: 1, to_version: 2, id: PAGE_ID, short_id: SHORT });
      expect(diff.items.map((i) => i.type)).toEqual(expect.arrayContaining(["unchanged", "changed"]));
      assertMatchesExample("KbDiff", diff);
      expect(await service.diffVersions(principal(), PAGE_ID, { from: "1", to: "2" })).toEqual(diff);
    });

    it("answers KB_NOT_FOUND for a malformed, missing or foreign version on either side", async () => {
      await notFound(service.diffVersions(principal(), PAGE_ID, { from: "1" }));
      await notFound(service.diffVersions(principal(), PAGE_ID, { from: "1", to: "42" }));
      await notFound(service.diffVersions(principal(), PAGE_ID, { from: "x", to: "2" }));
      await notFound(service.diffVersions(principal([]), PAGE_ID, { from: "1", to: "2" }));
    });

    it("splits ONLY in the isolated pool (offsets), once per side, through the shared gate", async () => {
      await service.diffVersions(principal(), PAGE_ID, { from: "1", to: "2" });
      expect(splitIsolated).toHaveBeenCalledTimes(2);
    });

    it("maps a busy pool to 429 and an unavailable one to 503 (never a content error)", async () => {
      splitIsolated.mockResolvedValueOnce({ rule: "limit.content_busy" });
      const busy = await service.diffVersions(principal(), PAGE_ID, { from: "1", to: "2" }).catch((x) => x);
      expect(busy.getStatus()).toBe(429);
      splitIsolated.mockResolvedValueOnce({ rule: "limit.content_unavailable" });
      const down = await service.diffVersions(principal(), PAGE_ID, { from: "1", to: "2" }).catch((x) => x);
      expect(down.getStatus()).toBe(503);
      splitIsolated.mockResolvedValueOnce({ rule: "limit.content_complexity" });
      const complex = await service.diffVersions(principal(), PAGE_ID, { from: "1", to: "2" }).catch((x) => x);
      expect(complex.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED" });
    });

    it("caps in-flight isolated work per user (the gate is shared by validation and split)", async () => {
      let release: () => void = () => undefined;
      const gate = new KbContentValidationGate();
      const held = new Promise<void>((r) => (release = r));
      splitIsolated.mockImplementation(async () => {
        await held;
        return { blocks: [] };
      });
      const pending = [1, 2].map(() => gate.split(principal(), "x"));
      const third = await gate.split(principal(), "x").catch((x) => x);
      expect(third.getStatus()).toBe(429);
      // another user is unaffected
      splitIsolated.mockResolvedValueOnce({ blocks: [] });
      await expect(gate.split(principal(RW, { userId: "u2" }), "x")).resolves.toEqual([]);
      release();
      await Promise.all(pending);
    });

    it("refuses more than 5,000 blocks with KB_LIMIT_EXCEEDED", async () => {
      addRow(4, "Big", Array.from({ length: 5001 }, (_, i) => `p${i}`).join("\n\n"));
      const e = await service.diffVersions(principal(), PAGE_ID, { from: "1", to: "4" }).catch((x) => x);
      expect(e.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "block_count" } });
    });
  });

  describe("restoreVersion", () => {
    const restore = (p = principal(), ref: unknown = "1", page: unknown = PAGE_ID) => service.restoreVersion(p, web, page, ref);

    it("creates a closed version with restored_from after closing the open session", async () => {
      const result = await restore(principal(), "1");
      expect(result).toMatchObject({ id: PAGE_ID, version: 4, revision: 6, created: true, restored_from: 1 });
      assertMatchesExample("KbRestoreVersionResult", result);
      const rows = repo.versions;
      expect(rows.find((v) => v.version === 3)!.closedAt).not.toBeNull();
      expect(rows.find((v) => v.version === 4)).toMatchObject({ restoredFrom: 1, title: "One", contentMd: "# One\n\nfirst\n" });
      expect(rows.find((v) => v.version === 4)!.closedAt).not.toBeNull();
      expect(repo.pages.get(PAGE_ID)).toMatchObject({ version: 4, title: "One", contentMd: "# One\n\nfirst\n" });
      expect(pagesRepo.setLockTimeout).toHaveBeenCalledWith(tx);
    });

    it("creates nothing when title and content equal the current ones", async () => {
      const result = await restore(principal(), "3");
      expect(result).toMatchObject({ created: false, version: 3, revision: 5, restored_from: 3 });
      expect(repo.insertVersion).not.toHaveBeenCalled();
      // AC-09 literal: the open session is still closed first
      expect(repo.versions.find((v) => v.version === 3)!.closedAt).not.toBeNull();
      expect(repo.updatePage).not.toHaveBeenCalled();
    });

    it("needs write: a reader gets KB_FORBIDDEN, after the version was resolved (D-04)", async () => {
      const reader = principal(["documentation_items:select"]);
      const e = await restore(reader, "1").catch((x) => x);
      expect(e.getStatus()).toBe(403);
      expect(e.getResponse()).toMatchObject({ code: "KB_FORBIDDEN" });
      await notFound(restore(reader, "77"));
      await notFound(restore(principal([]), "1"));
      expect(order).not.toContain("tx");
    });

    it("answers KB_NOT_FOUND for a malformed version or one of another page", async () => {
      await notFound(restore(principal(), "abc"));
      repo.versions.push({ ...repo.versions[0], id: "other", pageId: "other-page", version: 9 } as never);
      await notFound(restore(principal(), "9"));
    });

    it("re-validates the restored content: a violation is KB_INVALID_CONTENT and nothing is written", async () => {
      validateIsolated.mockResolvedValueOnce({ rule: "content.html_block" });
      const e = await restore(principal(), "1").catch((x) => x);
      expect(e.getStatus()).toBe(422);
      expect(e.getResponse()).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "content.html_block" } });
      expect(order).not.toContain("tx");
    });

    it("refuses a trashed page (writer) with KB_INVALID_CONTENT", async () => {
      pageRow.deletedAt = new Date();
      repo.pages.get(PAGE_ID)!.deletedAt = new Date();
      const e = await restore(principal(), "1").catch((x) => x);
      expect(e.getResponse()).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.trashed" } });
    });

    it("refuses a redacted version before any write (placeholder text never overwrites good content)", async () => {
      repo.versions.find((v) => v.version === 1)!.redactedAt = Date.now();
      const e = await restore(principal(), "1").catch((x) => x);
      expect(e.getStatus()).toBe(422);
      expect(e.getResponse()).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "version.redacted" } });
      expect(JSON.stringify(e.getResponse())).not.toContain("first");
      expect(order).not.toContain("tx");
    });

    it("re-reads the row under the lock: a redaction committed in between is refused, nothing is written", async () => {
      const real = repo.findVersionRow.getMockImplementation() as (...a: unknown[]) => Promise<unknown>;
      let reads = 0;
      repo.findVersionRow = jest.fn(async (...a: unknown[]) => {
        reads += 1;
        const row = (await real(...a)) as Record<string, unknown>;
        // second read is the one under the page lock (with the tx client)
        return reads >= 2 ? { ...row, contentMd: "[redacted]", redactedAt: new Date() } : row;
      }) as never;
      const e = await restore(principal(), "1").catch((x) => x);
      expect(e.getResponse()).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "version.redacted" } });
      expect(repo.insertVersion).not.toHaveBeenCalled();
      expect(repo.updatePage).not.toHaveBeenCalled();
      expect((repo.findVersionRow as jest.Mock).mock.calls[1][0]).toBe(tx);
    });

    it("re-validates a locked copy that changed and then fails retryably: the link targets were resolved for the other text (ALY-42.11)", async () => {
      const real = repo.findVersionRow.getMockImplementation() as (...a: unknown[]) => Promise<unknown>;
      let reads = 0;
      repo.findVersionRow = jest.fn(async (...a: unknown[]) => {
        reads += 1;
        const row = (await real(...a)) as Record<string, unknown>;
        return reads >= 2 ? { ...row, contentMd: "# One\n\nchanged under the lock\n" } : row;
      }) as never;
      const e = await restore(principal(), "1").catch((x) => x);
      expect(e.getStatus()).toBe(409);
      expect(e.getResponse()).toMatchObject({ code: "KB_STALE_REVISION" });
      expect(validateIsolated).toHaveBeenCalledTimes(2);
      expect(validateIsolated).toHaveBeenLastCalledWith("# One\n\nchanged under the lock\n");
      expect(repo.insertVersion).not.toHaveBeenCalled();
      expect(repo.pages.get(PAGE_ID)!.contentMd).toBe("three\n");
      // the retry reads the changed row first and succeeds with exactly that text
      const retry = await restore(principal(), "1");
      expect(retry.created).toBe(true);
    });

    it("answers KB_STALE_REVISION for a base_revision that is not the current one; absent means no check", async () => {
      const e = await service.restoreVersion(principal(), web, PAGE_ID, "1", { baseRevision: 2 }).catch((x) => x);
      expect(e.getStatus()).toBe(409);
      expect(e.getResponse()).toMatchObject({ code: "KB_STALE_REVISION", details: { revision: 5 } });
      expect(repo.insertVersion).not.toHaveBeenCalled();
      const ok = await service.restoreVersion(principal(), web, PAGE_ID, "1", { baseRevision: 5 });
      expect(ok.created).toBe(true);
    });

    it("validates an empty historical title like any other (an empty title is allowed)", async () => {
      repo.versions.find((v) => v.version === 1)!.title = "";
      const result = await restore(principal(), "1");
      expect(result).toMatchObject({ created: true });
      expect(repo.pages.get(PAGE_ID)!.title).toBe("");
    });

    it("an agent restore keeps source, client and mission reference of the session row", async () => {
      const agent = buildSourceContext({
        user: { userId: "u1", tenantId: "t1", teamIds: [], isMcpDelegation: true, clientId: "claude-code" },
      });
      await service.restoreVersion(principal(), Object.freeze({ ...agent, missionRef: "ALY-42.5" }), PAGE_ID, "1");
      expect(repo.versions.find((v) => v.version === 4)).toMatchObject({ source: "agent", actorClient: "claude-code", missionRef: "ALY-42.5" });
    });

    it("retries the transaction once on a unique violation", async () => {
      repo.failNext.push({ code: "23505" });
      const result = await restore(principal(), "1");
      expect(result.created).toBe(true);
      expect(pagesRepo.transaction).toHaveBeenCalledTimes(2);
      expect(repo.versions.filter((v) => v.version === 4)).toHaveLength(1);
    });

    it("maps a lock timeout to a 429 KB_LIMIT_EXCEEDED", async () => {
      repo.failNext.push({ code: "55P03" });
      const e = await restore(principal(), "1").catch((x) => x);
      expect(e.getStatus()).toBe(429);
      expect(e.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "space_write_contention" } });
    });

    it("re-checks the policy under the page lock (an archive between the checks and the write wins)", async () => {
      pagesRepo.findSpaceById.mockResolvedValueOnce({
        ...space,
        descriptor: { ...descriptor, kind: "project", projectId: "p", projectTeamId: "x", projectArchived: true },
      });
      const e = await restore(principal(), "1").catch((x) => x);
      expect(e.getStatus()).toBe(403);
      expect(repo.insertVersion).not.toHaveBeenCalled();
    });
  });

  describe("parseVersionNumber", () => {
    it("accepts decimal integers within the int range only", () => {
      expect(parseVersionNumber("12")).toBe(12);
      expect(parseVersionNumber(7)).toBe(7);
      expect(parseVersionNumber("2147483647")).toBe(2147483647);
      for (const bad of ["0", "00x", "2147483648", "-3", null, undefined, {}, [], "١٢"]) expect(parseVersionNumber(bad)).toBeNull();
    });
  });
});
