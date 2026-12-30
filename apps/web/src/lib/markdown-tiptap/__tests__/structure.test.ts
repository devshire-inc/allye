import { Editor } from "@tiptap/core";
import type { JSONContent } from "@tiptap/core";
import Highlight from "@tiptap/extension-highlight";
import Subscript from "@tiptap/extension-subscript";
import Superscript from "@tiptap/extension-superscript";
import Underline from "@tiptap/extension-underline";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getKbBlockExtensions } from "@/components/kb/editor/blocks";
import { buildEditorExtensions } from "@v2/patterns/editor/schema/extensions";
import { legacy } from "./legacy-oracle";

import { createMarkdownExtension, getEditorMarkdown } from "../index";
import { calloutOf, frontMatterMarkdown, markupOfRaw, matchFrontMatter, mermaidMarkdown, fenceMarkdown, setextMarkdown } from "../structure";
import { cpuNow } from "@/test/cpu-time";

// Front matter, fences, Mermaid, callouts, breaks, setext headings and thematic breaks (ALY-143.6; AC-08, AC-11, AC-14,
// BR-02, D-09, D-10, D-12, NFR-02). Every expectation is the frozen golden or, for inputs the golden does not hold, the
// output of the old engine itself (it still ships next to the new one, D-15). The few places where the new engine
// deliberately differs from an un-goldened quirk of the old one are listed and asserted on their own.

// A hang must fail fast (and release the shared test lock): every test here has a 30 s budget.
vi.setConfig({ testTimeout: 30_000 });

const editors: Editor[] = [];
afterEach(() => editors.splice(0).forEach((editor) => editor.destroy()));

const PRESET_FLAGS = [true, false] as const; // kbPolicy: kb preset, base preset

function build(content: string | JSONContent, kbPolicy: boolean): Editor {
  const editor = new Editor({ extensions: buildEditorExtensions({ kbPolicy }), content });
  editors.push(editor);
  return editor;
}

const next = (markdown: string, kbPolicy = true): string => getEditorMarkdown(build(markdown, kbPolicy));

/** The Markdown of a document built from JSON (what an edit or a paste would hold), through the new engine. */
const fromJson = (doc: JSONContent, kbPolicy = true): string => getEditorMarkdown(build(doc, kbPolicy));
const docOf = (...content: JSONContent[]): JSONContent => ({ type: "doc", content });
const textOf = (text: string): JSONContent => ({ type: "text", text });

// ---- the golden cases of this task -----------------------------------------------------------------------------------

// ---- D-09: front matter ----------------------------------------------------------------------------------------------

