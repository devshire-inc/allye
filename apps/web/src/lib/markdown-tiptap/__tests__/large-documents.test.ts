import { Editor } from "@tiptap/core";
import { TaskList } from "@tiptap/extension-list";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import corpus from "@/components/kb/__fixtures__/markdown-corpus.json";
import { KB_MAX_MARKDOWN_CHARS } from "@/components/kb/editor/sanitize";
import { buildEditorExtensions } from "@v2/patterns/editor/schema/extensions";

import { createMarkdownExtension, estimateBlocks, getEditorMarkdown, isMarkdownParseFailed, markdownParseFailure, MAX_ESTIMATED_BLOCKS, MAX_LINES, MAX_MARKDOWN_CHARS } from "../index";
import { startsTaskItem } from "../adapter";
import { makeEditor, paste } from "./clipboard-harness";
import { cpuNow } from "@/test/cpu-time";

// Large and adversarial documents (ALY-143.10; AC-16, AC-17, NFR-02, D-23). Every shape ends in a fixed point or in the
// parse-failure state (the original kept, the editor read-only), within a CPU time cap that the
// quadratic versions of these shapes exceed by far.
//
// MEASURED parse + write cost of 250,000 characters through the adapter (v2 KB preset, jsdom). BEFORE the root fix the cost
// was quadratic in the BLOCK count (the library's task list tokenizer split the whole remaining source at every top-level
// block; adapter.ts `startsTaskItem` now tests the first non-blank line instead):
//   `a\n\n` 83k blocks 146 s | `> a\n\n` 91 s | `# a\n` 53 s | `---\n` 104 s | ```\n\n 48 s | `a\r\r` minutes
//   "```\n```\n" x160 KB 20.7 s | `~~~\n~~~\n` 21 s | `a\n===\n` x160 KB 7.9 s | "```\nx\n```\n" x130 KB 10.9 s
// AFTER the root fix, estimator disabled (so what remains is linear): `a\n\n` 1.8 s | `a\r\r` 1.8 s | `a\r\n\r\n` 1.0 s |
//   `# a\n` 1.7 s | `---\n` 0.65 s | `> a\n\n` 1.7 s | fence delimiters 0.6 s | setext 0.7 s | `- a\n` 2.9 s | `a\nb\n` 2.1 s |
//   `1. a\n` 1.5 s | `<hr>\n` 3.6 s | `- [ ] a\n` x31k 4.8 s | a fenced 100,000-line log 7 ms.
// The backstop (MAX_ESTIMATED_BLOCKS = 20,000 blocks or MAX_LINES = 25,000 non-blank lines outside fences) turns the flat
// shapes that stay over about 3 s into the "too-large" parse failure; the table of the "guarded shapes" test pins the
// outcome of each shape and a time cap.

// A hang must fail fast (and release the shared test lock): every test has an explicit budget.
vi.setConfig({ testTimeout: 120_000 });
const SETTLE_TIMEOUT = 60_000;

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

const editors: Editor[] = [];
const spies: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  for (const method of ["error", "warn", "log", "info", "debug"] as const) spies.push(vi.spyOn(console, method).mockImplementation(() => undefined));
});
// The measurements are synchronous: yield one macrotask after every test so the worker's RPC to the runner (60 s
// timeout) is never starved (same reason as kb-redos.test.ts).
afterEach(async () => {
  editors.splice(0).forEach((editor) => editor.destroy());
  spies.splice(0).forEach((spy) => spy.mockRestore());
  await yieldToEventLoop();
});

function build(content: string): Editor {
  const editor = new Editor({ extensions: buildEditorExtensions({ kbPolicy: true }), content });
  editors.push(editor);
  return editor;
}


type Outcome = "fixed-point" | "parse-failure" | "written-over-cap";

/**
 * The AC-17 end state of one document: either the parse-failure state (original returned, read-only, never an empty
 * body) or a fixed point (writing, parsing and writing again gives the same bytes).
 */
