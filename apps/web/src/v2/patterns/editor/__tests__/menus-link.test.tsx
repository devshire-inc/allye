import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Editor, type Editor as CoreEditor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { EditorContent, useEditor } from "@tiptap/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { kbStrings } from "@/lib/kb-strings";

import { BubbleMenu, baseMenuExtensions } from "../menus";
import { applyLink, isSafeLinkHref } from "../menus/link-command";
import { buildEditorExtensions } from "../schema/extensions";
import { getEditorMarkdown } from "../schema/stable-markdown";

import { destroyKbEditors, makeKbEditor } from "./kb-harness";

// The shared link command (ALY-136.1; BR-07, AC-09, D-09): the stricter of the KB D-08 policy and BR-07 wins for
// every entry point. The bubble entry is driven through the real menu, the direct command through bare editors.

vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn() } }));

const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;

const m = kbStrings.menus;

const REJECTED: Array<[string, string]> = [
  ["javascript", "javascript:alert(1)"],
  ["mixed case javascript", "JaVaScRiPt:alert(1)"],
  ["javascript entity colon", "javascript&colon;alert(1)"],
  ["numeric entity colon", "javascript&#58;alert(1)"],
  ["data", "data:text/html,<script>alert(1)</script>"],
  ["vbscript", "vbscript:msgbox(1)"],
  ["tab inside the scheme", "java\tscript:alert(1)"],
  ["newline inside the scheme", "java\nscript:alert(1)"],
  ["tab inside an https address", "https://exa\tmple.com"],
  ["control character", "\u0001javascript:alert(1)"],
  ["leading space trick", "  javascript:alert(1)"],
  ["leading space and tab", " \tjavascript:alert(1)"],
  ["protocol-relative", "//evil.example/x"],
  ["slash backslash", "/\\evil.example/x"],
  ["backslashes", "\\\\evil.example/x"],
  ["encoded protocol-relative", "%2f%2fevil.example/x"],
  ["encoded slash backslash", "%2f%5cevil.example"],
  ["double encoded", "%252f%252fevil.example"],
  ["encoded javascript", "%6aavascript:alert(1)"],
  ["relative absolute path", "/docs/page"],
  ["relative path", "docs/page"],
  ["relative parent", "../secret"],
  ["file", "file:///etc/passwd"],
  ["quote injection", 'https://a.b/"onmouseover=1'],
  ["empty", "   "],
  ["empty fragment", "#"],
];

const ACCEPTED: Array<[string, string]> = [
  ["https://example.com/docs", "https://example.com/docs"],
  ["http://example.com", "http://example.com"],
  ["HTTPS://Example.com", "HTTPS://Example.com"],
  ["example.com/docs", "https://example.com/docs"],
  ["localhost:3000/x", "https://localhost:3000/x"],
  ["mailto:me@example.com", "mailto:me@example.com"],
  ["#section", "#section"],
  ["kb-page:AbCdEfGhJk", "kb-page:AbCdEfGhJk"],
  ["kb-attachment:11111111-1111-4111-8111-111111111111", "kb-attachment:11111111-1111-4111-8111-111111111111"],
];

function linkHrefs(editor: CoreEditor): string[] {
  const hrefs: string[] = [];
  editor.state.doc.descendants((node) => {
    for (const mark of node.marks) if (mark.type.name === "link") hrefs.push(String(mark.attrs.href));
  });
  return hrefs;
}

function barePlain(content: string): CoreEditor {
  return new Editor({ extensions: buildEditorExtensions(), content });
}

const live: CoreEditor[] = [];
function withSelection(editor: CoreEditor, from: number, to: number): CoreEditor {
  live.push(editor);
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));
  return editor;
}

afterEach(() => {
  destroyKbEditors();
  live.splice(0).forEach((e) => e.destroy());
});

describe("isSafeLinkHref", () => {
  it.each(REJECTED)("rejects %s", (_name, input) => {
    expect(isSafeLinkHref(input)).toBe(false);
  });
  it.each(ACCEPTED)("accepts %s", (input) => {
    expect(isSafeLinkHref(input)).toBe(true);
  });
});

