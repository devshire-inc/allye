import { Editor } from "@tiptap/react";
import { afterEach, describe, expect, it } from "vitest";

import { buildEditorExtensions as buildV2Extensions } from "@v2/patterns/editor/schema/extensions";
import { getEditorMarkdown as getV2Markdown } from "@v2/patterns/editor/schema/stable-markdown";

// Stock Link policy after the TipTap 3.32.0 bump (ALY-143.2): extension-link 3.19.0 let any `scheme:` through
// isAllowedUri (regex bug), 3.32.0 fixed it, so `kb-page:` and `kb-attachment:` are registered explicitly on every
// stock Link, and nothing else is.

const ALLOWED = [
  "[guide](kb-page:k7Xp3mQ9ab)",
  "[section](kb-page:k7Xp3mQ9ab#rollback)",
  "[file](kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001)",
];
/** A refused link is written back as escaped text (`\\[x\\](...)`), never as a link. */
const STILL_A_LINK = /(?<!\\)\[x\]\(/;
const REJECTED = ["javascript:alert(1)", "data:text/html,x", "vbscript:x", "foo:bar", "kb-other:x", "JaVaScRiPt:alert(1)"];

const editors: Editor[] = [];
afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy());
});

function viaEditor(markdown: string, extensions: ReturnType<typeof buildV2Extensions>, read: (editor: Editor) => string): string {
  const editor = new Editor({ extensions, content: markdown });
  editors.push(editor);
  return read(editor);
}

const configs: Record<string, (md: string) => string> = {
  v2Base: (md) => viaEditor(md, buildV2Extensions({ kbPolicy: false }), getV2Markdown),
};

describe("stock Link protocols (kb-page, kb-attachment)", () => {
  for (const [name, run] of Object.entries(configs)) {
    it(`${name} keeps the KB links as links`, () => {
      for (const link of ALLOWED) expect(run(`See ${link}.`)).toContain(link);
    });

    it(`${name} still refuses unregistered schemes`, () => {
      for (const target of REJECTED) {
        const out = run(`See [x](${target}).`);
        expect(out, target).not.toMatch(STILL_A_LINK);
      }
    });
  }

  it("never renders an href starting with javascript:", () => {
    const editor = new Editor({ extensions: buildV2Extensions({ kbPolicy: false }), content: "[a](javascript:alert(1)) [b](JaVaScRiPt:alert(1)) [c](kb-page:k7Xp3mQ9ab)" });
    editors.push(editor);
    const hrefs = [...editor.getHTML().matchAll(/href="([^"]*)"/g)].map((m) => m[1].toLowerCase());
    expect(hrefs).toEqual(["kb-page:k7xp3mq9ab"]);
  });
});
