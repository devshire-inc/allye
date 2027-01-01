import { spawnSync } from "child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Lexer } from "marked";
import * as ts from "typescript";
import {
  BLOCK_LIMITS,
  COMPLEXITY_HINT,
  COMPLEXITY_RULE,
  getUnparsedCount,
  inlineCost,
  inlineProfile,
  MarkdownComplexityError,
  measureBlockWork,
  parseMarkdown,
  validateContent,
} from "../../../../../modules/kb/content-guard/index.js";

const SOURCE_DIR = join(__dirname, "../../../../../modules/kb/content-guard");
const MARKED = require.resolve("marked");
/** The folder with the `marked` that the API loads: the web app may have another version of it. */
const NODE_MODULES = MARKED.slice(0, MARKED.lastIndexOf(join("node_modules", "marked")) + "node_modules".length);
const MAX_CONTENT = 500_000;
// heavy acceptance asserts the model (counters), not the host clock
const GENEROUS = { maxCpuMs: 10_000 };

/** Compiles the guard to plain CJS in a temp dir so a child node process can load it. */
function compileGuard(): string {
  const dir = mkdtempSync(join(tmpdir(), "kb-guard-"));
  mkdirSync(dir, { recursive: true });
  for (const file of readdirSync(SOURCE_DIR).filter((f) => f.endsWith(".ts"))) {
    const out = ts.transpileModule(readFileSync(join(SOURCE_DIR, file), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    writeFileSync(join(dir, file.replace(/\.ts$/, ".js")), out.outputText);
  }
  writeFileSync(
    join(dir, "child-entry.js"),
    `const guard = require("./index.js");
const spec = JSON.parse(process.argv[2]);
const input = ((spec.prefix || "") + spec.unit.repeat(spec.times) + (spec.suffix || "")).slice(0, ${MAX_CONTENT});
const started = process.hrtime.bigint();
const verdict = guard.validateContent(input);
let parse = "ok";
try { guard.parseMarkdown(input); } catch (e) { parse = e.rule || "throw:" + e.constructor.name; }
console.log(JSON.stringify({
  length: input.length,
  rule: verdict ? verdict.rule : null,
  parse,
  ms: Number(process.hrtime.bigint() - started) / 1e6,
  rssMb: Math.round(process.memoryUsage().rss / 1e6),
}));
`,
  );
  return dir;
}

interface ShapeSpec {
  prefix?: string;
  unit: string;
  times: number;
  suffix?: string;
}

interface ChildResult {
  length: number;
  rule: string | null;
  parse: string;
  ms: number;
  rssMb: number;
}

function build(spec: ShapeSpec): string {
  return ((spec.prefix ?? "") + spec.unit.repeat(spec.times) + (spec.suffix ?? "")).slice(0, MAX_CONTENT);
}

const fill = (unit: string, prefix = ""): ShapeSpec => ({
  prefix,
  unit,
  times: Math.floor((MAX_CONTENT - prefix.length) / unit.length),
});

describe("block-level bound (container work)", () => {
  let dir: string;
  beforeAll(() => {
    dir = compileGuard();
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runChild(spec: ShapeSpec): ChildResult {
    const child = spawnSync(process.execPath, ["--max-old-space-size=256", join(dir, "child-entry.js"), JSON.stringify(spec)], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, NODE_PATH: NODE_MODULES, NODE_ENV: "production" },
    });
    expect({ status: child.status, signal: child.signal, stderr: child.stderr.slice(0, 200) }).toEqual({
      status: 0,
      signal: null,
      stderr: "",
    });
    return JSON.parse(child.stdout.trim()) as ChildResult;
  }

  // Each one used to cost seconds
  // and hundreds of MB (or abort the heap) before a verdict. They are lexed in
  // a child with a 256 MB heap so a regression is a failed assertion, not a
  // killed jest worker.
  const reproductions: Array<[string, ShapeSpec]> = [
    ["quote > list with lazy line", fill("> - a\nlazy\n")],
    ["nested quotes with lazy line", fill("> > > a\nb\n")],
    ["one item, plain lazy continuation", fill("b\n", "- a\n")],
    ["one item, indented continuation", fill("  b\n", "- a\n")],
    ["one item, tab continuation", fill("\tb\n", "- a\n")],
    ["star item lazy continuation", fill("b\n", "* a\n")],
    ["quote item lazy continuation", fill("b\n", "> - a\n")],
    ["ordered item continuation", fill("   b\n", "1. a\n")],
    ["quote/list x3 then lazy lines", fill("x\n", "> - > - > - a\n")],
    ["seven nested list markers", fill("  b\n", "- - - - - - - a\n")],
    ["CRLF lazy continuation", fill("b\r\n", "- a\r\n")],
    ["single line of list markers", fill("- ")],
    ["one item with blank-separated paragraphs", fill("\n  b\n", "- a\n")],
    ["one item with indented lines after a blank", fill("\n  b", "- a\n")],
    ["quote runs with lazy lines", fill("> a\nb\n> > a\nb\n")],
    ["table rows without pipes", fill("x\n", "|a|b|\n|-|-|\n")],
  ];

  it.each(reproductions)("refuses %s without paying the cost", (_name, spec) => {
    const input = build(spec);
    // machine-independent: the counters alone explain the refusal
    const stats = measureBlockWork(input.replace(/\r\n|\r/g, "\n"));
    expect(
      stats.lineLimitExceeded ||
        stats.work > BLOCK_LIMITS.workBudget ||
        stats.blockStarts > BLOCK_LIMITS.maxBlockStarts ||
        stats.tableRows > BLOCK_LIMITS.maxTableRows,
    ).toBe(true);
    expect(validateContent(input)).toEqual({ rule: COMPLEXITY_RULE });
    expect(() => parseMarkdown(input)).toThrow(MarkdownComplexityError);

    const result = runChild(spec);
    expect(result.rule).toBe(COMPLEXITY_RULE);
    expect(result.parse).toBe(COMPLEXITY_RULE);
    expect(result.rssMb).toBeLessThan(300);
  });

  it("keeps the counters under the limits for the accepted shapes (machine-independent)", () => {
    const accepted: Array<[string, string]> = [
      ["5,000-item list", "- item\n".repeat(5000)],
      ["5,000 ordered items", Array.from({ length: 5000 }, (_v, i) => `${i + 1}. item`).join("\n")],
      ["5,000-line quote", "> text\n".repeat(5000)],
      ["3,000 wrapped items", "- item one\n  continues here\n".repeat(3000)],
      ["quoted e-mail with wrapped lines", "> quoted line that wraps\ncontinued here\n".repeat(80)],
      ["item with a 300 line code block", "- a\n  ```\n" + "  code\n".repeat(300) + "  ```\n"],
    ];
    for (const [, input] of accepted) {
      const stats = measureBlockWork(input);
      expect(stats.lineLimitExceeded).toBe(false);
      expect(stats.blockStarts).toBeLessThanOrEqual(BLOCK_LIMITS.maxBlockStarts);
      expect(stats.work).toBeLessThan(BLOCK_LIMITS.workBudget / 5);
      expect(validateContent(input, GENEROUS)).toBeNull();
    }
  });

  it("caps container markers per line and unbroken continuation sequences", () => {
    expect(measureBlockWork("- ".repeat(31) + "a").lineLimitExceeded).toBe(true);
    expect(measureBlockWork("- ".repeat(30) + "a").lineLimitExceeded).toBe(false);
    expect(measureBlockWork("> ".repeat(25) + "a").lineLimitExceeded).toBe(true);
    const continuation = measureBlockWork("- a\n" + "b\n".repeat(1000));
    expect(continuation.maxContinuation).toBe(1000);
    expect(continuation.work).toBeGreaterThanOrEqual(1_000_000);
  });
});

describe("never throws (B)", () => {
  it.each([5000, 80_000])("%d quote markers and nested structures", (depth) => {
    for (const input of [
      ">".repeat(depth),
      "> ".repeat(depth) + "text",
      "- ".repeat(depth),
      "> - ".repeat(depth),
      Array.from({ length: Math.min(depth, 600) }, (_v, i) => " ".repeat(i * 2) + "- item").join("\n"),
      "[".repeat(depth) + "a" + "]".repeat(depth),
      "*".repeat(depth) + "a" + "*".repeat(depth),
      "(".repeat(depth),
    ]) {
      expect(() => validateContent(input)).not.toThrow();
    }
  });

  it("refuses over-bound input with the named rule and a hint", () => {
    expect(validateContent(">".repeat(5000))).toEqual({ rule: COMPLEXITY_RULE });
    expect(COMPLEXITY_RULE).toBe("limit.content_complexity");
    expect(COMPLEXITY_HINT).toMatch(/split/i);
    try {
      parseMarkdown(">".repeat(5000));
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(MarkdownComplexityError);
      expect((error as MarkdownComplexityError).hint).toBe(COMPLEXITY_HINT);
    }
  });
});

describe("inline bound: legit dense content passes, unclosed shapes do not (C)", () => {
  const links = (n: number): string => Array.from({ length: n }, (_v, i) => `[link ${i}](https://example.com/p/${i})`).join(" ");

  const accepted: Array<[string, () => string]> = [
    ["400 links in one 25 KB paragraph", () => links(400)],
    ["400 kb-page links in one table cell", () => `| a |\n| - |\n| ${Array.from({ length: 400 }, (_v, i) => `[p${i}](kb-page:abcdefghjk)`).join(" ")} |`],
    ["300 [refN] references in one paragraph", () => Array.from({ length: 300 }, (_v, i) => `[ref${i}]`).join(" ")],
    ["300 used [refN] references with definitions", () =>
      Array.from({ length: 300 }, (_v, i) => `[ref${i}]`).join(" ") + "\n\n" + Array.from({ length: 300 }, (_v, i) => `[ref${i}]: https://example.com/${i}`).join("\n")],
    ["70 inline code spans like rate_limit", () => Array.from({ length: 70 }, () => "set `rate_limit` first").join(", ")],
    ["150 snake_case identifiers", () => Array.from({ length: 150 }, (_v, i) => `field_name_${i}`).join(" ")],
    ["400 paragraphs with 12 **term** (_id_) pairs", () =>
      Array.from({ length: 400 }, () => Array.from({ length: 12 }, (_v, i) => `**term${i}** (_id${i}_)`).join(" ")).join("\n\n")],
    ["400 KB of paragraphs with a link and code each", () => {
      const paragraph = "See the [reference guide](https://example.com/guide) for `option_name` and the **notes** below, plus more words to fill the line a little.\n\n";
      return paragraph.repeat(Math.floor(400_000 / paragraph.length));
    }],
    ["a 5,000-item list of links", () => Array.from({ length: 5000 }, (_v, i) => `- [item ${i}](https://example.com/${i})`).join("\n")],
    ["long rules, banners and aligned tables", () =>
      "-".repeat(400) + "\n\n" + "*".repeat(80) + "\n\n| a" + " ".repeat(100) + "| b |\n| - | - |\n| 1 | 2 |\n\n" + "=".repeat(300) + "\n"],
    ["one 30 KB paragraph of plain prose", () => "word ".repeat(6000)],
  ];

  it.each(accepted)("accepts %s", (_name, make) => {
    const input = make();
    expect(input.length).toBeLessThanOrEqual(MAX_CONTENT);
    expect(validateContent(input, GENEROUS)).toBeNull();
    expect(parseMarkdown(input, GENEROUS).length).toBeGreaterThan(0);
  });

  const N = MAX_CONTENT;
  const rep = (unit: string): string => unit.repeat(Math.ceil(N / unit.length)).slice(0, N);
  const refused: Array<[string, string]> = [
    ["unclosed link openers", rep("[a](")],
    ["unclosed link with target", rep("[a](b")],
    ["emphasis words", rep("_a ")],
    ["mixed emphasis", rep("*a_")],
    ["image openers", rep("![")],
    ["double backticks", rep("`` ")],
    ["backtick runs of growing length", Array.from({ length: 20000 }, (_v, i) => "`".repeat((i % 40) + 1)).join("a ").slice(0, N)],
    ["star runs of growing length", Array.from({ length: 20000 }, (_v, i) => "*".repeat((i % 40) + 1)).join("a ").slice(0, N)],
    ["unclosed link then tabs", "[a](" + "\t".repeat(N)],
    ["unclosed link then stars", "[a](" + "*".repeat(N)],
    ["closed spans in one huge paragraph", rep("`a` ")],
    ["fence run inside a quote", "> a\n> " + "~".repeat(N)],
    ["backtick fence run inside a quote", "> a\n> " + "`".repeat(N)],
    ["escaped delimiter runs", "\\" + "_".repeat(N)],
    ["backslashes", "\\".repeat(N)],
    ["brackets", "[".repeat(N)],
    ["many dense paragraphs of openers", Array(3000).fill("[a](b".repeat(30)).join("\n\n")],
  ];

  it.each(refused)("refuses %s quickly and without throwing", (_name, input) => {
    expect(validateContent(input)).toEqual({ rule: COMPLEXITY_RULE });
    expect(() => parseMarkdown(input)).toThrow(MarkdownComplexityError);
  });

  it("exposes the model: unclosed delimiters cost, closed constructs stay cheap", () => {
    const closed = inlineProfile(links(100));
    expect(closed.unclosed).toBe(0);
    expect(inlineProfile("[a](b ".repeat(100)).unclosed).toBeGreaterThanOrEqual(100);
    expect(inlineProfile("_a ".repeat(100)).unclosed).toBe(100);
    expect(inlineProfile("snake_case_name").unclosed).toBe(0);
    expect(inlineProfile("`a` and ``b``").unclosed).toBe(0);
    expect(inlineProfile("[`[`](x)").unclosed).toBe(0); // brackets inside a code span do not count
    expect(inlineCost(closed, 4000)).toBeLessThan(inlineCost(inlineProfile("[a](".repeat(150)), 600));
  });
});

describe("parseMarkdown fidelity under lazy continuation (B)", () => {
  const inputs = [
    "> - a\nlazy",
    "> 1. a\nb",
    "> -\nb",
    "x\n\n> - a\nb\nrest",
    ">1.\n 2",
    "> >1.\nx",
    "> 1. ===\n  ",
    "> 1. > ```\n\t* 1. ",
  ];

  it.each(inputs.map((i) => [JSON.stringify(i), i] as const))("round-trips %s as real blocks", (_name, md) => {
    let unparsed = 0;
    const blocks = parseMarkdown(md, { onUnparsed: () => (unparsed += 1) });
    expect(blocks.map((b) => b.raw).join("")).toBe(md);
    expect(blocks.some((b) => b.type === "unparsed")).toBe(false);
    expect(unparsed).toBe(0);
  });

  it("counts a degraded parse through the hook and the counter", () => {
    jest.isolateModules(() => {
      jest.doMock("marked", () => ({
        Lexer: class {
          tokens = Object.assign([], { links: {} });
          inlineQueue: unknown[] = [];
          blockTokens(): void {
            /* consumes nothing: the integrity check must catch it */
          }
          inlineTokens(): void {}
        },
        Tokenizer: class {},
      }));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mocked = require("../../../../../modules/kb/content-guard/markdown.js") as typeof import("../../../../../modules/kb/content-guard/markdown.js");
      let calls = 0;
      const before = mocked.getUnparsedCount();
      const blocks = mocked.parseMarkdown("hello\n\nworld", { onUnparsed: () => (calls += 1) });
      expect(blocks.map((b) => b.type)).toEqual(["unparsed"]);
      expect(blocks[0].raw).toBe("hello\n\nworld");
      expect(calls).toBe(1);
      expect(mocked.getUnparsedCount()).toBe(before + 1);
    });
    jest.dontMock("marked");
    expect(typeof getUnparsedCount()).toBe("number");
  });

  it("matches marked's own top-level block types on a seeded corpus (oracle)", () => {
    let state = 0x51ed270b;
    const random = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    const fragments = [
      "# Heading", "para with **bold**", "- a", "  - nested", "1. one", "> quote", "> - a\nlazy", "> 1. a\nb", "> -\nb",
      ">1.\n 2", "> >1.\nx", "```\ncode\n```", "| a | b |\n| - | - |\n| 1 | 2 |", "---", "Setext\n===", "[a]: https://u.example",
      "    indented", "<div>x</div>", "", " ", "text\\\ncont", "- [ ] t",
    ];
    const separators = ["\n", "\n\n", "\r\n", "\r\n\r\n", " \n", "\n ", ""];
    const significant = (types: string[]): string[] => types.filter((t) => t !== "space" && t !== "def" && t !== "front_matter");
    for (let n = 0; n < 2500; n += 1) {
      const parts = Math.floor(random() * 6) + 1;
      let md = "";
      for (let p = 0; p < parts; p += 1) md += pick(fragments) + pick(separators);
      const blocks = parseMarkdown(md);
      const body = blocks[0]?.type === "front_matter" ? md.slice(blocks[0].end) : md;
      const reference = new Lexer({ gfm: true }).lex(body.replace(/\r\n|\r/g, "\n"));
      expect(significant(blocks.map((b) => b.type))).toEqual(significant(reference.map((t) => t.type)));
    }
  });
});

describe("front matter rule (D)", () => {
  it("is one block when line 1 is --- , line 2 is not blank and a closer is within 200 lines", () => {
    const blocks = parseMarkdown("---\ntitle: x\n---\n\nbody");
    expect(blocks[0].type).toBe("front_matter");
    const long = "---\n" + "k: v\n".repeat(150) + "---\nbody";
    expect(parseMarkdown(long)[0].type).toBe("front_matter");
  });

  it.each([
    ["hr-led document", "---\n\nSome text\n\n---\n\nmore"],
    ["closer too far away", "---\n" + "k: v\n".repeat(250) + "---\nbody"],
    ["no closer", "---\ntitle: x\nbody"],
    ["opener with trailing text", "--- \ntitle: x\n---\nbody"],
  ])("is not front matter: %s", (_name, md) => {
    const blocks = parseMarkdown(md);
    expect(blocks.some((b) => b.type === "front_matter")).toBe(false);
    expect(blocks.map((b) => b.raw).join("")).toBe(md);
  });
});
