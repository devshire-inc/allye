import { Editor } from "@tiptap/react";
import { afterEach, describe, expect, it } from "vitest";

import { buildEditorExtensions } from "../schema/extensions";
import { getEditorMarkdown } from "../schema/stable-markdown";

// The v2 stable Markdown serializer pieces (ALY-73.13; AC-09, D-07), applied unconditionally by the v2 list.

const editors: Editor[] = [];
afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy());
});
const make = (content: string) => {
  const editor = new Editor({ extensions: buildEditorExtensions(), content });
  editors.push(editor);
  return editor;
};

describe("StableMarkdown (unconditional)", () => {
  it("keeps spec anchors and [NEEDS CLARIFICATION] unescaped", () => {
    const md = "[AC-01] one\n\n[BR-12] two\n\n[NEEDS CLARIFICATION]\n";
    expect(getEditorMarkdown(make(md))).toBe(md);
  });

  it("still escapes a bracket pair that is a link label or a definition", () => {
    const out = getEditorMarkdown(make("a \\[AC-01\\](x) b\n"));
    expect(out).toContain("\\[AC-01\\]");
  });

  it("ends with exactly one newline and keeps empty documents empty", () => {
    expect(getEditorMarkdown(make("hello\n\n\n"))).toBe("hello\n");
    expect(getEditorMarkdown(make(""))).toBe("");
  });

  it("writes tight lists with `-` and keeps heading levels 1-6", () => {
    expect(getEditorMarkdown(make("* a\n* b\n"))).toBe("- a\n- b\n");
    expect(getEditorMarkdown(make("###### six\n"))).toBe("###### six\n");
  });

  it("keeps the tightness of task lists", () => {
    const tight = "- [ ] a\n- [x] b\n";
    expect(getEditorMarkdown(make(tight))).toBe(tight);
    const loose = "- [ ] a\n\n- [x] b\n";
    expect(getEditorMarkdown(make(loose))).toBe(loose);
  });

  it("alternates - and * between adjacent bullet lists so they stay separate", () => {
    const md = "- a\n\n\n* b\n\n\n- c\n";
    expect(getEditorMarkdown(make(md))).toBe(md);
  });
});
