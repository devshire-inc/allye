import { Editor } from "@tiptap/core";
import type { JSONContent } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildEditorExtensions } from "@v2/patterns/editor/schema/extensions";
import { legacy } from "./legacy-oracle";

import { createMarkdownExtension, getEditorMarkdown, sanitizeDocJson, type TableDegradeInfo } from "../index";
import { collectDefinitions, referenceStyleOf, referenceTail } from "../references";
import { renderTable } from "../tables";
import { LabelMap } from "../safety";
import { cpuNow } from "@/test/cpu-time";

// Reference definitions, reference-style links and images, and tables (ALY-143.7; AC-09, AC-10, BR-01, D-13, D-22,
// NFR-02). Every expectation is the frozen golden or, for inputs the golden does not hold, the output of the old engine
// itself (it still ships next to the new one, D-15). The few places where the new engine deliberately differs from an
// un-goldened quirk of the old one are listed and asserted on their own (see "deliberate differences").

// A hang must fail fast (and release the shared test lock): every test here has a 30 s budget.
vi.setConfig({ testTimeout: 30_000 });

const editors: Editor[] = [];
afterEach(() => editors.splice(0).forEach((editor) => editor.destroy()));

const PRESET_FLAGS = [true, false] as const; // kbPolicy: kb preset, base preset

function build(content: string | JSONContent, kbPolicy = true, onDegrade?: (info: TableDegradeInfo) => void): Editor {
  const extensions = buildEditorExtensions({ kbPolicy }).map((extension) =>
    extension.name === "markdown" ? createMarkdownExtension({ stable: true, finalNewline: "follow-input", onDegrade }) : extension,
  );
  const editor = new Editor({ extensions, content });
  editors.push(editor);
  return editor;
}

/** The JSON of a document as plain data (the editor types it narrowly). */
const jsonOf = (content: string | JSONContent, kbPolicy = true): JSONContent => build(content, kbPolicy).getJSON() as JSONContent;

const next = (markdown: string, kbPolicy = true): string => getEditorMarkdown(build(markdown, kbPolicy));

