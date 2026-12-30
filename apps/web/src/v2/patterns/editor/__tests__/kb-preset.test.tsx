import { Editor as CoreEditor } from "@tiptap/core";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { Plugin } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import Image from "@tiptap/extension-image";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_EDITOR_PRESET, EDITOR_PRESETS } from "../presets";
import { PRESETS, extensionsForPreset, menusForPreset } from "../presets/registry";
import {
  SIGNED,
  UUID_A,
  destroyKbEditors,
  fakeAttachments,
  file,
  installIntersectionObserver,
  makeKbEditor,
  markdownOf,
} from "./kb-harness";
import { mountEditor, md } from "./editor-harness";

// The kb preset (ALY-73.18; AC-03, AC-09, BR-09, D-07): base + the KB link policy and document guards, page links
// and attachments, on injected services. Tests the registry, the policy differences with base, the zero duplicate
// extension names, the H1 spike (a plugin supplies the one image NodeView) and the real Editor wiring.

beforeEach(() => installIntersectionObserver());
afterEach(() => {
  destroyKbEditors();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const names = (preset: "base" | "kb") => extensionsForPreset(preset, { attachments: fakeAttachments().service }).map((e) => e.name);

describe("kb preset registry", () => {
  it("lists base and kb, in the registry too, and base stays the default", () => {
    expect([...EDITOR_PRESETS]).toEqual(["base", "kb"]);
    expect(Object.keys(PRESETS).sort()).toEqual(["base", "kb"]);
    expect(DEFAULT_EDITOR_PRESET).toBe("base");
  });

  it("kb = base + the KB link policy, page links and attachments; both carry the document guards", () => {
    const base = names("base");
    const kb = names("kb");
    // The strict images are the base preset's; kb's image view is its attachments extension (ALY-73.25). The base
    // preset's table cell keys and paste are its own (ALY-137): the kb preset keeps the stock Enter, and its link
    // policy already strips the KB payload attributes of pasted HTML.
    const baseOnly = ["editorStrictImages", "v2BaseTableCellKeys", "v2BasePaste"];
    for (const name of base.filter((n) => !baseOnly.includes(n))) expect(kb).toContain(name);
    for (const name of baseOnly) {
      expect(kb).not.toContain(name);
      expect(base).toContain(name);
    }
    for (const name of ["kbLinkPolicy", "kbPageLinks"]) {
      expect(kb).toContain(name);
      expect(base).not.toContain(name);
    }
    // ALY-137 D-02: the base preset has the same cell guards as the kb preset.
    expect(kb).toContain("kbDocumentGuards");
    expect(base).toContain("kbDocumentGuards");
    expect(kb.some((name) => /attachments/i.test(name ?? ""))).toBe(true);
    expect(base.some((name) => /attachments/i.test(name ?? ""))).toBe(false);
  });

  it("registers no extension twice (zero ProseMirror duplicate-name warnings)", () => {
    const all = names("kb");
    expect(new Set(all).size).toBe(all.length);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    makeKbEditor({ services: { attachments: fakeAttachments().service } });
    expect(warn.mock.calls.filter((call) => String(call[0]).includes("Duplicate extension names"))).toEqual([]);
  });

  it("has its own menus component, different from base", () => {
    expect(menusForPreset("kb")).not.toBe(menusForPreset("base"));
  });
});

describe("kb vs base policy", () => {
  const BODY = "See [the guide](/docs/guide).\n\n![diagram](https://cdn.example/diagram.png)\n";

  it("kb refuses a relative link and a remote image (verbatim text), base keeps both", () => {
    const kb = makeKbEditor({ content: BODY });
    const html = kb.getHTML();
    expect(html).not.toContain('href="/docs/guide"');
    expect(html).not.toContain("<img");
    expect(html).toContain("data-kb-raw");
    const base = new CoreEditor({ extensions: extensionsForPreset("base", {}), content: BODY });
    expect(base.getHTML()).toContain('href="/docs/guide"');
    expect(base.getHTML()).toMatch(/<img [^>]*src="https:\/\/cdn\.example\/diagram\.png"/);
    base.destroy();
  });

  it("a remote image left in a page stays inert text and round-trips verbatim", () => {
    const editor = makeKbEditor({ content: "before\n\n![x](https://evil.example/p.png)\n\nafter\n" });
    const raw = editor.view.dom.querySelector("[data-kb-raw]");
    expect(raw?.textContent).toBe("![x](https://evil.example/p.png)");
    expect(editor.view.dom.querySelector("img:not(.ProseMirror-separator)")).toBeNull();
    expect(markdownOf(editor)).toContain("![x](https://evil.example/p.png)");
  });

  it("the guards refuse a block moved into a table cell (B1)", () => {
    const editor = makeKbEditor({ content: "# Head\n\n| h1 | h2 |\n| --- | --- |\n| c | d |\n" });
    const before = markdownOf(editor);
    let cell = -1;
    editor.state.doc.descendants((node, pos) => {
      if (cell < 0 && node.type.name === "tableCell") cell = pos + 1;
    });
    editor.commands.setTextSelection(cell + 1);
    editor.view.pasteHTML("<h1>x</h1><ul><li>y</li></ul>", new Event("paste") as ClipboardEvent);
    let ok = true;
    editor.state.doc.descendants((node) => {
      if ((node.type.name === "tableCell" || node.type.name === "tableHeader") && (node.childCount !== 1 || node.firstChild?.type.name !== "paragraph")) ok = false;
    });
    expect(ok).toBe(true);
    expect(markdownOf(editor)).toContain("| c | d |");
    expect(before).toContain("| c | d |");
  });

  describe("table cells: the kb preset keeps its behaviour (ALY-137 AC-01)", () => {
    const TABLE = "| h1 | h2 |\n| --- | --- |\n| a | b |\n| c | d |\n";
    const endOfCell = (editor: CoreEditor, row: number, col: number) => {
      let pos = -1;
      editor.state.doc.descendants((node, at) => {
        if (pos < 0 && node.type.name === "table") {
          let p = at + 1;
          for (let r = 0; r < row; r += 1) p += node.child(r).nodeSize;
          p += 1;
          for (let c = 0; c < col; c += 1) p += node.child(row).child(c).nodeSize;
          pos = p + 2 + (node.child(row).child(col).firstChild?.content.size ?? 0);
        }
        return pos < 0;
      });
      return pos;
    };
    const caretRow = (editor: CoreEditor) => {
      const { $head } = editor.state.selection;
      for (let depth = $head.depth; depth > 1; depth -= 1) {
        if (/^table(Cell|Header)$/.test($head.node(depth).type.name)) return $head.index(depth - 2);
      }
      return -1;
    };

    it("Enter in a cell is unchanged: the guards refuse the split, the caret stays and no row is added", () => {
      const editor = makeKbEditor({ content: TABLE });
      editor.commands.setTextSelection(endOfCell(editor, 2, 1));
      editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
      expect(caretRow(editor)).toBe(2);
      expect(markdownOf(editor)).toBe(TABLE);
    });

    it("multi-line text pasted into a cell is still refused (no flatten in the kb preset)", () => {
      const editor = makeKbEditor({ content: TABLE });
      editor.commands.setTextSelection(endOfCell(editor, 1, 0));
      editor.view.pasteText("one\n\ntwo", new Event("paste") as ClipboardEvent);
      expect(markdownOf(editor)).toBe(TABLE);
    });
  });

  it("round-trips KB Markdown byte-for-byte (callout, task list, table, code, attachment image and file link)", () => {
    const source = [
      "# Title",
      "",
      "> [!NOTE]",
      "> A callout",
      "",
      "- [ ] one",
      "- [x] two",
      "",
      "| a | b |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "```ts",
      "const a = 1;",
      "```",
      "",
      `![chart](kb-attachment:${UUID_A})`,
      "",
      "[report](kb-attachment:22222222-2222-4222-8222-222222222222) and [a page](kb-page:AbCdEfGh12#intro)",
      "",
    ].join("\n");
    const editor = makeKbEditor({ content: source, services: { attachments: fakeAttachments().service } });
    expect(markdownOf(editor)).toBe(source);
  });
});

describe("H1 spike: a v2 plugin supplies the one image NodeView", () => {
  it("a ProseMirror plugin's nodeViews.image replaces the stock image rendering of the schema Image node", () => {
    const calls: string[] = [];
    const editor = new CoreEditor({
      extensions: [StarterKit, Image],
      content: "<p>x</p>",
    });
    editor.registerPlugin(
      new Plugin({
        props: {
          nodeViews: {
            image: (node) => {
              calls.push(String(node.attrs.alt));
              const dom = document.createElement("div");
              dom.setAttribute("data-spike", "1");
              return { dom };
            },
          },
        },
      }),
    );
    editor.commands.insertContent({ type: "image", attrs: { src: "kb-attachment:x", alt: "a" } });
    expect(calls).toEqual(["a"]);
    expect(editor.view.dom.querySelector("[data-spike]")).not.toBeNull();
    expect(editor.view.dom.querySelector("img")).toBeNull();
    editor.destroy();
  });

});

describe("kb preset in the real Editor", () => {
  const files = (list: File[]) => ({ files: list, types: ["Files"], getData: () => "" });

  it("a pasted file reaches the attachments extension although services.upload is absent (the base file handler does not swallow it)", async () => {
    const attachments = fakeAttachments();
    const { editor, container } = await mountEditor("", { preset: "kb", services: { attachments: attachments.service, resolver: { url: vi.fn(async () => SIGNED) } } });
    const dom = editor.view.dom;
    act(() => {
      fireEvent.paste(dom, { clipboardData: files([file("shot.png", "image/png")]) });
    });
    expect(attachments.uploads).toHaveLength(1);
    expect(container.querySelector("[data-kb-upload-placeholder]")).not.toBeNull();
    attachments.uploads[0].resolve({ id: UUID_A, kind: "image" });
    await waitFor(() => expect(md(editor)).toContain(`![shot.png](kb-attachment:${UUID_A})`));
  });

  it("a drop of a file uploads too", async () => {
    const attachments = fakeAttachments();
    const { editor } = await mountEditor("hello", { preset: "kb", services: { attachments: attachments.service } });
    (editor.view as unknown as { posAtCoords: unknown }).posAtCoords = () => ({ pos: 1, inside: -1 });
    act(() => {
      fireEvent.drop(editor.view.dom, { dataTransfer: { files: [file("a.pdf", "application/pdf")], types: ["Files"] }, clientX: 1, clientY: 1 });
    });
    expect(attachments.uploads).toHaveLength(1);
  });

  it("rich clipboard content with a picture is pasted as content (not swallowed, not uploaded)", async () => {
    const attachments = fakeAttachments();
    const { editor } = await mountEditor("", { preset: "kb", services: { attachments: attachments.service } });
    const html = "<p>Quarter total</p>";
    act(() => {
      fireEvent.paste(editor.view.dom, {
        clipboardData: { files: [file("t.png", "image/png")], types: ["text/html", "Files"], getData: (t: string) => (t === "text/html" ? html : "") },
      });
    });
    expect(attachments.uploads).toHaveLength(0);
    await waitFor(() => expect(md(editor)).toContain("Quarter total"));
  });

  it("the base preset is unchanged: no page links, no attachment commands", async () => {
    const { editor } = await mountEditor("x", { preset: "base" });
    expect((editor.commands as Record<string, unknown>).insertAttachment).toBeUndefined();
    expect((editor.commands as Record<string, unknown>).openKbPageLinkPicker).toBeUndefined();
  });

  it("the kb slash menu offers image and file only with an attachments service", async () => {
    const { getKbSlashItems } = await import("@/components/kb/editor/slash-utils");
    const withService = makeKbEditor({ services: { attachments: fakeAttachments().service } });
    const without = makeKbEditor({});
    expect(getKbSlashItems(withService, "").map((i) => i.id)).toEqual(expect.arrayContaining(["image", "file"]));
    expect(getKbSlashItems(without, "").map((i) => i.id)).not.toContain("image");
    expect(getKbSlashItems(without, "").map((i) => i.id)).not.toContain("file");
  });
});