function settle(markdown: string): { outcome: Outcome; reason?: string } {
  const first = build(markdown);
  if (isMarkdownParseFailed(first)) {
    expect(first.isEditable).toBe(false);
    expect(getEditorMarkdown(first)).toBe(markdown);
    expect(getEditorMarkdown(first).trim()).not.toBe("");
    return { outcome: "parse-failure", reason: markdownParseFailure(first)?.reason };
  }
  const written = getEditorMarkdown(first);
  const second = build(written);
  if (written.length > MAX_MARKDOWN_CHARS) {
    // Escaping can grow a 200 KB input past the cap (`[` is written `\[`): reopening it is the parse-failure state,
    // with the written document kept as it is (named in the report as the known consequence of the 250,000 cap).
    expect(markdownParseFailure(second)).toEqual({ reason: "too-large", length: written.length });
    expect(second.isEditable).toBe(false);
    expect(getEditorMarkdown(second)).toBe(written);
    return { outcome: "written-over-cap" };
  }
  expect(isMarkdownParseFailed(second), "the written document must parse again").toBe(false);
  expect(getEditorMarkdown(second)).toBe(written);
  return { outcome: "fixed-point" };
}

const repeat = (unit: string) => (size: number) => unit.repeat(Math.max(1, Math.floor(size / unit.length)));
const SIZE = 200_000;

const HOSTILE_SHAPES: Array<[string, (size: number) => string]> = [
  ["a flood of `[](`", repeat("[](")],
  ["a flood of `[](` with text", repeat("[a](")],
  ["a flood of `![](`", repeat("![](")],
  ["a flood of `![a](`", repeat("![a](")],
  ["unclosed `[`", repeat("[")],
  ["unclosed `[a`", repeat("[a ")],
  ["a flood of `<`", repeat("<")],
  ["a flood of `<a `", repeat("<a ")],
  ["a flood of `<!--`", repeat("<!--")],
  ["a run of `*`", repeat("*")],
  ["a run of `_`", repeat("_")],
  ["a run of backticks", repeat("`")],
  ["a run of `~`", repeat("~")],
  ["alternating `*_`", repeat("*_")],
  ["`*a ` openers", repeat("*a ")],
  ["`**a ` openers", repeat("**a ")],
  ["`~~a ` openers", repeat("~~a ")],
  ["backtick openers of growing length", (n) => Array.from({ length: Math.floor(Math.sqrt(n)) }, (_, i) => "`".repeat(i + 1) + "a ").join("")],
  ["autolink openers `<http://`", repeat("<http://a ")],
  ["bare URLs", repeat("http://example.com/a ")],
  ["entities `&a`", repeat("&a")],
  ["one 200 KB line", (n) => "word ".repeat(n / 5)],
  ["one long word", (n) => "a".repeat(n)],
  ["nested quotes on one line", (n) => `${"> ".repeat(n / 2 / 10)}a\n`],
  ["a table of many rows", (n) => `| a | b |\n| --- | --- |\n${repeat("| 1 | 2 |\n")(n)}`],
  ["a table with many cells in a row", (n) => `| a |\n| --- |\n${repeat("| 1 ")(n)}|\n`],
  ["many adjacent reference definitions", repeat("[l]: https://e.com/a\n")],
  ["many distinct reference definitions", (n) => Array.from({ length: Math.floor(n / 28) }, (_, i) => `[l${i}]: https://e.com/${i}\n`).join("")],
  ["a long list", repeat("- a\n")],
  ["a long ordered list", repeat("1. a\n")],
  ["a long task list", repeat("- [ ] a\n")],
  ["an unclosed fence", (n) => `\`\`\`js\n${repeat("x\n")(n)}`],
  ["an unclosed `---`", (n) => `---\n${repeat("a: b\n")(n)}`],
  ["many soft breaks", repeat("a\nb\n")],
  ["many hard breaks", repeat("a  \n")],
  ["a code block of many lines", (n) => `    ${repeat("x\n    ")(n)}`],
  ["spaces after a definition", (n) => `[a]: https://example.com${" ".repeat(n)}x`],
  ["unclosed titles on many definition lines", repeat('[a]: x "\n')],
  ["spaces inside a paragraph", (n) => `a${" ".repeat(n)}b`],
  ["list markers on one line", repeat("- ")],
  ["quoted list markers on one line", repeat("> - ")],
  ["ordered list markers on one line", repeat("1. ")],
];

