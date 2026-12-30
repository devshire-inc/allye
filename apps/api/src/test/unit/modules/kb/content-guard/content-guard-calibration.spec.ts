import {
  BLOCK_LIMITS,
  COMPLEXITY_RULE,
  CpuBudget,
  DEFAULT_MAX_CPU_MS,
  exceedsInlineCaps,
  inlineCost,
  MAX_CPU_MS_CEILING,
  resolveMaxCpuMs,
  inlineProfile,
  MarkdownComplexityError,
  measureBlockWork,
  parseMarkdown,
  validateContent,
} from "../../../../../modules/kb/content-guard/index.js";
import { generateShape } from "./shape-fuzz.helper.js";

// Counter-based regression suite: no wall-clock assertions. Calibration of the
// constants (CPU time per accepted random shape, in child processes) is
// described in the markdown.ts header; here the bounds are asserted through
// the machine-independent counters.

// Acceptance of heavy documents is a statement about the MODEL, not the host clock: a
// generous deadline keeps these tests independent of machine load.
const GENEROUS = { maxCpuMs: 10_000 };

describe("explicit regressions are refused by construction", () => {
  const cases: Array<[string, () => string]> = [
    ["one item, 7000 continuation lines of 70 chars", () => "- a\n" + ("b".repeat(70) + "\n").repeat(7000)],
    ["ordered item, 3000 continuation lines of 160 chars", () => "1. a\n" + ("   " + "x".repeat(157) + "\n").repeat(3000)],
    ["unclosed `__a_ ` x 8000", () => "__a_ ".repeat(8000)],
    ["`***a* ` x 4000", () => "***a* ".repeat(4000)],
    ["16 underscores then `a_ ` x 2105", () => ("_".repeat(16) + "a_ ").repeat(2105)],
    ["12,000 definitions and 12,000 references", () =>
      Array.from({ length: 12_000 }, (_v, i) => `[a${i}]: #x${i}`).join("\n") + "\n\n" + Array.from({ length: 12_000 }, (_v, i) => `[a${i}]`).join(" ")],
    ["`a_` x 30000", () => "a_".repeat(30_000)],
    ["`_\\n__~` x 8000", () => "_\n__~".repeat(8000)],
    ["`_(_# _` x 3333", () => "_(_# _".repeat(3333)],
    ["5,000 one-per-paragraph definitions", () => Array.from({ length: 5000 }, (_v, i) => `[a${i}]: #x${i}`).join("\n\n")],
    ["`!-` x 215,500 (image probing)", () => "!-".repeat(215_500)],
    ["pipe lines that never form a table", () => "|-|-|\n=;|-|-|\n".repeat(30_000)],
    ["30 nested markers per line", () => ("- ".repeat(30) + "a\nb\n").repeat(7000)],
    ["100,000 one-line paragraphs", () => "a\n\n".repeat(100_000)],
    ["99,000 ATX headings", () => "#a\n".repeat(99_000)],
    ["inline html tags in one run", () => "(<a>".repeat(40_000)],
    ["a run of 17 asterisks next to words", () => "word " + "*".repeat(17) + " word"],
    ["a 9.6 KB run with 300 emphasis runs", () => "word ".repeat(1800) + "*a* ".repeat(150)],
  ];

  it.each(cases)("refuses %s", (_name, make) => {
    const input = make();
    expect(input.length).toBeLessThanOrEqual(500_000);
    expect(validateContent(input)).toEqual({ rule: COMPLEXITY_RULE });
    expect(() => parseMarkdown(input)).toThrow(MarkdownComplexityError);
  });

  it("accepts the realistic neighbours of those shapes", () => {
    const wrappedItem = "- item\n" + ("a wrapped line of about eighty characters, give or take a few of them here\n").repeat(100);
    const oneLine = Array.from({ length: 5000 }, (_v, i) => `- item ${i}`).join("\n");
    const emphasis = "**bold** and *em* and ***both*** and __strong__ and _em_ " .repeat(40);
    const proseWithBrackets = "see [1] and [2] ".repeat(300) + "\n\nsee [1 and see [INFO ... and [0, 1) interval";
    const cases = [wrappedItem, oneLine, emphasis, proseWithBrackets, "word ".repeat(6000)];
    for (const input of cases) {
      expect(validateContent(input, GENEROUS)).toBeNull();
      expect(parseMarkdown(input, GENEROUS).map((b) => b.raw).join("")).toBe(input);
    }
  });

  it("does not count table rows against the list/quote start cap", () => {
    const rows = Array.from({ length: 24_000 }, (_v, i) => `| ${i} | x |`).join("\n");
    const table = "| a | b |\n| - | - |\n" + rows;
    const stats = measureBlockWork(table);
    expect(stats.blockStarts).toBe(0);
    expect(stats.tableRows).toBeGreaterThan(BLOCK_LIMITS.maxBlockStarts);
    expect(validateContent(table, GENEROUS)).toBeNull();
    const longList = Array.from({ length: BLOCK_LIMITS.maxBlockStarts + 1 }, (_v, i) => `- item ${i}`).join("\n");
    expect(validateContent(longList)).toEqual({ rule: COMPLEXITY_RULE });
  });

  it("counts thematic breaks and setext underlines as blocks before lexing", () => {
    expect(measureBlockWork("---\n".repeat(30_000)).blockRuns).toBe(30_000);
    expect(measureBlockWork("***\n".repeat(10)).blockRuns).toBe(10);
    expect(measureBlockWork("a\n===\n\n").blockRuns).toBe(2); // the run plus the underline
    expect(validateContent("---\n".repeat(125_000))).toEqual({ rule: COMPLEXITY_RULE });
    expect(() => parseMarkdown("---\n".repeat(125_000))).toThrow(MarkdownComplexityError);
  });

  it("exposes the new block counters", () => {
    const alt = measureBlockWork("|-|-|\n=;|-|-|\n".repeat(4000));
    expect(alt.tableRows).toBeLessThanOrEqual(4000); // unequal cell counts: no table, only leading-pipe lines
    expect(alt.work).toBeGreaterThan(BLOCK_LIMITS.workBudget / 5);
    expect(measureBlockWork("a\n\n".repeat(30_000)).blockRuns).toBe(30_000);
    expect(measureBlockWork("#a\n".repeat(10)).blockRuns).toBe(10);
    expect(measureBlockWork("- a\n".repeat(7)).markersTotal).toBe(7);
    const regular = measureBlockWork("| a | b |\n| - | - |\n" + "| 1 | 2 |\n".repeat(1000));
    expect(regular.tableRows).toBe(1002);
    expect(regular.work).toBeLessThan(100);
  });

  it("counts bracket depth from matched pairs only", () => {
    expect(inlineProfile("[".repeat(40)).maxBracketDepth).toBe(0);
    expect(inlineProfile("[".repeat(40)).unclosed).toBe(40);
    expect(inlineProfile("[[[a]]]").maxBracketDepth).toBe(3);
    expect(inlineProfile("[1 [[a]]").maxBracketDepth).toBe(2);
    for (const text of ["see [1\n".repeat(40), "[0, 1) ".repeat(40), Array.from({ length: 33 }, (_v, i) => `[INFO line ${i}`).join("\n")]) {
      expect(validateContent(text, GENEROUS)).toBeNull();
    }
  });

  it("tracks delimiter run lengths when pairing", () => {
    expect(inlineProfile("***a***").unclosed).toBe(0);
    expect(inlineProfile("***a*").unclosed).toBe(2);
    expect(inlineProfile("**a *b* c**").unclosed).toBe(0);
    expect(inlineProfile("_".repeat(16) + "a_").unclosed).toBe(15);
    expect(inlineProfile("*a_".repeat(100)).delimiterRuns).toBe(200);
    const intraword = inlineProfile("a_b_c_d_e");
    expect(intraword.delimiterRuns).toBe(0); // intraword `_` is priced per word, not as a delimiter run
    expect(intraword.intrawordSquares).toBe(16);
  });

  it("refuses past the document size cap before scanning, and past a CPU deadline", () => {
    expect(validateContent("a".repeat(2_000_001))).toEqual({ rule: "limit.content_size" });
    const doc = "word [a](https://example.com) and `code` and *em*\n\n".repeat(2000);
    expect(validateContent(doc, GENEROUS)).toBeNull();
    expect(validateContent(doc, { maxCpuMs: 0.0001 })).toEqual({ rule: COMPLEXITY_RULE });
    expect(() => parseMarkdown(doc, { maxCpuMs: 0.0001 })).toThrow(MarkdownComplexityError);
  });
});