describe("front matter (D-09)", () => {
  it.each(PRESET_FLAGS)("is a kbFrontMatter node that holds the lines verbatim (kb: %s)", (kb) => {
    const editor = build("---\ntitle: Runbook\ntags: [ops, deploy]\n---\n\n# Runbook\n", kb);
    const [first, second] = editor.getJSON().content ?? [];
    expect(first).toEqual({ type: "kbFrontMatter", content: [{ type: "text", text: "title: Runbook\ntags: [ops, deploy]" }] });
    expect(second.type).toBe("heading");
  });

  it("closes only on a line that is `---`: a block closed by `...` is what the old library made of it, not front matter", () => {
    const markdown = "---\na\n...\n\nText\n";
    expect(build(markdown, true).getJSON().content?.[0].type).not.toBe("kbFrontMatter");
    expect(next(markdown)).toBe("---\n\na\n...\n\nText\n");
    expect(next(markdown)).toBe(legacy(markdown));
  });

  it("an unclosed opener is a thematic break, not front matter", () => {
    expect(build("---\nunclosed\n\ntext\n", true).getJSON().content?.[0].type).toBe("horizontalRule");
    expect(next("---\nunclosed\n\ntext\n")).toBe(legacy("---\nunclosed\n\ntext\n"));
  });

  it("is recognized only at the very start of the document, not at the start of a nested block", () => {
    for (const nested of ["> ---\n> a\n> ---\n", "- ---\n  a\n  ---\n", "text\n\n---\na\n---\n", "\n---\na\n---\n", "    ---\na\n---\n"]) {
      const json = JSON.stringify(build(nested, true).getJSON());
      expect(json, nested).not.toContain("kbFrontMatter");
    }
  });

  it("takes an opener with up to three spaces and a closer with any indentation and trailing blanks, as the old rule did", () => {
    for (const markdown of ["   ---\na\n   ---\nb\n", "---  \na\n---   \nb\n", "---\na\n\t---\nb\n"]) {
      expect(JSON.stringify(build(markdown, true).getJSON().content?.[0]), markdown).toContain("kbFrontMatter");
      expect(next(markdown), markdown).toBe(legacy(markdown));
    }
  });

  it("keeps blank lines, markdown-looking lines and other dashes inside the body", () => {
    for (const markdown of ["---\na: 1\n\n\nb: 2\n---\n\n# H\n", "---\n# heading\n---\n", "---\nA\n----\nB\n---\n", "---\ntitle: <b>x</b> &amp; [a](b)\n---\n"]) {
      expect(next(markdown), markdown).toBe(markdown);
      expect(next(markdown), markdown).toBe(legacy(markdown));
    }
  });

  it("an empty block and two in a row", () => {
    expect(next("---\n---\n")).toBe("---\n---\n");
    expect(next("---\n---\n---\n")).toBe(legacy("---\n---\n---\n"));
    expect(next("---\na\n---\n---\nb\n---\n")).toBe(legacy("---\na\n---\n---\nb\n---\n"));
  });

  it("CRLF and lone CR are normalized, a BOM is not front matter (the golden)", () => {
    expect(next("---\r\na: b\r\n---\r\ntext\r\n")).toBe("---\na: b\n---\n\ntext\n");
    expect(next("---\ra: b\r---\rtext\r")).toBe(legacy("---\ra: b\r---\rtext\r"));
    expect(next("﻿---\na\n---\n")).toBe(legacy("﻿---\na\n---\n"));
  });

  it.each(PRESET_FLAGS)("node text can never inject a closer line (kb: %s)", (kb) => {
    const doc = docOf({ type: "kbFrontMatter", content: [textOf("a: 1\n---\nb: 2\n  ---  \nc: 3")] }, { type: "paragraph", content: [textOf("Body")] });
    const written = fromJson(doc, kb);
    expect(written).toBe("---\na: 1\nb: 2\nc: 3\n---\n\nBody\n");
    // The written text parses back to one front matter block holding the same three lines.
    const again = build(written, kb).getJSON().content?.[0];
    expect(again).toEqual({ type: "kbFrontMatter", content: [{ type: "text", text: "a: 1\nb: 2\nc: 3" }] });
  });

  it("the matcher: body, raw and the unclosed cases", () => {
    expect(matchFrontMatter("---\na: 1\n---\n\nrest")).toEqual({ raw: "---\na: 1\n---\n\n", text: "a: 1" });
    expect(matchFrontMatter("---\n---")).toEqual({ raw: "---\n---", text: "" });
    expect(matchFrontMatter("---\n\n---\n")).toEqual({ raw: "---\n\n---\n", text: "" });
    expect(matchFrontMatter("---\na\n")).toBeUndefined();
    expect(matchFrontMatter("---")).toBeUndefined();
    expect(matchFrontMatter("--- x\na\n---\n")).toBeUndefined();
    expect(matchFrontMatter("----\na\n---\n")).toBeUndefined();
    expect(matchFrontMatter("\t---\na\n---\n")).toBeUndefined();
    expect(frontMatterMarkdown({ type: "kbFrontMatter" })).toBe("---\n---");
  });
});

// ---- D-10: fences ----------------------------------------------------------------------------------------------------

