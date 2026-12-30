import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, describe, expect, it } from "vitest";

import { buildEditorExtensions } from "@v2/patterns/editor/schema/extensions";
import { legacy } from "./legacy-oracle";

import { createMarkdownExtension, getEditorMarkdown } from "../index";
import { finalizeOutput, prepareDocForSerialization } from "../stable-output";
import { decodeNamedEntities, encodeText, trimInlineEdges } from "../text-rules";
import { NEW_ENGINE_CONFIGURATIONS, loadGolden, runNewEngine, type GoldenCase } from "./engine-harness";
import { cpuNow } from "@/test/cpu-time";

// Lists, spacing and the end of the document (ALY-143.4; AC-04, AC-14, BR-01, D-11, D-21). Every expectation is the
// frozen golden (the output of the old serializer) or, for inputs the golden does not hold, the output of the old
// engine itself, which still ships next to the new one (D-15). The text rules (AC-13) are at the end; the seam they
// rely on is pinned in text-rules-seam.test.ts.

const golden = loadGolden();
const goldenCase = (id: string): GoldenCase => {
  const found = golden.cases.find((c) => c.id === id);
  if (!found) throw new Error(`the golden has no case ${id}`);
  return found;
};

const editors: Editor[] = [];
afterEach(() => editors.splice(0).forEach((editor) => editor.destroy()));

describe("the golden bytes of the list cases (AC-04)", () => {
  // The non-canonical spec fixture also holds anchors, a heading and a hard break (other rules); its list-marker run
  // is checked on the same document with those rules out of the way, against the same golden bytes.
  it.each(NEW_ENGINE_CONFIGURATIONS)("spec-noncanonical: the list-marker run is written as today / %s", (configuration) => {
    const { markdown, outputs } = goldenCase("spec-noncanonical");
    const want = outputs[configuration];
    if (typeof want !== "string") throw new Error("the golden output of spec-noncanonical is not a string");
    const plain = (text: string) => text.replace(/\[(?:BR|AC)-\d+\] /g, "").replace(/ +$/gm, "");
    expect(runNewEngine(plain(markdown), configuration)).toBe(plain(want));
    expect(plain(want)).toContain("- star bullets become dashes\n- second item\n\n\n* plus bullets too\n\n\n- loose list item\n\n- with a blank line between items\n");
  });

  it("three or more adjacent lists do not drift: the markers alternate and a second round trip is a fixed point", () => {
    const four = "- a\n\n\n* b\n\n\n- c\n\n\n* d\n";
    const once = runNewEngine(four, "v2Base");
    expect(once).toBe(four);
    expect(runNewEngine(once as string, "v2Base")).toBe(once);
  });

  it("the alternation lives in the JSON pre-pass only: without it the renderers write one marker", () => {
    const editor = new Editor({ extensions: buildEditorExtensions({}), content: "- a\n\n\n* b\n\n\n- c\n" });
    editors.push(editor);
    const doc = editor.getJSON();
    const lists = doc.content?.filter((node) => node.type === "bulletList") ?? [];
    expect(lists).toHaveLength(3);
    expect(lists.map((node) => node.attrs?.marker)).toEqual([undefined, undefined, undefined]);
    const prepared = prepareDocForSerialization(doc, { stable: true });
    expect(prepared.content?.map((node) => [node.attrs?.marker, node.attrs?.runIndex])).toEqual([
      ["-", 0],
      ["*", 1],
      ["-", 2],
    ]);
    // the editor document is untouched by the pre-pass
    expect(editor.getJSON().content?.[0].attrs?.marker).toBeUndefined();
    expect(editor.markdown?.serialize(doc)).not.toContain("*");
  });

  it("a blank paragraph between two lists breaks the run (as the old serializer counted the siblings)", () => {
    const doc = { type: "doc", content: [{ type: "bulletList" }, { type: "paragraph" }, { type: "bulletList" }] };
    expect(prepareDocForSerialization(doc, { stable: true }).content?.map((node) => [node.type, node.attrs?.marker])).toEqual([
      ["bulletList", "-"],
      ["bulletList", "-"],
    ]);
  });
});

