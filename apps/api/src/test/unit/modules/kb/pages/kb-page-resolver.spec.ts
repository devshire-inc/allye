import { HttpException } from "@nestjs/common";
import { KbPageResolver } from "../../../../../modules/kb/pages/kb-page-resolver.js";
import type { KbPageWithSpace } from "../../../../../modules/kb/pages/kb-pages.repository.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";

const principal = (perms: string[] = ["documentation_items:select"], over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1",
  tenantId: "t1",
  teamIds: ["team-1"],
  permissions: new Set(perms),
  active: true,
  ...over,
});

function row(over: { page?: Partial<KbPageWithSpace["page"]>; space?: Partial<KbPageWithSpace["space"]["descriptor"]>; key?: string | null } = {}): KbPageWithSpace {
  return {
    page: {
      id: PAGE_ID,
      tenantId: "t1",
      spaceId: "s1",
      parentId: null,
      position: "a0",
      shortId: SHORT,
      title: "Deploy guide",
      contentMd: "body",
      version: 1,
      revision: 1,
      deletedAt: null,
      createdBy: "u1",
      createdAt: new Date("2026-10-11T10:00:00.000Z"),
      updatedBy: "u1",
      updatedAt: new Date("2026-10-11T10:00:00.000Z"),
      ...over.page,
    },
    space: {
      id: "s1",
      projectKey: over.key === undefined ? null : over.key,
      projectName: null,
      descriptor: {
        kind: "company",
        tenantId: "t1",
        projectId: null,
        projectTeamId: null,
        projectArchived: false,
        projectDeleted: false,
        teamDeleted: false,
        ownerUserId: null,
        orphanedAt: null,
        deletedAt: null,
        ...over.space,
      },
    },
  };
}