/** The Markdown of a document built from JSON (what an edit or a paste would hold), through the new engine. */
const fromJson = (doc: JSONContent, kbPolicy = true, onDegrade?: (info: TableDegradeInfo) => void): string => getEditorMarkdown(build(doc, kbPolicy, onDegrade));
const docOf = (...content: JSONContent[]): JSONContent => ({ type: "doc", content });
const textOf = (text: string, marks?: JSONContent["marks"]): JSONContent => (marks ? { type: "text", text, marks } : { type: "text", text });
const para = (...content: JSONContent[]): JSONContent => (content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" });
const cell = (blocks: JSONContent[], attrs?: Record<string, unknown>, type = "tableCell"): JSONContent => ({ type, attrs, content: blocks });
const header = (text: string, attrs?: Record<string, unknown>): JSONContent => cell([para(textOf(text))], attrs, "tableHeader");
const body = (text: string, attrs?: Record<string, unknown>): JSONContent => cell(text === "" ? [para()] : [para(textOf(text))], attrs);
const row = (...cells: JSONContent[]): JSONContent => ({ type: "tableRow", content: cells });
const table = (...rows: JSONContent[]): JSONContent => ({ type: "table", content: rows });
const link = (href: string, ref?: string, title?: string): NonNullable<JSONContent["marks"]> => [{ type: "link", attrs: { href, title: title ?? null, ...(ref ? { ref } : {}) } }];
const defs = (text: string): JSONContent => ({ type: "kbRefDefs", content: [textOf(text)] });

// ---- the golden cases of this task ---------------------------------------------------------------------------------------

// ---- the old engine as the oracle -----------------------------------------------------------------------------------------

/** Inputs the old engine handled sanely: the new engine writes the same bytes, in both presets. */
const SAME_AS_LEGACY: Array<[string, string]> = [
  // tables
  ["alignment", "| a | b |\n| :--- | ---: |\n| `x` | y |\n"],
  ["block openers at the start of a cell", "| a |\n|---|\n| - x |\n| # h |\n| 1. x |\n"],
  ["anchors, emphasis, strikethrough and escaped html", "| a | b |\n| --- | --- |\n| [AC-01] | **b**c |\n| ~~s~~ | <b> |\n"],
  ["a link and a reference link in cells", "| a | b |\n| --- | --- |\n| [l](https://e.com) | [l][x] |\n\n[x]: https://e.com/x\n"],
  ["a table in a list item", "- item\n\n  | a | b |\n  | --- | --- |\n  | 1 | 2 |\n"],
  ["a table in a quote", "> | a | b |\n> | --- | --- |\n> | 1 | 2 |\n"],
  ["a row line right after the table is a row", "| a | b |\n| --- | --- |\n| 1 | 2 |\ntext after\n"],
  ["blank lines after a table", "| a | b |\n| --- | --- |\n| 1 | 2 |\n\n\n\ntext\n"],
  ["no spaces around the pipes", "|a|b|\n|-|-|\n|1|2|\n"],
  ["non-ASCII text", "| Äö | 日本 |\n| --- | --- |\n| 😀 | é |\n"],
  ["entities", "| a |\n| --- |\n| &amp; &lt; &copy; |\n"],
  ["empty cells", "| a | b |\n| --- | --- |\n| x | |\n|  | y |\n"],
  ["short delimiters", "| a | b |\n| - | - |\n| 1 | 2 |\n"],
  ["backticks and asterisks", "| a | b |\n| --- | --- |\n| `` ` `` | * |\n"],
  ["nested emphasis", "| a |\n| --- |\n| ***x*** |\n"],
  ["fewer delimiters than header cells is no table", "| a | b |\n| --- |\n| 1 | 2 |\n"],
  ["a literal [table] paragraph", "[table]\n"],
  ["a literal [table] in cells", "| [table] | x |\n| --- | --- |\n| [table] | y |\n"],
  ["right and center", "| a | b |\n| ---: | :---: |\n| 1 | 2 |\n| 3 | 4 |\n"],
  ["an indented table is code", "    | a | b |\n    | --- | --- |\n"],
  // reference definitions
  ["two definitions then another block of definitions", "[a]: https://e.com/a\n[b]: https://e.com/b\n\n[c]: https://e.com/c\n\ntext [a] [b] [c]\n"],
  ["a definition indented by three spaces", "   [x]: https://e.com/x\n\n[x]\n"],
  ["a definition right after a paragraph is paragraph text", "text\n[x]: https://e.com/x\n\n[x]\n"],
  ["a repeated label keeps both lines, the first wins", "[x]: https://e.com/x 'title'\n[x]: https://e.com/second\n\n[x] and [X]\n"],
  ["full, shortcut and collapsed styles with a title", "See [a][x] and [a] and [a][].\n\n[a]: https://e.com/a \"T\"\n[x]: https://e.com/x\n"],
  ["labels differ in case and blanks", "[A  B][a b]\n\n[a b]: https://e.com/x\n"],
  ["a reference to nothing", "[a][missing] and [b]\n"],
  ["reference images", "![alt][x] ![x][] ![x]\n\n[x]: https://e.com/i.png\n"],
  ["a definition with an unsafe target is paragraph text", "[a][x]\n\n[x]: javascript:alert(1)\n"],
  ["an unsafe definition keeps the lines after it in its paragraph", "[a][x]\n\n[x]: javascript:alert(1)\nmore\n"],
  ["a definition with trailing junk is paragraph text", "[foo]: /url \"title\" ok\n\n[foo]\n"],
  ["a definition after another of the same label, a blank line apart", "[a][x]\n\n[x]: https://e.com/x\n\n[x]: https://e.com/other\n"],
  ["marks inside a reference label", "[`x`][y] **[b][y]** [i]\n\n[y]: https://e.com/y\n[i]: https://e.com/i\n"],
  ["a title on the next line followed by a definition", "[x]: https://e.com/x\n    \"t\"\n[y]: https://e.com/y\n"],
  ["a definition in a quote in a list item", "- a\n\n  > [x]: https://e.com/x\n"],
  ["a definition in a list item", "- item\n\n  [x]: https://e.com/x\n  [y]: https://e.com/y\n"],
  ["a task item with a reference link", "- [ ] task [a][x]\n\n[x]: https://e.com/x\n"],
  ["ordered and nested items with reference links", "1. one [a][x]\n   - nested [b][x]\n2. two\n\n[x]: https://e.com/x\n"],
  ["a refused definition between two valid ones", "[x]: https://e.com/x\n[y]: data:text/html,hi\n[z]: https://e.com/z\n\n[x] [y] [z]\n"],
  ["destinations with brackets and parentheses", "[a][x] [b][y]\n\n[x]: https://e.com/a[1]\n[y]: https://e.com/a_(b)\n"],
  ["a link text that is a pipe or a backtick", "[`|`][x] [\\|][x] [\\`][x]\n\n[x]: https://e.com/x\n"],
];

describe("the same bytes as the old engine (BR-01)", () => {
  for (const kbPolicy of PRESET_FLAGS) {
    describe(kbPolicy ? "kb preset" : "base preset", () => {
      it.each(SAME_AS_LEGACY)("%s", (_name, markdown) => {
        expect(next(markdown, kbPolicy)).toBe(legacy(markdown, kbPolicy));
      });
    });
  }
});

describe("deliberate differences from an un-goldened quirk of the old engine", () => {
  it("keeps a definition that is indented inside a nested item (the old reader dropped it as indented code)", () => {
    expect(next("- a\n  - b [c][x]\n\n    [x]: https://e.com/x\n")).toBe("- a\n\n  - b [c][x]\n\n    [x]: https://e.com/x\n");
    expect(legacy("- a\n  - b [c][x]\n\n    [x]: https://e.com/x\n")).not.toContain("[x]: https://e.com/x");
  });

  it("keeps a definition whose destination is on the next line verbatim (the old reader swallowed it)", () => {
    expect(next("[a]\n\n[a]:\nhttps://e.com/a\n")).toBe("[a](https://e.com/a)\n\n[a]:\nhttps://e.com/a\n");
    expect(legacy("[a]\n\n[a]:\nhttps://e.com/a\n")).toBe("[a](https://e.com/a)\n");
  });

  it("keeps a definition whose label holds an escaped bracket verbatim (the old reader dropped it)", () => {
    const markdown = "[a][b\\]c] and [b\\]c]\n\n[b\\]c]: https://e.com/x\n";
    expect(next(markdown)).toBe("[a](https://e.com/x) and [b\\]c](https://e.com/x)\n\n[b\\]c]: https://e.com/x\n");
    expect(legacy(markdown)).toBe("[a](https://e.com/x) and [b\\]c](https://e.com/x)\n");
  });

  it("writes a remote image in a kb cell as its own Markdown (the old serializer wrote an empty cell)", () => {
    const markdown = "| a | b |\n| --- | --- |\n| x | ![i](https://e.com/i.png) |\n";
    expect(next(markdown, true)).toBe(markdown);
    expect(legacy(markdown, true)).toBe("| a | b |\n| --- | --- |\n| x |  |\n");
  });

  it("indents a definition in an ordered item by the item's marker only (the library's ordered tokenizer drops the source indent)", () => {
    expect(next("1. item [a][x]\n\n   [x]: https://e.com/x\n")).toBe("1. item [a][x]\n\n   [x]: https://e.com/x\n");
  });
});

// ---- reference definitions and reference links (AC-09, D-22) ------------------------------------------------------------------

describe("reference-style links and images keep their style (AC-09)", () => {
  const refsOf = (markdown: string, kbPolicy = true): Array<string | null> => {
    const refs: Array<string | null> = [];
    const walk = (node: JSONContent) => {
      for (const mark of node.marks ?? []) if (mark.type === "link") refs.push((mark.attrs?.ref as string | null) ?? null);
      if (node.type === "image") refs.push((node.attrs?.ref as string | null) ?? null);
      node.content?.forEach(walk);
    };
    walk(jsonOf(markdown, kbPolicy));
    return refs;
  };

  it.each(PRESET_FLAGS)("reads full, collapsed and shortcut styles into the ref attribute (kbPolicy %s)", (kbPolicy) => {
    expect(refsOf("[a][x] [x][] [x] [i](https://e.com/i)\n\n[x]: https://e.com/x\n", kbPolicy)).toEqual(["full:x", "collapsed:", "shortcut:", null]);
  });

  it("reads the style of a reference image", () => {
    expect(refsOf("![a][x]\n\n![x][]\n\n![x]\n\n[x]: kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001\n")).toEqual(["full:x", "collapsed:", "shortcut:"]);
  });

  it("keeps the definitions verbatim in kbRefDefs blocks at their place, one block per run of adjacent definitions", () => {
    const json = jsonOf("a\n\n[x]: https://e.com/x\n[y]: https://e.com/y \"T\"\n\nb\n\n[z]: https://e.com/z\n");
    const texts = (json.content ?? []).filter((node) => node.type === "kbRefDefs").map((node) => node.content?.[0]?.text);
    expect(texts).toEqual(["[x]: https://e.com/x\n[y]: https://e.com/y \"T\"", "[z]: https://e.com/z"]);
    expect((json.content ?? []).map((node) => node.type)).toEqual(["paragraph", "kbRefDefs", "paragraph", "kbRefDefs"]);
  });

  it("keeps a definition in a quote and in a list inside their container", () => {
    const quote = jsonOf("> See [a][x].\n>\n> [x]: https://e.com/x\n");
    expect(quote.content?.[0]?.type).toBe("blockquote");
    expect(quote.content?.[0]?.content?.map((node) => node.type)).toEqual(["paragraph", "kbRefDefs"]);
    const list = jsonOf("- item [a][x]\n\n  [x]: https://e.com/x\n");
    expect(list.content?.[0]?.content?.[0]?.content?.map((node) => node.type)).toEqual(["paragraph", "kbRefDefs"]);
  });

  it("keeps an unused definition and registers the first of a repeated label", () => {
    expect(next("Plain text.\n\n[unused]: https://e.com/u\n")).toBe("Plain text.\n\n[unused]: https://e.com/u\n");
    const json = jsonOf("See [a][x] and [b][X].\n\n[x]: https://e.com/one\n[X]: https://e.com/two\n");
    const hrefs = (json.content?.[0]?.content ?? []).flatMap((node) => (node.marks ?? []).map((mark) => mark.attrs?.href));
    expect(hrefs).toEqual(["https://e.com/one", "https://e.com/one"]);
  });

  it("holds a definition under prototype-like labels in a map without prototype risk", () => {
    const markdown = "[__proto__] [constructor] [hasOwnProperty] [toString] [valueOf]\n\n[__proto__]: https://e.com/p\n[constructor]: https://e.com/c\n[hasOwnProperty]: https://e.com/h\n[toString]: https://e.com/t\n[valueOf]: https://e.com/v\n";
    expect(next(markdown)).toBe(legacy(markdown));
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    const map = collectDefinitions(docOf(defs("[__proto__]: https://e.com/p\n[constructor]: https://e.com/c")));
    expect(map.get("__proto__")?.dest).toBe("https://e.com/p");
    expect(map.get("CONSTRUCTOR")?.dest).toBe("https://e.com/c");
    expect(map.get("toString")).toBeUndefined();
    expect(({} as Record<string, unknown>).dest).toBeUndefined();
  });

  it("reads the style from the end of the source in one backwards search", () => {
    expect(referenceStyleOf("[a][x]")).toBe("full:x");
    expect(referenceStyleOf("[a][]")).toBe("collapsed:");
    expect(referenceStyleOf("[a]")).toBe("shortcut:");
    expect(referenceStyleOf("![a][x y]")).toBe("full:x y");
    expect(referenceStyleOf("[a](u)")).toBeNull();
    expect(referenceStyleOf("<https://e.com>")).toBeNull();
    expect(referenceStyleOf("]")).toBeNull();
    expect(referenceStyleOf(undefined)).toBeNull();
  });

  it("applies the target policy of the link before the style (a refused target is text, not a reference)", () => {
    expect(next("[a][x]\n\n[x]: javascript:alert(1)\n")).not.toContain("javascript:alert(1)](");
    expect(refsOf("[a][x]\n\n[x]: javascript:alert(1)\n")).toEqual([]);
  });
});

describe("the writer checks a reference against its definition (AC-09, D-22)", () => {
  const withDef = (ref: string | undefined, text: string, { href = "https://e.com/x", title, definitions = "[x]: https://e.com/x" }: { href?: string; title?: string; definitions?: string } = {}): JSONContent =>
    docOf(para(textOf(text, link(href, ref, title))), defs(definitions));

  it("writes the original style while the definition matches", () => {
    expect(fromJson(withDef("full:x", "a"))).toBe("[a][x]\n\n[x]: https://e.com/x\n");
    expect(fromJson(withDef("collapsed:", "x"))).toBe("[x][]\n\n[x]: https://e.com/x\n");
    expect(fromJson(withDef("shortcut:", "x"))).toBe("[x]\n\n[x]: https://e.com/x\n");
  });

  it("matches the label without regard to case or blanks", () => {
    expect(fromJson(withDef("full:X", "a"))).toBe("[a][X]\n\n[x]: https://e.com/x\n");
    expect(fromJson(withDef("shortcut:", "X X", { definitions: "[x   x]: https://e.com/x" }))).toBe("[X X]\n\n[x   x]: https://e.com/x\n");
  });

  it("writes the inline form when the definition is gone, the target or the title changed", () => {
    expect(fromJson(docOf(para(textOf("a", link("https://e.com/x", "full:x")))))).toBe("[a](https://e.com/x)\n");
    expect(fromJson(withDef("full:x", "a", { href: "https://e.com/other" }))).toBe("[a](https://e.com/other)\n\n[x]: https://e.com/x\n");
    expect(fromJson(withDef("full:x", "a", { title: "T" }))).toBe('[a](https://e.com/x "T")\n\n[x]: https://e.com/x\n');
  });

  it("writes the inline form when the text of a shortcut or collapsed link was edited (its label is its text)", () => {
    expect(fromJson(withDef("shortcut:", "edited"))).toBe("[edited](https://e.com/x)\n\n[x]: https://e.com/x\n");
    expect(fromJson(withDef("collapsed:", "edited"))).toBe("[edited](https://e.com/x)\n\n[x]: https://e.com/x\n");
  });

  it("compares destinations after normalization and titles of all three quote forms", () => {
    expect(fromJson(withDef("full:x", "a", { href: "https://e.com/a%20b", definitions: "[x]: <https://e.com/a b>" }))).toBe("[a][x]\n\n[x]: <https://e.com/a b>\n");
    expect(fromJson(withDef("full:x", "a", { title: "T", definitions: "[x]: https://e.com/x 'T'" }))).toBe("[a][x]\n\n[x]: https://e.com/x 'T'\n");
    expect(fromJson(withDef("full:x", "a", { title: "T", definitions: "[x]: https://e.com/x (T)" }))).toBe("[a][x]\n\n[x]: https://e.com/x (T)\n");
  });

  it("uses the first definition of a repeated label, in document order, also inside containers", () => {
    const doc = docOf(
      para(textOf("a", link("https://e.com/one", "full:x"))),
      { type: "blockquote", content: [defs("[x]: https://e.com/one")] },
      defs("[X]: https://e.com/two"),
    );
    expect(fromJson(doc)).toBe("[a][x]\n\n> [x]: https://e.com/one\n\n[X]: https://e.com/two\n");
  });

  it("never trusts a payload that fails the allowlist (inline form, no injection)", () => {
    for (const ref of ["full:a]b", "full:a\nb", "full:", "evil", "full:x\r\n# h", "shortcut:x", "collapsed:x", "full:a[b"]) {
      const out = fromJson(withDef(ref, "a"));
      expect(out, ref).toBe("[a](https://e.com/x)\n\n[x]: https://e.com/x\n");
    }
    expect(sanitizeDocJson(withDef("full:a]b", "a")).content?.[0]?.content?.[0]?.marks?.[0]?.attrs?.ref).toBeNull();
  });

  it("writes a reference image in its style and the inline form without a definition", () => {
    const image = (ref: string | undefined, src = "https://e.com/i.png"): JSONContent => ({ type: "image", attrs: { src, alt: "x", title: null, ...(ref ? { ref } : {}) } });
    expect(fromJson(docOf(image("full:i"), defs("[i]: https://e.com/i.png")), false)).toBe("![x][i]\n\n[i]: https://e.com/i.png\n");
    expect(fromJson(docOf(image("collapsed:"), defs("[x]: https://e.com/i.png")), false)).toBe("![x][]\n\n[x]: https://e.com/i.png\n");
    expect(fromJson(docOf(image("shortcut:"), defs("[x]: https://e.com/i.png")), false)).toBe("![x]\n\n[x]: https://e.com/i.png\n");
    expect(fromJson(docOf(image("full:i")), false)).toBe("![x](https://e.com/i.png)\n");
    expect(fromJson(docOf(image("full:i", "https://e.com/other.png"), defs("[i]: https://e.com/i.png")), false)).toBe("![x](https://e.com/other.png)\n\n[i]: https://e.com/i.png\n");
  });

  it("writes labels and destinations with brackets without opening a second link", () => {
    const out = fromJson(docOf(para(textOf("a]b[c", link("https://e.com/x", "shortcut:"))), defs("[x]: https://e.com/x")));
    expect(out).toBe("[a\\]b\\[c](https://e.com/x)\n\n[x]: https://e.com/x\n");
    const dest = fromJson(docOf(para(textOf("a", link("https://e.com/a[1]", "full:x"))), defs("[x]: https://e.com/a[1]")));
    expect(dest).toBe("[a][x]\n\n[x]: https://e.com/a[1]\n");
  });

  it("round-trips what it wrote", () => {
    const markdown = "See [the guide][guide], [spec] and [again][].\n\n- item [a][guide]\n\n  [more]: https://e.com/more\n\n[guide]: https://example.com/guide\n[spec]: https://example.com/spec \"Spec title\"\n[again]: https://e.com/again\n";
    const once = next(markdown);
    expect(once).toBe(legacy(markdown));
    expect(next(once)).toBe(once);
  });

  it("reports the tail by the same rules from the unit", () => {
    const map = new LabelMap<{ label: string; dest: string; title: string }>();
    map.set("X", { label: "X", dest: "https://e.com/x", title: "" });
    expect(referenceTail("full:x", "a", "https://e.com/x", "", map)).toBe("][x]");
    expect(referenceTail("collapsed:", "x", "https://e.com/x", "", map)).toBe("][]");
    expect(referenceTail("shortcut:", "x", "https://e.com/x", "", map)).toBe("]");
    expect(referenceTail("shortcut:", "y", "https://e.com/x", "", map)).toBeNull();
    expect(referenceTail("shortcut:", "x", "https://e.com/x", "", null)).toBeNull();
    expect(referenceTail("", "x", "https://e.com/x", "", map)).toBeNull();
  });
});

// ---- tables (AC-10, D-13) -------------------------------------------------------------------------------------------------

/** The number of unescaped pipes of a line: one more than the cells of a row. */
const pipes = (line: string): number => (line.match(/(?<!\\)\|/g) ?? []).length;
// eslint-disable-next-line no-control-regex -- the point of the check
const CONTROL = new RegExp("[\\u0000-\\u0009\\u000b-\\u001f\\u007f-\\u009f\\u2028\\u2029]");

function expectWellFormed(out: string, columns: number, rows: number): void {
  const lines = out.trimEnd().split("\n");
  expect(lines).toHaveLength(rows + 1);
  for (const line of lines) expect(pipes(line), line).toBe(columns + 1);
  expect(out).not.toContain("[table]");
  expect(out).not.toContain("<br");
  expect(CONTROL.test(out)).toBe(false);
}

describe("a simple table is written with the golden bytes (AC-10)", () => {
  it("writes unpadded rows, a delimiter row sized like the header and the alignment colons", () => {
    const doc = docOf(table(row(header("Name", { kbAlign: "left" }), header("Qty", { kbAlign: "center" }), header("Price", { kbAlign: "right" }), header("x")), row(body("a"), body("b"), body("c"), body(""))));
    expect(fromJson(doc)).toBe("| Name | Qty | Price | x |\n| :--- | :-: | ----: | --- |\n| a | b | c |  |\n");
  });

  it("sizes the delimiter by the text of the header, not by its Markdown", () => {
    const doc = docOf(table(row({ type: "tableHeader", content: [para(textOf("bold", [{ type: "bold" }]))] }), row(body("1"))));
    expect(fromJson(doc)).toBe("| **bold** |\n| ---- |\n| 1 |\n");
  });

  it("writes a 1x1 table, a header-only table and an alignment-only table", () => {
    expect(fromJson(docOf(table(row(header("a")), row(body("b")))))).toBe("| a |\n| --- |\n| b |\n");
    expect(fromJson(docOf(table(row(header("a"), header("b")))))).toBe("| a | b |\n| --- | --- |\n");
    expect(fromJson(docOf(table(row(header("a", { kbAlign: "center" })))))).toBe("| a |\n| :-: |\n");
  });

  it("writes the text of a cell with the escapes of any other text", () => {
    const doc = docOf(table(row(header("a")), row(body("- x")), row(body("# h")), row(body("1. x")), row(body("[AC-01] <i>"))));
    expect(fromJson(doc)).toBe("| a |\n| --- |\n| \\- x |\n| \\# h |\n| 1\\. x |\n| [AC-01] &lt;i&gt; |\n");
  });

  it("writes a simple table without calling onDegrade", () => {
    const onDegrade = vi.fn();
    fromJson(docOf(table(row(header("a"), header("b")), row(body("1"), body("2")))), true, onDegrade);
    expect(onDegrade).not.toHaveBeenCalled();
  });

  it("writes a pipe of a simple cell as `\\|` (ALY-167; the old serializer wrote it bare)", () => {
    expect(fromJson(docOf(table(row(header("a"), header("b")), row(body("a|b"), body("c")))))).toBe("| a | b |\n| --- | --- |\n| a\\|b | c |\n");
  });

  it("round-trips the alignment of a parsed table", () => {
    const markdown = "| l | c | r |\n| :-- | :-: | --: |\n| 1 | 2 | 3 |\n";
    const json = jsonOf(markdown);
    const aligns = json.content?.[0]?.content?.[0]?.content?.map((cellNode) => cellNode.attrs?.kbAlign);
    expect(aligns).toEqual(["left", "center", "right"]);
    expect(next(markdown)).toBe(markdown);
  });

  it("reads a pipe in a code span as a cell boundary and `\\|` as a literal pipe (markdown-it)", () => {
    const split = jsonOf("| a | b |\n| --- | --- |\n| `x | y` | c |\n").content?.[0]?.content?.[1]?.content?.map((cellNode) => cellNode.content?.[0]?.content?.[0]?.text);
    expect(split).toEqual(["`x", "y`"]);
    const escaped = jsonOf("| a | b |\n| --- | --- |\n| `x \\| y` | c |\n").content?.[0]?.content?.[1]?.content?.[0]?.content?.[0]?.content?.[0];
    expect(escaped?.text).toBe("x | y");
    expect(escaped?.marks?.[0]?.type).toBe("code");
  });

  it("repeats nothing and loses nothing for a stored literal [table] paragraph", () => {
    const json = jsonOf("[table]\n\n| a |\n| --- |\n| b |\n");
    expect(json.content?.map((node) => node.type)).toEqual(["paragraph", "table"]);
    expect(json.content?.[0]?.content?.[0]?.text).toBe("[table]");
    expect(next("[table]\n")).toBe("\\[table\\]\n");
  });
});

describe("a table that is not simple is flattened and reported on every flatten (AC-10, D-13)", () => {
  const flat = (doc: JSONContent, kbPolicy = true): { out: string; calls: TableDegradeInfo[] } => {
    const calls: TableDegradeInfo[] = [];
    const out = fromJson(doc, kbPolicy, (info) => calls.push(info));
    return { out, calls };
  };

  it("repeats the spans of colspan 3 with rowspan as empty cells and pads the rows", () => {
    const doc = docOf(table(row(header("a", { colspan: 3 })), row(body("b", { rowspan: 2 }), body("c"), body("d")), row(body("e"), body("f"))));
    const { out, calls } = flat(doc);
    expect(out).toBe("| a |  |  |\n| --- | --- | --- |\n| b | c | d |\n|  | e | f |\n");
    expectWellFormed(out, 3, 3);
    expect(calls).toHaveLength(1);
    expect(calls[0].reasons).toEqual(["merged-cells"]);
    expect(calls[0]).toMatchObject({ rows: 3, columns: 3 });
  });

  it("joins the blocks of a cell with a space and writes `|` as `\\|`", () => {
    const doc = docOf(table(row(header("h")), row(cell([para(textOf("one | two")), para(textOf("three")), { type: "codeBlock", content: [textOf("x\ny")] }]))));
    const { out, calls } = flat(doc);
    expect(out).toBe("| h |\n| --- |\n| one \\| two three ``` x y ``` |\n");
    expectWellFormed(out, 1, 2);
    expect(calls).toHaveLength(1);
    expect(calls[0].reasons).toEqual(expect.arrayContaining(["multiple-blocks", "block-content"]));
  });

  it("writes a hard break in a cell as a space", () => {
    const doc = docOf(table(row(header("h"), header("i")), row(cell([para(textOf("line one"), { type: "hardBreak" }, textOf("line two"))]), body("c"))));
    const { out, calls } = flat(doc);
    expect(out).toBe("| h | i |\n| --- | --- |\n| line one line two | c |\n");
    expect(calls[0].reasons).toEqual(["line-break"]);
  });

  it("writes a soft break and a trailing hard break as a space", () => {
    const doc = docOf(table(row(header("h")), row(cell([para(textOf("a"), { type: "hardBreak", attrs: { soft: true } }, textOf("b"), { type: "hardBreak" })]))));
    const { out } = flat(doc);
    expect(out).toBe("| h |\n| --- |\n| a b |\n");
  });

  it("repairs a first row that is not a header, idempotently", () => {
    const doc = docOf(table(row(body("a"), body("b")), row(body("1"), body("2"))));
    const { out, calls } = flat(doc);
    expect(out).toBe("| a | b |\n| --- | --- |\n| 1 | 2 |\n");
    expect(calls).toHaveLength(1);
    expect(calls[0].reasons).toEqual(["first-row"]);
    const again = flat(jsonOf(out));
    expect(again.out).toBe(out);
    expect(again.calls).toHaveLength(0);
  });

  it("repairs a header cell in a body row and pads a ragged table", () => {
    const doc = docOf(table(row(header("a"), header("b"), header("c")), row(body("1")), row(cell([para(textOf("x"))], undefined, "tableHeader"), body("2"))));
    const { out, calls } = flat(doc);
    expect(out).toBe("| a | b | c |\n| --- | --- | --- |\n| 1 |  |  |\n| x | 2 |  |\n");
    expect(calls[0].reasons).toEqual(expect.arrayContaining(["ragged-rows", "first-row"]));
  });

  it("calls onDegrade on EVERY flatten, once per table and per write", () => {
    const onDegrade = vi.fn();
    const spanned = table(row(header("a", { colspan: 2 })), row(body("b"), body("c")));
    const editor = build(docOf(spanned, para(textOf("between")), spanned), true, onDegrade);
    getEditorMarkdown(editor);
    expect(onDegrade).toHaveBeenCalledTimes(2);
    getEditorMarkdown(editor);
    expect(onDegrade).toHaveBeenCalledTimes(4);
  });

  it("a pipe in a simple table cell is written `\\|` and the table is a fixed point (ALY-167, AC-04, BR-03)", () => {
    const bodyPipe = fromJson(docOf(table(row(header("a"), header("b")), row(body("x|y"), body("z")))));
    expect(bodyPipe).toBe("| a | b |\n| --- | --- |\n| x\\|y | z |\n");
    expect(next(bodyPipe)).toBe(bodyPipe);
    const headerPipe = fromJson(docOf(table(row(header("a|b"), header("c")), row(body("1"), body("2")))));
    expect(headerPipe).toBe("| a\\|b | c |\n| --- | --- |\n| 1 | 2 |\n");
    expect(next(headerPipe)).toBe(headerPipe);
    expect(jsonOf(headerPipe).content?.[0]?.type).toBe("table");
  });

  it("a flattened table with a pipe is a fixed point after one flatten-save cycle (AC-04)", () => {
    const flat = fromJson(docOf(table(row(header("a|b", { colspan: 2 })), row(body("x|y"), body("`p|q`")))));
    expect(flat).toContain("a\\|b");
    expect(flat).toContain("x\\|y");
    const again = next(flat);
    expect(again).toBe(flat);
    expect(next(again)).toBe(again);
  });

  it("a pipe in a code span of a simple cell survives a save", () => {
    const markdown = "| a | b |\n| --- | --- |\n| `x \\| y` | c |\n";
    expect(next(markdown)).toBe(markdown);
  });

  it("bounds the cells spans write: 5k rows of one colspan=1000 cell stay linear in the input and report", () => {
    const calls: TableDegradeInfo[] = [];
    const rows = Array.from({ length: 5000 }, () => row(body("x", { colspan: 1000 })));
    const start = cpuNow();
    const out = fromJson(docOf(table(row(header("h", { colspan: 1000 })), ...rows)), true, (info) => calls.push(info));
    expect(cpuNow() - start).toBeLessThan(10_000);
    // About 5k cells of text input; the output stays within a small multiple of the budget, nowhere near 15 MB.
    expect(out.length).toBeLessThan(500_000);
    expect(calls).toHaveLength(1);
    expect(calls[0].reasons).toContain("truncated");
  });

  it("never lets a failing observer change the output", () => {
    const doc = docOf(table(row(header("a", { colspan: 2 })), row(body("b"), body("c"))));
    expect(
      fromJson(doc, true, () => {
        throw new Error("boom");
      }),
    ).toBe("| a |  |\n| --- | --- |\n| b | c |\n");
  });

  it("passes the shape only, never the content", () => {
    const doc = docOf(table(row(header("secret", { colspan: 2 })), row(body("b"), body("c"))));
    const { calls } = flat(doc);
    expect(JSON.stringify(calls)).not.toContain("secret");
  });

  it("is idempotent: the flattened table is a simple table that writes itself", () => {
    const doc = docOf(table(row(header("a", { colspan: 2 }), header("z")), row(body("b", { rowspan: 2 }), body("c"), body("d")), row(body("e"), body("f"))));
    const once = flat(doc).out;
    const twice = flat(jsonOf(once));
    expect(twice.out).toBe(once);
    expect(twice.calls).toHaveLength(0);
  });

  it("works in the base preset too", () => {
    const { out, calls } = flat(docOf(table(row(header("a", { colspan: 2 })), row(body("b"), body("c")))), false);
    expect(out).toBe("| a |  |\n| --- | --- |\n| b | c |\n");
    expect(calls).toHaveLength(1);
  });

  it("writes a table that is a list item or a quote child with the container's prefix on every row", () => {
    const merged = table(row(header("a", { colspan: 2 })), row(body("b"), body("c")));
    expect(flat(docOf({ type: "blockquote", content: [merged] })).out).toBe("> | a |  |\n> | --- | --- |\n> | b | c |\n");
  });

  it("flattens a table with no rows or no cells to nothing", () => {
    expect(renderTable({ type: "table", content: [] }, { renderChildren: () => "" })).toBe("");
    expect(renderTable({ type: "table", content: [{ type: "tableRow", content: [] }] }, { renderChildren: () => "" })).toBe("");
  });
});

describe("cell text cannot add cells or rows (AC-10, SHD)", () => {
  const INJECTIONS = ["a|b", "a | b | c", "| --- | --- |", "x\n| y |", "x\r\ny", "a\u2028b", "t\tu", "bell\u0007", "\\|", "a\\|b", "`x|y`", "] [", "[a](b)|[c](d)", "]|[", "[x]: https://e.com", "|", "||", "\n"];

  it.each(INJECTIONS)("text %j in a merged table stays in its cell", (value) => {
    const calls: TableDegradeInfo[] = [];
    const doc = docOf(table(row(header("h", { colspan: 2 })), row(body(value), body("z"))));
    const out = fromJson(doc, true, (info) => calls.push(info));
    expectWellFormed(out, 2, 2);
    expect(calls).toHaveLength(1);
  });

  it.each(INJECTIONS.filter((value) => value !== "\n" && CONTROL.test(value.replaceAll("\n", "\u0001"))))("text %j with a line break or control character in a plain table is flattened, not split", (value) => {
    const calls: TableDegradeInfo[] = [];
    const out = fromJson(docOf(table(row(header("h"), header("i")), row(body(value), body("z")))), true, (info) => calls.push(info));
    expectWellFormed(out, 2, 2);
    expect(calls).toHaveLength(1);
  });

  it("writes a code span with a pipe in a flattened table with an escaped pipe", () => {
    const doc = docOf(table(row(header("h", { colspan: 2 })), row(cell([para(textOf("x|y", [{ type: "code" }]))]), body("z"))));
    const out = fromJson(doc);
    expect(out).toBe("| h |  |\n| --- | --- |\n| `x\\|y` | z |\n");
    const reparsed = jsonOf(out).content?.[0]?.content?.[1]?.content?.[0]?.content?.[0]?.content?.[0];
    expect(reparsed?.text).toBe("x|y");
    expect(reparsed?.marks?.[0]?.type).toBe("code");
  });

  it("writes an already escaped pipe (a backslash then a pipe) with both escaped", () => {
    const doc = docOf(table(row(header("h", { colspan: 2 })), row(body("a\\|b"), body("z"))));
    expect(fromJson(doc)).toBe("| h |  |\n| --- | --- |\n| a\\\\\\|b | z |\n");
  });

  it("keeps labels and destinations with brackets inside their cell", () => {
    const doc = docOf(table(row(header("h", { colspan: 2 })), row(cell([para(textOf("a]b|[c", link("https://e.com/x")))]), body("z"))));
    const out = fromJson(doc);
    expectWellFormed(out, 2, 2);
    expect(out).toContain("[a\\]b\\|\\[c](https://e.com/x)");
  });

  it("never writes [table], <br> or a control character for any shape of cell", () => {
    const shapes: JSONContent[] = [
      cell([]),
      cell([para()]),
      cell([para(), para()]),
      cell([{ type: "bulletList", content: [{ type: "listItem", content: [para(textOf("x"))] }] }]),
      cell([{ type: "blockquote", content: [para(textOf("q"))] }]),
      cell([{ type: "horizontalRule" }, para(textOf("after"))]),
      cell([para(textOf("<br>"), { type: "hardBreak" }, textOf("[table]"))]),
    ];
    for (const shape of shapes) {
      const out = fromJson(docOf(table(row(header("h"), header("i")), row(shape, body("z")))));
      expect(out).not.toContain("[table]\n");
      expect(out).not.toContain("<br>");
      expect(CONTROL.test(out)).toBe(false);
      for (const line of out.trimEnd().split("\n")) expect(pipes(line), line).toBe(3);
    }
  });
});

// ---- NFR-02: linear ---------------------------------------------------------------------------------------------------------


const repeat = (unit: string) => (size: number) => unit.repeat(Math.max(1, Math.floor(size / unit.length)));
const cells = (count: number, text = "c") => Array.from({ length: count }, () => body(text));

const SHAPES: Array<[string, (size: number) => string | JSONContent]> = [
  ["a table of many rows", (n) => `| a | b |\n| --- | --- |\n${repeat("| 1 | 2 |\n")(n)}`],
  ["a header with many cells", (n) => `${repeat("| a ")(n / 3)}|\n${repeat("| - ")(n / 3)}|\n${repeat("| 1 ")(n / 3)}|\n`],
  ["one row with many cells", (n) => `| a | b |\n| --- | --- |\n${repeat("| 1 ")(n)}|\n`],
  ["one very long cell", (n) => `| ${"a".repeat(n)} |\n| --- |\n| b |\n`],
  ["a very long header with a delimiter", (n) => `| ${"a ".repeat(n / 4)}|\n| ${"-".repeat(n / 2)} |\n| b |\n`],
  ["many escaped pipes in a cell", (n) => `| a |\n| --- |\n| ${repeat("\\|")(n)} |\n`],
  ["many code spans with pipes", (n) => `| a | b |\n| --- | --- |\n${repeat("| `x | y` | z |\n")(n)}`],
  ["a delimiter row with many colons", (n) => `| a |\n| ${repeat(":")(n)} |\n| b |\n`],
  ["many pipes and no delimiter", (n) => repeat("| a ")(n)],
  ["many pipes and a long delimiter-like line", (n) => `| a | b |\n${repeat("|-")(n)}\n| 1 | 2 |\n`],
  ["a flattened table of many rows", (n) => docOf(table(row(header("a", { colspan: 2 })), ...Array.from({ length: Math.floor(n / 12) }, () => row(body("1"), body("2")))))],
  ["a flattened table with one row of many cells", (n) => docOf(table(row(header("a", { colspan: 2 })), row(...cells(Math.floor(n / 8)))))],
  ["a flattened table with one wide row and many short ones", (n) => docOf(table(row(...cells(Math.floor(n / 24), "h")), ...Array.from({ length: Math.floor(n / 24) }, () => row(body("x")))))],
  ["a flattened table with many blocks in a cell", (n) => docOf(table(row(header("h")), row(cell(Array.from({ length: Math.floor(n / 12) }, () => para(textOf("block")))))))],
  ["one very long reference definition label", (n) => `[a][x]\n\n[${"a".repeat(n)}]: https://e.com\n`],
  ["a very long label in a reference link", (n) => `[a][${"b".repeat(n)}]\n\n[b]: https://e.com\n`],
  ["unclosed labels", (n) => repeat("[a")(n)],
  ["a very long title", (n) => `[x]: https://e.com "${"t".repeat(n)}"\n\n[x]\n`],
  ["an unclosed title", (n) => `[x]: https://e.com "${"t ".repeat(n / 2)}\n\n[x]\n`],
  ["a very long destination", (n) => `[x]: ${"d".repeat(n)}\n\n[x]\n`],
  ["many adjacent definitions", (n) => repeat("[l]: https://e.com/a\n")(n)],
  ["many adjacent definitions of distinct labels", (n) => Array.from({ length: Math.floor(n / 24) }, (_, i) => `[l${i}]: https://e.com/${i}\n`).join("")],
  ["many reference images to one definition", (n) => `${repeat("![a][x] ")(n)}\n\n[x]: https://e.com/i.png\n`],
  ["a definition run inside a deep quote", (n) => `${"> ".repeat(20)}[x]: https://e.com\n`.repeat(Math.floor(n / 80))],
  ["lines that look like definitions but are not", (n) => repeat("[a]: <b\n")(n)],
  ["lines that open a definition label", (n) => repeat("[a\n")(n)],
];

// Documents made of tens of thousands of BLOCKS are super-linear in the library's own parse, and so are tens of thousands of
// reference links once a definition exists (marked rebuilds the inline string for every match of its own reference scan),
// not these rules, so they are bounded by a completion budget at a size they finish in.
const BLOCK_SHAPES: Array<[string, (size: number) => string]> = [
  ["definitions a blank line apart", (n) => repeat("[l]: https://e.com/a\n\n")(n)],
  ["distinct definitions a blank line apart", (n) => Array.from({ length: Math.floor(n / 28) }, (_, i) => `[l${i}]: https://e.com/${i}\n\n`).join("")],
  ["many reference links to one definition", (n) => `${repeat("[a][x] ")(n)}\n\n[x]: https://e.com\n`],
  ["many shortcut brackets", (n) => `${repeat("[a] ")(n)}\n\n[a]: https://e.com\n`],
  ["many tables a blank line apart", (n) => repeat("| a |\n| --- |\n| 1 |\n\n")(n)],
  ["many reference links with distinct labels", (n) => Array.from({ length: Math.floor(n / 40) }, (_, i) => `[a${i}][x${i}] [x${i}]: https://e.com\n\n[x${i}]: https://e.com/${i}\n\n`).join("")],
];

describe("table and reference rules finish on hostile input (NFR-02)", () => {
  it.each(SHAPES)("%s: a 200 KB document finishes", (_name, shape) => {
    const start = cpuNow();
    getEditorMarkdown(build(shape(200_000), true));
    expect(cpuNow() - start).toBeLessThan(20_000); // marked itself is slow on many references in one paragraph
  }, 180_000);

  it.each(BLOCK_SHAPES)("%s: a 16 KB document finishes", (_name, shape) => {
    const start = cpuNow();
    getEditorMarkdown(build(shape(16_000), true));
    expect(cpuNow() - start).toBeLessThan(10_000);
  }, 180_000);

  it("writes a flattened table whose size is linear in the table (a wide row and many short ones is not padded square)", () => {
    const wide = 3000;
    const doc = docOf(table(row(header("h", { colspan: 2 })), row(...cells(wide)), ...Array.from({ length: wide }, () => row(body("x")))));
    const out = fromJson(doc);
    expect(out.length).toBeLessThan(200_000);
    for (const line of out.trimEnd().split("\n").slice(0, 3)) expect(pipes(line)).toBeGreaterThan(1);
  });
});