describe("every hostile 200 KB shape opens and saves in time, or is refused with the original kept (AC-17, NFR-02)", () => {
  it.each([...HOSTILE_SHAPES, ["a flood of backslashes", repeat("\\")] as const])("%s", (_name, shape) => {
    const markdown = shape(SIZE);
    const start = cpuNow();
    const editor = build(markdown);
    const written = getEditorMarkdown(editor);
    expect(cpuNow() - start).toBeLessThan(15_000); // the quadratic versions of these shapes took minutes
    if (isMarkdownParseFailed(editor)) {
      expect(editor.isEditable).toBe(false);
      expect(written).toBe(markdown);
    }
  }, SETTLE_TIMEOUT);
});

describe("deep nesting fails safely or settles (AC-16, AC-17)", () => {
  const DEEP: Array<[string, string]> = [
    ["10,000 nested `>`", `${"> ".repeat(10_000)}a\n`],
    ["10,000 `>` without spaces", `${">".repeat(10_000)}a\n`],
    ["100,000 nested `>` (about 200 KB)", `${"> ".repeat(100_000)}a\n`],
    ["400 nested list levels", Array.from({ length: 400 }, (_, i) => `${"  ".repeat(i)}- a\n`).join("")],
    ["300 nested ordered list levels", Array.from({ length: 300 }, (_, i) => `${"   ".repeat(i)}1. a\n`).join("")],
    ["alternating quote depths and list items", Array.from({ length: 500 }, (_, i) => `${"> ".repeat(i % 7)}- a\n\n`).join("")],
    ["10,000 unclosed `[`", `${"[".repeat(10_000)}a`],
    ["10,000 unclosed `*` openers", `${"*a ".repeat(10_000)}`],
    ["10,000 nested `**_` emphasis openers", `${"**_".repeat(10_000)}a`],
  ];
  it.each(DEEP)("%s", (_name, markdown) => {
    const start = cpuNow();
    const result = settle(markdown);
    expect(["fixed-point", "parse-failure"]).toContain(result.outcome);
    expect(cpuNow() - start).toBeLessThan(10_000);
  }, SETTLE_TIMEOUT);

  it("a stack overflow in the parser is the parse-failure state, original kept", () => {
    const markdown = `${"> ".repeat(100_000)}a\n`;
    const editor = build(markdown);
    if (isMarkdownParseFailed(editor)) {
      expect(markdownParseFailure(editor)?.reason).toBe("parse-error");
      expect(editor.isEditable).toBe(false);
      expect(getEditorMarkdown(editor)).toBe(markdown);
    } else {
      // The runtime had stack to spare: the document is a valid editor state that settles.
      expect(editor.isEditable).toBe(true);
      expect(settle(markdown).outcome).toBe("fixed-point");
    }
  }, SETTLE_TIMEOUT);
});

describe("the AC-17 synthesized documents", () => {
  const fixtureText = (corpus as { documents: Array<{ markdown: string }> }).documents.map((d) => d.markdown).join("\n\n");

  it("about 1 MB made by repeating repo fixtures is over the cap: parse-failure, original kept, read-only", () => {
    const megabyte = fixtureText.repeat(Math.ceil(1_000_000 / fixtureText.length));
    expect(megabyte.length).toBeGreaterThan(MAX_MARKDOWN_CHARS);
    const result = settle(megabyte);
    expect(result).toEqual({ outcome: "parse-failure", reason: "too-large" });
  }, SETTLE_TIMEOUT);

  it("a document of repeated fixtures just under the cap settles", () => {
    const text = fixtureText.repeat(Math.max(1, Math.floor(MAX_MARKDOWN_CHARS / (fixtureText.length + 2)))).slice(0, MAX_MARKDOWN_CHARS);
    expect(text.length).toBeLessThanOrEqual(MAX_MARKDOWN_CHARS);
    const start = cpuNow();
    expect(["fixed-point", "parse-failure"]).toContain(settle(text).outcome);
    expect(cpuNow() - start).toBeLessThan(30_000);
  }, SETTLE_TIMEOUT);

  it("a 5,000-item list is a fixed point", () => {
    const markdown = Array.from({ length: 5000 }, (_, i) => `- item ${i}\n`).join("");
    expect(settle(markdown).outcome).toBe("fixed-point");
  }, SETTLE_TIMEOUT);

  it("a 5,000-item ordered list and a 5,000-item task list are fixed points", () => {
    expect(settle(Array.from({ length: 5000 }, (_, i) => `${i + 1}. item\n`).join("")).outcome).toBe("fixed-point");
    expect(settle(Array.from({ length: 5000 }, (_, i) => `- [${i % 2 ? "x" : " "}] item ${i}\n`).join("")).outcome).toBe("fixed-point");
  }, SETTLE_TIMEOUT);

  it("one 200 KB line is a fixed point", () => {
    expect(settle(`${"word ".repeat(40_000)}\n`).outcome).toBe("fixed-point");
  }, SETTLE_TIMEOUT);

  it("an unclosed `---` and an unclosed fence settle", () => {
    expect(["fixed-point", "parse-failure"]).toContain(settle(`---\ntitle: a\n${"x: y\n".repeat(30_000)}`).outcome);
    expect(["fixed-point", "parse-failure"]).toContain(settle(`\`\`\`js\n${"x\n".repeat(90_000)}`).outcome);
  }, SETTLE_TIMEOUT);
});

