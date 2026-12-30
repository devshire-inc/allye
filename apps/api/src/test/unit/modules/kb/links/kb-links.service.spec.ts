import {
  clampSnippet,
  encodeCursor,
  KB_SNIPPET_MAX_CHARS,
  KbLinksService,
} from "../../../../../modules/kb/links/kb-links.service.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";

const PAGE = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SRC1 = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a11";
const SRC2 = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a12";
const SPEC = "5e5e5e5e-0000-4000-8000-0000000005e5";
const caller = { tenantId: "t1", userId: "u1" };
const principal = (over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1",
  tenantId: "t1",
  teamIds: ["team-1"],
  permissions: new Set(["documentation_items:select", "projects:select"]),
  active: true,
  ...over,
});
const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  shortId: "Zq4Rt8Wn2c",
  title: "Deploy guide",
  updatedAt: new Date("2026-10-11T10:00:00.000Z"),
  spaceKind: "project" as const,
  projectKey: "ALY",
  snippet: "See the guide",
  ...over,
});
const notFound = async (p: Promise<unknown>) => {
  const e = (await p.catch((x: unknown) => x)) as { getResponse?: () => { code: string } };
  return e.getResponse?.().code;
};

describe("KbLinksService (AC-29, AC-50, D-04)", () => {
  let resolver: { resolveReadable: jest.Mock };
  let repo: { listBacklinks: jest.Mock; listSpecPages: jest.Mock; findReadableSpec: jest.Mock };
  let service: KbLinksService;
  beforeEach(() => {
    resolver = { resolveReadable: jest.fn(async () => ({ page: { id: PAGE, shortId: "k7Xp3mQ9ab" } })) };
    repo = {
      listBacklinks: jest.fn(async () => [row(SRC1), row(SRC2)]),
      listSpecPages: jest.fn(async () => [row(SRC1), row(SRC2)]),
      findReadableSpec: jest.fn(async () => ({ id: SPEC, key: "ALY-42" })),
    };
    service = new KbLinksService(resolver as never, repo as never);
  });

  describe("backlinks", () => {
    it("resolves the page as the caller, then lists with short_id, url_path, space_kind and the snippet", async () => {
      const p = principal();
      const out = await service.backlinks(caller, async () => p, "k7Xp3mQ9ab");
      expect(resolver.resolveReadable).toHaveBeenCalledWith(p, "k7Xp3mQ9ab");
      expect(repo.listBacklinks).toHaveBeenCalledWith(p, { targetPageId: PAGE, targetShortId: "k7Xp3mQ9ab", after: null, limit: 26 });
      expect(out).toEqual({
        page_id: PAGE,
        items: [
          { id: SRC1, short_id: "Zq4Rt8Wn2c", url_path: "/kb/ALY/deploy-guide-Zq4Rt8Wn2c", space_kind: "project", title: "Deploy guide", snippet: "See the guide" },
          { id: SRC2, short_id: "Zq4Rt8Wn2c", url_path: "/kb/ALY/deploy-guide-Zq4Rt8Wn2c", space_kind: "project", title: "Deploy guide", snippet: "See the guide" },
        ],
        next_cursor: null,
      });
    });

    it("builds the personal and company url paths from the row's space kind", async () => {
      repo.listBacklinks.mockResolvedValue([
        row(SRC1, { spaceKind: "personal", projectKey: null, title: "Mine" }),
        row(SRC2, { spaceKind: "company", projectKey: null, title: "Handbook" }),
      ]);
      const out = await service.backlinks(caller, async () => principal(), PAGE);
      expect(out.items.map((i) => i.url_path)).toEqual(["/kb/~me/mine-Zq4Rt8Wn2c", "/kb/_company/handbook-Zq4Rt8Wn2c"]);
    });

    it("an unreadable page is KB_NOT_FOUND before any link is read", async () => {
      resolver.resolveReadable.mockRejectedValue(Object.assign(new Error("nf"), { getResponse: () => ({ code: "KB_NOT_FOUND" }) }));
      await expect(service.backlinks(caller, async () => principal(), PAGE)).rejects.toThrow("nf");
      expect(repo.listBacklinks).not.toHaveBeenCalled();
    });

    it("pages with a keyset cursor taken from the last item of the page, after the filter", async () => {
      repo.listBacklinks.mockResolvedValue([row(SRC1), row(SRC2), row("5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a13")]);
      const first = await service.backlinks(caller, async () => principal(), PAGE, { limit: 2 });
      expect(first.items).toHaveLength(2);
      expect(first.next_cursor).toBe(encodeCursor({ updatedAt: new Date("2026-10-11T10:00:00.000Z"), id: SRC2 }));
      expect(repo.listBacklinks.mock.calls[0][1].limit).toBe(3);
      repo.listBacklinks.mockResolvedValue([row("5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a13")]);
      const second = await service.backlinks(caller, async () => principal(), PAGE, { limit: 2, cursor: first.next_cursor });
      expect(repo.listBacklinks.mock.calls[1][1].after).toEqual({ updatedAt: "2026-10-11T10:00:00.000Z", id: SRC2 });
      expect(second.next_cursor).toBeNull();
    });

    it("a malformed cursor is KB_NOT_FOUND, an unusable limit falls back to 25 and is capped at 50", async () => {
      for (const cursor of ["!!", "e30", Buffer.from('["2026-10-11","x"]').toString("base64url"), "a".repeat(300)]) {
        expect(await notFound(service.backlinks(caller, async () => principal(), PAGE, { cursor }))).toBe("KB_NOT_FOUND");
      }
      await service.backlinks(caller, async () => principal(), PAGE, { limit: "nope" });
      expect(repo.listBacklinks.mock.calls[0][1].limit).toBe(26);
      await service.backlinks(caller, async () => principal(), PAGE, { limit: "5000" });
      expect(repo.listBacklinks.mock.calls[1][1].limit).toBe(51);
    });

    it("clamps a snippet to 160 characters without splitting a surrogate pair", () => {
      expect(KB_SNIPPET_MAX_CHARS).toBe(160);
      expect(clampSnippet("a".repeat(500))).toHaveLength(160);
      expect(clampSnippet("short")).toBe("short");
      const astral = `${"a".repeat(159)}\u{1F600}${"b".repeat(10)}`;
      const clamped = clampSnippet(astral);
      expect(clamped.length).toBeLessThanOrEqual(160);
      expect(clamped).toBe("a".repeat(159));
    });

    it("answers at most 160 characters even when the database returned more", async () => {
      repo.listBacklinks.mockResolvedValue([row(SRC1, { snippet: "x".repeat(400) })]);
      const out = await service.backlinks(caller, async () => principal(), PAGE);
      expect(out.items[0].snippet).toHaveLength(160);
    });
  });

  describe("specPages", () => {
    it("resolves the spec by key or UUID as the viewer, then lists the pages with the contract shape", async () => {
      const p = principal();
      const out = await service.specPages(caller, async () => p, "ALY-42");
      expect(repo.findReadableSpec).toHaveBeenCalledWith(p, { key: "ALY-42" });
      expect(repo.listSpecPages).toHaveBeenCalledWith(p, { specId: SPEC, specKey: "ALY-42", after: null, limit: 26 });
      expect(out.spec_id).toBe(SPEC);
      expect(out.items[0]).toEqual({
        id: SRC1,
        short_id: "Zq4Rt8Wn2c",
        url_path: "/kb/ALY/deploy-guide-Zq4Rt8Wn2c",
        space_kind: "project",
        title: "Deploy guide",
        updated_at: "2026-10-11T10:00:00.000Z",
        snippet: "See the guide",
      });
      await service.specPages(caller, async () => p, SPEC.toUpperCase());
      expect(repo.findReadableSpec).toHaveBeenLastCalledWith(p, { id: SPEC });
    });

    it("by UUID, the snippet needle is the key of the spec found, never the reference of the request (ALY-54 AC-08)", async () => {
      repo.findReadableSpec.mockResolvedValue({ id: SPEC, key: "ALY-7" });
      await service.specPages(caller, async () => principal(), SPEC);
      expect(repo.listSpecPages.mock.calls[0][1]).toEqual({ specId: SPEC, specKey: "ALY-7", after: null, limit: 26 });
    });

    it("answers a snippet of at most 160 characters even when the database returned more", async () => {
      repo.listSpecPages.mockResolvedValue([row(SRC1, { snippet: "y".repeat(400) }), row(SRC2, { snippet: "" })]);
      const out = await service.specPages(caller, async () => principal(), "ALY-42");
      expect(out.items[0].snippet).toBe("y".repeat(KB_SNIPPET_MAX_CHARS));
      expect(out.items[1].snippet).toBe("");
    });

    it("an unknown, unreadable or malformed spec, or a caller without projects read, is KB_NOT_FOUND with no list query", async () => {
      repo.findReadableSpec.mockResolvedValue(null);
      expect(await notFound(service.specPages(caller, async () => principal(), "ALY-99"))).toBe("KB_NOT_FOUND");
      expect(await notFound(service.specPages(caller, async () => principal(), "not a key"))).toBe("KB_NOT_FOUND");
      expect(await notFound(service.specPages(caller, async () => principal(), "x".repeat(200)))).toBe("KB_NOT_FOUND");
      expect(await notFound(service.specPages(caller, async () => principal(), 42))).toBe("KB_NOT_FOUND");
      const noProjects = principal({ permissions: new Set(["documentation_items:select"]) });
      repo.findReadableSpec.mockResolvedValue({ id: SPEC });
      expect(await notFound(service.specPages(caller, async () => noProjects, "ALY-42"))).toBe("KB_NOT_FOUND");
      expect(await notFound(service.specPages(caller, async () => principal({ active: false }), "ALY-42"))).toBe("KB_NOT_FOUND");
      expect(repo.listSpecPages).not.toHaveBeenCalled();
    });
  });

  describe("in-flight cap", () => {
    it("answers 429 concurrent_writes beyond four reads of one caller and frees the slot afterwards", async () => {
      const releases: Array<() => void> = [];
      repo.listBacklinks.mockImplementation(() => new Promise((resolve) => releases.push(() => resolve([]))));
      const calls = Array.from({ length: 4 }, () => service.backlinks(caller, async () => principal(), PAGE));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      const extra = (await service.backlinks(caller, async () => principal(), PAGE).catch((e: unknown) => e)) as {
        getStatus?: () => number;
        getResponse?: () => { details?: { limit?: string } };
      };
      expect(extra.getStatus?.()).toBe(429);
      expect(extra.getResponse?.().details?.limit).toBe("concurrent_writes");
      // another caller is not affected
      const other = service.backlinks({ tenantId: "t1", userId: "u2" }, async () => principal({ userId: "u2" }), PAGE);
      await new Promise((r) => setImmediate(r));
      releases.forEach((r) => r());
      await Promise.all([...calls, other.then(() => undefined).catch(() => undefined)]);
      repo.listBacklinks.mockResolvedValue([]);
      await expect(service.backlinks(caller, async () => principal(), PAGE)).resolves.toMatchObject({ items: [] });
    });

    it("rejects a caller without ids (401) instead of sharing one slot", async () => {
      await expect(service.backlinks({} as never, async () => principal(), PAGE)).rejects.toMatchObject({ status: 401 });
    });
  });
});
