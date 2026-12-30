import { MODULE_METADATA } from "@nestjs/common/constants";
import { KbModule } from "../../../../../modules/kb/kb.module.js";
import { KbTrashedGuardRegistrar } from "../../../../../modules/kb/trash/trashed-guard.hook.js";
import { KbLinksController } from "../../../../../modules/kb/links/kb-links.controller.js";
import { KbLinksHookRegistrar } from "../../../../../modules/kb/links/kb-links.hook.js";
import { KbLinksHook, KbLinksTargetsMissingError } from "../../../../../modules/kb/links/kb-links.hook.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";
import { KbLinksRepository } from "../../../../../modules/kb/links/kb-links.repository.js";
import { KbSaveEvent, KbSaveHookRegistry, KbSaveKind } from "../../../../../modules/kb/pages/save-hooks.js";
import { builtinPurgeContributors } from "../../../../../modules/kb/trash/builtin-purge-contributors.js";

const flat = (sql: any) => String(sql.text ?? sql.sql).replace(/\s+/g, " ").trim();
const PAGE = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const T1 = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a02";
const T2 = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a03";
const SPEC = "5e5e5e5e-0000-4000-8000-0000000005e5";

const author: KbPrincipal = {
  userId: "u1",
  tenantId: "tenant-1",
  teamIds: ["team-1"],
  permissions: new Set(["documentation_items:select", "projects:select"]),
  active: true,
};
const event = (kind: KbSaveKind, links?: Omit<NonNullable<KbSaveEvent["links"]>, "author">): KbSaveEvent => ({
  pageId: PAGE,
  spaceId: "space-1",
  tenantId: "tenant-1",
  contentMd: "x",
  title: "T",
  revision: 2,
  version: 2,
  sessionClosed: false,
  source: { source: "human", actorUserId: "u1", actorClient: null, missionRef: null, tenantId: "tenant-1", teamIds: [] },
  kind,
  links: links ? { ...links, author } : undefined,
});

describe("links save hook (AC-28, D-17, D-121)", () => {
  let tx: { $executeRaw: jest.Mock; $queryRaw: jest.Mock };
  let hook: KbLinksHook;
  beforeEach(() => {
    tx = { $executeRaw: jest.fn().mockResolvedValue(1), $queryRaw: jest.fn().mockResolvedValue([]) };
    hook = new KbLinksHook(new KbLinksRepository({} as never));
  });

  it("is named `links` and registers like the other built-in hooks", () => {
    expect(hook.name).toBe("links");
    const registry = new KbSaveHookRegistry();
    registry.register(hook);
    expect(() => registry.register(new KbLinksHook(new KbLinksRepository({} as never)))).toThrow(/already registered/);
  });

  it("diffs the rows of the source page in at most three set-based statements, tenant scoped, whatever the targets", async () => {
    const many = Array.from({ length: 200 }, (_, i) => `${T1.slice(0, -3)}${String(i).padStart(3, "0")}`);
    await hook.run(tx as never, event("save", { pageIds: many, specIds: [SPEC] }));
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.$executeRaw).toHaveBeenCalledTimes(3);
    const [del, pages, specs] = tx.$executeRaw.mock.calls.map((c) => c[0]);
    const delSql = flat(del);
    expect(delSql).toContain("DELETE FROM kb_links l WHERE l.tenant_id = $1 AND l.source_page_id = $2 AND NOT (");
    expect(delSql).toContain("l.target_page_id = ANY(");
    expect(delSql).toContain("l.target_spec_id = ANY(");
    expect(del.values).toEqual(expect.arrayContaining(["tenant-1", PAGE, many, [SPEC]]));
    // only rows whose target the AUTHOR can read are removable (unreadable, other-team and trashed targets stay)
    expect(delSql).toContain("tpg.deleted_at IS NULL AND s.tenant_id = $");
    expect(delSql).toContain("-- rule:owner");
    expect(delSql).toContain("FROM specs sp JOIN projects sprj");
    expect(delSql).toContain("sp.deleted_at IS NULL AND sprj.deleted_at IS NULL AND stm.deleted_at IS NULL");
    expect(del.values).toEqual(expect.arrayContaining([["team-1"], "u1"]));
    const pagesSql = flat(pages);
    expect(pagesSql).toContain("INSERT INTO kb_links (id, tenant_id, source_page_id, target_page_id)");
    expect(pagesSql).toContain("tenant_id = $");
    expect(pagesSql).toContain("deleted_at IS NULL");
    expect(pagesSql).toContain("FOR KEY SHARE");
    expect(pagesSql).toContain("id <> $"); // never a link to itself
    expect(pagesSql).toContain("ON CONFLICT DO NOTHING");
    expect(pages.values).toEqual(expect.arrayContaining(["tenant-1", PAGE, many]));
    const specSql = flat(specs);
    expect(specSql).toContain("INSERT INTO kb_links (id, tenant_id, source_page_id, target_spec_id)");
    expect(specSql).toContain("ON CONFLICT DO NOTHING");
  });

  it("an empty target set is ONE delete (every row of the page goes), no insert", async () => {
    await hook.run(tx as never, event("save", { pageIds: [], specIds: [] }));
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(flat(tx.$executeRaw.mock.calls[0][0])).toContain("DELETE FROM kb_links");
  });

  it("is idempotent in shape: the same event twice issues the same statements", async () => {
    const links = { pageIds: [T1, T2], specIds: [] };
    await hook.run(tx as never, event("save", links));
    const first = tx.$executeRaw.mock.calls.map((c) => [flat(c[0]), c[0].values]);
    tx.$executeRaw.mockClear();
    await hook.run(tx as never, event("save", links));
    expect(tx.$executeRaw.mock.calls.map((c) => [flat(c[0]), c[0].values])).toEqual(first);
  });

  it.each(["create", "save", "section", "restore", "redact", "copy", "migration"] as const)(
    "recomputes for kind %s",
    async (kind) => {
      await hook.run(tx as never, event(kind, { pageIds: [T1], specIds: [] }));
      expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["move", "rename", "untrash"] as const)(
    "kind %s runs ZERO statements (links are by UUID, trash keeps the rows): a restore of 10,000 pages costs nothing",
    async (kind) => {
      for (let i = 0; i < 10_000; i += 1) await hook.run(tx as never, event(kind));
      expect(tx.$executeRaw).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    },
  );

  it("fails the save when a content kind arrives without link targets (never a silent skip)", async () => {
    const error = await hook.run(tx as never, event("save")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KbLinksTargetsMissingError);
    expect((error as KbLinksTargetsMissingError).kind).toBe("save");
    expect((error as Error).message).toMatch(/carries no link targets/);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("the purge keeps its `links` contributor for source and target (reused, not duplicated)", () => {
    const names = builtinPurgeContributors().map((c) => c.name);
    expect(names.filter((n) => n === "links")).toHaveLength(1);
  });

  it("the module registers the controller and the hook right after trashed-guard (registration order of D-121)", () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, KbModule) as unknown[];
    expect(providers.indexOf(KbLinksHookRegistrar)).toBeGreaterThan(providers.indexOf(KbTrashedGuardRegistrar));
    expect(providers.indexOf(KbTrashedGuardRegistrar)).toBeGreaterThanOrEqual(0);
    expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, KbModule)).toContain(KbLinksController);
  });
});