describe("applyLink (direct command)", () => {
  const presets: Array<[string, () => CoreEditor]> = [
    ["kb", () => makeKbEditor({ content: "hello world\n" })],
    ["base", () => barePlain("hello world\n")],
  ];

  for (const [preset, make] of presets) {
    describe(preset, () => {
      it.each(REJECTED)("never writes a link for %s", (_name, input) => {
        const editor = withSelection(make(), 1, 6);
        const result = applyLink(editor, input);
        expect(result.ok).toBe(false);
        expect(linkHrefs(editor)).toEqual([]);
        expect(getEditorMarkdown(editor)).toBe("hello world\n");
      });

      it.each(ACCEPTED)("applies %s", (input, href) => {
        const editor = withSelection(make(), 1, 6);
        const result = applyLink(editor, input);
        expect(result).toEqual({ ok: true, href });
        expect(linkHrefs(editor)).toEqual([href]);
      });
    });
  }

  it("is one undoable transaction", () => {
    const editor = withSelection(makeKbEditor({ content: "hello world\n" }), 1, 6);
    const dispatched: number[] = [];
    editor.on("transaction", ({ transaction }) => {
      if (transaction.docChanged) dispatched.push(1);
    });
    expect(applyLink(editor, "https://example.com")).toEqual({ ok: true, href: "https://example.com" });
    expect(dispatched).toHaveLength(1);
    editor.commands.undo();
    expect(linkHrefs(editor)).toEqual([]);
  });

  it("refuses when the editor is not editable and leaves the document alone", () => {
    const editor = withSelection(makeKbEditor({ content: "hello world\n" }), 1, 6);
    editor.setEditable(false);
    expect(applyLink(editor, "https://example.com")).toEqual({ ok: false, reason: "readOnly" });
    expect(linkHrefs(editor)).toEqual([]);
  });

  it("refuses on an empty selection outside a link", () => {
    const editor = withSelection(makeKbEditor({ content: "hello world\n" }), 3, 3);
    expect(applyLink(editor, "https://example.com")).toEqual({ ok: false, reason: "noSelection" });
  });

  it("changes the whole link when the caret is inside one", () => {
    const editor = withSelection(makeKbEditor({ content: "[hello](https://a.example) world\n" }), 3, 3);
    expect(applyLink(editor, "https://b.example")).toEqual({ ok: true, href: "https://b.example" });
    expect(linkHrefs(editor)).toEqual(["https://b.example"]);
  });

  it("refuses in an editor without a link mark", async () => {
    const { default: StarterKit } = await import("@tiptap/starter-kit");
    const editor = new Editor({ extensions: [StarterKit.configure({ link: false } as never)], content: "<p>hello</p>" });
    live.push(editor);
    if (!editor.schema.marks.link) {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 4)));
      expect(applyLink(editor, "https://example.com")).toEqual({ ok: false, reason: "unsupported" });
    }
  });
});

describe("applyLink (bubble entry)", () => {
  let editor: CoreEditor | null = null;

  function Harness() {
    const instance = useEditor({ extensions: [...buildEditorExtensions(), ...baseMenuExtensions()], content: "hello world\n" });
    editor = instance;
    return (
      <>
        <EditorContent editor={instance} />
        <BubbleMenu editor={instance} />
      </>
    );
  }

  async function openLinkInput() {
    editor = null;
    render(<Harness />);
    await waitFor(() => expect(editor?.view.dom).toBeTruthy());
    act(() => {
      fireEvent.focus(editor!.view.dom);
      editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, 1, 6)));
    });
    const bar = await screen.findByRole("toolbar");
    fireEvent.click(within(bar).getByRole("button", { name: m.bubble.link }));
    return screen.findByRole("textbox", { name: m.bubble.linkInputLabel });
  }

  it("rejects every dangerous input and never writes a link", async () => {
    const input = await openLinkInput();
    for (const [, bad] of REJECTED.filter(([, value]) => value.trim() !== "" && value !== "#")) {
      fireEvent.change(input, { target: { value: bad } });
      fireEvent.submit(input.closest("form")!);
      expect(linkHrefs(editor!)).toEqual([]);
      expect(getEditorMarkdown(editor!)).toBe("hello world\n");
    }
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", m.bubble.linkInvalid);
  });

  it("applies a valid address", async () => {
    const input = await openLinkInput();
    fireEvent.change(input, { target: { value: "example.com/docs" } });
    fireEvent.submit(input.closest("form")!);
    expect(getEditorMarkdown(editor!)).toBe("[hello](https://example.com/docs) world\n");
  });
});