describe("the 250,000-character cap (KB_MAX_MARKDOWN_CHARS)", () => {
  const SECRET = "secret-body-zq91";

  it("is the viewer's cap", () => {
    expect(MAX_MARKDOWN_CHARS).toBe(KB_MAX_MARKDOWN_CHARS);
  });

  it("250,001 characters are the too-large parse failure: original kept, read-only, never logged", () => {
    const original = `${SECRET} ${"a ".repeat(MAX_MARKDOWN_CHARS)}`.slice(0, MAX_MARKDOWN_CHARS + 1);
    const editor = build(original);
    expect(markdownParseFailure(editor)).toEqual({ reason: "too-large", length: MAX_MARKDOWN_CHARS + 1 });
    expect(editor.isEditable).toBe(false);
    expect(getEditorMarkdown(editor)).toBe(original);
    const logged = spies.flatMap((spy) => spy.mock.calls.map((call) => JSON.stringify(call))).join("\n");
    expect(logged).not.toContain(SECRET);
  }, SETTLE_TIMEOUT);

  it("exactly 250,000 characters are accepted", () => {
    const editor = build("word ".repeat(MAX_MARKDOWN_CHARS / 5));
    expect(isMarkdownParseFailed(editor)).toBe(false);
    expect(editor.isEditable).toBe(true);
  }, SETTLE_TIMEOUT);
});

describe("the root fix: the task list tokenizer does no whole-source work (NFR-02)", () => {
  const FRAGMENTS = ["- [ ] a", "- [x] b", "* [X] c", "+ [ ]d", "-  [ ]  e", "- [] f", "- [ ]", "  - [ ] g", "\t- [ ] h", "text", "", "   ", "- a", "1. [ ] x", "[ ] y", "> - [ ] q", "- [ ] \u2028z", "\r", "- [ ] w\r"];
  const stock = TaskList.config.markdownTokenizer as { tokenize: (src: string, tokens: unknown[], lexer: unknown) => unknown };
  const lexer = { inlineTokens: () => [], blockTokens: () => [] };

  it("startsTaskItem says exactly when the stock tokenizer returns a token (fuzz, 4,000 sources)", () => {
    let seed = 12345;
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    let starts = 0;
    for (let i = 0; i < 4000; i += 1) {
      const count = 1 + (next() % 5);
      const src = Array.from({ length: count }, () => FRAGMENTS[next() % FRAGMENTS.length]).join(next() % 4 === 0 ? "\n\n" : "\n");
      const stockStarts = stock.tokenize(src, [], lexer) !== undefined;
      if (stockStarts) starts += 1;
      expect(startsTaskItem(src), JSON.stringify(src)).toBe(stockStarts);
    }
    expect(starts).toBeGreaterThan(500);
  }, SETTLE_TIMEOUT);

  it("a document just under the backstop parses in a linear time (it took 8 to 25 s before the fix)", () => {
    for (const markdown of ["a\n\n".repeat(MAX_ESTIMATED_BLOCKS - 1), "a\r\r".repeat(MAX_ESTIMATED_BLOCKS - 1), "# a\n".repeat(MAX_ESTIMATED_BLOCKS - 1), "> a\n\n".repeat(MAX_ESTIMATED_BLOCKS - 1)]) {
      const start = cpuNow();
      const editor = build(markdown);
      expect(isMarkdownParseFailed(editor)).toBe(false);
      getEditorMarkdown(editor);
      expect(cpuNow() - start, JSON.stringify(markdown.slice(0, 6))).toBeLessThan(4000);
    }
  }, SETTLE_TIMEOUT);
});

