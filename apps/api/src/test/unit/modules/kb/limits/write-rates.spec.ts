import * as guard from "../../../../../modules/kb/content-guard/index.js";
import { KbContentValidationGate } from "../../../../../modules/kb/content/content-validation-gate.js";
import { buildSourceContext } from "../../../../../modules/kb/context/source-context.js";
import { KbLinkTargetsService } from "../../../../../modules/kb/links/kb-link-targets.service.js";
import { KB_LIMIT_ENV, KbLimitsConfig } from "../../../../../modules/kb/limits/kb-limits-config.js";
import { InMemoryKbRateStore, KbRateLimiter, KB_RATE_WEIGHTS } from "../../../../../modules/kb/limits/kb-rate-limiter.js";
import { contentSha256 } from "../../../../../modules/kb/pages/content-hash.js";
import { KbPageResolver } from "../../../../../modules/kb/pages/kb-page-resolver.js";
import { KbSaveHookRegistry } from "../../../../../modules/kb/pages/save-hooks.js";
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

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const RW = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
const principal = (): KbPrincipal => ({ userId: "u1", tenantId: "t1", teamIds: [], permissions: new Set(RW), active: true });
const descriptor = {
  kind: "company" as const, tenantId: "t1", projectId: null, projectTeamId: null, projectArchived: false,
  projectDeleted: false, teamDeleted: false, ownerUserId: null, orphanedAt: null, deletedAt: null,
};
const space = { id: SPACE_ID, projectKey: null, projectName: null, descriptor };
const web = buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: [] } });
const BASE = "alpha\n\nbravo\n";

/** Weights of the write routes (AC-34, BR-12): every route spends its bucket after the authorization checks. */
describe("write routes spend the shared per-user rates with their weights", () => {
  let repo: FakeVersionsRepo;
  let versions: KbVersionsService;
  let sections: KbSectionsService;
  let hookRuns: number;
  let rates: KbRateLimiter;
  let consume: jest.SpyInstance;
  let clock: { now: number };
  let pagesRepo: Record<string, unknown>;
  const tx = { $executeRaw: jest.fn(async () => 1) };

  function build(env: Record<string, string> = {}) {
    const limits = new KbLimitsConfig({ get: (n: string) => env[n] } as never);
    clock = { now: 1_800_000_000_000 };
    rates = new KbRateLimiter(new InMemoryKbRateStore(() => clock.now), limits);
    consume = jest.spyOn(rates, "consume");
    const hooks = new KbSaveHookRegistry();
    jest.spyOn(hooks, "run").mockImplementation(async () => {
      hookRuns += 1;
    });
    const gate = new KbContentValidationGate();
    const linkTargets = { prepare: async (p: unknown) => ({ pageIds: [], specIds: [], author: p }) } as unknown as KbLinkTargetsService;
    const missionRefs = { withMissionRef: async (s: unknown) => s } as never;
    const resolver = new KbPageResolver(pagesRepo as never);
    versions = new KbVersionsService(repo as never, pagesRepo as never, resolver, hooks, missionRefs, gate, linkTargets, rates, limits);
    sections = new KbSectionsService(versions, pagesRepo as never, resolver, missionRefs, gate, linkTargets, rates, limits);
  }

  beforeEach(() => {
    hookRuns = 0;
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
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
      client: { __client: true },
    };
    (guard.validateContentIsolated as jest.Mock).mockReset().mockResolvedValue(null);
    (guard.splitBlocksIsolated as unknown as jest.Mock).mockReset().mockImplementation(syncSplit);
    build();
  });

  const spent = () => consume.mock.calls.map(([, bucket, o]) => [bucket, (o as { weight?: number })?.weight ?? 1]);

  it("a plain save spends 1 of saves", async () => {
    await versions.savePage(principal(), web, PAGE_ID, { base_revision: 5, content_md: "plain\n" });
    expect(spent()).toEqual([["saves", KB_RATE_WEIGHTS.save]]);
  });

  it("a MERGED stale save weighs 3 saves and 1 merge (the CPU budget)", async () => {
    const base = "alpha\n\nbravo\n\ncharlie\n";
    repo.pages.get(PAGE_ID)!.contentMd = "alpha\n\nbravo\n\ncharlie changed\n";
    repo.pages.get(PAGE_ID)!.revision = 6;
    repo.pages.get(PAGE_ID)!.version = 4;
    repo.revisions.push({ pageId: PAGE_ID, revision: 3, contentSha256: contentSha256(base) });
    const out = await versions.savePage(principal(), web, PAGE_ID, {
      base_revision: 3,
      base_md: base,
      content_md: "alpha mine\n\nbravo\n\ncharlie\n",
    });
    expect(out).toMatchObject({ merged: true });
    const saves = spent().filter(([bucket]) => bucket === "saves").reduce((n, [, w]) => n + (w as number), 0);
    expect(saves).toBeGreaterThanOrEqual(3);
    expect(saves).toBe(KB_RATE_WEIGHTS.mergedSave);
    expect(spent().filter(([bucket]) => bucket === "merges")).toEqual([["merges", 1]]);
  });

  it("a stale save that reduces to the page (no merge needed) is a plain save", async () => {
    repo.pages.get(PAGE_ID)!.revision = 6;
    repo.revisions.push({ pageId: PAGE_ID, revision: 5, contentSha256: contentSha256(BASE) });
    await versions.savePage(principal(), web, PAGE_ID, { base_revision: 5, base_md: BASE, content_md: BASE });
    expect(spent()).toEqual([["saves", 1]]);
  });

  it("a section write weighs 2 (two splits and the guard)", async () => {
    repo.pages.get(PAGE_ID)!.contentMd = "# Guide\n\nintro\n";
    await sections.writeSection(principal(), web, PAGE_ID, { path: ["Guide"], mode: "append", text: "more", base_revision: 5 });
    expect(spent()).toEqual([["saves", KB_RATE_WEIGHTS.sectionWrite]]);
    expect(KB_RATE_WEIGHTS.sectionWrite).toBe(2);
  });

  it("a version restore spends its own restores bucket (weight 2), not saves", async () => {
    repo.versions.push({
      id: "v1", tenantId: "t1", pageId: PAGE_ID, version: 1, title: "One", contentMd: "old\n", source: "human", actorId: "u1",
      actorClient: null, missionRef: null, startedAt: 1, lastSaveAt: 1, closedAt: 1, restoredFrom: null, redactedAt: null,
    } as never);
    await versions.restoreVersion(principal(), web, PAGE_ID, "1");
    expect(spent()).toEqual([["restores", KB_RATE_WEIGHTS.versionRestore]]);
  });

  it("the budget is exhausted exactly at the limit: save 5 of 4 is a 429 naming saves_per_minute and writes nothing", async () => {
    build({ [KB_LIMIT_ENV.savesPerMinute]: "4" });
    let revision = 5;
    for (let i = 0; i < 4; i += 1) {
      const out = await versions.savePage(principal(), web, PAGE_ID, { base_revision: revision, content_md: `v${i}\n` });
      revision = (out as { revision: number }).revision;
    }
    const before = hookRuns;
    const e = await versions.savePage(principal(), web, PAGE_ID, { base_revision: revision, content_md: "v3\n" }).catch((x) => x);
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "saves_per_minute" } });
    expect(Number(e.headers["Retry-After"])).toBeGreaterThanOrEqual(1);
    expect(hookRuns).toBe(before);
    clock.now += 61_000;
    await expect(versions.savePage(principal(), web, PAGE_ID, { base_revision: revision, content_md: "v3\n" })).resolves.toBeDefined();
  });

  it("a restore weighing 2 against a limit of 5 allows two restores and refuses the third (weights are real)", async () => {
    build({ [KB_LIMIT_ENV.restoresPerMinute]: "5" });
    repo.versions.push({
      id: "v1", tenantId: "t1", pageId: PAGE_ID, version: 1, title: "One", contentMd: "old\n", source: "human", actorId: "u1",
      actorClient: null, missionRef: null, startedAt: 1, lastSaveAt: 1, closedAt: 1, restoredFrom: null, redactedAt: null,
    } as never);
    await versions.restoreVersion(principal(), web, PAGE_ID, "1");
    await versions.restoreVersion(principal(), web, PAGE_ID, "1");
    const e = await versions.restoreVersion(principal(), web, PAGE_ID, "1").catch((x) => x);
    expect(e.getResponse()).toMatchObject({ details: { limit: "restores_per_minute" } });
  });

  it("a reader is refused (403) before any budget is spent", async () => {
    const reader: KbPrincipal = { ...principal(), permissions: new Set(["documentation_items:select"]) };
    const e = await versions.savePage(reader, web, PAGE_ID, { base_revision: 5, content_md: "x\n" }).catch((x) => x);
    expect(e.getResponse()).toMatchObject({ code: "KB_FORBIDDEN" });
    expect(consume).not.toHaveBeenCalled();
  });
});

