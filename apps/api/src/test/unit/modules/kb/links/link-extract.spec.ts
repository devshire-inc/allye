import {
  extractLinks,
  extractLinksIsolated,
  MAX_LINK_TARGETS,
  shutdownValidationPool,
  validateContent,
} from "../../../../../modules/kb/content-guard/index.js";

const A = "k7Xp3mQ9ab";
const B = "Zq4Rt8Wn2c";
const C = "Hm5Jv6Dp3x";
const pages = (md: string) => extractLinks(md).pageShortIds;
const specs = (md: string) => extractLinks(md).specKeys;

describe("link extraction (AC-28, AC-53, D-17)", () => {
  describe("page links", () => {
    it("takes normal inline links with a kb-page target, deduplicated, in document order", () => {
      const md = `See [one](kb-page:${B}), [two](kb-page:${A}) and again [one](kb-page:${B}).\n`;
      expect(pages(md)).toEqual([B, A]);
    });

    it("takes the short id of a target with a fragment and ignores other schemes", () => {
      const md = `[a](kb-page:${A}#setup) [b](https://example.com/kb-page:${B}) [c](kb-attachment:5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01) [d](#top) [e](mailto:x@example.com)\n`;
      expect(pages(md)).toEqual([A]);
    });

    it("takes reference-style links and autolinks (they are normal Markdown links)", () => {
      expect(pages(`[text][ref]\n\n[ref]: kb-page:${A}\n`)).toEqual([A]);
      expect(pages(`go <kb-page:${B}> now\n`)).toEqual([B]);
    });

    it("judges the target like the content guard: any case of the scheme, a percent-encoded colon", () => {
      expect(pages(`[a](KB-PAGE:${A})\n`)).toEqual([A]);
      expect(pages(`[a](Kb-Page:${B})\n`)).toEqual([B]);
      expect(pages(`[a](kb-page%3A${A})\n`)).toEqual([A]);
      expect(pages(`[a](kb%2Dpage:${C})\n`)).toEqual([C]);
    });

    it("the id itself is case sensitive: an upper-cased id is a different id, an id with excluded characters is none", () => {
      // "K7XP3MQ9AB" is valid in the alphabet (no 0 O o 1 l I), so it is extracted verbatim, never folded
      expect(pages(`[a](kb-page:K7XP3MQ9AB)\n`)).toEqual(["K7XP3MQ9AB"]);
      expect(pages(`[a](kb-page:${A.toUpperCase()})\n`)).not.toContain(A);
      expect(pages(`[a](kb-page:K7XP3MQ0AB)\n`)).toEqual([]);
    });

    it("ignores a malformed id (wrong length, characters outside the alphabet)", () => {
      expect(pages(`[a](kb-page:short) [b](kb-page:0OIl000000) [c](kb-page:${A}extra)\n`)).toEqual([]);
    });

    it("ignores fenced code, indented code, inline code and Mermaid fences", () => {
      const md = [
        "```md",
        `[x](kb-page:${A})`,
        "```",
        "",
        "~~~",
        `[y](kb-page:${B})`,
        "~~~",
        "",
        "```mermaid",
        "graph TD",
        `  A[click](kb-page:${C})`,
        "```",
        "",
        `    [z](kb-page:${A})`,
        "",
        `inline \`[w](kb-page:${B})\` code`,
        "",
        `[real](kb-page:${C})`,
        "",
      ].join("\n");
      expect(pages(md)).toEqual([C]);
    });

    it("ignores images, escaped brackets and raw text that only looks like a link", () => {
      expect(pages(`![alt](kb-page:${A})\n`)).toEqual([]);
      expect(pages(`\\[a\\](kb-page:${A})\n`)).toEqual([]);
      expect(pages(`just kb-page:${A} in prose\n`)).toEqual([]);
      expect(pages(`[[Title]] and [[${A}]]\n`)).toEqual([]);
    });

    it("finds links nested in lists, quotes, tables, emphasis and headings", () => {
      const md = [
        `- item [a](kb-page:${A})`,
        `  - nested **[b](kb-page:${B})**`,
        "",
        `> quote _[c](kb-page:${C})_`,
        "",
        "| h | h2 |",
        "| - | - |",
        `| [t](kb-page:${A}) | x |`,
        "",
        `## Heading [h](kb-page:${B})`,
        "",
      ].join("\n");
      expect(new Set(pages(md))).toEqual(new Set([A, B, C]));
    });

    it("caps the number of targets", () => {
      const alphabet = "23456789abcdefghjkmnpqrstuvwxyz";
      const ids = Array.from(
        { length: MAX_LINK_TARGETS + 20 },
        (_, i) => `${alphabet[Math.floor(i / alphabet.length)]}${alphabet[i % alphabet.length]}`.padEnd(10, "k"),
      );
      const md = ids.map((id) => `[l](kb-page:${id})`).join(" ");
      expect(pages(md).length).toBe(MAX_LINK_TARGETS);
    });

    it("accepts every document the guard accepts without throwing and answers nothing for plain text", () => {
      expect(validateContent("# Title\n\nplain text\n")).toBeNull();
      expect(extractLinks("# Title\n\nplain text\n")).toEqual({ pageShortIds: [], specKeys: [] });
      expect(extractLinks("")).toEqual({ pageShortIds: [], specKeys: [] });
    });
  });

  describe("spec mentions", () => {
    it("takes @KEY-NN in prose, lists, headings and link text, deduplicated", () => {
      const md = "Blocked by @ALY-42 and @ALY-7.\n\n- see @ALY-42\n\n## About @TEMA-3\n\n[the @SHOP-9 spec](https://example.com)\n";
      expect(specs(md)).toEqual(["ALY-42", "ALY-7", "TEMA-3", "SHOP-9"]);
    });

    it("ignores mentions in code, inline code and Mermaid", () => {
      const md = "```\n@ALY-1\n```\n\n```mermaid\ngraph TD\n  A-->B[@ALY-2]\n```\n\n    @ALY-3\n\n`@ALY-4`\n\n@ALY-5\n";
      expect(specs(md)).toEqual(["ALY-5"]);
    });

    it("needs the exact shape: no lower case, no task keys, no glued words, no emails", () => {
      const md = "@aly-1 @ALY-1.3 @A-1 @ALY- ALY-9 foo@ALY-8 mail me@ALY-6.com @@ALY-4 x/@ALY-3\n";
      expect(specs(md)).toEqual([]);
    });

    it("takes a mention at the end of a sentence and in parentheses", () => {
      expect(specs("see (@ALY-12). Then @ALY-13, and @ALY-14!\n")).toEqual(["ALY-12", "ALY-13", "ALY-14"]);
    });

    it("does not take a mention inside a URL (query string, fragment, path) but takes the same text in prose", () => {
      const md = [
        "[a](https://x.com/?u=@ALY-12)",
        "[b](https://x.com/a?x=1&u=@ALY-13)",
        "[c](https://x.com/#@ALY-14)",
        "[d](https://x.com/p/@ALY-15)",
        "<https://x.com/?u=@ALY-16>",
        "@ALY-17",
      ].join("\n\n");
      expect(specs(md)).toEqual(["ALY-17"]);
    });

    it("does not take an escaped at sign", () => {
      expect(specs("\\@ALY-1\n")).toEqual([]);
    });
  });

  describe("worker op", () => {
    afterAll(async () => {
      await shutdownValidationPool();
    });

    it("answers the same targets as the synchronous function, in the isolated pool", async () => {
      const md = `Text with [a](kb-page:${A}) and @ALY-42.\n\n\`\`\`\n[b](kb-page:${B}) @ALY-1\n\`\`\`\n`;
      const out = await extractLinksIsolated(md, { timeoutMs: 10_000 });
      expect(out).toEqual({ links: { pageShortIds: [A], specKeys: ["ALY-42"] } });
      expect(out).toEqual({ links: extractLinks(md) });
    }, 60_000);

    it("answers an empty list for an empty text without a worker and a violation for non-text", async () => {
      expect(await extractLinksIsolated("")).toEqual({ links: { pageShortIds: [], specKeys: [] } });
      expect(await extractLinksIsolated(null as never)).toEqual({ rule: "content.invalid_input" });
      expect(await extractLinksIsolated("x".repeat(2_000_001))).toEqual({ rule: "limit.content_size" });
    });

    it("fails closed on a timeout and recovers", async () => {
      const heavy = "[a](https://example.com) ".repeat(4000);
      expect(await extractLinksIsolated(heavy, { timeoutMs: 1 })).toEqual({ rule: "limit.content_complexity" });
      expect(await extractLinksIsolated("[a](kb-page:" + A + ")", { timeoutMs: 10_000 })).toEqual({
        links: { pageShortIds: [A], specKeys: [] },
      });
    }, 60_000);
  });
});