describe("hostile shapes finish", () => {
  const shapes: Array<[string, string]> = [
    ["a\\r\\r x83,000", "a\r\r".repeat(83_000)],
    ["```/``` x19,999", "```\n```\n".repeat(19_999)],
    ["~~~/~~~ x19,999", "~~~\n~~~\n".repeat(19_999)],
    ["setext x19,999", "a\n===\n".repeat(19_999)],
    ["fence with a line x13,000", "```\nx\n```\n".repeat(13_000)],
  ];
  it.each(shapes)("%s: parsed or refused, in under 5 s, original kept when refused", (_name, markdown) => {
    const start = cpuNow();
    const editor = build(markdown);
    const written = getEditorMarkdown(editor);
    expect(cpuNow() - start).toBeLessThan(5000);
    if (isMarkdownParseFailed(editor)) expect(written).toBe(markdown);
  }, SETTLE_TIMEOUT);
});

describe("the block backstop", () => {
  it("estimates blocks and non-blank lines in one pass", () => {
    expect(estimateBlocks("")).toEqual({ blocks: 0, lines: 0 });
    expect(estimateBlocks("a\n\nb\n")).toEqual({ blocks: 2, lines: 2 });
    expect(estimateBlocks("a\nb\nc\n")).toEqual({ blocks: 1, lines: 3 });
    expect(estimateBlocks("# a\n# b\n---\n***\n")).toEqual({ blocks: 4, lines: 4 });
    expect(estimateBlocks("- a\n- b\n- c\n")).toEqual({ blocks: 1, lines: 3 });
    expect(estimateBlocks("a\r\n\r\nb\r\n")).toEqual({ blocks: 2, lines: 2 });
    expect(estimateBlocks("  \t\n a")).toEqual({ blocks: 1, lines: 1 });
  });

  it("a lone CR is a line break, like marked", () => {
    expect(estimateBlocks("a\r\rb\r")).toEqual({ blocks: 2, lines: 2 });
    expect(estimateBlocks("a\r\r".repeat(30_000))).toEqual({ blocks: 30_000, lines: 30_000 });
    expect(estimateBlocks("a\r\r".repeat(30_000))).toEqual(estimateBlocks("a\n\n".repeat(30_000)));
    expect(estimateBlocks("a\r\n\r\n".repeat(30_000))).toEqual(estimateBlocks("a\n\n".repeat(30_000)));
  });

  it("fence delimiters and setext underlines are block starts", () => {
    expect(estimateBlocks("```\n```\n```\n```\n")).toEqual({ blocks: 2, lines: 2 });
    expect(estimateBlocks("~~~\n~~~\n").blocks).toBe(1);
    expect(estimateBlocks("a\n===\nb\n===\n")).toEqual({ blocks: 4, lines: 4 });
    expect(estimateBlocks("a\n---\n").blocks).toBe(2);
    expect(estimateBlocks("```\nx\n```\n".repeat(13_000)).blocks).toBe(13_000);
  });

  it("the lines of a fence are not counted: a fenced log, YAML or a markdown sample is one block", () => {
    expect(estimateBlocks(`\`\`\`\n${"x\n".repeat(50_000)}\`\`\`\n`)).toEqual({ blocks: 1, lines: 1 });
    expect(estimateBlocks("```md\n# a\n---\n\nb\n\nc\n```\nafter\n")).toEqual({ blocks: 2, lines: 2 });
    expect(estimateBlocks(`\`\`\`\n${"x\n".repeat(50_000)}`)).toEqual({ blocks: 1, lines: 1 }); // unclosed
    expect(estimateBlocks("````\n```\nx\n```\n````\n").blocks).toBe(1); // a shorter fence does not close it
  });

  it("a fence needs at most three spaces of indent and no backtick in a backtick fence's info string", () => {
    expect(estimateBlocks("    ```\n    a\n\n    b\n").blocks).toBe(2);
    expect(estimateBlocks("```a`b\nx\n\ny\n\nz\n").blocks).toBe(3);
  });

  it(`more than ${MAX_ESTIMATED_BLOCKS} blocks are the too-large parse failure, ${MAX_ESTIMATED_BLOCKS} are parsed`, () => {
    const over = "a\n\n".repeat(MAX_ESTIMATED_BLOCKS + 1);
    expect(estimateBlocks(over).blocks).toBe(MAX_ESTIMATED_BLOCKS + 1);
    const failed = build(over);
    expect(markdownParseFailure(failed)).toEqual({ reason: "too-large", length: over.length });
    expect(failed.isEditable).toBe(false);
    expect(getEditorMarkdown(failed)).toBe(over);

    const at = "a\n\n".repeat(MAX_ESTIMATED_BLOCKS);
    expect(estimateBlocks(at).blocks).toBe(MAX_ESTIMATED_BLOCKS);
    const start = cpuNow();
    const parsed = build(at);
    expect(isMarkdownParseFailed(parsed)).toBe(false);
    expect(getEditorMarkdown(parsed)).toBe(at.trimEnd() + "\n");
    expect(cpuNow() - start).toBeLessThan(15_000);
  }, SETTLE_TIMEOUT);

  it(`more than ${MAX_LINES} non-blank lines are the too-large parse failure`, () => {
    const over = "a\n".repeat(MAX_LINES + 1);
    expect(markdownParseFailure(build(over))?.reason).toBe("too-large");
    expect(isMarkdownParseFailed(build("a\n".repeat(MAX_LINES - 1)))).toBe(false);
  }, SETTLE_TIMEOUT);

  it("a long fenced log is not refused", () => {
    const log = `\`\`\`\n${"2026-01-01 info line\n".repeat(11_000)}\`\`\`\n`;
    expect(log.length).toBeLessThan(MAX_MARKDOWN_CHARS);
    const editor = build(log);
    expect(isMarkdownParseFailed(editor)).toBe(false);
    expect(getEditorMarkdown(editor)).toBe(log);
  }, SETTLE_TIMEOUT);

  it("a realistic long page is not refused", () => {
    // 250 KB of 150-character paragraphs: about 1.6k blocks.
    const page = `${"word ".repeat(30).trim()}\n\n`.repeat(1600);
    expect(estimateBlocks(page).blocks).toBeLessThan(MAX_ESTIMATED_BLOCKS);
    expect(isMarkdownParseFailed(build(page))).toBe(false);
  }, SETTLE_TIMEOUT);
});