describe("fences (D-10)", () => {
  const FENCES = [
    "```\ncode\n```\n",
    "~~~sh\nnpm run build\n~~~\n",
    "````markdown\nExample:\n\n```js\nlet a = 1;\n```\n\nEnd.\n````\n",
    "~~~~\na ~~~ b\n~~~~\n",
    "- item\n\n  ```js\n  a\n  ```\n",
    "> ```\n> a\n> ```\n",
    "```js\nline1\n\n\nline4\n```\n",
    "```\n```\n",
    "```\nunclosed\n",
    "    indented\n    code\n",
    "``` js title=x\ncode\n```\n",
    " ```js\nx\n ```\n",
    "  ~~~\nx\n  ~~~\n",
  ];

  it.each(FENCES)("%j writes the bytes of the old engine", (markdown) => {
    for (const kb of PRESET_FLAGS) expect(next(markdown, kb)).toBe(legacy(markdown, kb));
  });

  it("keeps the marker and the length of the opening line in the `fence` attribute", () => {
    const code = (markdown: string) => build(markdown, true).getJSON().content?.[0];
    expect(code("~~~sh\nx\n~~~\n")).toMatchObject({ type: "codeBlock", attrs: { language: "sh", fence: "~~~" } });
    expect(code("`````\nx\n`````\n")).toMatchObject({ attrs: { fence: "`````" } });
    expect(code("```js\nx\n```\n")?.attrs?.fence ?? null).toBeNull();
    expect(code("    x\n")?.attrs?.fence ?? null).toBeNull();
  });

  it("only the first word of the info string is the language", () => {
    expect(build("``` js title=x\nc\n```\n", true).getJSON().content?.[0].attrs?.language).toBe("js");
  });

  it("always outgrows the content, whatever the stored marker", () => {
    expect(fenceMarkdown({ type: "codeBlock", attrs: { fence: "```" }, content: [textOf("a ```` b")] })).toBe("`````\na ```` b\n`````");
    expect(fenceMarkdown({ type: "codeBlock", attrs: { fence: "~~~" }, content: [textOf("~~~~ and ```")] })).toBe("~~~~~\n~~~~ and ```\n~~~~~");
    expect(fenceMarkdown({ type: "codeBlock", attrs: { fence: "~~~~~~", language: "ts" }, content: [textOf("x")] })).toBe("~~~~~~ts\nx\n~~~~~~");
    expect(fenceMarkdown({ type: "codeBlock" })).toBe("```\n```");
  });

  it("an attribute outside the allowlist falls back to the default fence (D-22)", () => {
    for (const fence of ["```\n# injected", "`", "~~`", "<script>", 3, null]) {
      const written = fromJson(docOf({ type: "codeBlock", attrs: { fence, language: null }, content: [textOf("x")] }));
      expect(written, String(fence)).toBe("```\nx\n```\n");
    }
  });

  it("the language never breaks the fence line, and the output parses back to the same structure", () => {
    const shape = (markdown: string) => JSON.stringify(build(markdown, true).getJSON().content?.map((node) => node.type));
    for (const info of ["a&#96;b", "a&#10;b", "a&#x60;"]) {
      const markdown = `\`\`\`${info}\n# h\n- x\n\`\`\`\n`;
      const written = next(markdown);
      expect(written, info).not.toMatch(/^```[^\n]*`/);
      expect(shape(written), info).toBe(shape(markdown));
      expect(shape(written), info).toBe('["codeBlock"]');
      expect(next(written), info).toBe(written);
    }
    expect(next("```a&#10;b\nx\n```\n")).toBe("```a\nx\n```\n");
  });

  it("hostile JSON `language` falls back to none, in both writers", () => {
    for (const language of ["a`b", "a\n# h", "a b", "a\u2028b", "a\u0000", "```", 3, {}]) {
      const written = fromJson(docOf({ type: "codeBlock", attrs: { language }, content: [textOf("x")] }));
      expect(written, String(language)).toBe("```\nx\n```\n");
      expect(fenceMarkdown({ type: "codeBlock", attrs: { language }, content: [textOf("x")] }), String(language)).toBe("```\nx\n```");
    }
    expect(fromJson(docOf({ type: "codeBlock", attrs: { language: "c++" }, content: [textOf("x")] }))).toBe("```c++\nx\n```\n");
  });

  it("a `__proto__` info string is plain data", () => {
    const written = next("```__proto__\nx\n```\n");
    expect(written).toBe("```__proto__\nx\n```\n");
  });
});

// ---- AC-11: Mermaid --------------------------------------------------------------------------------------------------