describe("loose and tight lists keep their form for bullet, ordered and task lists (AC-04, D-11)", () => {
  const INPUTS: [string, string][] = [
    ["tight bullet", "- a\n- b\n"],
    ["loose bullet", "- a\n\n- b\n"],
    ["tight ordered", "1. a\n2. b\n"],
    ["loose ordered", "1. a\n\n2. b\n"],
    ["ordered with a start", "7. a\n8. b\n9. c\n10. d\n"],
    ["tight task", "- [ ] a\n- [x] b\n"],
    ["nested tight in loose", "- a\n\n  - b\n  - c\n\n- d\n"],
    ["nested loose in tight", "- a\n  - b\n\n  - c\n- d\n"],
    ["tight with a second block", "- a\n\n  more\n- b\n"],
    ["ordered after bullet", "- a\n\n1. b\n"],
    ["task nested in a loose bullet", "- a\n\n  - [ ] b\n  - [x] c\n\n- d\n"],
    ["quote inside a tight item makes the list loose", "- a\n  > q\n- b\n"],
    ["plus and paren markers", "+ a\n+ b\n\n1) c\n2) d\n"],
    ["empty item", "- a\n-\n- c\n"],
  ];

  it.each(INPUTS)("%s equals the old engine", (_name, markdown) => {
    expect(runNewEngine(markdown, "v2Base")).toBe(legacy(markdown));
    expect(runNewEngine(markdown, "v2Kb")).toBe(legacy(markdown));
  });

  it("the tight attribute comes from the token's loose flag and defaults to true for editor-created lists", () => {
    const parsed = new Editor({ extensions: buildEditorExtensions({}), content: "- a\n\n- b\n\n1. c\n2. d\n" });
    editors.push(parsed);
    expect(parsed.getJSON().content?.map((node) => [node.type, node.attrs?.tight])).toEqual([
      ["bulletList", false],
      ["orderedList", true],
    ]);

    const created = new Editor({
      extensions: buildEditorExtensions({}),
      content: { type: "doc", content: [{ type: "bulletList", content: ["x", "y"].map((text) => ({ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text }] }] })) }] },
    });
    editors.push(created);
    expect(created.getJSON().content?.[0].attrs?.tight).toBe(true);
    expect(getEditorMarkdown(created)).toBe("- x\n- y\n");
  });
});

describe("the end of the document (AC-14)", () => {
  const stableOnly = (finalNewline?: "always" | "follow-input") => [StarterKit, createMarkdownExtension({ stable: true, finalNewline })];
  const serialize = (extensions: ReturnType<typeof stableOnly>, content: string): string => {
    const editor = new Editor({ extensions, content });
    editors.push(editor);
    return getEditorMarkdown(editor);
  };

  it("stable output ends with exactly one newline by default, whatever the input ended with", () => {
    expect(serialize(stableOnly(), "text")).toBe("text\n");
    expect(serialize(stableOnly(), "text\n\n\n\n")).toBe("text\n");
    expect(serialize(stableOnly(), "- a\n- b\n\n\n\n")).toBe("- a\n- b\n");
    expect(serialize(stableOnly(), "")).toBe("");
    expect(serialize(stableOnly(), "  \n\t\n")).toBe("");
  });

  it("follow-input keeps a missing final newline missing (a lone CR is not a newline) and normalizes the rest", () => {
    expect(serialize(stableOnly("follow-input"), "text")).toBe("text");
    expect(serialize(stableOnly("follow-input"), "line one\r\rline two\r")).toBe("line one\n\nline two");
    expect(serialize(stableOnly("follow-input"), "text\n\n\n\n")).toBe("text\n");
    expect(serialize(stableOnly("follow-input"), "- a\n- b")).toBe("- a\n- b");
  });

  it("follow-input tracks every whole-document parse, so setContent updates it", () => {
    const editor = new Editor({ extensions: stableOnly("follow-input"), content: "a" });
    editors.push(editor);
    expect(getEditorMarkdown(editor)).toBe("a");
    editor.commands.setContent("b\n", { contentType: "markdown", emitUpdate: false });
    expect(getEditorMarkdown(editor)).toBe("b\n");
  });

  it("finalizeOutput is the only string pass: stock output is left alone", () => {
    expect(finalizeOutput("a\n\n\n", { stable: false, finalNewline: "always" }, false)).toBe("a\n\n\n");
    expect(finalizeOutput("a", { stable: true, finalNewline: "always" }, true)).toBe("a\n");
    expect(finalizeOutput("a\n\n", { stable: true, finalNewline: "follow-input" }, true)).toBe("a");
    expect(finalizeOutput(" \n", { stable: true, finalNewline: "always" }, false)).toBe("");
  });

  it("blank paragraphs the editor holds are not written (the old serializer wrote nothing for them)", () => {
    const editor = new Editor({ extensions: stableOnly(), content: "one\n\n\n\n\ntwo\n\n\n" });
    editors.push(editor);
    expect(getEditorMarkdown(editor)).toBe("one\n\ntwo\n");
  });
});