describe("a refused PARTIAL parse changes nothing", () => {
  const OVER_BLOCKS = "a\n\n".repeat(MAX_ESTIMATED_BLOCKS + 1);
  const OVER_CAP = "word ".repeat(MAX_MARKDOWN_CHARS / 5 + 1);
  const SOURCE = "# Title\n\nfirst paragraph\n\nsecond paragraph\n";

  it.each([["over the block backstop", OVER_BLOCKS], ["over the 250,000-character cap", OVER_CAP]])("select-all and paste %s keeps the document and the selection", (_name, text) => {
    const editor = makeEditor("kb", SOURCE);
    editors.push(editor);
    editor.commands.selectAll();
    const before = editor.state.selection.toJSON();
    const handled = paste(editor, text);
    expect(getEditorMarkdown(editor)).toBe(SOURCE);
    expect(editor.state.selection.toJSON()).toEqual(before);
    expect(editor.isEditable).toBe(true);
    expect(isMarkdownParseFailed(editor)).toBe(false);
    expect(handled).toBe(true);
  }, SETTLE_TIMEOUT);

  it.each([["insertContent", (e: Editor, text: string) => e.commands.insertContent(text)], ["insertContentAt", (e: Editor, text: string) => e.commands.insertContentAt({ from: 1, to: e.state.doc.content.size - 1 }, text)]] as const)(
    "%s with a refused string returns false and keeps the document",
    (_name, run) => {
      for (const text of [OVER_BLOCKS, OVER_CAP]) {
        const editor = build(SOURCE);
        editor.commands.selectAll();
        expect(run(editor, text)).toBe(false);
        expect(getEditorMarkdown(editor)).toBe(SOURCE);
      }
    },
    SETTLE_TIMEOUT,
  );

  it("the onParseFailure callback receives the refusal, marked partial, without the content", () => {
    const received: Array<{ reason: string; length: number; partial?: boolean }> = [];
    const editor = new Editor({
      extensions: [StarterKit, createMarkdownExtension({ stable: true, onParseFailure: (failure) => received.push(failure) })],
      content: SOURCE,
    });
    editors.push(editor);
    editor.commands.insertContent(OVER_BLOCKS);
    expect(received).toEqual([{ reason: "too-large", length: OVER_BLOCKS.trim().length, partial: true }]);
    expect(getEditorMarkdown(editor)).toBe(SOURCE);
  }, SETTLE_TIMEOUT);

  it("a normal paste and insert still work after a refused one", () => {
    const editor = build(SOURCE);
    paste(editor, OVER_CAP);
    editor.commands.insertContent(OVER_CAP);
    editor.commands.focus("end");
    expect(editor.commands.insertContent("**ok**")).toBe(true);
    expect(getEditorMarkdown(editor)).toContain("**ok**");
    paste(editor, "pasted *text*");
    expect(getEditorMarkdown(editor)).toContain("pasted *text*");
  }, SETTLE_TIMEOUT);
});