describe("Mermaid fences (AC-11, D-10)", () => {
  const CASES = [
    "```mermaid\ngraph TD\n  A --> B\n```\n",
    "~~~mermaid\ngraph\n~~~\n",
    "```mermaid theme=dark\ngraph TD\n  A --> B\n```\n",
    "```mermaid\n```\n",
    "```mermaid\n\n```\n",
    "```mermaid\ngraph\n\n```\n",
    '````mermaid\ngraph TD\n  A["```"] --> B\n````\n',
    '`````mermaid\ngraph TD\n  A["````"] --> B\n`````\n',
    "- a\n\n  ```mermaid\n  graph TD\n  ```\n",
    "> ```mermaid\n> graph\n> ```\n",
    "```Mermaid\nx\n```\n",
    "```mermaid2\nx\n```\n",
  ];

  it.each(CASES)("%j writes the bytes of the old engine", (markdown) => {
    for (const kb of PRESET_FLAGS) expect(next(markdown, kb)).toBe(legacy(markdown, kb));
  });

  it("only a fence whose first info word is exactly `mermaid` is the node (the others stay code blocks)", () => {
    const type = (markdown: string) => build(markdown, true).getJSON().content?.[0].type;
    expect(type("```mermaid\nx\n```\n")).toBe("kbMermaid");
    expect(type("~~~mermaid theme=dark\nx\n~~~\n")).toBe("kbMermaid");
    expect(type("```Mermaid\nx\n```\n")).toBe("codeBlock");
    expect(type("```mermaid2\nx\n```\n")).toBe("codeBlock");
    expect(type("    mermaid\n")).toBe("codeBlock");
  });

  it("inside a list the node is a list item child", () => {
    const list = build("- a\n\n  ```mermaid\n  graph TD\n  ```\n", true).getJSON().content?.[0];
    expect(JSON.stringify(list)).toContain('"kbMermaid"');
  });

  it("the writer always outgrows the diagram and always uses backticks", () => {
    expect(mermaidMarkdown({ type: "kbMermaid", content: [textOf("a ``` b")] })).toBe("````mermaid\na ``` b\n````");
    expect(mermaidMarkdown({ type: "kbMermaid" })).toBe("```mermaid\n```");
  });

  it("the v1 KB blocks module claims the fence too (the same hooks, no v2 node view)", () => {
    const editor = new Editor({
      extensions: [StarterKit.configure({ link: false, code: false, underline: false }), Underline, Highlight, Subscript, Superscript, createMarkdownExtension({ stable: true, finalNewline: "follow-input" }), ...getKbBlockExtensions()],
      content: "~~~mermaid theme=dark\ngraph TD\n~~~\n",
    });
    editors.push(editor);
    expect(editor.getJSON().content?.[0].type).toBe("kbMermaid");
    expect(getEditorMarkdown(editor)).toBe("```mermaid\ngraph TD\n```\n");
  });
});

// ---- callouts --------------------------------------------------------------------------------------------------------

