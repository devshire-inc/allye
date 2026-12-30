import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createValidationPipe } from "../../../../common/http/api-error.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { KB_LIMIT_ENV, KbLimitsConfig } from "../../../../modules/kb/limits/kb-limits-config.js";
import { InMemoryKbRateStore, KbRateLimiter } from "../../../../modules/kb/limits/kb-rate-limiter.js";
import { KbSearchQueryDto } from "../../../../modules/kb/search/dto/search-query.dto.js";
import { KbSearchQueryTooComplexError, KbSearchRepository } from "../../../../modules/kb/search/infrastructure/kb-search.repository.js";
import { KbSearchController } from "../../../../modules/kb/search/search.controller.js";
import { KbSearchService } from "../../../../modules/kb/search/search.service.js";
import type { KbSearchInput } from "../../../../modules/kb/search/search.service.js";
import { KbEmbedError } from "../../../../modules/kb/search/kb-embedder.js";
import type { KbEmbedder, KbEmbedding, KbEmbedOptions } from "../../../../modules/kb/search/kb-embedder.js";
import type { KbPrincipal, KbSpaceDescriptor } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KB_INVALID_INPUT_EXAMPLES } from "./contract-examples.source.js";

const flat = (sql: any) => String(sql.text ?? sql.sql).replace(/\s+/g, " ").trim();
const U = (n: number) => `5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a${String(n).padStart(2, "0")}`;
const COMPANY = U(1);
const PROJECT = U(2);
const PERSONAL = U(3);
const PAGE = U(10);
const SECRET_Q = "zebra-needle-secret";
/** ALY-155 team filter: A and B are teams of the caller (when a test says so), FOREIGN_TEAM never is. */
const TEAM_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const TEAM_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const FOREIGN_TEAM = "cccccccc-0000-4000-8000-00000000000c";
const PROJECT_B = U(20);

const principal = (over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1",
  tenantId: "t1",
  teamIds: ["team-1"],
  permissions: new Set(["documentation_items:select"]),
  active: true,
  ...over,
});

const descriptor = (over: Partial<KbSpaceDescriptor> = {}): KbSpaceDescriptor => ({
  kind: "company",
  tenantId: "t1",
  projectId: null,
  projectTeamId: null,
  projectArchived: false,
  projectDeleted: false,
  teamDeleted: false,
  ...over,
});
const spaceRecord = (id: string, over: Partial<KbSpaceDescriptor> = {}, projectKey: string | null = null) => ({
  id,
  projectKey,
  projectName: null,
  descriptor: descriptor(over),
});

const hitRow = (over: Record<string, unknown> = {}) => ({
  pageId: PAGE,
  shortId: "Zq4Rt8Wn2c",
  title: "Deploy guide",
  spaceKind: "project" as const,
  projectKey: "ALY",
  stale: false,
  breadcrumb: "Allye > Deploy guide > Rollback",
  headingPath: ["Rollback"],
  headingIndex: 1,
  snippet: "Revert the release.",
  rank: 0.25,
  ...over,
});

/** Embedding seam with embeddings disabled (no version, global flag off): the search stays full text, zero port calls. */
const ftsOnly = () =>
  [
    { embedDocument: jest.fn(), embedQuery: jest.fn() },
    { version: () => null, embeddingsActive: () => false, globallyEnabled: () => false },
    { findEmbeddingsEnabled: jest.fn() },
    { readCurrent: jest.fn() },
  ] as never[] as [never, never, never, never];

const code = async (p: Promise<unknown>) => {
  const e = (await p.catch((x: unknown) => x)) as { getResponse?: () => { code: string; message: string; details?: Record<string, unknown> } };
  return e.getResponse?.();
};