describe("KbPageResolver (AC-48, AC-49, AC-52, D-04)", () => {
  let repository: { findPage: jest.Mock };
  let resolver: KbPageResolver;

  beforeEach(() => {
    repository = { findPage: jest.fn() };
    resolver = new KbPageResolver(repository as any);
  });

  describe("resolve: one lookup inside the caller's tenant", () => {
    it("looks a UUID up by id and a short id by short_id, exact and tenant scoped", async () => {
      repository.findPage.mockResolvedValue(row());
      await resolver.resolve(principal(), PAGE_ID);
      expect(repository.findPage).toHaveBeenLastCalledWith("t1", { id: PAGE_ID }, { includeContent: false });
      await resolver.resolve(principal(), SHORT, { includeContent: true });
      expect(repository.findPage).toHaveBeenLastCalledWith("t1", { shortId: SHORT }, { includeContent: true });
      expect(repository.findPage).toHaveBeenCalledTimes(2);
      // Only a caller that asks for the copy source pays for it (the page read routes, ALY-54 AC-06).
      const reader = principal();
      await resolver.resolve(reader, PAGE_ID, { copiedFrom: true });
      expect(repository.findPage).toHaveBeenLastCalledWith("t1", { id: PAGE_ID }, { includeContent: false, copiedFromReadableBy: reader });
    });

    it("does not touch the database for a malformed value (no ParseUUIDPipe, no 400)", async () => {
      const malformed: unknown[] = ["", " ", "not-an-id", "k7Xp3mQ9a", "k7Xp3mQ9abc", "k7Xp3mQ9a0", "'; DROP TABLE kb_pages;--", 42, null, undefined, {}, ["a"], "x".repeat(5000)];
      for (const value of malformed) {
        await expect(resolver.resolve(principal(), value)).resolves.toBeNull();
      }
      expect(repository.findPage).not.toHaveBeenCalled();
    });

    it("keeps the short id case sensitive (never folds case)", async () => {
      repository.findPage.mockResolvedValue(null);
      await resolver.resolve(principal(), SHORT.toLowerCase());
      expect(repository.findPage).toHaveBeenLastCalledWith("t1", { shortId: SHORT.toLowerCase() }, expect.anything());
    });

    it("answers null for an inactive principal without a lookup", async () => {
      await expect(resolver.resolve(principal([], { active: false }), PAGE_ID)).resolves.toBeNull();
      expect(repository.findPage).not.toHaveBeenCalled();
    });
  });

  describe("resolveReadable: identical KB_NOT_FOUND for every cause", () => {
    const bodyOf = async (call: () => Promise<unknown>) => {
      try {
        await call();
      } catch (e) {
        const err = e as HttpException;
        return { status: err.getStatus(), body: err.getResponse(), headers: (err as any).headers };
      }
      throw new Error("expected a rejection");
    };

    it("is byte-identical for malformed, unknown, other tenant, unreadable, other's personal page (tenant admin too), orphaned, trashed without write", async () => {
      const admin = principal(["documentation_items:manage", "projects:manage"]);
      const cases: Array<[string, KbPrincipal, unknown, KbPageWithSpace | null]> = [
        ["malformed", principal(), "%%%", null],
        ["unknown", principal(), PAGE_ID, null],
        ["other tenant (lookup is tenant scoped, so null)", principal(), SHORT, null],
        ["space of another tenant on the row", principal(), PAGE_ID, row({ space: { tenantId: "t2" } })],
        ["no documentation_items:select", principal([]), PAGE_ID, row()],
        ["project the caller cannot read", principal(), PAGE_ID, row({ space: { kind: "project", projectId: "p1", projectTeamId: "other-team" }, key: "ALY" })],
        ["personal page of another user", principal(), PAGE_ID, row({ space: { kind: "personal", ownerUserId: "someone-else" } })],
        ["personal page of another user, tenant admin", admin, PAGE_ID, row({ space: { kind: "personal", ownerUserId: "someone-else" } })],
        ["orphaned personal space of the caller", principal(), PAGE_ID, row({ space: { kind: "personal", ownerUserId: "u1", orphanedAt: new Date() } })],
        ["trashed page, reader without write", principal(), PAGE_ID, row({ page: { deletedAt: new Date() } })],
        ["space soft-deleted", principal(), PAGE_ID, row({ space: { deletedAt: new Date() } })],
      ];
      const results = [];
      for (const [name, who, ref, found] of cases) {
        repository.findPage.mockResolvedValue(found);
        const result = await bodyOf(() => resolver.resolveReadable(who, ref));
        results.push({ name, ...result });
      }
      const first = results[0];
      expect(first.status).toBe(404);
      expect((first.body as any).code).toBe("KB_NOT_FOUND");
      for (const r of results) {
        expect({ name: r.name, status: r.status, body: JSON.stringify(r.body), headers: r.headers }).toEqual({
          name: r.name,
          status: first.status,
          body: JSON.stringify(first.body),
          headers: first.headers,
        });
      }
      // no id echoed
      expect(JSON.stringify(first.body)).not.toContain(PAGE_ID);
    });

    it("returns the row, space and capabilities for a readable page", async () => {
      repository.findPage.mockResolvedValue(row());
      const resolved = await resolver.resolveReadable(principal(), SHORT);
      expect(resolved.page.id).toBe(PAGE_ID);
      expect(resolved.capabilities).toEqual({ read: true, write: false, delete: false });
    });

    it("lets a writer see a trashed page, a reader never", async () => {
      repository.findPage.mockResolvedValue(row({ page: { deletedAt: new Date() } }));
      const writer = principal(["documentation_items:select", "documentation_items:update", "projects:manage"]);
      await expect(resolveWriter(writer)).resolves.toMatchObject({ capabilities: { read: true, write: true } });
      await expect(resolver.resolveReadable(principal(), PAGE_ID)).rejects.toMatchObject({ status: 404 });
      function resolveWriter(p: KbPrincipal) {
        return resolver.resolveReadable(p, PAGE_ID);
      }
    });
  });

  describe("resolveByUrlPath (AC-49)", () => {
    it("finds the page by short id only and reports canonical true for the exact canonical path", async () => {
      repository.findPage.mockResolvedValue(row());
      const caller = principal();
      const resolved = await resolver.resolveByUrlPath(caller, `/kb/_company/deploy-guide-${SHORT}`);
      // The page read route: the copy source is read in the same lookup, for this caller (ALY-54 AC-06).
      expect(repository.findPage).toHaveBeenCalledWith("t1", { shortId: SHORT }, { includeContent: true, copiedFromReadableBy: caller });
      expect(resolved.urlPath).toBe(`/kb/_company/deploy-guide-${SHORT}`);
      expect(resolved.canonical).toBe(true);
    });

    it("ignores slug and space key for the lookup and reports canonical false", async () => {
      repository.findPage.mockResolvedValue(row({ page: { title: "Renamed page" } }));
      for (const path of [`/kb/_company/deploy-guide-${SHORT}`, `/kb/ZZZ/${SHORT}`, `/kb/~me/old-title-${SHORT}?x=1#h`]) {
        const resolved = await resolver.resolveByUrlPath(principal(), path);
        expect(resolved.canonical).toBe(false);
        expect(resolved.urlPath).toBe(`/kb/_company/renamed-page-${SHORT}`);
      }
      expect(repository.findPage).toHaveBeenLastCalledWith("t1", { shortId: SHORT }, expect.anything());
    });

    it("authorizes like a read: unreadable and malformed paths are the same KB_NOT_FOUND", async () => {
      repository.findPage.mockResolvedValue(row({ space: { kind: "personal", ownerUserId: "someone-else" } }));
      const bad: unknown[] = [`/kb/~me/x-${SHORT}`, "/kb/_company/", "/x", "", undefined, 7, `/other/_company/${SHORT}`, `/kb/a/b/c-${SHORT}`];
      for (const path of bad) {
        await expect(resolver.resolveByUrlPath(principal(), path)).rejects.toMatchObject({
          status: 404,
          response: { code: "KB_NOT_FOUND" },
        });
      }
    });

    it("builds `~me` for the caller's personal space and the project key for a project", async () => {
      repository.findPage.mockResolvedValue(row({ space: { kind: "personal", ownerUserId: "u1" } }));
      const personal = await resolver.resolveByUrlPath(principal([]), `/kb/~me/${SHORT}`);
      expect(personal.urlPath).toBe(`/kb/~me/deploy-guide-${SHORT}`);
      repository.findPage.mockResolvedValue(
        row({ space: { kind: "project", projectId: "p1", projectTeamId: "team-1" }, key: "ALY" }),
      );
      const project = await resolver.resolveByUrlPath(principal(), `/kb/ALY/${SHORT}`);
      expect(project.urlPath).toBe(`/kb/ALY/deploy-guide-${SHORT}`);
    });
  });
});