describe("shared definition hrefs and autolink-dense runs (round 4)", () => {
  it("refuses an over-long target instead of judging it once per reference", () => {
    const doc = "[a]: http://x.example/" + "x".repeat(40_000) + "\n\n" + Array.from({ length: 600 }, () => "[a]").join(" ");
    expect(doc.length).toBeLessThan(500_000);
    expect(validateContent(doc, GENEROUS)).toEqual({ rule: "content.link_target" });
    // six thousand references in one paragraph are refused by the cost model before the walk
    const many = "[a]: http://x.example/" + "x".repeat(40_000) + "\n\n" + Array.from({ length: 6000 }, () => "[a]").join(" ");
    expect(["content.link_target", COMPLEXITY_RULE]).toContain(validateContent(many, GENEROUS)?.rule);
    expect(validateContent("[a](http://x.example/" + "x".repeat(5000) + ")")).toEqual({ rule: "content.link_target" });
    expect(validateContent("![a](kb-attachment:" + "x".repeat(5000) + ")")).toEqual({ rule: "content.image_target" });
  });

  it("accepts many references to one definition of normal length", () => {
    const doc = "[a]: http://x.example/" + "x".repeat(3000) + "\n\n" + Array.from({ length: 4000 }, () => "[a]").join(" ");
    expect(validateContent(doc, GENEROUS)).toBeNull();
  });

  it("caps a single inline run absolutely and prices autolink probing", () => {
    for (const unit of ["(www.a.b", "(http://a.b/c", "https://a.b/c("]) {
      const big = unit.repeat(Math.ceil(100_000 / unit.length));
      expect(validateContent(big)).toEqual({ rule: COMPLEXITY_RULE });
      expect(() => parseMarkdown(big)).toThrow(MarkdownComplexityError);
      const small = inlineProfile(unit.repeat(Math.ceil(8000 / unit.length)));
      const large = inlineProfile(unit.repeat(Math.ceil(32_000 / unit.length)));
      expect(large.autolinks).toBeGreaterThan(small.autolinks * 3);
      expect(inlineCost(large)).toBeGreaterThan(inlineCost(small) * 4);
    }
    expect(BLOCK_LIMITS.maxInlineRunAbsolute).toBe(32_768);
    expect(exceedsInlineCaps(inlineProfile("word ".repeat(7000)))).toBe(false); // 35 KB of sparse prose
    expect(exceedsInlineCaps(inlineProfile("word ".repeat(60_000)))).toBe(true); // 300 KB
    expect(exceedsInlineCaps(inlineProfile("[a](b) _x_ ".repeat(3500)))).toBe(true); // 38 KB, dense
    expect(inlineProfile("see www.a.b and http://c.d and e@f.g").autolinks).toBe(3);
  });

  it("validates the CPU option and never trusts odd values", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "1e9", 0, -5, undefined, null, {}]) {
      expect(resolveMaxCpuMs(bad)).toBe(DEFAULT_MAX_CPU_MS);
    }
    expect(resolveMaxCpuMs(1e9)).toBe(MAX_CPU_MS_CEILING);
    expect(resolveMaxCpuMs(250)).toBe(250);
    expect(validateContent("a [b](https://example.com)", { maxCpuMs: Number.NaN })).toBeNull();
    expect(validateContent("a [b](https://example.com)", { maxCpuMs: "1e9" as unknown as number })).toBeNull();
  });

  it("covers the whole call with the deadline, walk included", () => {
    const doc = Array.from({ length: 3000 }, (_v, i) => `[l${i}](https://example.com/${i})` + (i % 400 === 399 ? "\n\n" : " ")).join("");
    expect(validateContent(doc, GENEROUS)).toBeNull();
    expect(validateContent(doc, { maxCpuMs: 0.0001 })).toEqual({ rule: COMPLEXITY_RULE });
  });
});

