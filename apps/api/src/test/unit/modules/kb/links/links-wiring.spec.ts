import * as guard from "../../../../../modules/kb/content-guard/index.js";
import { KbContentValidationGate } from "../../../../../modules/kb/content/content-validation-gate.js";
import { buildSourceContext, migrationSourceContext } from "../../../../../modules/kb/context/source-context.js";
import { KbLinksHook, KbLinksTargetsMissingError } from "../../../../../modules/kb/links/kb-links.hook.js";
import { KbLinkTargetsService } from "../../../../../modules/kb/links/kb-link-targets.service.js";
import { contentSha256 } from "../../../../../modules/kb/pages/content-hash.js";
import { KbPageResolver } from "../../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesService } from "../../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry, KbSaveKind } from "../../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";
import { KbSectionsService } from "../../../../../modules/kb/sections/kb-sections.service.js";
import { KbVersionsService } from "../../../../../modules/kb/versions/kb-versions.service.js";
import { FakeVersionsRepo } from "../versions/fake-versions-repo.js";

jest.mock("../../../../../modules/kb/content-guard/index.js", () => {
  const actual = jest.requireActual("../../../../../modules/kb/content-guard/index.js");
  return { ...actual, validateContentIsolated: jest.fn(async () => null), splitBlocksIsolated: jest.fn(), __realParse: actual.parseMarkdown };
});
const syncSplit = async (md: string) => ({
  blocks: (guard as unknown as { __realParse: (m: string) => Array<{ type: string; start: number; end: number }> })
    .__realParse(md)
    .map((b) => ({ type: b.type, start: b.start, end: b.end })),
});
const splitIsolated = guard.splitBlocksIsolated as unknown as jest.Mock;

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const TARGET = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a77";
const SPEC = "5e5e5e5e-0000-4000-8000-0000000005e5";
const RW = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
const principal = (): KbPrincipal => ({ userId: "u1", tenantId: "t1", teamIds: [], permissions: new Set(RW), active: true });
const descriptor = {
  kind: "company" as const, tenantId: "t1", projectId: null, projectTeamId: null, projectArchived: false,
  projectDeleted: false, teamDeleted: false, ownerUserId: null, orphanedAt: null, deletedAt: null,
};
const space = { id: SPACE_ID, projectKey: null, projectName: null, descriptor };
const web = buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: [] } });
const targetsFor = (md: string) => ({
  pageIds: md.includes("kb-page:") ? [TARGET] : [],
  specIds: md.includes("@ALY-42") ? [SPEC] : [],
  author: principal(),
});

