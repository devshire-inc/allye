import { describe, expect, it } from "vitest";

import { mountEditor } from "../../editor/__tests__/editor-harness";
import { positionForTextOffset } from "../DocumentBody";

// The clicked text offset (non-blank characters before the click) maps to a ProseMirror position (ALY-133, AC-05),
// proved on a real TipTap document with several paragraphs, marks, a list and a heading.
const nonBlank = (text: string) => text.replace(/\s/g, "").length;

describe("positionForTextOffset", () => {
  it("lands after exactly N non-blank characters for every N of a multi-block document with marks", async () => {
    const markdown = "# Title here\n\nHello **bold** and _italic_ `code`\n\nSecond paragraph\n\n- one\n- two three\n";
    const { editor } = await mountEditor(markdown);
    const total = nonBlank(editor.state.doc.textBetween(0, editor.state.doc.content.size, ""));
    expect(total).toBeGreaterThan(30);
    for (let offset = 0; offset <= total; offset += 1) {
      const pos = positionForTextOffset(editor, offset);
      expect(nonBlank(editor.state.doc.textBetween(0, pos, "")), `offset ${offset}`).toBe(offset);
      expect(pos).toBeGreaterThanOrEqual(1);
      expect(pos).toBeLessThanOrEqual(editor.state.doc.content.size);
    }
  });

  it("clamps an offset beyond the text to the end of the last text node", async () => {
    const { editor } = await mountEditor("One\n\nTwo");
    const pos = positionForTextOffset(editor, 999);
    expect(editor.state.doc.textBetween(0, pos, "")).toBe("OneTwo");
  });

  it("falls back to the document start for an empty document", async () => {
    const { editor } = await mountEditor("");
    expect(positionForTextOffset(editor, 5)).toBe(1);
  });
});