describe("recorded measurements (model >= 2 x measured, no clock)", () => {
  // raw marked CPU in microseconds (best of 5, x1.05), measured once in a child
  // by the ratio sweep described in the markdown.ts header
  const measured: Array<[string, number, number]> = [
    ["_____a_____", 700, 1716], ["_____a_____", 1024, 2202], ["_____a_____", 4096, 27_573],
    ["______a______", 700, 1090], ["______a______", 1024, 2123], ["______a______", 4096, 27_694],
    ["___a__________", 700, 1068], ["___a__________", 1024, 2048], ["___a__________", 4096, 27_839],
    ["___a___", 700, 1431], ["___a___", 1024, 1964], ["___a___", 4096, 25_843],
    ["(******~~~", 700, 3293], ["(******~~~", 1024, 7231], ["(******~~~", 4096, 109_179],
    ["~``***", 700, 1614], ["~``***", 1024, 3447], ["~``***", 4096, 46_880],
    ["~``**", 700, 2250], ["~``**", 1024, 2835], ["~``**", 4096, 42_389],
    ["~~``***", 700, 1068], ["~~``***", 1024, 2208], ["~~``***", 4096, 34_353],
    ["``***~", 700, 1487], ["``***~", 1024, 2986], ["``***~", 4096, 46_804],
    ["`a_*~", 700, 681], ["`a_*~", 1024, 1026], ["`a_*~", 4096, 14_215],
    ["_".repeat(16) + "a" + "_".repeat(16), 700, 1126], ["_".repeat(16) + "a" + "_".repeat(16), 4096, 28_993],
    ["*".repeat(8) + "a" + "*".repeat(8), 4096, 1853],
    ["(" + "*".repeat(16) + "~".repeat(16), 700, 1244], ["(" + "*".repeat(16) + "~".repeat(16), 4096, 37_650],
    // round 8 families (a row refused by the per-run caps needs no price)
    ["[](`.aaaaaaaa", 700, 729], ["[](`.aaaaaaaa", 4096, 105_530],
    ["~!](\\(![`*", 700, 5025], ["~!](\\(![`*", 4096, 558_609],
    ["www.a.b`](![", 700, 2554], ["www.a.b`](![", 4096, 382_263],
    ["[](`", 700, 4808], ["[](`", 4096, 1_024_862],
    ["\u{1D482}__\u{1D482}", 700, 4782], ["\u{1D482}__\u{1D482}", 4096, 152_466],
    ["__a\u{20000}", 700, 6605], ["__a\u{20000}", 4096, 219_873],
    ["_a\u{1D482}_", 700, 6430], ["_a\u{1D482}_", 4096, 219_225],
    ["\u0301__a", 700, 7491], ["\u0301__a", 4096, 253_683],
  ];

  it.each(measured)("model dominates measurement: %s at %d characters", (unit, size, microseconds) => {
    const text = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
    expect(inlineCost(inlineProfile(text))).toBeGreaterThanOrEqual(2 * microseconds);
  });

  it("refuses runs over 8 KB with more than 256 delimiter or backtick runs", () => {
    for (const unit of ["~``***", "~``**", "~~``***", "``***~"]) {
      const text = unit.repeat(Math.ceil(9000 / unit.length)).slice(0, 9000);
      expect(validateContent(text)).toEqual({ rule: COMPLEXITY_RULE });
    }
  });

  it("prices resolved references when definitions exist", () => {
    const refs = Array.from({ length: 120_000 }, () => "[a]").join(" ");
    const lines = Array.from({ length: 12_000 }, () => "- [a] [a] [a] [a] [a] [a] [a] [a] [a] [a] [a] [a]").join("\n");
    expect(validateContent("[a]: https://e.com/x\n\n" + lines)).toEqual({ rule: COMPLEXITY_RULE });
    expect(validateContent("[a]: https://e.com/x\n\n" + Array.from({ length: 2000 }, () => "- [a] [a] [a] [a]").join("\n"))).toBeNull();
    expect(refs.length).toBeGreaterThan(0);
  });
});

