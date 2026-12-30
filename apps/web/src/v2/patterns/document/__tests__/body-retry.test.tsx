import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Logger } from "@/services/logger.service";
import { Document } from "@v2/patterns";

// Editable body, failed chunk (ALY-133, AC-05): a click waiting for its caret is dropped when the load fails, and
// Retry starts the import directly instead of waiting for the idle callback. Own file: the mocked module fails
// until the test lets it load, and a loaded module stays cached.

const chunk = vi.hoisted(() => ({
  fail: true,
  loads: 0,
  fake: { isDestroyed: false, state: { doc: { descendants: () => {} } }, commands: { setTextSelection: vi.fn(), focus: vi.fn() } },
}));

vi.mock("../editor-module", () => {
  chunk.loads += 1;
  if (chunk.fail) throw new TypeError("Failed to fetch dynamically imported module");
  return {
    EDITOR_CHUNK_MARKER: "mock-chunk-marker",
    MarkdownViewer: ({ content }: { content: string }) => <div>{content}</div>,
    Editor: ({ value, onEditorReady }: { value: string; onEditorReady?: (editor: unknown) => void }) => {
      useEffect(() => onEditorReady?.(chunk.fake), [onEditorReady]);
      return <div data-testid="inline-editor">{value}</div>;
    },
  };
});

const pointer = (target: Element, type: string, clientX: number, clientY: number) =>
  fireEvent(target, new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY }));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Document editable body, failed chunk", () => {
  it("drops a waiting click when the load fails, and Retry loads directly (not through the idle path)", async () => {
    vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    const idle = vi.fn();
    vi.stubGlobal("requestIdleCallback", idle);
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    const user = userEvent.setup();
    render(<Document title="Editable" icon={{ text: "ED" }} value="editable body" onChange={() => {}} />);
    const body = document.querySelector('[data-part="body"]') as HTMLElement;
    const text = document.createTreeWalker(body, NodeFilter.SHOW_TEXT).nextNode() as Text;
    document.caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(text, 3);
      range.collapse(true);
      return range;
    };
    pointer(body, "pointerdown", 4, 4);
    pointer(body, "pointerup", 4, 4);
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(idle).toHaveBeenCalledTimes(1);
    const loadsBefore = chunk.loads;
    chunk.fail = false;
    await user.click(retry);
    expect(await screen.findByTestId("inline-editor")).toHaveTextContent("editable body");
    // The import started from Retry itself; the idle callback was not asked again.
    expect(chunk.loads).toBe(loadsBefore + 1);
    expect(idle).toHaveBeenCalledTimes(1);
    // The click that was waiting when the first load failed does not fire on the editor of the retry.
    expect(chunk.fake.commands.setTextSelection).not.toHaveBeenCalled();
    expect(chunk.fake.commands.focus).not.toHaveBeenCalled();
    cleanup();
    Reflect.deleteProperty(document, "caretRangeFromPoint");
    vi.unstubAllGlobals();
  });
});