describe("callouts (AC-08, AC-14)", () => {
  const CASES = [
    "> [!NOTE]\n> a\n",
    "> [!NOTE]\n",
    "> [!NOTE]  \n> a\n",
    "> [!NOTE] text\n",
    "> \\[!NOTE\\]\n> a\n",
    "> [!NOTE]\n>\n> a\n",
    "> [!NOTE]\n> a\n>\n> - b\n> - c\n>\n> ```\n> code\n> ```\n",
    "> [!FOO]\n> a\n",
    "> a\n> [!NOTE]\n",
    "> # H\n> [!NOTE]\n",
    "> [!NOTE]\n> > [!TIP]\n> > in\n",
    "- a\n  > [!NOTE]\n  > b\n",
    "> [!NOTE]\n> a  \n> b\n",
    "> [!NOTE]\n> [x](http://a)\n",
    "> [!NOTE]\n> `code`\n",
    "> [!NOTE]\n> a\\\n> b\n",
    "> [!IMPORTANT]\n> Read first.\n\n> plain quote\n",
    "> [!caution]\n> lower\n",
  ];

  it.each(CASES)("%j writes the bytes of the old engine", (markdown) => {
    for (const kb of PRESET_FLAGS) expect(next(markdown, kb)).toBe(legacy(markdown, kb));
  });

  it("the kind is lower-cased and an unknown kind is an ordinary quote", () => {
    const first = (markdown: string) => build(markdown, true).getJSON().content?.[0];
    expect(first("> [!TIP]\n> a\n")).toMatchObject({ type: "kbCallout", attrs: { kind: "tip" } });
    expect(first("> [!Warning]\n> a\n")).toMatchObject({ type: "kbCallout", attrs: { kind: "warning" } });
    expect(first("> [!FOO]\n> a\n")?.type).toBe("blockquote");
    expect(first("> a\n> [!NOTE]\n")?.type).toBe("blockquote");
  });

  it("the marker is removed from the body, and a paragraph left empty is dropped", () => {
    expect(build("> [!NOTE]\n> a\n", true).getJSON().content?.[0].content).toMatchObject([{ type: "paragraph", content: [{ type: "text", text: "a" }] }]);
    expect(JSON.stringify(build("> [!NOTE]\n", true).getJSON().content?.[0].content)).not.toContain("NOTE");
  });

  it("the kind attribute is allowlisted when written", () => {
    const written = fromJson(docOf({ type: "kbCallout", attrs: { kind: "note]\n> injected" }, content: [{ type: "paragraph", content: [textOf("a")] }] }));
    expect(written).toBe("> [!NOTE]\n> a\n");
  });

  it("the matcher keeps the body tokens it does not touch", () => {
    const token = { type: "blockquote", raw: "", tokens: [{ type: "paragraph", raw: "", tokens: [{ type: "text", raw: "[!NOTE]\nbody", text: "[!NOTE]\nbody" }] }, { type: "code", raw: "", text: "x" }] };
    expect(calloutOf(token)).toMatchObject({ kind: "note", tokens: [{ type: "paragraph", tokens: [{ type: "text", text: "body" }] }, { type: "code" }] });
    expect(calloutOf({ ...token, tokens: [{ type: "heading", raw: "" }] })).toBeUndefined();
  });
});

// ---- D-12: breaks, setext headings, thematic breaks -------------------------------------------------------------------

describe("breaks, setext headings and thematic breaks (D-12)", () => {
  const CASES = [
    "a  \nb\n",
    "a\\\nb\n",
    "a\nb\n",
    "a \nb\n",
    "a\n b\n",
    "a   \n   b\n",
    "a  \n",
    "a\\\n",
    "a  \n  \nb\n",
    "a\n*b*\n",
    "*a\nb*\n",
    "[a\nb](http://x)\n",
    "H\nI\n===\n",
    "H  \nI\n---\n",
    "H\n=\n",
    "Hello **w**\n===\n",
    "`c`\n---\n",
    "# H  \n",
    "a\tb\n",
    "a    b  c\n",
    "a b  \n  c d\n",
    "a\n\tb\n",
    "***\n",
    "___\n",
    "- - -\n",
    "* * *\n",
    "_ _ _\n",
    "*****\n",
    "- - - - -\n",
    "a\n***\nb\n",
    "a\n---\nb\n",
    "* * *\n* * *\n",
    "  ***\n",
    "- a\n\n***\n",
    "> ***\n",
    "text\n___\n",
  ];

  it.each(CASES)("%j writes the bytes of the old engine", (markdown) => {
    for (const kb of PRESET_FLAGS) expect(next(markdown, kb)).toBe(legacy(markdown, kb));
  });

  it("a source line break inside a paragraph is a soft break node and is written as a newline", () => {
    const paragraph = build("a\nb\n", true).getJSON().content?.[0];
    expect(paragraph?.content).toEqual([{ type: "text", text: "a" }, { type: "hardBreak", attrs: { soft: true } }, { type: "text", text: "b" }]);
    expect(next("a\nb\n")).toBe("a\nb\n");
  });

  it("a hard break is a plain break written as a backslash, and nothing at the end of its block", () => {
    expect(next("a  \nb\n")).toBe("a\\\nb\n");
    expect(fromJson(docOf({ type: "paragraph", content: [textOf("a"), { type: "hardBreak" }] }))).toBe("a\n");
    expect(fromJson(docOf({ type: "paragraph", content: [textOf("a"), { type: "hardBreak" }, { type: "hardBreak" }, textOf("b")] }))).toBe("a\\\n\\\nb\n");
  });

  it("setext and thematic-break markup is kept through attributes, and allowlisted when written", () => {
    expect(build("Title\n=====\n", true).getJSON().content?.[0]).toMatchObject({ type: "heading", attrs: { level: 1, setext: "=" } });
    expect(build("Sub\n---\n", true).getJSON().content?.[0]).toMatchObject({ attrs: { level: 2, setext: "-" } });
    expect(build("# Title\n", true).getJSON().content?.[0].attrs?.setext ?? null).toBeNull();
    expect(build("***\n", true).getJSON().content?.[0]).toMatchObject({ type: "horizontalRule", attrs: { markup: "***" } });
    expect(build("- - -\n", true).getJSON().content?.[0].attrs?.markup ?? null).toBeNull();
    const heading = (setext: unknown, level = 1) => docOf({ type: "heading", attrs: { level, setext }, content: [textOf("T")] });
    expect(fromJson(heading("=\n# x"))).toBe("# T\n");
    expect(fromJson(heading("-"))).toBe("# T\n"); // a level-1 heading cannot be underlined with dashes
    expect(fromJson(heading("-", 2))).toBe("T\n---\n");
    expect(fromJson(docOf({ type: "horizontalRule", attrs: { markup: "***\n# x" } }))).toBe("---\n");
    expect(fromJson(docOf({ type: "horizontalRule", attrs: { markup: "*_*" } }))).toBe("---\n");
  });

  it("the helpers", () => {
    expect(markupOfRaw("- - -\n")).toBeNull();
    expect(markupOfRaw("* * *\n")).toBe("***");
    expect(markupOfRaw("_____\n\n")).toBe("_____");
    expect(setextMarkdown("ab\ncd", "=")).toBe("ab\ncd\n===");
    expect(setextMarkdown("a long title", "-")).toBe("a long title\n------------");
  });
});