describe("documented constants and the polling cadence", () => {
  it("keeps the literal limits the header documents", () => {
    expect(DEFAULT_MAX_CPU_MS).toBe(1500);
    expect(MAX_CPU_MS_CEILING).toBe(10_000);
    expect(BLOCK_LIMITS.maxTableRows).toBe(25_000);
    expect(BLOCK_LIMITS.maxInlineRun).toBe(8192);
    expect(BLOCK_LIMITS.maxInlineRunSparse).toBe(262_144);
    expect(BLOCK_LIMITS.maxRunDelimiterRuns).toBe(256);
    expect(BLOCK_LIMITS.maxRunSpecials).toBe(64);
    expect(BLOCK_LIMITS.maxInlineRunAbsolute).toBe(32_768);
    expect(BLOCK_LIMITS.maxDocumentDelimiterChars).toBe(100_000);
  });

  it("forces a deadline check per top-level block and per inline run", () => {
    const spy = jest.spyOn(CpuBudget.prototype, "check");
    try {
      const paragraphs = 200;
      const doc = Array.from({ length: paragraphs }, (_v, i) => `paragraph ${i} with *emphasis*`).join("\n\n");
      expect(validateContent(doc, GENEROUS)).toBeNull();
      const forced = spy.mock.calls.filter((call) => call[0] === true).length;
      const unforced = spy.mock.calls.length - forced;
      // one forced check per consumed block (paragraph and separator) and one per inline run
      expect(forced).toBeGreaterThanOrEqual(paragraphs * 2);
      // tokenizer attempts poll without forcing (every 16th call reads the clock)
      expect(unforced).toBeGreaterThan(paragraphs);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a document-wide excess of delimiter characters", () => {
    const paragraph = "*".repeat(8) + "a" + "*".repeat(8) + " ";
    const doc = (paragraph.repeat(40) + "\n\n").repeat(260); // ~ 4,400 delimiter characters x 26 paragraphs-ish
    const profile = inlineProfile(paragraph.repeat(40));
    expect(profile.delimiterChars).toBeGreaterThan(500);
    expect(validateContent(doc)).toEqual({ rule: COMPLEXITY_RULE });
  });
});

describe("random-shape fuzz on counters", () => {
  it.each([11, 12, 13])("seed %d: every outcome is a verdict, accepted shapes sit inside the counters", (seed) => {
    let accepted = 0;
    let refused = 0;
    for (let index = 0; index < 90; index += 1) {
      const shape = generateShape(seed, index, 120_000);
      const verdict = validateContent(shape.text, GENEROUS);
      if (verdict !== null && verdict.rule.startsWith("limit.")) {
        refused += 1;
        expect(verdict.rule).toBe(COMPLEXITY_RULE);
        continue;
      }
      accepted += 1;
      if (verdict !== null) continue; // a content/secret rule fired before the structure pass
      const stats = measureBlockWork(shape.text.replace(/\r\n|\r/g, "\n"));
      expect(stats.lineLimitExceeded).toBe(false);
      expect(stats.work).toBeLessThanOrEqual(BLOCK_LIMITS.workBudget);
      expect(stats.blockStarts).toBeLessThanOrEqual(BLOCK_LIMITS.maxBlockStarts);
      expect(stats.tableRows).toBeLessThanOrEqual(BLOCK_LIMITS.maxTableRows);
      const blocks = parseMarkdown(shape.text, GENEROUS);
      expect(blocks.map((b) => b.raw).join("")).toBe(shape.text);
      expect(blocks.some((b) => b.type === "unparsed")).toBe(false);
    }
    expect(accepted + refused).toBe(90);
  }, 120_000);
});