describe("KbSearchService (ALY-43 BR-01, AC-05, AC-06, AC-07, AC-23, AC-24)", () => {
  let resolver: { resolveReadable: jest.Mock };
  let pages: { findSpaceById: jest.Mock; findSpaceByKey: jest.Mock; findPersonalSpace: jest.Mock; client: object };
  let repo: { readableSpaceIds: jest.Mock; findProjectSpaceId: jest.Mock; search: jest.Mock; searchUnscopedForTest: jest.Mock };
  let limiter: { consume: jest.Mock };
  let service: KbSearchService;
  let info: jest.SpyInstance;

  afterEach(() => info.mockRestore());

  beforeEach(() => {
    info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    resolver = { resolveReadable: jest.fn() };
    pages = {
      client: {},
      findSpaceById: jest.fn().mockResolvedValue(null),
      findSpaceByKey: jest.fn().mockResolvedValue(null),
      findPersonalSpace: jest.fn().mockResolvedValue(null),
    };
    repo = {
      readableSpaceIds: jest.fn().mockResolvedValue([COMPANY, PROJECT, PERSONAL]),
      findProjectSpaceId: jest.fn().mockResolvedValue(null),
      search: jest.fn().mockResolvedValue([]),
      searchUnscopedForTest: jest.fn().mockResolvedValue([]),
    };
    limiter = { consume: jest.fn().mockResolvedValue(undefined) };
    service = new KbSearchService(resolver as never, pages as never, repo as never, limiter as never, ...ftsOnly());
  });

  describe("query handling (AC-07)", () => {
    it.each(["", "   ", "!!! ... ???", "-", '""', "\u0000", "\ud800", "-foo", "-a -b", '-"foo bar"', "or", "OR -x", "-a or b", "a or -b", "-a or -b or c", "-a \u00b2", "\u00b2", "\u00b2 \u00b3", "a or \"-b\" or -c"])(
      "answers an empty 200 before any SQL or budget for %j",
      async (q) => {
        await expect(service.search(principal(), { q })).resolves.toEqual({ items: [] });
        expect(repo.search).not.toHaveBeenCalled();
        expect(repo.readableSpaceIds).not.toHaveBeenCalled();
        expect(limiter.consume).not.toHaveBeenCalled();
      },
    );

    it("answers an empty 200 for a missing q", async () => {
      await expect(service.search(principal(), {})).resolves.toEqual({ items: [] });
      expect(repo.search).not.toHaveBeenCalled();
    });

    it("refuses more than 500 characters with a specific 422 that never echoes the text", async () => {
      const q = `${SECRET_Q} `.repeat(60);
      const body = await code(service.search(principal(), { q }));
      expect(body?.code).toBe("KB_LIMIT_EXCEEDED");
      expect(body?.details).toEqual({ limit: "search_query_length" });
      expect(JSON.stringify(body)).not.toContain(SECRET_Q);
      expect(repo.search).not.toHaveBeenCalled();
      expect(limiter.consume).not.toHaveBeenCalled();
    });

    it("accepts exactly 500 characters", async () => {
      await service.search(principal(), { q: "a".repeat(500) });
      expect(repo.search).toHaveBeenCalledTimes(1);
    });

    it("counts characters as code points after trimming (500 astral letters pass, 501 do not)", async () => {
      const astral = "\u{20000}";
      await service.search(principal(), { q: `  ${astral.repeat(500)}  ` });
      expect(repo.search).toHaveBeenCalledTimes(1);
      const body = await code(service.search(principal(), { q: astral.repeat(501) }));
      expect(body).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "search_query_length" } });
      expect(repo.search).toHaveBeenCalledTimes(1);
    });

    it("caps terms and operators at 32 with a specific 422", async () => {
      const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
      await service.search(principal(), { q: words(32) });
      expect(repo.search).toHaveBeenCalledTimes(1);
      for (const q of [words(33), Array.from({ length: 17 }, (_, i) => `w${i}`).join(" OR "), `${words(31)} -x -y`]) {
        const body = await code(service.search(principal(), { q }));
        expect(body).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "search.invalid_input" } });
        expect(JSON.stringify(body)).not.toContain("w1");
      }
      expect(repo.search).toHaveBeenCalledTimes(1);
    });

    it.each(["a or b", "a -b or c", "a or -b c", '"x y" or z -w'])("runs %j: every OR branch has a positive term", async (q) => {
      await service.search(principal(), { q });
      expect(repo.search).toHaveBeenCalledTimes(1);
    });

    it("a query the database finds too complex is the specific 422 and echoes nothing", async () => {
      repo.search.mockRejectedValue(new KbSearchQueryTooComplexError());
      const body = await code(service.search(principal(), { q: SECRET_Q }));
      expect(body).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "search.invalid_input" } });
      expect(JSON.stringify(body)).not.toContain(SECRET_Q);
      expect(limiter.consume).toHaveBeenCalledTimes(1);
    });

    it("a query with a positive term next to negations still runs", async () => {
      await service.search(principal(), { q: "deploy -rollback -\"old runbook\"" });
      expect(repo.search).toHaveBeenCalledTimes(1);
    });

    it("refuses a limit above 20 with a specific 422 and defaults to 10", async () => {
      const body = await code(service.search(principal(), { q: "deploy", limit: "21" }));
      expect(body).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "search_limit" } });
      await service.search(principal(), { q: "deploy" });
      expect(repo.search.mock.calls[0][0].limit).toBe(10);
      await service.search(principal(), { q: "deploy", limit: "20" });
      expect(repo.search.mock.calls[1][0].limit).toBe(20);
    });

    it.each([["0"], ["-1"], ["abc"], ["1.5"], [["1", "2"]], [{ a: 1 }]])("refuses a malformed limit %j as invalid input", async (limit) => {
      const body = await code(service.search(principal(), { q: "deploy", limit }));
      expect(body).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "search.invalid_input" } });
    });

    it.each([
      [{ space_kind: "team" }],
      [{ space_kind: ["company", "project"] }],
      [{ include_personal: "maybe" }],
      [{ q: ["a", "b"] }],
      [{ space: { $ne: 1 } }],
    ])("refuses %j as invalid input without echoing it", async (extra) => {
      const body = await code(service.search(principal(), { q: "deploy", ...extra }));
      expect(body).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "search.invalid_input" } });
      expect(repo.search).not.toHaveBeenCalled();
    });

    it("passes quotes, operators and a leading minus to the database as ONE bound text, trimmed", async () => {
      await service.search(principal(), { q: '  "exact phrase" OR other -excluded  ' });
      expect(repo.search.mock.calls[0][0].text).toBe('"exact phrase" OR other -excluded');
    });
  });

  describe("readable spaces, personal opt-in and cap (BR-01, AC-05, AC-24)", () => {
    it("binds the readable ids of the caller's tenant and excludes personal pages by default", async () => {
      await service.search(principal(), { q: "deploy" });
      expect(repo.readableSpaceIds).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", tenantId: "t1" }), {
        spaceKind: null,
        includePersonal: false,
      });
      expect(repo.search).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: "t1", spaceIds: [COMPANY, PROJECT, PERSONAL], spaceKind: null, includePersonal: false, subtreeRootId: null }),
      );
    });

    it("includes the caller's own personal pages only with include_personal=true", async () => {
      await service.search(principal(), { q: "deploy", include_personal: "true" });
      expect(repo.search.mock.calls[0][0].includePersonal).toBe(true);
      await service.search(principal(), { q: "deploy", include_personal: "false" });
      expect(repo.search.mock.calls[1][0].includePersonal).toBe(false);
    });

    it("space_kind=personal is the opt-in and filters to the personal kind", async () => {
      await service.search(principal(), { q: "deploy", space_kind: "personal" });
      expect(repo.search.mock.calls[0][0]).toMatchObject({ spaceKind: "personal", includePersonal: true });
    });

    it("space_kind=company narrows without the opt-in", async () => {
      await service.search(principal(), { q: "deploy", space_kind: "company" });
      expect(repo.search.mock.calls[0][0]).toMatchObject({ spaceKind: "company", includePersonal: false });
    });

    it("computes the ids of the cap with the kind and the personal rule (a kind-only search is not rejected for other kinds)", async () => {
      await service.search(principal(), { q: "deploy", space_kind: "company" });
      expect(repo.readableSpaceIds).toHaveBeenLastCalledWith(expect.anything(), { spaceKind: "company", includePersonal: false });
      await service.search(principal(), { q: "deploy", space_kind: "personal" });
      expect(repo.readableSpaceIds).toHaveBeenLastCalledWith(expect.anything(), { spaceKind: "personal", includePersonal: true });
      await service.search(principal(), { q: "deploy", include_personal: "true" });
      expect(repo.readableSpaceIds).toHaveBeenLastCalledWith(expect.anything(), { spaceKind: null, includePersonal: true });
    });

    it("answers KB_LIMIT_EXCEEDED above 500 readable spaces and runs no search", async () => {
      repo.readableSpaceIds.mockResolvedValue(Array.from({ length: 501 }, (_, i) => `s-${i}`));
      const body = await code(service.search(principal(), { q: "deploy" }));
      expect(body).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "search_readable_spaces" } });
      expect(repo.search).not.toHaveBeenCalled();
    });

    it("accepts exactly 500 readable spaces", async () => {
      repo.readableSpaceIds.mockResolvedValue(Array.from({ length: 500 }, (_, i) => `s-${i}`));
      await service.search(principal(), { q: "deploy" });
      expect(repo.search).toHaveBeenCalledTimes(1);
    });

    it("an inactive principal gets an empty 200 with no SQL and no budget spent", async () => {
      await expect(service.search(principal({ active: false, permissions: new Set() }), { q: "deploy" })).resolves.toEqual({ items: [] });
      expect(repo.search).not.toHaveBeenCalled();
      expect(limiter.consume).not.toHaveBeenCalled();
    });
  });

  describe("scopes (AC-06)", () => {
    it("space by UUID narrows to that space when the policy lets the caller read it", async () => {
      pages.findSpaceById.mockResolvedValue(spaceRecord(PROJECT, { kind: "project", projectId: "p1", projectTeamId: "team-1" }, "ALY"));
      await service.search(principal(), { q: "deploy", space: PROJECT.toUpperCase() });
      expect(pages.findSpaceById).toHaveBeenCalledWith(expect.anything(), "t1", PROJECT);
      expect(repo.search.mock.calls[0][0]).toMatchObject({ spaceIds: [PROJECT], includePersonal: false });
      expect(repo.readableSpaceIds).not.toHaveBeenCalled();
    });

    it("space `_company` and a project key go through the key lookup", async () => {
      pages.findSpaceByKey.mockResolvedValue(spaceRecord(COMPANY));
      await service.search(principal(), { q: "deploy", space: "_company" });
      expect(pages.findSpaceByKey).toHaveBeenCalledWith("t1", "_company");
      expect(repo.search.mock.calls[0][0].spaceIds).toEqual([COMPANY]);
    });

    it("an unreadable, unknown or foreign space is KB_NOT_FOUND and spends no budget", async () => {
      // another user's personal space: the descriptor owner is someone else
      pages.findSpaceById.mockResolvedValue(spaceRecord(PERSONAL, { kind: "personal", ownerUserId: "someone-else" }));
      expect((await code(service.search(principal(), { q: "deploy", space: PERSONAL })))?.code).toBe("KB_NOT_FOUND");
      pages.findSpaceById.mockResolvedValue(null);
      expect((await code(service.search(principal(), { q: "deploy", space: U(99) })))?.code).toBe("KB_NOT_FOUND");
      expect((await code(service.search(principal(), { q: "deploy", space: "no spaces here/../" })))?.code).toBe("KB_NOT_FOUND");
      expect(repo.search).not.toHaveBeenCalled();
      expect(limiter.consume).not.toHaveBeenCalled();
    });

    it("a project space without documentation select is KB_NOT_FOUND", async () => {
      pages.findSpaceById.mockResolvedValue(spaceRecord(PROJECT, { kind: "project", projectId: "p1", projectTeamId: "team-1" }, "ALY"));
      const body = await code(service.search(principal({ permissions: new Set() }), { q: "deploy", space: PROJECT }));
      expect(body?.code).toBe("KB_NOT_FOUND");
    });

    it("~me narrows to the caller's own personal space and is the opt-in", async () => {
      pages.findPersonalSpace.mockResolvedValue(spaceRecord(PERSONAL, { kind: "personal", ownerUserId: "u1" }));
      await service.search(principal(), { q: "deploy", space: "~me" });
      expect(pages.findPersonalSpace).toHaveBeenCalledWith("t1", "u1");
      expect(repo.search.mock.calls[0][0]).toMatchObject({ spaceIds: [PERSONAL], includePersonal: true });
    });

    it("~me with no personal space yet is an empty 200 with no SQL", async () => {
      pages.findPersonalSpace.mockResolvedValue(null);
      await expect(service.search(principal(), { q: "deploy", space: "~me" })).resolves.toEqual({ items: [] });
      expect(repo.search).not.toHaveBeenCalled();
    });

    it("an orphaned own personal space is KB_NOT_FOUND like its UUID", async () => {
      pages.findPersonalSpace.mockResolvedValue(spaceRecord(PERSONAL, { kind: "personal", ownerUserId: "u1", orphanedAt: new Date() }));
      expect((await code(service.search(principal(), { q: "deploy", space: "~me" })))?.code).toBe("KB_NOT_FOUND");
    });

    describe("personal opt-in is exactly the three forms (AC-05, AC-24, D-07)", () => {
      const own = () => spaceRecord(PERSONAL, { kind: "personal", ownerUserId: "u1" });
      const ownPage = () => ({ page: { id: PAGE, spaceId: PERSONAL, deletedAt: null }, space: own(), capabilities: { read: true, write: true, delete: true } });

      it("the caller's own personal space by UUID, without the opt-in, resolves and returns no hit", async () => {
        pages.findSpaceById.mockResolvedValue(own());
        await expect(service.search(principal(), { q: "deploy", space: PERSONAL })).resolves.toEqual({ items: [] });
        expect(repo.search).not.toHaveBeenCalled();
        expect(limiter.consume).not.toHaveBeenCalled();
      });

      it.each([
        ["space_kind=personal", { space_kind: "personal" }],
        ["include_personal=true", { include_personal: "true" }],
      ])("the same UUID with %s is searched", async (_label, extra) => {
        pages.findSpaceById.mockResolvedValue(own());
        await service.search(principal(), { q: "deploy", space: PERSONAL, ...extra });
        expect(repo.search.mock.calls[0][0]).toMatchObject({ spaceIds: [PERSONAL], includePersonal: true });
      });

      it("another user's personal UUID stays KB_NOT_FOUND whatever the opt-in", async () => {
        pages.findSpaceById.mockResolvedValue(spaceRecord(PERSONAL, { kind: "personal", ownerUserId: "someone-else" }));
        for (const extra of [{}, { include_personal: "true" }, { space_kind: "personal" }]) {
          expect((await code(service.search(principal(), { q: "deploy", space: PERSONAL, ...extra })))?.code).toBe("KB_NOT_FOUND");
        }
        expect(repo.search).not.toHaveBeenCalled();
      });

      it("under_page of an own personal page, without the opt-in, returns no hit; with include_personal it is searched", async () => {
        resolver.resolveReadable.mockResolvedValue(ownPage());
        await expect(service.search(principal(), { q: "deploy", under_page: PAGE })).resolves.toEqual({ items: [] });
        expect(repo.search).not.toHaveBeenCalled();
        await service.search(principal(), { q: "deploy", under_page: PAGE, include_personal: "true" });
        expect(repo.search.mock.calls[0][0]).toMatchObject({ spaceIds: [PERSONAL], subtreeRootId: PAGE, includePersonal: true });
      });

      it("a project scope never turns the opt-in on by itself", async () => {
        repo.findProjectSpaceId.mockResolvedValue(PROJECT);
        pages.findSpaceById.mockResolvedValue(spaceRecord(PROJECT, { kind: "project", projectId: "p1", projectTeamId: "team-1" }, "ALY"));
        await service.search(principal(), { q: "deploy", project: "ALY" });
        expect(repo.search.mock.calls[0][0].includePersonal).toBe(false);
        await service.search(principal(), { q: "deploy", project: "ALY", include_personal: "true" });
        expect(repo.search.mock.calls[1][0].includePersonal).toBe(true);
      });
    });

    it("project resolves to its space and is subject to the same policy", async () => {
      repo.findProjectSpaceId.mockResolvedValue(PROJECT);
      pages.findSpaceById.mockResolvedValue(spaceRecord(PROJECT, { kind: "project", projectId: "p1", projectTeamId: "team-1" }, "ALY"));
      await service.search(principal(), { q: "deploy", project: "ALY" });
      expect(repo.findProjectSpaceId).toHaveBeenCalledWith("t1", "ALY");
      expect(repo.search.mock.calls[0][0].spaceIds).toEqual([PROJECT]);
      repo.findProjectSpaceId.mockResolvedValue(null);
      expect((await code(service.search(principal(), { q: "deploy", project: "NOPE" })))?.code).toBe("KB_NOT_FOUND");
    });

    it("space and project that disagree answer an empty 200 (a subset of the readable results)", async () => {
      pages.findSpaceByKey.mockResolvedValue(spaceRecord(COMPANY));
      repo.findProjectSpaceId.mockResolvedValue(PROJECT);
      pages.findSpaceById.mockResolvedValue(spaceRecord(PROJECT, { kind: "project", projectId: "p1", projectTeamId: "team-1" }, "ALY"));
      await expect(service.search(principal(), { q: "deploy", space: "_company", project: "ALY" })).resolves.toEqual({ items: [] });
      expect(repo.search).not.toHaveBeenCalled();
    });

    it("under_page resolves through the readable resolver and searches its live subtree inside its space", async () => {
      resolver.resolveReadable.mockResolvedValue({
        page: { id: PAGE, spaceId: PROJECT, deletedAt: null },
        space: spaceRecord(PROJECT, { kind: "project", projectId: "p1", projectTeamId: "team-1" }, "ALY"),
        capabilities: { read: true, write: false, delete: false },
      });
      await service.search(principal(), { q: "deploy", under_page: PAGE });
      expect(resolver.resolveReadable).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1" }), PAGE);
      expect(repo.search.mock.calls[0][0]).toMatchObject({ spaceIds: [PROJECT], subtreeRootId: PAGE });
    });

    it("under_page of an unreadable or foreign page is KB_NOT_FOUND; a trashed page is too", async () => {
      const { kbNotFound } = await import("../../../../modules/kb/kb.errors.js");
      resolver.resolveReadable.mockRejectedValue(kbNotFound());
      expect((await code(service.search(principal(), { q: "deploy", under_page: PAGE })))?.code).toBe("KB_NOT_FOUND");
      resolver.resolveReadable.mockResolvedValue({
        page: { id: PAGE, spaceId: PROJECT, deletedAt: new Date() },
        space: spaceRecord(PROJECT),
        capabilities: { read: true, write: true, delete: true },
      });
      expect((await code(service.search(principal(), { q: "deploy", under_page: PAGE })))?.code).toBe("KB_NOT_FOUND");
      expect(repo.search).not.toHaveBeenCalled();
      expect(limiter.consume).not.toHaveBeenCalled();
    });

    it("under_page outside the requested space is an empty 200", async () => {
      resolver.resolveReadable.mockResolvedValue({
        page: { id: PAGE, spaceId: PROJECT, deletedAt: null },
        space: spaceRecord(PROJECT, { kind: "project", projectId: "p1", projectTeamId: "team-1" }, "ALY"),
        capabilities: { read: true, write: false, delete: false },
      });
      pages.findSpaceByKey.mockResolvedValue(spaceRecord(COMPANY));
      await expect(service.search(principal(), { q: "deploy", under_page: PAGE, space: "_company" })).resolves.toEqual({ items: [] });
    });
  });

  describe("rate limit (AC-07, ALY-42 D-04)", () => {
    it("spends the searches bucket once, after the scope was resolved and authorized", async () => {
      const order: string[] = [];
      pages.findSpaceById.mockImplementation(async () => {
        order.push("scope");
        return spaceRecord(COMPANY);
      });
      limiter.consume.mockImplementation(async () => void order.push("limit"));
      repo.search.mockImplementation(async () => {
        order.push("sql");
        return [];
      });
      await service.search(principal(), { q: "deploy", space: COMPANY });
      expect(order).toEqual(["scope", "limit", "sql"]);
      expect(limiter.consume).toHaveBeenCalledWith({ tenantId: "t1", userId: "u1" }, "searches");
    });

    it("propagates the 429 and runs no SQL", async () => {
      const { kbLimitExceeded } = await import("../../../../modules/kb/kb.errors.js");
      limiter.consume.mockRejectedValue(kbLimitExceeded("searches_per_minute", { status: 429 }));
      const err = (await service.search(principal(), { q: "deploy" }).catch((e: unknown) => e)) as { getStatus(): number };
      expect(err.getStatus()).toBe(429);
      expect(repo.search).not.toHaveBeenCalled();
    });
  });

  describe("statement timeout and pool pressure (INFO-2, L-1)", () => {
    const failure = async (error: unknown) => {
      repo.search.mockRejectedValue(error);
      return (await service.search(principal(), { q: SECRET_Q }).catch((e: unknown) => e)) as {
        getStatus(): number;
        getResponse(): unknown;
        headers?: Record<string, string>;
      };
    };

    it.each([
      ["the driver code", { code: "57014", message: `canceling ${SECRET_Q}` }],
      ["the Prisma raw shape", { code: "P2010", meta: { code: "57014", message: "no keyword here" }, message: `x ${SECRET_Q}` }],
      ["a transaction that could not start or ran out of time (P2028)", { code: "P2028", message: `Transaction API error ${SECRET_Q}` }],
    ])("answers a content-free 503 with Retry-After for %s", async (_label, error) => {
      const err = await failure(Object.assign(new Error(String((error as { message: string }).message)), error));
      expect(err.getStatus()).toBe(503);
      expect(err.headers).toEqual({ "Retry-After": "5" });
      expect(JSON.stringify(err.getResponse())).not.toContain(SECRET_Q);
    });

    it("maps by code only: a message that merely says statement timeout propagates as the original error", async () => {
      const original = new Error("canceling statement due to statement timeout");
      const err = await failure(original);
      expect(err).toBe(original);
    });

    it("lets any other database error through untouched", async () => {
      const boom = new Error("boom");
      repo.search.mockRejectedValue(boom);
      await expect(service.search(principal(), { q: "deploy" })).rejects.toBe(boom);
    });

    it("logs the SQLSTATE or Prisma code and never the message", async () => {
      const warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
      await failure(Object.assign(new Error(`secret ${SECRET_Q}`), { code: "P2010", meta: { code: "57014" } }));
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain("57014");
      expect(logged).not.toContain(SECRET_Q);
      expect(logged).not.toContain("secret");
      warn.mockRestore();
    });
  });

  describe("the real limiter and the searches bucket (AC-07, B1)", () => {
    const T0 = Date.parse("2026-10-12T10:00:00.000Z");
    const caller = { tenantId: "t1", userId: "u1" };
    const limiterWith = (env: Record<string, string>, now = () => T0) =>
      new KbRateLimiter(new InMemoryKbRateStore(now), new KbLimitsConfig({ get: (n: string) => env[n] } as never));
    const refusal = async (p: Promise<unknown>) => (await p.then(() => null, (e) => e)) as { getStatus(): number; getResponse(): any; headers?: Record<string, string> } | null;

    it("passes 60 searches per minute at the default and refuses the 61st with 429 searches_per_minute", async () => {
      const real = limiterWith({});
      for (let i = 0; i < 60; i += 1) await real.consume(caller, "searches");
      const refused = await refusal(real.consume(caller, "searches"));
      expect(refused?.getStatus()).toBe(429);
      expect(refused?.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "searches_per_minute" } });
      expect(refused?.headers?.["Retry-After"]).toMatch(/^[0-9]+$/);
    });

    it("does not share the budget with the saves bucket (a mapping to another key fails)", async () => {
      const real = limiterWith({ [KB_LIMIT_ENV.searchesPerMinute]: "3", [KB_LIMIT_ENV.savesPerMinute]: "200" });
      for (let i = 0; i < 3; i += 1) await real.consume(caller, "searches");
      expect((await refusal(real.consume(caller, "searches")))?.getStatus()).toBe(429);
      await expect(real.consume(caller, "saves")).resolves.toBeUndefined();
    });

    it("KB_RATE_SEARCHES_PER_MINUTE overrides the default inside [1, 100000]; an out-of-range value is ignored", () => {
      expect(KB_LIMIT_ENV.searchesPerMinute).toBe("KB_RATE_SEARCHES_PER_MINUTE");
      const value = (v: string) => new KbLimitsConfig({ get: (n: string) => (n === "KB_RATE_SEARCHES_PER_MINUTE" ? v : undefined) } as never);
      expect(value("5").values.searchesPerMinute).toBe(5);
      expect(value("1").values.searchesPerMinute).toBe(1);
      expect(value("100000").values.searchesPerMinute).toBe(100000);
      for (const bad of ["0", "100001", "-3", "abc"]) {
        const cfg = value(bad);
        expect({ bad, v: cfg.values.searchesPerMinute, ignored: [...cfg.ignored] }).toEqual({ bad, v: 60, ignored: ["KB_RATE_SEARCHES_PER_MINUTE"] });
      }
      expect(new KbLimitsConfig().values.searchesPerMinute).toBe(60);
    });

    it("the service spends the real bucket: the 61st search of a user answers 429 and runs no SQL", async () => {
      service = new KbSearchService(resolver as never, pages as never, repo as never, limiterWith({}), ...ftsOnly());
      for (let i = 0; i < 60; i += 1) await service.search(principal(), { q: "deploy" });
      expect(repo.search).toHaveBeenCalledTimes(60);
      const refused = await refusal(service.search(principal(), { q: "deploy" }));
      expect(refused?.getStatus()).toBe(429);
      expect(refused?.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "searches_per_minute" } });
      expect(repo.search).toHaveBeenCalledTimes(60);
    });
  });

  describe("hits (AC-23, AC-24)", () => {
    it("maps rows to hits with short_id, url_path, space kind and key, live title, stale and mode fts", async () => {
      repo.search.mockResolvedValue([
        hitRow(),
        hitRow({ pageId: U(11), shortId: "Ab3dEf6hJk", title: "Café notes", spaceKind: "personal", projectKey: null, stale: true, rank: 0.1 }),
        hitRow({ pageId: U(12), shortId: "Mn5pQr7sTu", title: "Policies", spaceKind: "company", projectKey: null }),
      ]);
      const result = await service.search(principal(), { q: "deploy" });
      expect(result.items).toHaveLength(3);
      expect(result.items[0]).toEqual({
        id: PAGE,
        short_id: "Zq4Rt8Wn2c",
        url_path: "/kb/ALY/deploy-guide-Zq4Rt8Wn2c",
        space_kind: "project",
        space_key: "ALY",
        title: "Deploy guide",
        stale: false,
        breadcrumb: "Allye > Deploy guide > Rollback",
        heading_path: ["Rollback"],
        heading_index: 1,
        snippet: "Revert the release.",
        rank: 0.25,
        mode: "fts",
      });
      expect(result.items[1]).toMatchObject({ space_kind: "personal", space_key: "~me", stale: true });
      expect(result.items[1]!.url_path.startsWith("/kb/~me/")).toBe(true);
      expect(result.items[2]).toMatchObject({ space_kind: "company", space_key: "_company" });
      for (const item of result.items) {
        expect(item.url_path).not.toContain(item.id);
        expect(item.url_path.endsWith(item.short_id)).toBe(true);
      }
    });

    it("returns the stored heading index of each hit, and null for a chunk not yet backfilled (ALY-54 AC-07, D-04)", async () => {
      repo.search.mockResolvedValue([
        hitRow({ headingPath: ["Setup"], headingIndex: 2 }),
        hitRow({ pageId: U(11), headingPath: [], headingIndex: 0 }),
        hitRow({ pageId: U(12), headingIndex: null }),
      ]);
      const result = await service.search(principal(), { q: "deploy" });
      expect(result.items.map((h) => [h.heading_path, h.heading_index])).toEqual([
        [["Setup"], 2],
        [[], 0],
        [["Rollback"], null],
      ]);
    });

    it("never logs the query text or the content, only counters", async () => {
      const warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
      repo.search.mockResolvedValue([hitRow({ snippet: "TOP SECRET SNIPPET" })]);
      await service.search(principal(), { q: SECRET_Q, include_personal: "true" });
      const logged = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
      expect(logged).not.toContain(SECRET_Q);
      expect(logged).not.toContain("TOP SECRET");
      expect(logged).toContain('"result_count":1');
      expect(logged).toContain('"include_personal":true');
      warn.mockRestore();
    });
  });

  describe("team_id filter (ALY-155 BR-01, BR-02, BR-03, BR-10, AC-05, AC-15, D-03)", () => {
    /** Member of A and B: B's project space is readable, so only the team filter can leave it out. */
    const reader = (over: Partial<KbPrincipal> = {}) => principal({ teamIds: [TEAM_A, TEAM_B], ...over });
    const projectOfB = () => spaceRecord(PROJECT_B, { kind: "project", projectId: "p-b", projectTeamId: TEAM_B }, "BBB");
    /** `team_id` is not in the input type before the filter exists: the cast keeps a red run a behaviour failure. */
    const run = (p: KbPrincipal, input: Record<string, unknown>) => service.search(p, input as KbSearchInput);
    const failure = async (p: Promise<unknown>) =>
      (await p.then(
        () => {
          throw new Error("expected a rejection");
        },
        (e: unknown) => e,
      )) as { getStatus(): number; getResponse(): unknown };
    const readableOptions = () => repo.readableSpaceIds.mock.calls.map((call) => call[1]);
    const searchLogs = () =>
      info.mock.calls.filter((call) => call[0] === "kb search").map((call) => (call[1] as { data: Record<string, unknown> }).data);
    /** B's project space behind every explicit scope form: project key, space UUID and a page under it. */
    const scopesOfB = () => {
      repo.findProjectSpaceId.mockResolvedValue(PROJECT_B);
      pages.findSpaceById.mockResolvedValue(projectOfB());
      resolver.resolveReadable.mockResolvedValue({
        page: { id: PAGE, spaceId: PROJECT_B, deletedAt: null },
        space: projectOfB(),
        capabilities: { read: true, write: false, delete: false },
      });
    };

    describe("without team_id the repository call is the current one (AC-15, NFR-02, BR-09)", () => {
      it.each([
        ["absent", {}],
        ["undefined", { team_id: undefined }],
        ["null", { team_id: null }],
        ["empty", { team_id: "" }],
      ])("a team_id that is %s omits the option key (not undefined, not null) and logs team_filtered=false", async (_label, extra) => {
        const p = reader();
        for (const options of [{}, { space_kind: "company" }, { space_kind: "project" }, { include_personal: "true" }]) {
          await run(p, { q: "deploy", ...options, ...extra });
        }
        expect(readableOptions()).toStrictEqual([
          { spaceKind: null, includePersonal: false },
          { spaceKind: "company", includePersonal: false },
          { spaceKind: "project", includePersonal: false },
          { spaceKind: null, includePersonal: true },
        ]);
        for (const options of readableOptions()) expect(Object.keys(options)).toEqual(["spaceKind", "includePersonal"]);
        expect(searchLogs().map((data) => data.team_filtered)).toEqual([false, false, false, false]);
      });
    });

    describe("the default readable-space resolution is narrowed (BR-01, BR-02, NFR-01)", () => {
      it("a member's team_id passes that team (stored id, any case) to the one readable-space query; the search statement gets no team input", async () => {
        const p = reader();
        await run(p, { q: "deploy", team_id: TEAM_A.toUpperCase(), include_personal: "true" });
        expect(repo.readableSpaceIds).toHaveBeenCalledTimes(1);
        expect(repo.readableSpaceIds.mock.calls[0]).toStrictEqual([p, { spaceKind: null, includePersonal: true, projectTeamIds: [TEAM_A] }]);
        expect(repo.search).toHaveBeenCalledTimes(1);
        expect(repo.search.mock.calls[0][0]).toMatchObject({ spaceIds: [COMPANY, PROJECT, PERSONAL], spaceKind: null, includePersonal: true, subtreeRootId: null });
        expect(repo.search.mock.calls[0][0]).not.toHaveProperty("projectTeamIds");
        expect(JSON.stringify(Object.keys(repo.search.mock.calls[0][0]))).not.toMatch(/team/i);
      });

      it("B's project space is left out in SQL while company and personal stay (service and the real repository, one query)", async () => {
        const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ id: COMPANY }, { id: PERSONAL }]), $transaction: jest.fn() };
        const realRepo = new KbSearchRepository(prisma as never);
        repo.readableSpaceIds.mockImplementation((...args: unknown[]) =>
          (realRepo.readableSpaceIds as (...a: unknown[]) => Promise<string[]>)(...args),
        );
        await run(reader(), { q: "deploy", team_id: TEAM_A, include_personal: "true" });
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
        expect(prisma.$transaction).not.toHaveBeenCalled();
        const sql = prisma.$queryRaw.mock.calls[0][0] as { text: string; values: unknown[] };
        expect(flat(sql)).toMatch(/ AND \(s\.kind <> 'project' OR p\.team_id = ANY\(\$\d+::text\[\]\)\)$/);
        expect(sql.values.at(-1)).toStrictEqual([TEAM_A]);
        expect(sql.values).not.toContainEqual([TEAM_B]);
        expect(repo.search.mock.calls[0][0].spaceIds).toEqual([COMPANY, PERSONAL]);
      });

      it("space_kind=project with team_id narrows the project kind to that team", async () => {
        await run(reader(), { q: "deploy", space_kind: "project", team_id: TEAM_A });
        expect(readableOptions()).toStrictEqual([{ spaceKind: "project", includePersonal: false, projectTeamIds: [TEAM_A] }]);
        expect(repo.search.mock.calls[0][0]).toMatchObject({ spaceKind: "project", includePersonal: false });
      });

      it.each([
        ["a member of A and B", () => reader()],
        ["a projects:manage reader of A and B", () => reader({ permissions: new Set(["documentation_items:manage", "projects:manage"]) })],
        ["a projects:manage reader of no team", () => principal({ permissions: new Set(["documentation_items:manage", "projects:manage"]), teamIds: [] })],
      ])("a team the caller is not in leaves %s with no project space, company and personal kept, 200 (BR-02)", async (_label, who) => {
        repo.readableSpaceIds.mockResolvedValue([COMPANY, PERSONAL]);
        repo.search.mockResolvedValue([hitRow({ spaceKind: "company", projectKey: null })]);
        const result = await run(who(), { q: "deploy", team_id: FOREIGN_TEAM, include_personal: "true" });
        expect(result.items).toHaveLength(1);
        expect(readableOptions()).toStrictEqual([{ spaceKind: null, includePersonal: true, projectTeamIds: [] }]);
        expect(repo.search.mock.calls[0][0].spaceIds).toEqual([COMPANY, PERSONAL]);
      });

      it("a projects:manage reader outside A with team_id=A gets no project space either (membership only)", async () => {
        await run(principal({ permissions: new Set(["documentation_items:manage", "projects:manage"]), teamIds: [TEAM_B] }), { q: "deploy", team_id: TEAM_A });
        expect(readableOptions()).toStrictEqual([{ spaceKind: null, includePersonal: false, projectTeamIds: [] }]);
      });

      it("the 500-space cap counts the narrowed set", async () => {
        repo.readableSpaceIds.mockResolvedValue(Array.from({ length: 501 }, (_, i) => `s-${i}`));
        expect(await code(run(reader(), { q: "deploy", team_id: TEAM_A }))).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "search_readable_spaces" } });
        repo.readableSpaceIds.mockResolvedValue(Array.from({ length: 500 }, (_, i) => `s-${i}`));
        await run(reader(), { q: "deploy", team_id: TEAM_A });
        expect(repo.search).toHaveBeenCalledTimes(1);
        expect(readableOptions()).toStrictEqual([
          { spaceKind: null, includePersonal: false, projectTeamIds: [TEAM_A] },
          { spaceKind: null, includePersonal: false, projectTeamIds: [TEAM_A] },
        ]);
      });
    });

    describe("an explicit scope wins over team_id (AC-05, BR-03, D-03)", () => {
      it("project=<key of B> with team_id=A searches B's space and never resolves the default spaces", async () => {
        scopesOfB();
        await run(reader(), { q: "deploy", project: "BBB", team_id: TEAM_A });
        expect(repo.findProjectSpaceId).toHaveBeenCalledWith("t1", "BBB");
        expect(repo.readableSpaceIds).not.toHaveBeenCalled();
        expect(repo.search.mock.calls[0][0]).toMatchObject({ spaceIds: [PROJECT_B], includePersonal: false, subtreeRootId: null });
      });

      it.each([
        ["project", { project: "BBB" }],
        ["space", { space: PROJECT_B }],
        ["under_page", { under_page: PAGE }],
      ])("%s of B is searched exactly as without team_id, for team A and for a foreign team", async (_label, scope) => {
        scopesOfB();
        const p = reader();
        await run(p, { q: "deploy", ...scope });
        await run(p, { q: "deploy", ...scope, team_id: TEAM_A });
        await run(p, { q: "deploy", ...scope, team_id: FOREIGN_TEAM });
        expect(repo.search).toHaveBeenCalledTimes(3);
        expect(repo.search.mock.calls[1][0]).toStrictEqual(repo.search.mock.calls[0][0]);
        expect(repo.search.mock.calls[2][0]).toStrictEqual(repo.search.mock.calls[0][0]);
        expect(repo.search.mock.calls[0][0].spaceIds).toEqual([PROJECT_B]);
        expect(repo.readableSpaceIds).not.toHaveBeenCalled();
      });

      it("an unreadable or unknown project answers the same KB_NOT_FOUND with and without team_id, and spends nothing", async () => {
        const memberOfA = principal({ teamIds: [TEAM_A] });
        scopesOfB();
        const without = await failure(run(memberOfA, { q: "deploy", project: "BBB" }));
        expect(without.getStatus()).toBe(404);
        expect(without.getResponse()).toMatchObject({ code: "KB_NOT_FOUND" });
        for (const team_id of [TEAM_A, TEAM_B, FOREIGN_TEAM]) {
          const withTeam = await failure(run(memberOfA, { q: "deploy", project: "BBB", team_id }));
          expect(withTeam.getStatus()).toBe(404);
          expect(withTeam.getResponse()).toStrictEqual(without.getResponse());
        }
        repo.findProjectSpaceId.mockResolvedValue(null);
        const unknown = await failure(run(memberOfA, { q: "deploy", project: "NOPE" }));
        const unknownWithTeam = await failure(run(memberOfA, { q: "deploy", project: "NOPE", team_id: TEAM_A }));
        expect(unknownWithTeam.getStatus()).toBe(404);
        expect(unknownWithTeam.getResponse()).toStrictEqual(unknown.getResponse());
        expect(unknown.getResponse()).toStrictEqual(without.getResponse());
        expect(repo.readableSpaceIds).not.toHaveBeenCalled();
        expect(repo.search).not.toHaveBeenCalled();
        expect(limiter.consume).not.toHaveBeenCalled();
      });
    });

    describe("a malformed team_id is 422 search.invalid_input before any scope (BR-04, AC-06, D-07)", () => {
      it.each([
        ["not a UUID", "nope"],
        ["a padded UUID", ` ${TEAM_A}`],
        ["a repeated parameter", [TEAM_A, TEAM_B]],
        ["an object", { id: TEAM_A }],
        ["a number", 7],
      ])("%s answers the contract example, with or without an explicit scope, and touches nothing", async (_label, team_id) => {
        scopesOfB();
        for (const p of [reader(), reader({ active: false })]) {
          for (const scope of [{}, { project: "BBB" }, { space: PROJECT_B }, { under_page: PAGE }, { space_kind: "project" }]) {
            const error = await failure(run(p, { q: SECRET_Q, ...scope, team_id }));
            expect(error.getStatus()).toBe(422);
            expect(error.getResponse()).toStrictEqual(KB_INVALID_INPUT_EXAMPLES.search.team_id);
            expect(JSON.stringify(error.getResponse())).not.toContain(SECRET_Q);
          }
        }
        expect(repo.findProjectSpaceId).not.toHaveBeenCalled();
        expect(pages.findSpaceById).not.toHaveBeenCalled();
        expect(pages.findSpaceByKey).not.toHaveBeenCalled();
        expect(resolver.resolveReadable).not.toHaveBeenCalled();
        expect(repo.readableSpaceIds).not.toHaveBeenCalled();
        expect(repo.search).not.toHaveBeenCalled();
        expect(limiter.consume).not.toHaveBeenCalled();
      });
    });

    describe("team_filtered on the kb search log, never the id nor the query (BR-10, AC-15)", () => {
      it.each([
        ["no team_id → false", {}, false, false],
        ["a member's team_id on the default resolution → true", { team_id: TEAM_A }, true, false],
        ["a foreign team_id on the default resolution → true", { team_id: FOREIGN_TEAM }, true, false],
        ["space_kind=project with team_id → true", { team_id: TEAM_A, space_kind: "project" }, true, false],
        ["an explicit project with team_id (ignored) → false", { team_id: TEAM_A, project: "BBB" }, false, true],
        ["an explicit space with team_id (ignored) → false", { team_id: TEAM_A, space: PROJECT_B }, false, true],
        ["an explicit under_page with team_id (ignored) → false", { team_id: TEAM_A, under_page: PAGE }, false, true],
        ["an explicit project without team_id → false", { project: "BBB" }, false, true],
      ])("%s", async (_label, extra, teamFiltered, scoped) => {
        scopesOfB();
        const warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
        repo.search.mockResolvedValue([hitRow()]);
        await run(reader(), { q: SECRET_Q, ...extra });
        const data = searchLogs();
        expect(data).toHaveLength(1);
        expect(data[0]).toMatchObject({ code: "KB_SEARCH", result_count: 1, scoped, team_filtered: teamFiltered });
        expect(typeof data[0]!.team_filtered).toBe("boolean");
        const logged = JSON.stringify([...info.mock.calls, ...warn.mock.calls]).toLowerCase();
        for (const secret of [SECRET_Q, TEAM_A, TEAM_B, FOREIGN_TEAM, "aaaaaaaa", "cccccccc"]) expect(logged).not.toContain(secret);
        warn.mockRestore();
      });
    });
  });

  describe("test-only unscoped seam (ALY-43.10 differential)", () => {
    it("runs the separate unscoped repository method without the ACL, the personal filter or the limiter", async () => {
      repo.searchUnscopedForTest.mockResolvedValue([hitRow()]);
      const hits = await service.searchUnscopedForDifferential("t1", "deploy", { limit: 20 });
      expect(hits).toHaveLength(1);
      expect(repo.searchUnscopedForTest).toHaveBeenCalledWith({ tenantId: "t1", text: "deploy", limit: 20 });
      expect(repo.search).not.toHaveBeenCalled();
      expect(limiter.consume).not.toHaveBeenCalled();
      expect(repo.readableSpaceIds).not.toHaveBeenCalled();
    });
  });
});