// Flat 250 KB shapes through the adapter, end to end (v2 KB preset, jsdom, one run). "refused" is the too-large failure
// in under 0.1 s; "parsed" shapes take 0.1 to 2.5 s and are capped here at 6 s.
const SHAPES_250K: Array<[string, string, "refused" | "parsed"]> = [
  ["a\\n\\n", "a\n\n", "refused"],
  ["> a\\n\\n", "> a\n\n", "refused"],
  ["# a\\n", "# a\n", "refused"],
  ["---\\n", "---\n", "refused"],
  ["- a\\n", "- a\n", "refused"],
  ["| a |\\n", "| a |\n", "refused"],
  ["1. a\\n", "1. a\n", "refused"],
  ["- [ ] a\\n", "- [ ] a\n", "refused"],
  ["a\\nb\\n", "a\nb\n", "refused"],
  ["[x]: y\\n", "[x]: y\n", "refused"],
  ["<hr>\\n", "<hr>\n", "refused"],
  ["```\\n\\n", "```\n\n", "refused"],
  ["![](", "![](", "parsed"],
  ["a\\r\\r (lone CR)", "a\r\r", "refused"],
  ["a\\r\\n\\r\\n", "a\r\n\r\n", "refused"],
  ["```\\n```\\n", "```\n```\n", "refused"],
  ["~~~\\n~~~\\n", "~~~\n~~~\n", "refused"],
  ["a\\n===\\n (setext)", "a\n===\n", "refused"],
  ["```\\nx\\n```\\n", "```\nx\n```\n", "refused"],
  ["a fenced log of 50,000 lines", "```\n" + "line\n".repeat(49_900) + "```\n", "parsed"],
  ["150-char paragraphs", `${"word ".repeat(30).trim()}\n\n`, "parsed"],
  ["60-char paragraphs", `${"word ".repeat(12).trim()}\n\n`, "parsed"],
  ["## 40 / 100-char pairs", `## ${"word ".repeat(8).trim()}\n\n${"word ".repeat(20).trim()}\n\n`, "parsed"],
];

describe("guarded shapes: 250 KB end to end stays under the time cap (NFR-02)", () => {
  it.each(SHAPES_250K)("%s", (_name, unit, expected) => {
    const markdown = unit.repeat(Math.floor(MAX_MARKDOWN_CHARS / unit.length));
    const start = cpuNow();
    const editor = build(markdown);
    const written = getEditorMarkdown(editor);
    const elapsed = cpuNow() - start;
    expect(isMarkdownParseFailed(editor)).toBe(expected === "refused");
    if (expected === "refused") {
      expect(written).toBe(markdown);
      expect(editor.isEditable).toBe(false);
    }
    expect(elapsed, `${elapsed.toFixed(0)} ms`).toBeLessThan(6000);
  }, SETTLE_TIMEOUT);
});