// ---- deliberate differences from un-goldened quirks of the old engine -----------------------------------------------------

describe("where the new engine keeps what the old one corrupted (no silent data loss, BR-02)", () => {
  it("a callout body that starts with emphasis keeps its marks (the old engine wrote `**x*`)", () => {
    expect(next("> [!NOTE]\n> *x*\n")).toBe("> [!NOTE]\n> *x*\n");
    expect(next("> [!NOTE]*x*\n")).toBe("> [!NOTE]\n> *x*\n");
  });

  it("a newline after emphasis stays a space (the old engine glued the words)", () => {
    expect(next("*a*\nb\n")).toBe("*a* b\n");
  });

  it("a text line that looks like a block opener stays escaped after a soft break (the old engine wrote a list or a heading)", () => {
    expect(next("line one\n1\\. two\n")).toBe("line one\n1\\. two\n");
    expect(next("a\n\\# b\n")).toBe("a\n\\# b\n");
  });

  it("a block that starts like front matter inside a quote is a thematic break, not a node (D-09: document start only)", () => {
    expect(next("> ---\n> a\n> ---\n")).toBe("> ---\n>\n> a\n> ---\n");
  });

  it("marks around a hard break are closed and reopened by the library (the same document)", () => {
    expect(next("**a  \nb**\n")).toBe("**a**\\\n**b**\n");
  });
});

// ---- NFR-02: every tokenizer is linear -------------------------------------------------------------------------------------

/**
 * Same method as kb-redos.test.ts: only LINEARITY is asserted. The same shape is parsed and written at N and 10N (best of
 * a few runs) and 10N must not cost more than `FACTOR * t(N) + FLOOR`; a quadratic scan costs about 100x at 10x the input.
 */
const FACTOR = 40;
const FLOOR_MS = 1500;
const RUNS = 3;
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

function measure(fn: () => unknown): number {
  const start = cpuNow();
  fn();
  return cpuNow() - start;
}