/** Counting fake of the kb embedding port: records every call, answers what the test sets. */
class CountingEmbedder implements KbEmbedder {
  calls: Array<{ kind: "document" | "query"; text: string; options: KbEmbedOptions }> = [];
  answer: () => Promise<KbEmbedding> = async () => ({ vector: VECTOR, model: "model-a", dimensions: 768 });
  async embedDocument(text: string, options: KbEmbedOptions): Promise<KbEmbedding> {
    this.calls.push({ kind: "document", text, options });
    return this.answer();
  }
  async embedQuery(text: string, options: KbEmbedOptions): Promise<KbEmbedding> {
    this.calls.push({ kind: "query", text, options });
    return this.answer();
  }
}
const VECTOR = Array.from({ length: 768 }, (_, i) => (i % 5) / 10);

describe("KbSearchService hybrid mode and full-text fallback (ALY-48 AC-04, AC-06, AC-07, AC-08, BR-04)", () => {
  let repo: { readableSpaceIds: jest.Mock; findProjectSpaceId: jest.Mock; search: jest.Mock; searchUnscopedForTest: jest.Mock };
  let embedder: CountingEmbedder;
  let config: { version: jest.Mock; embeddingsActive: jest.Mock; globallyEnabled: jest.Mock };
  let settings: { findEmbeddingsEnabled: jest.Mock };
  let state: { readCurrent: jest.Mock; lockForChange: jest.Mock; writeCandidate: jest.Mock; persistModel: jest.Mock; shareLockCurrent: jest.Mock };
  let service: KbSearchService;
  let info: jest.SpyInstance;
  let writes: jest.Mock;

  afterEach(() => info.mockRestore());

  beforeEach(() => {
    info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    repo = {
      readableSpaceIds: jest.fn().mockResolvedValue([COMPANY, PROJECT]),
      findProjectSpaceId: jest.fn().mockResolvedValue(null),
      search: jest.fn().mockResolvedValue([{ chunkId: "c-1", ...hitRow({ rank: 1 / 61 + 1 / 62 }) }]),
      searchUnscopedForTest: jest.fn().mockResolvedValue([]),
    };
    embedder = new CountingEmbedder();
    config = { version: jest.fn().mockReturnValue("v2"), embeddingsActive: jest.fn().mockReturnValue(true), globallyEnabled: jest.fn().mockReturnValue(true) };
    settings = { findEmbeddingsEnabled: jest.fn().mockResolvedValue(null) };
    writes = jest.fn();
    state = {
      readCurrent: jest.fn().mockResolvedValue({ model: "model-a", dimensions: 768, candidateModel: null, candidateDimensions: null, candidateCount: 0 }),
      // ALY-48.3 writers of the model-change state: a query must never reach them (D-112).
      lockForChange: jest.fn(),
      writeCandidate: jest.fn(),
      persistModel: jest.fn(),
      shareLockCurrent: jest.fn(),
    };
    const pages = { client: {}, findSpaceById: jest.fn(), findSpaceByKey: jest.fn(), findPersonalSpace: jest.fn() };
    service = new KbSearchService(
      { resolveReadable: jest.fn() } as never,
      pages as never,
      repo as never,
      { consume: jest.fn().mockResolvedValue(undefined) } as never,
      embedder,
      config as never,
      { ...settings, upsertEmbeddingsEnabled: writes, nullTenantVectors: writes } as never,
      state as never,
    );
  });

  const vectorArg = () => repo.search.mock.calls[0][0].vector;

  it("embeds the query pinned to KB_EMBEDDING_VERSION for the principal's tenant and answers mode hybrid with the RRF score as rank", async () => {
    const result = await service.search(principal(), { q: SECRET_Q, tenant_id: "other" } as never);
    expect(embedder.calls).toHaveLength(1);
    expect(embedder.calls[0]).toMatchObject({ kind: "query", text: SECRET_Q, options: { version: "v2", tenantId: "t1" } });
    expect(embedder.calls[0]!.options.signal).toBeInstanceOf(AbortSignal);
    expect(settings.findEmbeddingsEnabled).toHaveBeenCalledWith("t1");
    expect(vectorArg()).toEqual({ literal: `[${VECTOR.join(",")}]`, model: "model-a", dimensions: 768 });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ mode: "hybrid", rank: 1 / 61 + 1 / 62, short_id: "Zq4Rt8Wn2c", url_path: "/kb/ALY/deploy-guide-Zq4Rt8Wn2c", space_kind: "project", stale: false });
    expect(Object.keys(result.items[0]!)).not.toContain("chunkId");
    expect(Object.keys(result.items[0]!)).not.toContain("chunk_id");
  });

  it("passes the same ACL inputs to the hybrid search as to the full-text search (personal opt-in included)", async () => {
    await service.search(principal(), { q: "deploy", include_personal: "true" });
    expect(repo.search.mock.calls[0][0]).toMatchObject({ tenantId: "t1", spaceIds: [COMPANY, PROJECT], includePersonal: true, spaceKind: null, subtreeRootId: null });
    await service.search(principal(), { q: "deploy" });
    expect(repo.search.mock.calls[1][0]).toMatchObject({ includePersonal: false });
    expect(repo.readableSpaceIds).toHaveBeenLastCalledWith(expect.anything(), { spaceKind: null, includePersonal: false });
  });

  it.each([
    ["the global flag is off", () => config.embeddingsActive.mockReturnValue(false)],
    ["KB_EMBEDDING_VERSION is unset", () => {
      config.version.mockReturnValue(null);
      config.embeddingsActive.mockReturnValue(false);
    }],
    ["the tenant disabled embeddings", () => settings.findEmbeddingsEnabled.mockResolvedValue(false)],
    ["the kb_embedding_state row is missing", () => state.readCurrent.mockResolvedValue(null)],
    ["the tenant settings read fails", () => settings.findEmbeddingsEnabled.mockRejectedValue(new Error("db"))],
  ])("makes zero port calls and answers mode fts when %s (AC-04)", async (_label, arrange) => {
    arrange();
    const result = await service.search(principal(), { q: "deploy" });
    expect(embedder.calls).toHaveLength(0);
    expect(vectorArg()).toBeNull();
    expect(result.items[0]!.mode).toBe("fts");
  });

  it("reads the tenant flag uncached on every search (a disable takes effect on the next request)", async () => {
    await service.search(principal(), { q: "deploy" });
    settings.findEmbeddingsEnabled.mockResolvedValue(false);
    await service.search(principal(), { q: "deploy" });
    expect(settings.findEmbeddingsEnabled).toHaveBeenCalledTimes(2);
    expect(embedder.calls).toHaveLength(1);
    expect(repo.search.mock.calls[1][0].vector).toBeNull();
  });

  it.each([
    ["a KbEmbedError unavailable", () => Promise.reject(new KbEmbedError("unavailable"))],
    ["a KbEmbedError rate_limited", () => Promise.reject(new KbEmbedError("rate_limited", 1000))],
    ["a KbEmbedError version_unavailable", () => Promise.reject(new KbEmbedError("version_unavailable"))],
    ["any other port error", () => Promise.reject(new Error("socket hang up"))],
    ["a result of another model (AC-08 query part)", async () => ({ vector: VECTOR, model: "model-b", dimensions: 768 })],
    ["a result of other dimensions", async () => ({ vector: VECTOR.slice(0, 512), model: "model-a", dimensions: 512 })],
    ["a 768 vector reported with other dimensions", async () => ({ vector: VECTOR, model: "model-a", dimensions: 1536 })],
    ["a vector that is not 768 long", async () => ({ vector: VECTOR.slice(1), model: "model-a", dimensions: 768 })],
    ["a vector with a non-finite number", async () => ({ vector: VECTOR.map((x, i) => (i === 9 ? Number.NaN : x)), model: "model-a", dimensions: 768 })],
    ["a non-array vector", async () => ({ vector: "nope" as never, model: "model-a", dimensions: 768 })],
    ["a zero-norm vector", async () => ({ vector: VECTOR.map(() => 0), model: "model-a", dimensions: 768 })],
    ["a component that overflows float4", async () => ({ vector: VECTOR.map((x, i) => (i === 2 ? 1e39 : x)), model: "model-a", dimensions: 768 })],
    ["a vector that underflows to zero in float4", async () => ({ vector: VECTOR.map(() => 1e-40), model: "model-a", dimensions: 768 })],
  ])("falls back to full text (mode fts) and marks or writes nothing on %s (AC-07)", async (_label, answer) => {
    embedder.answer = answer as never;
    const result = await service.search(principal(), { q: "deploy" });
    expect(embedder.calls).toHaveLength(1);
    expect(repo.search).toHaveBeenCalledTimes(1);
    expect(vectorArg()).toBeNull();
    expect(result.items[0]!.mode).toBe("fts");
    expect(writes).not.toHaveBeenCalled();
    // only the reader ran: no candidate counted, no model persisted, nothing locked (query results never mark)
    expect(state.readCurrent).toHaveBeenCalled();
    for (const writer of [state.lockForChange, state.writeCandidate, state.persistModel, state.shareLockCurrent]) expect(writer).not.toHaveBeenCalled();
  });

  it("never calls the port before the scope, the empty-query short-circuit and the budget", async () => {
    await service.search(principal(), { q: "-only" });
    await service.search(principal({ active: false }), { q: "deploy" });
    repo.readableSpaceIds.mockResolvedValueOnce([]);
    await service.search(principal(), { q: "deploy" });
    expect(embedder.calls).toHaveLength(0);
  });

  it("logs mode and per-leg latency, never the query text or the vector", async () => {
    const warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
    await service.search(principal(), { q: SECRET_Q });
    embedder.answer = () => Promise.reject(new KbEmbedError("unavailable"));
    await service.search(principal(), { q: SECRET_Q });
    const logged = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
    expect(logged).not.toContain(SECRET_Q);
    expect(logged).not.toContain(VECTOR.slice(0, 5).join(","));
    const data = info.mock.calls.map((c) => (c[1] as { data: Record<string, unknown> }).data);
    expect(data[0]).toMatchObject({ code: "KB_SEARCH", mode: "hybrid", embed_ms: expect.any(Number), sql_ms: expect.any(Number), vector_skip: null });
    expect(data[1]).toMatchObject({ code: "KB_SEARCH", mode: "fts", embed_ms: expect.any(Number), sql_ms: expect.any(Number), vector_skip: "port_error" });
    warn.mockRestore();
  });
});

