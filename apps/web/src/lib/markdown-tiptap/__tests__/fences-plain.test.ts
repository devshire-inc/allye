import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/react";

import { getEditorMarkdown } from "../index";
import { makeEditor, PRESETS, type Preset } from "./clipboard-harness";

// A fence of four backticks is kept on save, also in the v1 plain editors, and a block that holds a fence is never cut
// short (ALY-167.6; AC-07, BR-04).

const editors: Editor[] = [];
const build = (preset: Preset, content: string): Editor => {
  const editor = makeEditor(preset, content);
  editors.push(editor);
  return editor;
};
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

const KEPT = ["````\ncode\n````\n", "````js\nx\n````\n", "`````\nx\n`````\n", "````md\n```\nx\n```\n````\n", "```\ncode\n```\n", "```js\nx\n```\n"];

describe("the v2 editors keep the length of a backtick fence (AC-07)", () => {
  for (const preset of PRESETS) {
    it.each(KEPT)(`${preset}: %j`, (markdown) => {
      expect(getEditorMarkdown(build(preset, markdown))).toBe(markdown);
    });
  }
});
