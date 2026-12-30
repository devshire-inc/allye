import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { marked } from "marked";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildEditorExtensions } from "@v2/patterns/editor/schema/extensions";

import { createMarkdownExtension, getEditorMarkdown } from "../index";

// The compat shim and the private Marked (ALY-143.3; AC-12, AC-07, D-16, D-19, BR-09): the storage API of the old
// library keeps working on the new one, a string `content` is Markdown without `contentType`, and the editor never
// touches the global `marked` the viewers share.

const SOURCE = "# Title\n\nSome *emphasis* and a [link](https://example.com).\n\n- one\n- two\n";

const editors: Editor[] = [];
afterEach(() => editors.splice(0).forEach((editor) => editor.destroy()));

function create(extensions: ReturnType<typeof buildEditorExtensions>, content?: string, onUpdate?: () => void): Editor {
  const editor = new Editor({ extensions, content, onUpdate });
  editors.push(editor);
  return editor;
}

const storageMarkdown = (editor: Editor): string => (editor.storage as unknown as { markdown: { getMarkdown: () => string } }).markdown.getMarkdown();

const CONFIGURATIONS: [string, () => ReturnType<typeof buildEditorExtensions>][] = [
  ["v2 kb preset", () => buildEditorExtensions({ kbPolicy: true })],
  ["v2 base preset", () => buildEditorExtensions({ kbPolicy: false })],
  ["adapter alone, stable", () => [StarterKit, createMarkdownExtension({ stable: true })]],
  ["adapter alone, stock", () => [StarterKit, createMarkdownExtension({ stable: false })]],
];

describe("compat shim (AC-12, D-16): storage.markdown.getMarkdown() and string content as Markdown", () => {
  it.each(CONFIGURATIONS)("%s: editor.storage.markdown.getMarkdown() serializes through the new API and a string content is parsed as Markdown without contentType", (_name, extensions) => {
    const editor = create(extensions(), SOURCE);
    // string `content` at construction, no `contentType`: Markdown (the new library alone would read it as HTML)
    expect(editor.getJSON().content?.map((node) => node.type)).toEqual(["heading", "paragraph", "bulletList"]);
    // the shim delegates to the new API
    const viaShim = storageMarkdown(editor);
    expect(viaShim).toBe(editor.getMarkdown());
    expect(viaShim.replace(/\n+$/, "")).toBe(SOURCE.trimEnd());
    expect(getEditorMarkdown(editor)).toBe(viaShim);
  });

  it("the stable flag decides the trailing newline: one for stable, none added for stock", () => {
    expect(storageMarkdown(create([StarterKit, createMarkdownExtension({ stable: true })], "a"))).toBe("a\n");
    expect(storageMarkdown(create([StarterKit, createMarkdownExtension({ stable: false })], "a"))).toBe("a");
    expect(storageMarkdown(create([StarterKit, createMarkdownExtension({ stable: true })], ""))).toBe("");
  });

  it("production call sites that set content later pass contentType 'markdown'", () => {
    const editor = create(buildEditorExtensions({}), "old");
    editor.commands.setContent("## New\n\n- x\n", { contentType: "markdown", emitUpdate: false });
    // (StarterKit's trailing node may append an empty paragraph after a transaction; it serializes to nothing.)
    expect(editor.getJSON().content?.slice(0, 2).map((node) => node.type)).toEqual(["heading", "bulletList"]);
    expect(storageMarkdown(editor)).toBe("## New\n\n- x\n");
  });

  it("an explicit contentType html is left to the library", () => {
    const editor = new Editor({ extensions: [StarterKit, createMarkdownExtension({ stable: true })], content: "<h2>Html</h2>", contentType: "html" });
    editors.push(editor);
    expect(editor.getJSON().content?.[0]).toMatchObject({ type: "heading", attrs: { level: 2 } });
  });

  it("opening a document emits no update (AC-16, D-06)", () => {
    const onUpdate = vi.fn();
    const editor = create(buildEditorExtensions({ kbPolicy: true }), SOURCE, onUpdate);
    editor.commands.setContent(SOURCE, { contentType: "markdown", emitUpdate: false });
    expect(onUpdate).not.toHaveBeenCalled();
  });
});

describe("a private Marked (AC-07, D-19, BR-09)", () => {
  const VIEWER_SAMPLE = "line one\nline two\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n<b>raw</b> [x](https://example.com)\n";

  it("leaves the global marked unchanged: the viewer output is identical before and after editors are created", () => {
    const before = { html: marked.parse(VIEWER_SAMPLE), defaults: JSON.stringify(marked.defaults) };
    create(buildEditorExtensions({ kbPolicy: true }), SOURCE);
    create(buildEditorExtensions({ kbPolicy: false }), SOURCE);
    expect(marked.parse(VIEWER_SAMPLE)).toBe(before.html);
    expect(JSON.stringify(marked.defaults)).toBe(before.defaults);
    expect(marked.defaults.extensions ?? null).toBeNull();
  });

  it("uses a different Marked instance for every editor", () => {
    const first = create(buildEditorExtensions({}), "a");
    const second = create(buildEditorExtensions({}), "a");
    expect(first.markdown?.instance).toBeDefined();
    expect(first.markdown?.instance).not.toBe(marked);
    expect(first.markdown?.instance).not.toBe(second.markdown?.instance);
  });

  it("the viewer's breaks option does not change the editor's bytes", () => {
    const withoutBreaks = storageMarkdown(create(buildEditorExtensions({}), "line one\nline two\n"));
    const previous = marked.defaults.breaks;
    marked.setOptions({ breaks: true, gfm: false });
    try {
      const withBreaks = storageMarkdown(create(buildEditorExtensions({}), "line one\nline two\n"));
      expect(withBreaks).toBe(withoutBreaks);
    } finally {
      marked.setOptions({ breaks: previous ?? false, gfm: true });
    }
  });
});
