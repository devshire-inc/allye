import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { Profiler, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Editor } from "../Editor";
import { typeText } from "./editor-harness";

// No update loop while typing in a controlled parent (ALY-73.14; React #185). Ported as BEHAVIOR from
// components/ui/__tests__/markdown-editor-update-loop.test.tsx, against the v2 Editor.

const getEditor = (): TiptapEditor => (document.querySelector(".ProseMirror") as unknown as { editor: TiptapEditor }).editor;

let consoleError: ReturnType<typeof vi.spyOn>;
const loopErrors = () =>
  consoleError.mock.calls.filter((args: unknown[]) =>
    args.some((a: unknown) => /Maximum update depth|#185/.test(String(a instanceof Error ? a.message : a))),
  );

beforeEach(() => {
  consoleError = vi.spyOn(console, "error");
});
afterEach(() => consoleError.mockRestore());

function Controlled({ onRender }: { onRender?: () => void }) {
  const [value, setValue] = useState("");
  const [title, setTitle] = useState("");
  onRender?.();
  return (
    <div role="dialog" aria-label="Drawer">
      <input aria-label="Title" value={title} onChange={(e) => setTitle(e.target.value)} />
      <Editor value={value} onChange={setValue} />
      <output data-testid="value">{value}</output>
    </div>
  );
}

describe("Editor: no update loop while typing (React #185)", () => {
  it("rapid transactions echoed by a controlled parent: no \"Maximum update depth\", value stays in sync", async () => {
    render(<Controlled />);
    await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
    await userEvent.type(screen.getByLabelText("Title"), "[TEST] crash check");
    const editor = getEditor();
    const text = "The quick brown fox jumps over the lazy dog. ".repeat(7).slice(0, 300);
    typeText(editor, text);
    for (let i = 0; i < 50; i++) {
      act(() => {
        editor.commands.setTextSelection(1 + (i % 10));
      });
    }
    expect(loopErrors()).toEqual([]);
    expect(screen.getByTestId("value").textContent).toBe(`${text.trimEnd()}\n`);
  }, 30_000);

  it("real keyboard typing in the editor does not loop", async () => {
    render(<Controlled />);
    await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
    await userEvent.click(document.querySelector(".ProseMirror") as HTMLElement);
    await userEvent.keyboard("Typing a sentence quickly in the description field.");
    expect(loopErrors()).toEqual([]);
  }, 30_000);

  it("parent re-renders never push options back into the editor (no setOptions per render)", async () => {
    let parentRenders = 0;
    render(<Controlled onRender={() => parentRenders++} />);
    await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
    const editor = getEditor();
    const setOptions = vi.spyOn(editor, "setOptions");
    const before = parentRenders;
    typeText(editor, "abcdefghij");
    expect(parentRenders).toBeGreaterThan(before);
    expect(setOptions).not.toHaveBeenCalled();
  });

  it("plain typing does not re-render the editor tree per transaction", async () => {
    let editor: TiptapEditor | null = null;
    let commits = 0;
    render(
      <Profiler id="editor" onRender={() => commits++}>
        <Editor value="" onChange={() => undefined} onEditorReady={(e) => (editor = e)} />
      </Profiler>,
    );
    await waitFor(() => expect(editor).not.toBeNull());
    const e = editor as unknown as TiptapEditor;
    typeText(e, "a");
    const before = commits;
    typeText(e, "bcdefghijklmnopqrstuvwxyz");
    expect(commits - before).toBeLessThan(3);
  });

  it("a non-canonical external value is written once, not on every render", async () => {
    let editor: TiptapEditor | null = null;
    const { rerender } = render(<Editor value="x" onEditorReady={(e) => (editor = e)} />);
    await waitFor(() => expect(editor).not.toBeNull());
    const e = editor as unknown as TiptapEditor;
    let writes = 0;
    e.on("transaction", ({ transaction }) => {
      if (transaction.docChanged) writes++;
    });
    rerender(<Editor value={"*a*"} />);
    rerender(<Editor value={"*a*\n\n"} />);
    rerender(<Editor value={"*a*  "} />);
    expect(writes).toBe(1);
  });

  it("a long typing run in a parent that debounces its own echo still converges", async () => {
    render(<Controlled />);
    await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
    const editor = getEditor();
    typeText(editor, "converges");
    await waitFor(() => expect(screen.getByTestId("value").textContent).toBe("converges\n"));
    expect(loopErrors()).toEqual([]);
  });
});