async function expectLinear(shape: (size: number) => string, size: number): Promise<void> {
  const run = (n: number) => () => {
    const editor = build(shape(n), true);
    return getEditorMarkdown(editor);
  };
  run(Math.max(1000, size / 10))(); // warm up
  await yieldToEventLoop();
  let small = Infinity;
  for (let i = 0; i < RUNS; i += 1) {
    small = Math.min(small, measure(run(size)));
    await yieldToEventLoop();
  }
  const bound = FACTOR * small + FLOOR_MS;
  const large = run(size * 10);
  let best = Infinity;
  for (let i = 0; i < RUNS && best > bound; i += 1) {
    best = Math.min(best, measure(large));
    await yieldToEventLoop();
  }
  expect(best, `t(${size})=${small.toFixed(0)}ms t(${size * 10})=${best.toFixed(0)}ms bound=${bound.toFixed(0)}ms`).toBeLessThanOrEqual(bound);
}

const repeat = (unit: string) => (size: number) => unit.repeat(Math.max(1, Math.floor(size / unit.length)));

const SHAPES: Array<[string, (size: number) => string]> = [
  ["unclosed front matter", (n) => `---\n${repeat("a: b\n")(n)}`],
  ["unclosed front matter of blank lines", (n) => `---${"\n".repeat(n)}`],
  ["front matter with a late closer", (n) => `---\n${repeat("a: b\n")(n)}---\nbody\n`],
  ["unclosed fence", (n) => `\`\`\`js\n${repeat("x\n")(n)}`],
  ["unclosed tilde fence", (n) => `~~~\n${repeat("x\n")(n)}`],
  ["unclosed Mermaid fence", (n) => `\`\`\`mermaid\n${repeat("A-->B\n")(n)}`],
  ["many opening fences", (n) => repeat("```a\n")(n)],
  ["a long backtick run in a fence", (n) => `\`\`\`\n${"`".repeat(n)}\n\`\`\``],
  ["unclosed callout", (n) => `> [!NOTE]\n${repeat("> x\n")(n)}`],
  ["many callout markers", (n) => repeat("> [!NOTE]\n")(n)],
  ["a callout marker followed by blanks", (n) => `> [!NOTE]${" ".repeat(n)}x`],
  ["hard breaks", (n) => repeat("a  \n")(n)],
  ["soft breaks", (n) => repeat("a\nb\n")(n)],
  ["a newline between blanks", (n) => `a${" ".repeat(n / 2)}\n${" ".repeat(n / 2)}b`],
  ["whitespace runs", (n) => `a${" \t".repeat(Math.floor(n / 2))}b`],
  ["soft breaks inside emphasis", (n) => `*${repeat("a\n")(n)}*`],
];

// Documents made of tens of thousands of BLOCKS are super-linear in the library's own parse (a plain paragraph list
// shows the same curve), not in these rules, so they are bounded by a completion budget at a size they finish in.
const BLOCK_SHAPES: Array<[string, (size: number) => string]> = [
  ["front matter whose body is dash runs", (n) => `---\n${repeat("----\n")(n)}`],
  ["many empty fences", (n) => repeat("```\n```\n")(n)],
  ["many Mermaid fences", (n) => repeat("```mermaid\nA\n```\n\n")(n)],
  ["many separate callouts", (n) => repeat("> [!TIP]\n> a\n\n")(n)],
  ["thematic breaks", (n) => repeat("- - -\n\n")(n)],
  ["adjacent thematic breaks", (n) => repeat("***\n")(n)],
  ["setext underlines", (n) => repeat("a\n---\n")(n)],
];

describe("every structure rule is linear on ~200 KB adversarial input (NFR-02)", () => {
  for (const [name, shape] of SHAPES) {
    it(name, async () => {
      await expectLinear(shape, 20_000);
    }, 180_000);
  }

  it.each(SHAPES)("%s: a 200 KB document finishes", (_name, shape) => {
    const start = cpuNow();
    getEditorMarkdown(build(shape(200_000), true));
    expect(cpuNow() - start).toBeLessThan(10_000);
  }, 180_000);

  it.each(BLOCK_SHAPES)("%s: a 16 KB document finishes", (_name, shape) => {
    const start = cpuNow();
    getEditorMarkdown(build(shape(16_000), true));
    expect(cpuNow() - start).toBeLessThan(10_000);
  }, 180_000);
});
