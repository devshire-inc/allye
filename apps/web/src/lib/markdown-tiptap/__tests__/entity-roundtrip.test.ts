import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/react";

import { getEditorMarkdown } from "../index";
import { encodeText } from "../text-rules";
import { makeEditor, PRESETS, type Preset } from "./clipboard-harness";

// An entity written as text survives a save (ALY-167.4; AC-05, BR-04): `&amp;lt;` is the text `&lt;`, which is written
// `&amp;lt;` again instead of `&lt;` (that one would be read back as `<`).

const editors: Editor[] = [];
const build = (preset: Preset, content: string): Editor => {
  const editor = makeEditor(preset, content);
  editors.push(editor);
  return editor;
};
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

const SAME = ["&amp;lt;\n", "x &amp;lt; y\n", "&amp;amp;\n", "&amp;#60;\n", "&amp;#x3C;\n", "&amp;copy; 2026\n", "a &amp;lt;b&amp;gt; c\n"];

describe("an entity-shaped text is written with `&amp;` and is a fixed point (AC-05)", () => {
  for (const preset of PRESETS) {
    it.each(SAME)(`${preset}: %j`, (markdown) => {
      const once = getEditorMarkdown(build(preset, markdown));
      expect(once).toBe(markdown);
      expect(getEditorMarkdown(build(preset, once))).toBe(once);
    });
  }

  it("the text is the literal `&lt;`, not `<`", () => {
    expect(build("base", "&amp;lt;\n").getText()).toBe("&lt;");
  });
});

describe("what stays as before (BR-04)", () => {
  it.each([
    ["Tom & Jerry\n", "Tom & Jerry\n"],
    ["A & B &amp; C\n", "A & B & C\n"],
    ["a &lt; b\n", "a &lt; b\n"],
    ["R&D; and AT&T\n", "R&D; and AT&T\n"],
    ["&copy; 2026\n", "© 2026\n"],
  ])("%j", (markdown, expected) => {
    expect(getEditorMarkdown(build("base", markdown))).toBe(expected);
  });

  it("encodeText only escapes an `&` that begins an entity", () => {
    const options = { verbatimAnchors: false, atBlockStart: false };
    expect(encodeText("&lt; & &amp; &#38; &#x26; &x", options)).toBe("&amp;lt; & &amp;amp; &amp;#38; &amp;#x26; &x");
    expect(encodeText("a<b>&", options)).toBe("a&lt;b&gt;&");
  });

  it("code keeps its ampersands untouched", () => {
    const markdown = "`&amp;lt;`\n";
    expect(getEditorMarkdown(build("base", markdown))).toBe(markdown);
  });
});
