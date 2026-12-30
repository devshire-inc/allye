import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/react";

import { getEditorMarkdown } from "../index";
import { makeEditor, PRESETS, targetsOf, type Preset } from "./clipboard-harness";

// An image inside a table cell is kept through parse and save, alt and src intact (ALY-167.5; AC-06, BR-04).

const editors: Editor[] = [];
const build = (preset: Preset, content: string): Editor => {
  const editor = makeEditor(preset, content);
  editors.push(editor);
  return editor;
};
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

const KB = "kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001";
const REMOTE = "https://cdn.example/a.png";

describe("a cell image survives a save in every preset (AC-06)", () => {
  const CASES = [
    ["only an image", `| a |\n| --- |\n| ![x](${KB}) |\n`],
    ["text then image", `| a | b |\n| --- | --- |\n| t ![x](${KB}) | c |\n`],
    ["image then text", `| a | b |\n| --- | --- |\n| ![x](${KB}) t | c |\n`],
    ["text, image, text", `| a | b |\n| --- | --- |\n| p ![x](${KB}) q | c |\n`],
    ["two images", `| a |\n| --- |\n| ![x](${KB}) ![y](${KB}) |\n`],
    ["in the header", `| ![h](${KB}) | b |\n| --- | --- |\n| 1 | 2 |\n`],
    ["alt and title", `| a |\n| --- |\n| ![an alt](${KB} "a title") |\n`],
    ["alt with a pipe", `| a |\n| --- |\n| ![a\\|b](${KB}) |\n`],
  ] as const;

  for (const preset of PRESETS) {
    it.each(CASES)(`${preset}: %s`, (_name, markdown) => {
      const once = getEditorMarkdown(build(preset, markdown));
      expect(once).toBe(markdown);
      expect(getEditorMarkdown(build(preset, once))).toBe(once);
    });
  }

  it("the image node keeps its alt and src", () => {
    const json = JSON.stringify(build("base", `| a |\n| --- |\n| ![an alt](${KB}) |\n`).getJSON());
    expect(json).toContain('"alt":"an alt"');
    expect(json).toContain(`"src":"${KB}"`);
  });

  it("a remote image in a cell is kept", () => {
    const markdown = `| a |\n| --- |\n| ![x](${REMOTE}) |\n`;
    expect(getEditorMarkdown(build("base", markdown))).toBe(markdown);
    expect(getEditorMarkdown(build("kb", markdown))).toBe(markdown);
  });

  it("a refused image target in a cell is no image", () => {
    const editor = build("base", "| a |\n| --- |\n| ![x](javascript:alert(1)) |\n");
    expect(targetsOf(editor.getJSON()).images).toEqual([]);
  });
});

describe("what stays as before (BR-04)", () => {
  it("a cell without an image is unchanged", () => {
    const markdown = "| a | b |\n| --- | --- |\n| plain text | `code` |\n";
    expect(getEditorMarkdown(build("base", markdown))).toBe(markdown);
  });

  it("a flattened table keeps the image of a cell", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            { type: "tableRow", content: [{ type: "tableHeader", attrs: { colspan: 2 }, content: [{ type: "paragraph", content: [{ type: "text", text: "h" }] }] }] },
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [{ type: "image", attrs: { src: KB, alt: "x" } }] },
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "c" }] }] },
              ],
            },
          ],
        },
      ],
    };
    const out = getEditorMarkdown(build("base", doc as unknown as string));
    expect(out).toContain(`![x](${KB})`);
    expect(getEditorMarkdown(build("base", out))).toBe(out);
  });
});