describe("link targets are prepared OUTSIDE the transaction and carried by the save event (AC-28)", () => {
  let repo: FakeVersionsRepo;
  let order: string[];
  let events: Array<Record<string, unknown>>;
  let prepare: jest.Mock;
  let hooks: KbSaveHookRegistry;
  let pagesRepo: Record<string, jest.Mock | unknown>;
  let versions: KbVersionsService;
  let sections: KbSectionsService;
  const tx = { $executeRaw: jest.fn(async () => 1) };

  const BASE = "alpha\n\nbravo\n";
  beforeEach(() => {
    order = [];
    events = [];
    repo = new FakeVersionsRepo();
    repo.seedPage({ id: PAGE_ID, version: 3, revision: 5, title: "Title", contentMd: BASE });
    repo.revisions.push({ pageId: PAGE_ID, revision: 5, contentSha256: contentSha256(BASE) });
    (repo as unknown as { client: unknown }).client = { __client: true };
    pagesRepo = {
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) => {
        const p = repo.pages.get(PAGE_ID)!;
        return by.id === PAGE_ID || by.shortId === SHORT
          ? {
              page: {
                id: PAGE_ID, tenantId: "t1", spaceId: SPACE_ID, parentId: null, position: "a0", shortId: SHORT,
                title: p.title, contentMd: p.contentMd, version: p.version, revision: p.revision, deletedAt: p.deletedAt,
                createdBy: "u1", createdAt: new Date(), updatedBy: "u1", updatedAt: new Date(),
              },
              space,
            }
          : null;
      }),
      findSpaceById: jest.fn(async () => space),
      setLockTimeout: jest.fn(async () => undefined),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => {
        order.push("tx:start");
        try {
          return await fn(tx);
        } finally {
          order.push("tx:end");
        }
      }),
      client: { __client: true },
    };
    hooks = new KbSaveHookRegistry();
    jest.spyOn(hooks, "run").mockImplementation(async (_tx, event) => {
      order.push("hook");
      events.push({ ...event });
    });
    prepare = jest.fn(async (_p: unknown, md: string) => {
      order.push("prepare");
      return targetsFor(md);
    });
    const gate = new KbContentValidationGate();
    const linkTargets = { prepare } as unknown as KbLinkTargetsService;
    const missionRefs = { withMissionRef: async (s: unknown) => s } as never;
    const resolver = new KbPageResolver(pagesRepo as never);
    versions = new KbVersionsService(repo as never, pagesRepo as never, resolver, hooks, missionRefs, gate, linkTargets);
    sections = new KbSectionsService(versions, pagesRepo as never, resolver, missionRefs, gate, linkTargets);
    (guard.validateContentIsolated as jest.Mock).mockReset().mockResolvedValue(null);
    splitIsolated.mockReset().mockImplementation(syncSplit);
  });

  const insideTx = () => {
    const start = order.indexOf("tx:start");
    const end = order.indexOf("tx:end");
    return order.slice(start, end);
  };

  it("savePage: the targets of the saved text are resolved before the transaction and reach the hook", async () => {
    const md = "alpha [b](kb-page:Zq4Rt8Wn2c) @ALY-42\n";
    await versions.savePage(principal(), web, PAGE_ID, { base_revision: 5, content_md: md });
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1" }), md, { source: "human" });
    expect(order.indexOf("prepare")).toBeLessThan(order.indexOf("tx:start"));
    expect(insideTx()).not.toContain("prepare");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "save", links: { pageIds: [TARGET], specIds: [SPEC], author: expect.objectContaining({ userId: "u1" }) } });
  });

  it("a merged stale save resolves the links of the MERGED text, not of the submitted one", async () => {
    const base = "alpha\n\nbravo\n\ncharlie\n";
    repo.pages.get(PAGE_ID)!.contentMd = "alpha\n\nbravo\n\ncharlie @ALY-42\n";
    repo.pages.get(PAGE_ID)!.revision = 6;
    repo.revisions.push({ pageId: PAGE_ID, revision: 3, contentSha256: contentSha256(base) });
    repo.pages.get(PAGE_ID)!.version = 4;
    const result = await versions.savePage(principal(), web, PAGE_ID, {
      base_revision: 3,
      base_md: base,
      content_md: "alpha [x](kb-page:Zq4Rt8Wn2c)\n\nbravo\n\ncharlie\n",
    });
    expect(result).toMatchObject({ merged: true });
    const merged = repo.pages.get(PAGE_ID)!.contentMd;
    expect(prepare).toHaveBeenLastCalledWith(expect.anything(), merged, { source: "human" });
    expect(events[0].links).toMatchObject({ pageIds: [TARGET], specIds: [SPEC] });
    expect(merged).toContain("kb-page:");
    expect(merged).toContain("@ALY-42");
  });

  it("a save that changes nothing (merge reduces to the page) resolves nothing and runs no hook", async () => {
    repo.pages.get(PAGE_ID)!.revision = 6;
    repo.revisions.push({ pageId: PAGE_ID, revision: 5, contentSha256: contentSha256(BASE) });
    const out = await versions.savePage(principal(), web, PAGE_ID, { base_revision: 5, base_md: BASE, content_md: BASE });
    expect(out).toMatchObject({ merged: true });
    expect(prepare).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it("restore: targets of the restored version text, resolved before the transaction", async () => {
    const old = "old [a](kb-page:Zq4Rt8Wn2c)\n";
    repo.versions.push({
      id: "v1", tenantId: "t1", pageId: PAGE_ID, version: 1, title: "One", contentMd: old, source: "human", actorId: "u1",
      actorClient: null, missionRef: null, startedAt: 1, lastSaveAt: 1, closedAt: 1, restoredFrom: null, redactedAt: null,
    } as never);
    (repo as unknown as { client: unknown }).client = { __client: true };
    await versions.restoreVersion(principal(), web, PAGE_ID, "1");
    expect(prepare).toHaveBeenCalledWith(expect.anything(), old, { source: "human" });
    expect(order.indexOf("prepare")).toBeLessThan(order.indexOf("tx:start"));
    expect(events[0]).toMatchObject({ kind: "restore", links: { pageIds: [TARGET], specIds: [] } });
  });

  it("restore: when the copy read under the lock differs from the one prepared, the write fails retryably (KB_STALE_REVISION) and nothing is written", async () => {
    const old = "old [a](kb-page:Zq4Rt8Wn2c)\n";
    repo.versions.push({
      id: "v1", tenantId: "t1", pageId: PAGE_ID, version: 1, title: "One", contentMd: old, source: "human", actorId: "u1",
      actorClient: null, missionRef: null, startedAt: 1, lastSaveAt: 1, closedAt: 1, restoredFrom: null, redactedAt: null,
    } as never);
    const real = repo.findVersionRow.getMockImplementation() as (...a: unknown[]) => Promise<unknown>;
    let calls = 0;
    repo.findVersionRow = jest.fn(async (...a: unknown[]) => {
      const row = (await real(...a)) as { contentMd: string } | null;
      calls += 1;
      return row && calls > 1 ? { ...row, contentMd: "old [REDACTED]\n" } : row;
    }) as never;
    const e = await versions.restoreVersion(principal(), web, PAGE_ID, "1").catch((x) => x);
    expect(e.getResponse()).toMatchObject({ code: "KB_STALE_REVISION" });
    expect(events).toHaveLength(0);
    expect(repo.updatePage).not.toHaveBeenCalled();
  });

  it("section write: targets of the spliced text, resolved before the transaction", async () => {
    repo.pages.get(PAGE_ID)!.contentMd = "# Guide\n\nintro\n";
    repo.revisions.push({ pageId: PAGE_ID, revision: 5, contentSha256: contentSha256("# Guide\n\nintro\n") });
    await sections.writeSection(principal(), web, PAGE_ID, {
      path: ["Guide"], mode: "append", text: "see [x](kb-page:Zq4Rt8Wn2c)", base_revision: 5,
    });
    const written = repo.pages.get(PAGE_ID)!.contentMd;
    expect(written).toContain("kb-page:Zq4Rt8Wn2c");
    expect(prepare).toHaveBeenCalledWith(expect.anything(), written, { source: "human" });
    expect(order.indexOf("prepare")).toBeLessThan(order.indexOf("tx:start"));
    expect(events[0]).toMatchObject({ kind: "section", links: { pageIds: [TARGET], specIds: [] } });
  });

  it("an empty write set never reaches the pool: prepare is the only place that decides", async () => {
    prepare.mockImplementation(async () => ({ pageIds: [], specIds: [], author: principal() }));
    await versions.savePage(principal(), web, PAGE_ID, { base_revision: 5, content_md: "plain\n" });
    expect(events[0].links).toMatchObject({ pageIds: [], specIds: [] });
  });

  it("import (migration, latest version): the caller's targets reach the hook as given", async () => {
    const migration = migrationSourceContext({ tenantId: "t1", actorUserId: "mig", teamIds: [] });
    const links = { pageIds: [TARGET], specIds: [], author: principal() };
    await versions.importVersion(tx as never, {
      tenantId: "t1", pageId: PAGE_ID, source: migration, version: 9, title: "Imported", contentMd: "imported [a](kb-page:Zq4Rt8Wn2c)",
      startedAt: new Date("2026-01-01T10:00:00.000Z"), lastSaveAt: new Date("2026-01-01T10:05:00.000Z"),
      closedAt: new Date("2026-01-01T10:10:00.000Z"), links,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "migration", links });
  });
});

