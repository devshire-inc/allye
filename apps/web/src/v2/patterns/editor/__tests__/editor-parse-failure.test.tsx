import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_MARKDOWN_CHARS } from "@/lib/markdown-tiptap";

import { Editor } from "../Editor";
import { md, mountEditor } from "./editor-harness";

// Parse failure at the pattern level (ALY-143.8; AC-16): a document over the cap shows an ErrorState, the editor
// stays read-only, the original is kept and a save never writes anything else.

const ORIGINAL = `# Big\n\n${"a".repeat(MAX_MARKDOWN_CHARS)}\n`;
let spy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => spy.mockRestore());

describe("Editor parse failure", () => {
  it("shows an ErrorState, keeps the original and does not save over it", async () => {
    const onSave = vi.fn();
    const { editor, onChange, container } = await mountEditor(ORIGINAL, { onSave });
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("This document is too large to edit")).toBeTruthy();
    expect(editor.isEditable).toBe(false);
    expect(md(editor)).toBe(ORIGINAL);
    fireEvent.keyDown(container.firstElementChild as HTMLElement, { key: "s", ctrlKey: true });
    expect(onSave).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(md(editor)).toBe(ORIGINAL);
  }, 20_000);

  it("recovers when a later value parses: the alert goes and editability follows the current readOnly prop", async () => {
    const { editor, rerender } = await mountEditor(ORIGINAL, { readOnly: false });
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(editor.isEditable).toBe(false);
    rerender(<Editor value={"# Fine\n"} readOnly />);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(md(editor)).toBe("# Fine\n");
    expect(editor.isEditable).toBe(false);
    rerender(<Editor value={"# Fine\n"} readOnly={false} />);
    await waitFor(() => expect(editor.isEditable).toBe(true));
  }, 20_000);

  it("shows no ErrorState for a normal document", async () => {
    const { editor } = await mountEditor("# Fine\n");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(editor.isEditable).toBe(true);
  }, 20_000);
});