describe("the text rules (AC-13, D-21)", () => {
  const TEXT_IDS = [
    "entity:lt-script",
    "entity:amp-lt",
    "entity:decimal",
    "entity:hex",
    "entity:amp",
    "unicode:nbsp",
    "unicode:ampersand",
    "unicode:accents",
    "unicode:combining",
    "unicode:bidi-control",
    "bom:leading",
    "anchor:in-link-label",
    "anchor:escaped-pair",
    "anchor:escaped-in-sentence",
    "anchor:in-heading",
    "anchor:in-quote",
    "anchor:lowercase",
    "anchor:two-in-line",
    "anchor:ordinary-brackets",
    "anchor:followed-by-colon",
    "block:anchors stay unescaped",
    "stable:anchors",
    "stable:anchors-in-nested-lists",
    "stable:q-anchor",
    "default:anchors",
    "inline:escapes",
    "inline:special-leading-chars",
    "inline:star-underscore-words",
    "inline:heading-trailing-hashes",
    "inline:tabs-and-trailing-space",
  ];

  for (const id of TEXT_IDS) {
    for (const configuration of NEW_ENGINE_CONFIGURATIONS) {
      it(`${id} / ${configuration} equals the golden bytes`, () => {
        const { markdown, outputs } = goldenCase(id);
        expect(runNewEngine(markdown, configuration)).toBe(outputs[configuration]);
      });
    }
  }

  it("decoded entities never produce HTML nodes: the document is paragraphs of text", () => {
    for (const markdown of ["&lt;script&gt;alert(1)&lt;/script&gt;\n", "&#60;img src=x onerror=alert(1)&#62;\n", "&#x3C;b&#x3E; &copy; &amp;lt;i&amp;gt;\n"]) {
      const editor = new Editor({ extensions: buildEditorExtensions({ kbPolicy: true }), content: markdown });
      editors.push(editor);
      const types = new Set<string>();
      const walk = (node: { type?: string; content?: unknown[] }) => {
        if (node.type) types.add(node.type);
        for (const child of node.content ?? []) walk(child as { type?: string; content?: unknown[] });
      };
      walk(editor.getJSON());
      expect([...types].sort()).toEqual(["doc", "paragraph", "text"]);
      expect(editor.getHTML()).not.toMatch(/<(script|img|b|i)[\s>]/);
    }
  });

  it("v1 stable mode is unchanged: the default still adds the final newline (follow-input is opt-in)", () => {
    const editor = new Editor({ extensions: [StarterKit, createMarkdownExtension({ stable: true })], content: "no newline" });
    editors.push(editor);
    expect(getEditorMarkdown(editor)).toBe("no newline\n");
  });
});