describe("link extraction weight (pool call) and the migration exemption", () => {
  const caller = { ...principal() };
  const gate = { extractLinks: jest.fn(async () => ({ pageShortIds: [], specKeys: [] })) } as unknown as KbContentValidationGate;
  const repository = { resolvePageIds: jest.fn(async () => []), resolveSpecIds: jest.fn(async () => []) } as never;

  it("spends 1 saves unit only when the pool is really called; text without links costs nothing", async () => {
    const rates = new KbRateLimiter();
    const spy = jest.spyOn(rates, "consume");
    const service = new KbLinkTargetsService(repository, gate, rates);
    await service.prepare(caller, "plain text without links");
    expect(spy).not.toHaveBeenCalled();
    await service.prepare(caller, "see [x](kb-page:Zq4Rt8Wn2c)");
    expect(spy).toHaveBeenCalledWith(caller, "saves", expect.objectContaining({ weight: KB_RATE_WEIGHTS.linkExtraction }));
    expect(gate.extractLinks).toHaveBeenCalledTimes(1);
  });

  it("the migration source spends nothing", async () => {
    const limits = new KbLimitsConfig({ get: (n: string) => (n === KB_LIMIT_ENV.savesPerMinute ? "4" : undefined) } as never);
    const rates = new KbRateLimiter(new InMemoryKbRateStore(), limits);
    const service = new KbLinkTargetsService(repository, gate, rates);
    for (let i = 0; i < 9; i += 1) await service.prepare(caller, "see [x](kb-page:Zq4Rt8Wn2c)", { source: "migration" });
    for (let i = 0; i < 4; i += 1) await service.prepare(caller, "see [x](kb-page:Zq4Rt8Wn2c)", { source: "human" });
    await expect(service.prepare(caller, "see [x](kb-page:Zq4Rt8Wn2c)", { source: "human" })).rejects.toMatchObject({
      response: { details: { limit: "saves_per_minute" } },
    });
  });
});