/**
 * Every producer of a save event and what it passes in `links`. A new `KbSaveKind` fails to
 * compile here until its emitter is listed, and the hook decides by the same table (content kinds need
 * targets, the three content-free kinds none).
 */
describe("save event emitters and their link targets", () => {
  const EMITTERS: Record<KbSaveKind, { emitter: string; links: "prepared" | "none" | "obligation" }> = {
    create: { emitter: "KbPagesService.create", links: "prepared" },
    save: { emitter: "KbVersionsService.savePage", links: "prepared" },
    section: { emitter: "KbSectionsService.writeSection", links: "prepared" },
    restore: { emitter: "KbVersionsService.restoreVersion", links: "prepared" },
    migration: { emitter: "KbVersionsService.importVersion and KbPagesService.create (migration source)", links: "prepared" },
    untrash: { emitter: "KbTrashService.restore", links: "none" },
    move: { emitter: "KbMoveService.move", links: "none" },
    rename: { emitter: "KbMoveService (rename)", links: "none" },
    redact: { emitter: "ALY-42.20 redaction (not built)", links: "obligation" },
    copy: { emitter: "ALY-42.21 copy (not built)", links: "obligation" },
  };

  it("lists every kind, and the hook treats exactly the `none` kinds as content free", async () => {
    const hook = new KbLinksHook({ replaceLinks: jest.fn(async () => undefined) } as never);
    const tx = { $executeRaw: jest.fn() };
    for (const [kind, info] of Object.entries(EMITTERS) as Array<[KbSaveKind, (typeof EMITTERS)[KbSaveKind]]>) {
      const event = { pageId: "p", spaceId: "s", tenantId: "t", contentMd: "", title: "", revision: 1, version: 1, sessionClosed: false, source: web, kind };
      const run = hook.run(tx as never, event as never);
      if (info.links === "none") await expect(run).resolves.toBeUndefined();
      else await expect(run).rejects.toBeInstanceOf(KbLinksTargetsMissingError);
    }
  });
});