describe("corrections", () => {
  const roundTrip = (markdown: string) => {
    const first = new Editor({ extensions: buildEditorExtensions({ kbPolicy: true }), content: markdown });
    editors.push(first);
    const written = getEditorMarkdown(first);
    const second = new Editor({ extensions: buildEditorExtensions({ kbPolicy: true }), content: written });
    editors.push(second);
    return { written, before: first.getJSON(), after: second.getJSON() };
  };

  it("every line after an embedded newline is a line start, so block openers stay escaped and the round trip is stable", () => {
    expect(encodeText("foo\n# bar\n- z\n1. y", { verbatimAnchors: true, atBlockStart: false })).toBe("foo\n\\# bar\n\\- z\n1\\. y");
    for (const markdown of ["**x** foo\n\\# bar\n\\- z\n", "foo\n\\# bar\n\\- z\n", "a  \n\\# bar\n", "*a*\n\\- b\n"]) {
      const { written, before, after } = roundTrip(markdown);
      expect(written, markdown).not.toMatch(/^(# |- )/m);
      expect(after, markdown).toEqual(before);
    }
  });

  it("the text after a hard break starts a line", () => {
    const { written } = roundTrip("a  \n\\# bar\n");
    expect(written).toContain("\\# bar");
  });

  it("only unmarked edge text is trimmed", () => {
    const paragraph = (...content: object[]) => ({ type: "paragraph", content });
    const code = { type: "text", text: "  a  ", marks: [{ type: "code" }] };
    const link = { type: "text", text: "b ", marks: [{ type: "link", attrs: { href: "u" } }] };
    expect(trimInlineEdges(paragraph(code, link, { type: "text", text: " c " }))).toEqual(paragraph(code, link, { type: "text", text: " c" }));
    expect(trimInlineEdges(paragraph(code))).toEqual(paragraph(code));
    expect(trimInlineEdges(paragraph(link))).toEqual(paragraph(link));
    expect(trimInlineEdges(paragraph({ type: "text", text: " \u00a0x\ufeff" }))).toEqual(paragraph({ type: "text", text: "x" }));
  });

  it("250 nested ordered lists parse in linear time and keep their form", () => {
    let source = "";
    for (let level = 0; level < 250; level += 1) source += `${" ".repeat(3 * level)}1. a\n`;
    const started = cpuNow();
    const editor = new Editor({ extensions: buildEditorExtensions({ kbPolicy: false }), content: source });
    editors.push(editor);
    const markdown = getEditorMarkdown(editor);
    expect(cpuNow() - started).toBeLessThan(2500);
    expect(markdown.split("\n").filter(Boolean)).toHaveLength(250);
  });

  it("20k adjacent lists are annotated in linear time, with the right markers", () => {
    const doc = { type: "doc", content: Array.from({ length: 20_000 }, () => ({ type: "bulletList", content: [] })) };
    const started = cpuNow();
    const prepared = prepareDocForSerialization(doc, { stable: true });
    expect(cpuNow() - started).toBeLessThan(500);
    expect(prepared.content?.slice(0, 4).map((node) => [node.attrs?.marker, node.attrs?.runIndex])).toEqual([
      ["-", 0],
      ["*", 1],
      ["-", 2],
      ["*", 3],
    ]);
    expect(prepared.content?.[19_999].attrs?.runIndex).toBe(19_999);
  });

  it("an anchor at the end of a text is escaped when the next sibling would make it a link or a definition", () => {
    const verbatim = { verbatimAnchors: true, atBlockStart: false };
    expect(encodeText("see [AC-01]", { ...verbatim, nextChar: "(" })).toBe("see \\[AC-01\\]");
    expect(encodeText("see [AC-01]", { ...verbatim, nextChar: ":" })).toBe("see \\[AC-01\\]");
    expect(encodeText("see [AC-01]", { ...verbatim, nextChar: "[" })).toBe("see \\[AC-01\\]");
    expect(encodeText("see [AC-01]", { ...verbatim, nextChar: " " })).toBe("see [AC-01]");
    expect(encodeText("[AC-01] and [BR-02]", { ...verbatim, nextChar: "(" })).toBe("[AC-01] and \\[BR-02\\]");
    const editor = new Editor({
      extensions: buildEditorExtensions({ kbPolicy: false }),
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "[AC-01]" }, { type: "text", text: "label", marks: [{ type: "link", attrs: { href: "https://example.com/" } }] }] }] },
    });
    editors.push(editor);
    expect(getEditorMarkdown(editor)).toBe("\\[AC-01\\][label](https://example.com/)\n");
  });

  it("upper-case basic entities are decoded once, like the old parser", () => {
    expect(decodeNamedEntities("&LT;b&GT; &AMP;lt; &QUOT;")).toBe("&lt;b&gt; &amp;lt; &quot;");
    const editor = new Editor({ extensions: buildEditorExtensions({ kbPolicy: true }), content: "&AMP;lt;script&AMP;gt; &LT;b&GT;\n" });
    editors.push(editor);
    expect(editor.getJSON().content?.[0].content?.[0]).toMatchObject({ type: "text", text: "&lt;script&gt; <b>" });
  });

  it("a heading with an empty content array is still written", () => {
    const editor = new Editor({ extensions: buildEditorExtensions({ kbPolicy: true }), content: "###\n" });
    editors.push(editor);
    expect(getEditorMarkdown(editor)).toBe("### \n");
  });

  // The serializer marks edge spaces with these characters, so a document that holds them must come back unchanged.
  it.each(["v2Kb", "v2Base"] as const)("private-use characters in the text are kept / %s", (configuration) => {
    const text = "a\uE000b\uE001c";
    expect(runNewEngine(`${text} and [ link ](https://example.com) \n`, configuration)).toContain(text);
  });
});
