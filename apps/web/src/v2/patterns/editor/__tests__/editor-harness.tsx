import { act, render, waitFor } from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { vi } from "vitest";

import { Editor, type EditorProps } from "../Editor";
import { getEditorMarkdown } from "../schema/stable-markdown";

// Shared test harness of the v2 Editor tests (ALY-73.14): jsdom has no layout, ProseMirror measures ranges when it
// focuses or scrolls the selection.
const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;
document.elementFromPoint = document.elementFromPoint ?? (() => null);

export const md = (editor: TiptapEditor): string => getEditorMarkdown(editor);

export type TestEditorProps = Partial<EditorProps>;

export async function mountEditor(value: string, props: TestEditorProps = {}) {
  let editor: TiptapEditor | null = null;
  const onChange = vi.fn();
  const { onEditorReady, ...rest } = props;
  const view = render(
    <Editor
      value={value}
      onChange={onChange}
      {...rest}
      onEditorReady={(e) => {
        editor = e;
        onEditorReady?.(e);
      }}
    />,
  );
  await waitFor(() => expect(editor).not.toBeNull());
  return { ...view, editor: editor as unknown as TiptapEditor, onChange };
}

export function typeText(editor: TiptapEditor, text: string) {
  for (const ch of text) {
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText(ch));
    });
  }
}

export function focusEditor(editor: TiptapEditor) {
  act(() => {
    editor.commands.focus("end");
    editor.view.focus();
  });
}

/** Runs the text input rules of the editor as a keystroke would (jsdom has no beforeinput typing). */
export function typeThroughRules(editor: TiptapEditor, text: string) {
  for (const ch of text) {
    const { from, to } = editor.state.selection;
    act(() => {
      const handled = editor.view.someProp("handleTextInput", (f) => f(editor.view, from, to, ch, () => editor.state.tr.insertText(ch, from, to)));
      if (!handled) editor.view.dispatch(editor.state.tr.insertText(ch, from, to));
    });
  }
}