describe("seam containment", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : path.endsWith(".ts") ? [path] : [];
    });

  it("no production file under src/modules references searchUnscopedForDifferential except its definition", () => {
    const root = join(__dirname, "../../../../modules");
    const offenders = walk(root)
      .filter((f) => readFileSync(f, "utf8").includes("searchUnscopedForDifferential"))
      .map((f) => f.slice(root.length + 1));
    expect(offenders).toEqual(["kb/search/search.service.ts"]);
  });

  it("the unscoped repository method is defined in the repository and called only by the seam", () => {
    const root = join(__dirname, "../../../../modules");
    const files = walk(root)
      .filter((f) => readFileSync(f, "utf8").includes("searchUnscopedForTest"))
      .map((f) => f.slice(root.length + 1))
      .sort();
    expect(files).toEqual(["kb/search/infrastructure/kb-search.repository.ts", "kb/search/search.service.ts"]);
  });
});

describe("KbSearchRepository SQL (D-30, D-33, AC-05)", () => {
  /** Preflight answers `nodes`, then the chunk statement answers `rows`. */
  const make = (nodes = 5, rows: unknown[] = []) => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValueOnce([{ nodes }]).mockResolvedValue(rows),
    };
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    };
    return { prisma, tx, repo: new KbSearchRepository(prisma as never) };
  };
  const base = {
    tenantId: "t1",
    text: SECRET_Q,
    limit: 7,
    spaceIds: [COMPANY, PROJECT],
    principal: principal(),
    spaceKind: null,
    includePersonal: false,
    subtreeRootId: null,
  };
  const GUARD = /\(SELECT numnode\(g\.query\) > 0 AND numnode\(g\.query\) <= \$\d+::int AND NOT \(g\.query @@ ''::tsvector\) FROM q g\)/;
  const preflight = (m: ReturnType<typeof make>) => m.tx.$queryRaw.mock.calls[0][0];
  const statement = (m: ReturnType<typeof make>) => m.tx.$queryRaw.mock.calls[1][0];
  const where = (text: string) => text.slice(text.indexOf("WHERE c.tenant_id"), text.indexOf("ORDER BY"));
  /** The conditions before the policy fragment: nothing but ANDs. */
  const anchored = (text: string) => {
    const w = where(text);
    return w.slice(0, w.indexOf("AND s.tenant_id = $"));
  };

  it("joins the live page and space, filters trashed rows and binds every value", async () => {
    const m = make();
    await m.repo.search(base);
    const query = statement(m);
    const text = flat(query);
    expect(text).toContain("FROM kb_chunks c");
    expect(text).toMatch(/JOIN kb_pages pg ON pg\.id = c\.page_id AND pg\.tenant_id = c\.tenant_id AND pg\.space_id = c\.space_id/);
    expect(text).toMatch(/JOIN kb_spaces s ON s\.id = pg\.space_id AND s\.tenant_id = pg\.tenant_id/);
    expect(text).toContain("websearch_to_tsquery('simple', $");
    expect(text).toContain("ts_rank_cd(");
    expect(text).toContain("pg.revision <> c.page_revision");
    expect(text).toContain("COALESCE(c.heading_path, ARRAY[]::text[]) AS heading_path");
    expect(text).toContain("c.heading_index AS heading_index");
    expect(text).toContain("-- rule:personal");
    expect(text).not.toContain(SECRET_Q);
    expect(query.values).toEqual(expect.arrayContaining(["t1", SECRET_Q, [COMPANY, PROJECT]]));
  });

  it("anchors the WHERE: the query guard and every ACL condition are ANDs of their own, no OR and no TRUE before the policy", async () => {
    const m = make();
    await m.repo.search(base);
    const head = anchored(flat(statement(m)));
    expect(head).toMatch(
      /^WHERE c\.tenant_id = \$\d+ AND \(SELECT numnode\(g\.query\) > 0 AND numnode\(g\.query\) <= \$\d+::int AND NOT \(g\.query @@ ''::tsvector\) FROM q g\) AND c\.space_id = ANY\(\$\d+::text\[\]\) AND pg\.deleted_at IS NULL AND s\.deleted_at IS NULL AND s\.kind <> 'personal' AND c\.tsv @@ q\.query /,
    );
    expect(head).not.toMatch(/\bOR\b/i);
    expect(head).not.toMatch(/\bTRUE\b/i);
  });

  it("refuses a match-everything or oversized tsquery inside the statement", async () => {
    const m = make();
    await m.repo.search(base);
    const query = statement(m);
    expect(flat(query)).toMatch(GUARD);
    expect(query.values).toContain(128);
    // the guard reads the one-row q relation, not the chunks
    expect(flat(query)).toMatch(/WITH RECURSIVE q AS \( SELECT websearch_to_tsquery\('simple', \$\d+\) AS query \)/);
  });

  it("pre-flights the node count of the tsquery in the same transaction before the chunk statement", async () => {
    const m = make();
    await m.repo.search(base);
    const pre = preflight(m);
    expect(flat(pre)).toMatch(/^SELECT numnode\(websearch_to_tsquery\('simple', \$\d+\)\)::int AS nodes$/);
    expect(pre.values).toEqual([SECRET_Q]);
    expect(m.tx.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it("raises the specific error above 128 nodes and runs no chunk statement", async () => {
    const m = make(129);
    await expect(m.repo.search(base)).rejects.toBeInstanceOf(KbSearchQueryTooComplexError);
    expect(m.tx.$queryRaw).toHaveBeenCalledTimes(1);
    const exact = make(128);
    await expect(exact.repo.search(base)).resolves.toEqual([]);
    expect(exact.tx.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it("answers no rows without a chunk statement when the query compiles to nothing", async () => {
    const m = make(0);
    await expect(m.repo.search(base)).resolves.toEqual([]);
    expect(m.tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("orders by rank then page and ordinal, limits with the bound limit and a 300 character snippet", async () => {
    const m = make();
    await m.repo.search(base);
    const query = statement(m);
    const text = flat(query);
    expect(text).toContain("ORDER BY rank DESC, c.page_id ASC, c.ordinal ASC LIMIT $");
    expect(text).toMatch(/LIMIT \$\d+::int$/);
    expect(text).toMatch(/left\(c\.text, \$\d+::int\) AS snippet/);
    expect(query.values).toContain(7);
    expect(query.values).toContain(300);
    expect(query.values).not.toContain(1000);
  });

  it("runs inside a short transaction under a 3 second transaction-local statement_timeout set before the query", async () => {
    const m = make();
    await m.repo.search(base);
    expect(m.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(m.prisma.$queryRaw).not.toHaveBeenCalled();
    const set = flat(m.tx.$executeRaw.mock.calls[0][0]);
    expect(set).toMatch(/set_config\('statement_timeout', \$\d+, true\)/);
    expect(m.tx.$executeRaw.mock.calls[0][0].values).toEqual(["3000ms"]);
    expect(m.tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(m.tx.$queryRaw.mock.invocationCallOrder[0]);
  });

  it("leaves personal-space chunks out in SQL unless the caller opted in, and filters the kind when asked", async () => {
    const off = make();
    await off.repo.search(base);
    expect(flat(statement(off))).toContain("s.kind <> 'personal'");
    const on = make();
    await on.repo.search({ ...base, includePersonal: true, spaceKind: "personal" });
    const text = flat(statement(on));
    expect(text).not.toContain("s.kind <> 'personal'");
    expect(text).toContain("s.kind::text = $");
    expect(statement(on).values).toContain("personal");
  });

  it("adds the subtree CTE only for under_page: bounded at 64, live pages, tenant scoped, same page set", async () => {
    const m = make();
    await m.repo.search({ ...base, subtreeRootId: PAGE });
    const text = flat(statement(m));
    expect(text).toContain("WITH RECURSIVE");
    expect(text).toMatch(/st\.depth < \$\d+::int/);
    expect(statement(m).values).toContain(64);
    expect(text).toMatch(/r\.tenant_id = \$\d+ AND r\.id = \$\d+ AND r\.deleted_at IS NULL/);
    expect(text).toMatch(/k\.tenant_id = \$\d+ AND k\.deleted_at IS NULL AND st\.depth/);
    expect(text).toContain("AND c.page_id IN (SELECT id FROM subtree)");
    const plain = make();
    await plain.repo.search(base);
    expect(flat(statement(plain))).not.toContain("subtree");
  });

  it("the unscoped test method has its own name, no space list and no readable-space rules, and keeps tenant, guard and live filters", async () => {
    const m = make();
    await m.repo.searchUnscopedForTest({ tenantId: "t1", text: "deploy", limit: 20 });
    const text = flat(statement(m));
    expect(text).not.toContain("ANY(");
    expect(text).not.toContain("rule:personal");
    expect(text).not.toContain("s.kind <> 'personal'");
    expect(text).toMatch(GUARD);
    expect(text).toMatch(/WHERE c\.tenant_id = \$\d+ AND \(SELECT numnode.*\) AND pg\.deleted_at IS NULL AND s\.deleted_at IS NULL/);
  });

  it("maps database rows to hit rows", async () => {
    const m = make(5, [
      { page_id: PAGE, short_id: "Zq4Rt8Wn2c", title: "T", space_kind: "project", project_key: "ALY", stale: true, breadcrumb: "b", heading_path: ["h"], heading_index: 3, snippet: "s", rank: 0.5 },
      { page_id: PAGE, short_id: "Zq4Rt8Wn2c", title: "T", space_kind: "project", project_key: "ALY", stale: true, breadcrumb: "b", heading_path: ["h"], heading_index: null, snippet: "s", rank: 0.4 },
    ]);
    await expect(m.repo.search(base)).resolves.toEqual([
      { pageId: PAGE, shortId: "Zq4Rt8Wn2c", title: "T", spaceKind: "project", projectKey: "ALY", stale: true, breadcrumb: "b", headingPath: ["h"], headingIndex: 3, snippet: "s", rank: 0.5 },
      { pageId: PAGE, shortId: "Zq4Rt8Wn2c", title: "T", spaceKind: "project", projectKey: "ALY", stale: true, breadcrumb: "b", headingPath: ["h"], headingIndex: null, snippet: "s", rank: 0.4 },
    ]);
  });

  it("readableSpaceIds applies tenant, the read policy, the kind and the personal rule in one query", async () => {
    const m = make();
    m.prisma.$queryRaw.mockResolvedValue([{ id: COMPANY }]);
    await expect(m.repo.readableSpaceIds(principal(), { spaceKind: "company", includePersonal: false })).resolves.toEqual([COMPANY]);
    const text = flat(m.prisma.$queryRaw.mock.calls[0][0]);
    expect(text).toContain("FROM kb_spaces s");
    expect(text).toContain("-- rule:tenant");
    expect(text).toContain("s.kind::text = $");
    expect(text).toContain("s.kind <> 'personal'");
    const inactive = make();
    await expect(inactive.repo.readableSpaceIds(principal({ active: false }), { spaceKind: null, includePersonal: true })).resolves.toEqual([]);
    expect(inactive.prisma.$queryRaw).not.toHaveBeenCalled();
  });
});

describe("KbSearchRepository.readableSpaceIds team filter (ALY-155 BR-01, BR-02, AC-15, NFR-01, NFR-02)", () => {
  /**
   * Text of `readableSpaceIds` captured at base 38c022d, before the team filter existed: everything up
   * to the end of the read ACL; each case below appends its literal kind and personal tail.
   */
  const GOLDEN_ACL = [
    "",
    "      SELECT s.id",
    "        FROM kb_spaces s",
    "        LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id",
    "        LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id",
    "       WHERE s.tenant_id = $1 -- rule:tenant",
    "    AND s.deleted_at IS NULL -- rule:space-not-deleted",
    "    AND (",
    "      (",
    "        s.kind = 'personal' -- rule:personal",
    "        AND s.owner_user_id = $2 -- rule:owner",
    "        AND s.orphaned_at IS NULL -- rule:not-orphaned",
    "      )",
    "      OR (",
    "        $3::boolean -- rule:doc-select-or-manage",
    "        AND (",
    "          s.kind = 'company' -- rule:company",
    "          OR (",
    "            s.kind = 'project' -- rule:project",
    "            AND p.id IS NOT NULL AND p.deleted_at IS NULL -- rule:project-live",
    "            AND t.id IS NOT NULL AND t.deleted_at IS NULL -- rule:team-live",
    "            AND (",
    "              $4::boolean -- rule:projects-manage",
    "              OR p.team_id = ANY($5::text[]) -- rule:member",
    "            )",
    "          )",
    "        )",
    "      )",
    "    )",
  ].join("\n");
  const MANAGER = principal({ permissions: new Set(["documentation_items:manage", "projects:manage"]), teamIds: [] });
  const GOLDEN: Array<[string, KbPrincipal, { spaceKind: "project" | "personal" | null; includePersonal: boolean }, string, unknown[]]> = [
    ["the default", principal(), { spaceKind: null, includePersonal: false }, `${GOLDEN_ACL}\n         \n         AND s.kind <> 'personal'`, ["t1", "u1", true, false, ["team-1"]]],
    ["the personal opt-in", principal(), { spaceKind: null, includePersonal: true }, `${GOLDEN_ACL}\n         \n         `, ["t1", "u1", true, false, ["team-1"]]],
    ["space_kind=project", principal(), { spaceKind: "project", includePersonal: false }, `${GOLDEN_ACL}\n         AND s.kind::text = $6\n         AND s.kind <> 'personal'`, ["t1", "u1", true, false, ["team-1"], "project"]],
    ["space_kind=personal", principal(), { spaceKind: "personal", includePersonal: true }, `${GOLDEN_ACL}\n         AND s.kind::text = $6\n         `, ["t1", "u1", true, false, ["team-1"], "personal"]],
    ["a projects:manage reader", MANAGER, { spaceKind: null, includePersonal: false }, `${GOLDEN_ACL}\n         \n         AND s.kind <> 'personal'`, ["t1", "u1", true, true, []]],
  ];
  const fragment = (n: number) => ` AND (s.kind <> 'project' OR p.team_id = ANY($${n}::text[]))`;

  /** One call of `readableSpaceIds`; the options are untyped so a red run before the option exists fails on behaviour. */
  const capture = async (p: KbPrincipal, options: object) => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue([]), $transaction: jest.fn() };
    await (new KbSearchRepository(prisma as never).readableSpaceIds as (p: KbPrincipal, o: object) => Promise<string[]>)(p, options);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw.mock.calls[0]).toHaveLength(1);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    return prisma.$queryRaw.mock.calls[0][0] as { text: string; values: unknown[] };
  };

  it.each(GOLDEN)("without a filter the text and values are byte-identical to the base release: %s", async (_label, p, options, text, values) => {
    for (const variant of [options, { ...options, projectTeamIds: undefined }]) {
      const sql = await capture(p, variant);
      expect(sql.text).toBe(text);
      expect(sql.values).toStrictEqual(values);
      expect(sql.text).not.toContain("s.kind <> 'project'");
    }
  });

  it.each(GOLDEN)("with a filter ONE predicate on project spaces is appended after the kind and personal rules: %s", async (_label, p, options, text, values) => {
    const sql = await capture(p, { ...options, projectTeamIds: [TEAM_A] });
    expect(sql.text).toBe(`${text}${fragment(values.length + 1)}`);
    expect(sql.values).toStrictEqual([...values, [TEAM_A]]);
  });

  it("an empty team list keeps the predicate (no project space; company and personal still pass), never drops it", async () => {
    const [, p, options, text, values] = GOLDEN[0]!;
    const sql = await capture(p, { ...options, projectTeamIds: [] });
    expect(sql.text).toBe(`${text}${fragment(values.length + 1)}`);
    expect(sql.values).toStrictEqual([...values, []]);
  });

  it("an inactive caller with a filter still reads nothing and runs no query", async () => {
    const prisma = { $queryRaw: jest.fn() };
    const read = new KbSearchRepository(prisma as never).readableSpaceIds as (p: KbPrincipal, o: object) => Promise<string[]>;
    await expect(read(principal({ active: false }), { spaceKind: null, includePersonal: true, projectTeamIds: [TEAM_A] })).resolves.toEqual([]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});

describe("GET /kb/search team_id query parameter and controller (ALY-155 BR-01, BR-04)", () => {
  const pipe = createValidationPipe();
  const metadata = { type: "query" as const, metatype: KbSearchQueryDto };

  it.each([
    ["a UUID", TEAM_A],
    ["not a UUID", "x"],
    ["a repeated parameter", ["a", "b"]],
    ["an object", { a: "b" }],
  ])("the global validation pipe lets team_id (%s) through to the service: the service answers, never a 400 VALIDATION_FAILED", async (_label, team_id) => {
    const out = (await pipe.transform({ q: "x", team_id }, metadata)) as Record<string, unknown>;
    expect(out).toBeInstanceOf(KbSearchQueryDto);
    expect(out.team_id).toEqual(team_id);
  });

  it("still refuses a parameter the route does not know (teamId is not team_id)", async () => {
    const error = (await pipe.transform({ q: "x", teamId: TEAM_A }, metadata).catch((e: unknown) => e)) as { getResponse(): unknown };
    expect(error.getResponse()).toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("the controller hands team_id to the service untouched, next to the other parameters", async () => {
    const caller = principal();
    const principals = { fromRequest: jest.fn().mockResolvedValue(caller) };
    const search = { search: jest.fn().mockResolvedValue({ items: [] }) };
    const controller = new KbSearchController(principals as never, search as never);
    const req = { user: { id: "u1" } };
    const query = Object.assign(new KbSearchQueryDto(), { q: "x", project: "ALY", team_id: TEAM_A });
    await expect(controller.searchPages(req, query)).resolves.toEqual({ items: [] });
    expect(principals.fromRequest).toHaveBeenCalledWith(req);
    expect(search.search).toHaveBeenCalledWith(caller, expect.objectContaining({ q: "x", project: "ALY", team_id: TEAM_A }));
  });
});
