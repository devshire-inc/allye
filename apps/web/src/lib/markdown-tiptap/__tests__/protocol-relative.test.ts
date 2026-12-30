import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/react";

import { getEditorMarkdown, sanitizeDocJson } from "../index";
import { isProtocolRelativeHref, isProtocolRelativeSource } from "../safety";
import { makeEditor, PRESETS, targetsOf, type Preset } from "./clipboard-harness";

// Links to another host without a scheme (ALY-167.2; AC-01, AC-02, AC-03, BR-01, BR-02, D-04): `//host` and `/\host`
// never become a link mark in any preset, at parse and at the sanitize choke point; the label stays as text.

const editors: Editor[] = [];
const build = (preset: Preset, content: string): Editor => {
  const editor = makeEditor(preset, content);
  editors.push(editor);
  return editor;
};
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

const SOURCES = ["[x](//host/x)", "[x](/\\host/x)", "[x](  //host/x)", "[x](&#47;/host/x)", "[x](//host/x \"t\")", "[x][r]\n\n[r]: //host/x", "[x][r]\n\n[r]: /\\host/x"];

describe("a protocol-relative or backslash target is plain text in every preset (AC-01, AC-02)", () => {
  for (const preset of PRESETS) {
    it.each(SOURCES)(`${preset}: %j`, (source) => {
      const editor = build(preset, `${source}\n`);
      expect(targetsOf(editor.getJSON()).links).toEqual([]);
      expect(editor.getText()).toContain("x");
      expect(getEditorMarkdown(editor)).not.toMatch(/\]\(\/[/\\%]/);
    });
  }

  it.each(PRESETS)("%s: other relative and absolute targets stay links", (preset) => {
    const editor = build(preset, "[a](/docs/a) [b](https://ok.example/b) [c](./c) [d](#e)\n");
    // The kb preset has its own policy and keeps no relative path.
    expect(targetsOf(editor.getJSON()).links).toEqual(preset === "kb" ? ["https://ok.example/b", "#e"] : ["/docs/a", "https://ok.example/b", "./c", "#e"]);
  });

  it("the label keeps its marks", () => {
    const editor = build("base", "[**x** y](//host/x)\n");
    expect(getEditorMarkdown(editor)).toBe("**x** y\n");
  });
});

describe("sanitizeDocJson removes the link mark and keeps the text (AC-03, BR-02)", () => {
  const doc = (href: string) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href } }, { type: "bold" }] }] }],
  });

  it.each(["//host/x", "/\\host/x", "\\\\host", "\\/host", " //host", "\t/\\host", "///host", "/\n/host", "/\t\\host", "\r/\r/host"])("%j", (href) => {
    const clean = sanitizeDocJson(doc(href));
    expect(clean.content?.[0].content?.[0]).toEqual({ type: "text", text: "x", marks: [{ type: "bold" }] });
  });

  it.each(["/a//b", "/docs", "https://h/x", "./a", "#x", "mailto:a@b.c", "/%5Chost"])("keeps %j", (href) => {
    expect(sanitizeDocJson(doc(href)).content?.[0].content?.[0].marks?.[0]).toEqual({ type: "link", attrs: { href } });
  });

  it("is applied to the content an editor is given as JSON", () => {
    const editor = makeEditor("base", "");
    editors.push(editor);
    editor.commands.setContent(sanitizeDocJson(doc("//host/x")));
    expect(targetsOf(editor.getJSON()).links).toEqual([]);
  });
});

describe("the predicates", () => {
  it("source: reads entities and ignores leading junk", () => {
    expect(isProtocolRelativeSource("//h")).toBe(true);
    expect(isProtocolRelativeSource("/\\h")).toBe(true);
    expect(isProtocolRelativeSource("&#x2F;&#x2F;h")).toBe(true);
    expect(isProtocolRelativeSource("/h//x")).toBe(false);
    expect(isProtocolRelativeSource("https://h")).toBe(false);
  });
  it("href: not a string is not protocol-relative", () => {
    expect(isProtocolRelativeHref(undefined)).toBe(false);
    expect(isProtocolRelativeHref(3)).toBe(false);
  });
});
