import { extractLinks } from "../../../../../modules/kb/content-guard/index.js";
import { MARKDOWN_CORPUS } from "../markdown-corpus.source.js";
import { canContainLinks, KbLinkTargetsService } from "../../../../../modules/kb/links/kb-link-targets.service.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";
import { measureScaling, recordScaling } from "../../../../test-metrics.js";

const principal = (over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1",
  tenantId: "t1",
  teamIds: ["team-1"],
  permissions: new Set(["documentation_items:manage", "projects:select"]),
  active: true,
  ...over,
});

describe("KbLinkTargetsService (AC-28, AC-29, AC-53)", () => {
  let gate: { extractLinks: jest.Mock };
  let repo: { resolvePageIds: jest.Mock; resolveSpecIds: jest.Mock };
  let service: KbLinkTargetsService;
  beforeEach(() => {
    gate = { extractLinks: jest.fn(async () => ({ pageShortIds: ["k7Xp3mQ9ab"], specKeys: ["ALY-42"] })) };
    repo = {
      resolvePageIds: jest.fn(async () => ["page-uuid"]),
      resolveSpecIds: jest.fn(async () => ["spec-uuid"]),
    };
    service = new KbLinkTargetsService(repo as never, gate as never);
  });

  it("extracts through the gate (per-user cap) and resolves page ids and spec ids as the principal", async () => {
    const p = principal();
    const out = await service.prepare(p, "[a](kb-page:k7Xp3mQ9ab) @ALY-42");
    expect(out).toEqual({ pageIds: ["page-uuid"], specIds: ["spec-uuid"], author: p });
    expect(gate.extractLinks).toHaveBeenCalledWith(p, "[a](kb-page:k7Xp3mQ9ab) @ALY-42");
    expect(repo.resolvePageIds).toHaveBeenCalledWith(p, ["k7Xp3mQ9ab"]);
    expect(repo.resolveSpecIds).toHaveBeenCalledWith(p, ["ALY-42"]);
  });

  it("an unreadable or unknown target is simply absent (no row, no error)", async () => {
    repo.resolvePageIds.mockResolvedValue([]);
    repo.resolveSpecIds.mockResolvedValue([]);
    await expect(service.prepare(principal(), "[a](kb-page:k7Xp3mQ9ab) @ALY-42")).resolves.toMatchObject({ pageIds: [], specIds: [] });
  });

  it("does not look up specs for a caller without the projects read permission", async () => {
    const p = principal({ permissions: new Set(["documentation_items:manage"]) });
    const out = await service.prepare(p, "[a](kb-page:k7Xp3mQ9ab) @ALY-42");
    expect(out.specIds).toEqual([]);
    expect(repo.resolveSpecIds).not.toHaveBeenCalled();
    const manager = principal({ permissions: new Set(["projects:manage"]) });
    await service.prepare(manager, "@ALY-42");
    expect(repo.resolveSpecIds).toHaveBeenCalledTimes(1);
  });

  it("skips the pool and the database for a text that cannot hold a link, and for an inactive caller", async () => {
    const nothing = { pageIds: [], specIds: [] };
    expect(await service.prepare(principal(), "plain words only")).toMatchObject(nothing);
    expect(await service.prepare(principal(), "[a](https://example.com/x) <https://example.com>")).toMatchObject(nothing);
    expect(await service.prepare(principal(), "")).toMatchObject(nothing);
    expect(await service.prepare(principal({ active: false }), "[a](kb-page:k7Xp3mQ9ab)")).toMatchObject(nothing);
    expect(gate.extractLinks).not.toHaveBeenCalled();
    expect(repo.resolvePageIds).not.toHaveBeenCalled();
  });

  it("makes no lookup when the extraction found nothing", async () => {
    gate.extractLinks.mockResolvedValue({ pageShortIds: [], specKeys: [] });
    expect(await service.prepare(principal(), "[a](https://example.com) @ALY-1")).toMatchObject({ pageIds: [], specIds: [] });
    expect(repo.resolvePageIds).not.toHaveBeenCalled();
  });

  it("lets an extraction failure (busy, complexity, unavailable) fail the save: fail closed", async () => {
    gate.extractLinks.mockRejectedValue(new Error("limit.content_busy"));
    await expect(service.prepare(principal(), "[a](kb-page:k7Xp3mQ9ab)")).rejects.toThrow("limit.content_busy");
  });

  it("the prefilter lets through what can produce a target and nothing else", () => {
    for (const md of [
      "[a](kb-page:k7Xp3mQ9ab)",
      "[a](KB-PAGE:k7Xp3mQ9ab)",
      "<kb-page:k7Xp3mQ9ab>",
      "[a][b]\n\n[b]: kb-page:k7Xp3mQ9ab",
      "[a](kb-page%3Ak7Xp3mQ9ab)",
      "[a](<kb-p age:k7Xp3mQ9ab>)",
      "[a](kb\t-page:k7Xp3mQ9ab)",
      "@ALY-1",
      "see @Aly",
    ]) {
      expect(canContainLinks(md)).toBe(true);
    }
    for (const md of ["no link here", "[a](https://example.com) and <https://x.dev>", "mail a@ b", "@ 1", "x@1"]) {
      expect(canContainLinks(md)).toBe(false);
    }
  });

  it("is a strict superset of the extraction: every corpus document and fixture with targets passes the prefilter", () => {
    const fixtures = [
      "[a](kb-page:k7Xp3mQ9ab)\n",
      "ref [x][r]\n\n[r]: kb-page:Zq4Rt8Wn2c\n",
      "<kb-page:Hm5Jv6Dp3x>\n",
      "[a](kb-page%3Ak7Xp3mQ9ab)\n",
      "[a](KB-PAGE:k7Xp3mQ9ab)\n",
      "[a](<kb-page :k7Xp3mQ9ab>)\n",
      "talk to @ALY-42 or @TEMA-7.\n",
      ...MARKDOWN_CORPUS.map((d) => d.markdown),
    ];
    let withTargets = 0;
    for (const md of fixtures) {
      const out = extractLinks(md);
      if (out.pageShortIds.length + out.specKeys.length === 0) continue;
      withTargets += 1;
      expect({ md, pass: canContainLinks(md) }).toEqual({ md, pass: true });
    }
    expect(withTargets).toBeGreaterThanOrEqual(5);
  });

  it("passes escaped scheme characters (the lexer unescapes them inside a target)", () => {
    expect(canContainLinks("[x](kb\\-page:abcdefghjk)")).toBe(true);
    expect(canContainLinks("[x](kb-page\\:abcdefghjk)")).toBe(true);
  });

  it.each([
    ["one long blank run after k", (n: number) => "k" + " ".repeat(n) + "x"],
    ["k and a blank repeated", (n: number) => "k ".repeat(n / 2)],
  ])("the prefilter is linear on hostile input: %s (8x the input, ratio)", (name, make) => {
    const small = make(50_000);
    const large = make(400_000);
    expect(canContainLinks(large)).toBe(false);
    const scaling = measureScaling(() => canContainLinks(small), () => canContainLinks(large), { maxRatio: 32 });
    recordScaling(`kb.links.can-contain-links.${name}`, scaling, { chars: large.length });
    expect(scaling.ratio).toBeLessThan(32); // linear about 8x, quadratic about 64x
  });
});
