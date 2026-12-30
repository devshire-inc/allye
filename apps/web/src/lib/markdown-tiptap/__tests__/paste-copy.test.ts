import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/react";

import { getEditorMarkdown } from "../index";
import { copy, FakeDataTransfer, makeEditor, paste, PRESETS, targetsOf, typesOf, type Preset } from "./clipboard-harness";

// Paste and copy as Markdown (ALY-143.5; AC-15, AC-05, BR-03): @tiptap/markdown 3.32.0 has no clipboard hook, so the
// adapter owns a ProseMirror plugin (safety.ts, createClipboardPlugin). jsdom has no DataTransfer: a fake one.

const editors: Editor[] = [];
const build = (preset: Preset, content = ""): Editor => {
  const editor = makeEditor(preset, content);
  editors.push(editor);
  return editor;
};
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

describe("the fake DataTransfer", () => {
  it("stores what is set and clears it", () => {
    const data = new FakeDataTransfer({ "text/plain": "a" });
    data.setData("text/html", "<b>");
    expect(data.types).toEqual(["text/plain", "text/html"]);
    expect(data.getData("text/plain")).toBe("a");
    data.clearData();
    expect(data.getData("text/plain")).toBe("");
  });
});

describe.each(PRESETS)("paste (%s preset)", (preset) => {
  it("parses pasted text as Markdown blocks", () => {
    const editor = build(preset);
    expect(paste(editor, "# Title\n\n- one\n- two\n\n**bold** and `code`\n")).toBe(true);
    const types = typesOf(editor.getJSON());
    expect(types).toContain("heading");
    expect(types).toContain("bulletList");
    expect(getEditorMarkdown(editor)).toBe("# Title\n\n- one\n- two\n\n**bold** and `code`\n");
  });

  it("a single line merges into the current paragraph", () => {
    const editor = build(preset, "start end\n");
    editor.commands.setTextSelection(7);
    paste(editor, "**x**");
    expect(getEditorMarkdown(editor)).toBe("start **x**end\n");
  });

  it("is the same document as the seed parse of the same text", () => {
    const text = "## H\n\n> quote\n\n1. a\n2. b\n\n[l](https://example.com)\n";
    const pasted = build(preset);
    paste(pasted, text);
    expect(getEditorMarkdown(pasted)).toBe(getEditorMarkdown(build(preset, text)));
  });

  it("a plain (shift) paste keeps the text literal", () => {
    const editor = build(preset);
    const input = (editor.view as unknown as { input: { shiftKey: boolean } }).input;
    input.shiftKey = true;
    paste(editor, "# not a heading\nsecond");
    expect(typesOf(editor.getJSON())).not.toContain("heading");
    input.shiftKey = false;
  });

  it("a hostile text paste leaves no unsafe target, no HTML", () => {
    const editor = build(preset);
    paste(
      editor,
      [
        "[a](javascript:alert(1))",
        "[b](data:text/html,<b>x</b>)",
        "[c](//host/x)",
        "[d](/\\host/x)",
        "[e](\\\\host\\x)",
        "[f](jav&#x61;script:alert(1))",
        "[g](%6Aavascript:alert(1))",
        "<script>alert(1)</script> <img src=x onerror=alert(1)>",
        "![](https://track.example/p.png)",
        "![h](javascript:alert(1))",
      ].join("\n\n"),
    );
    const json = editor.getJSON();
    const { links, images } = targetsOf(json);
    for (const href of links) expect(href).not.toMatch(/^\s*(?:javascript|data|vbscript):/i);
    // The stock policy of the base preset keeps relative and protocol-relative links (the golden does too).
    if (preset === "kb") for (const href of links) expect(href).not.toMatch(/^\/|^%5C/i);
    expect(links).not.toContain("javascript:alert(1)");
    if (preset === "kb") {
      expect(links.filter((href) => !/^(?:https?:|mailto:|kb-)/.test(href))).toEqual([]);
      // The tracking image is not an image: a raw span, never fetched.
      expect(images).toEqual([]);
      expect(typesOf(json)).toContain("kbRawMarkdown");
    }
    for (const src of images) expect(src).not.toMatch(/^\s*(?:javascript|data|vbscript):/i);
    expect(typesOf(json).has("html")).toBe(false);
    expect(getEditorMarkdown(editor)).not.toMatch(/<script|<img/i);
  });

  it("pasted HTML goes through the schema rules: no script link, no payload attributes (kb)", () => {
    const editor = build(preset);
    const html =
      '<p><a href="javascript:alert(1)">js</a> <a href="https://ok.example">ok</a></p>' +
      '<pre data-kb-front-matter>---\nx: 1\n---</pre><hr data-markup="evil"><span data-kb-raw="![a](https://t.example/p.png)">raw</span>';
    paste(editor, "ignored", html);
    const json = editor.getJSON();
    expect(targetsOf(json).links).not.toContain("javascript:alert(1)");
    expect(targetsOf(json).links).toContain("https://ok.example");
    if (preset === "kb") {
      const types = typesOf(json);
      expect(types.has("kbFrontMatter")).toBe(false);
      expect(types.has("kbRawMarkdown")).toBe(false);
    }
    expect(getEditorMarkdown(editor)).not.toContain("evil");
  });

  it("a paste larger than the cap inserts nothing and keeps the document", () => {
    const editor = build(preset, "keep\n");
    paste(editor, "x".repeat(300_000));
    expect(getEditorMarkdown(editor)).toBe("keep\n");
  });
});

describe.each(PRESETS)("copy (%s preset)", (preset) => {
  it("writes the same Markdown as the serializer, plus HTML", () => {
    const text = "# Title\n\n- one\n- two\n\n> quote\n\n**bold** [l](https://example.com)\n";
    const editor = build(preset, text);
    editor.commands.selectAll();
    const data = copy(editor);
    expect(data.getData("text/plain")).toBe(getEditorMarkdown(editor));
    expect(data.getData("text/plain")).toBe(text);
    expect(data.getData("text/html")).toContain("<h1");
  });

  it("an inline selection is written without a block separator", () => {
    const editor = build(preset, "one **two** three\n");
    editor.commands.setTextSelection({ from: 5, to: 8 });
    expect(copy(editor).getData("text/plain")).toBe("**two**");
  });

  it("copy then paste round trips", () => {
    const text = "## H\n\n1. a\n2. b\n\n`code` and [l](https://example.com)\n";
    const source = build(preset, text);
    source.commands.selectAll();
    const copied = copy(source).getData("text/plain");
    const target = build(preset);
    paste(target, copied);
    expect(getEditorMarkdown(target)).toBe(text);
  });
});

describe.each(PRESETS)("paste of block images (%s preset) builds a valid document", (preset) => {
  const img = "![x](https://u.example/a.png)";
  it.each([`[${img}](https://l.com)`, `**${img}**`, `# ${img}`, `# a ${img} b`, `- ${img} text`, `- ${img}`, `- [ ] ${img} t`, `| a |\n| - |\n| ${img} t |`, `*a ${img} b*`, `a ${img} b`])("%j", (markdown) => {
    const editor = build(preset);
    paste(editor, markdown);
    expect(() => editor.state.doc.check()).not.toThrow();
    const nested = build(preset, "- item\n");
    paste(nested, markdown);
    expect(() => nested.state.doc.check()).not.toThrow();
  });
});
