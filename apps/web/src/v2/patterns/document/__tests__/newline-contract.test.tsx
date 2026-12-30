import { act, render, waitFor } from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/react";
import type { ReactElement } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { Document } from "@v2/patterns";
import { Editor } from "@v2/patterns/editor/Editor";

// Trailing-newline contract (ALY-73.17 correction): the Document body is the v2 Editor, so the markdown it reports
// is the Editor's own, byte for byte: the final-newline convention of the loaded text is kept.

const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;

beforeAll(() => import("@v2/patterns/document/editor-module"), 20_000);
const SLOW = { timeout: 10_000 };

async function proseMirror(container: HTMLElement): Promise<TiptapEditor> {
  const root = await waitFor(() => {
    const element = container.querySelector<HTMLElement & { editor?: TiptapEditor }>(".ProseMirror");
    expect(element?.editor).toBeDefined();
    return element as HTMLElement & { editor: TiptapEditor };
  }, SLOW);
  return root.editor;
}

const append = (editor: TiptapEditor, text: string) =>
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText(text, editor.state.doc.content.size - 1));
  });

async function reported(node: (onChange: (markdown: string) => void) => ReactElement, text: string): Promise<string> {
  const onChange = vi.fn();
  const view = render(node(onChange));
  append(await proseMirror(view.container), text);
  view.unmount(); // unmount flushes the pending (debounced) edit
  expect(onChange).toHaveBeenCalledTimes(1);
  return onChange.mock.lastCall![0] as string;
}

describe("trailing newline contract", () => {
  it.each([
    // The kb fidelity layer of the editor (KbMarkdownFidelity, shared by every preset) keeps the convention of
    // the loaded text: no final newline in, none out; the stable output only adds one when the text had one
    // (or was empty). Document and Editor must agree on it.
    ["Body", "Body one"],
    ["Body\n", "Body one\n"],
    ["", " one\n"],
  ])("the Document reports exactly what the Editor reports for %j", async (value, expected) => {
    const fromEditor = await reported((onChange) => <Editor value={value} onChange={onChange} />, " one");
    const fromDocument = await reported(
      (onChange) => <Document title="Doc" icon={{ text: "DO" }} value={value} onChange={onChange} />,
      " one",
    );
    expect(fromEditor).toBe(expected);
    expect(fromDocument).toBe(fromEditor);
  });
});
