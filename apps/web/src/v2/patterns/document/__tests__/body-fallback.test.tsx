import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Logger } from "@/services/logger.service";
import { Document } from "@v2/patterns";

// Document body when the editor chunk fails to load (ALY-70.1, BR-08): the markdown stays readable as plain
// text, the raw rejection is shown through ErrorState (toUserError builds the copy, not the pattern) and
// Retry imports the chunk again; when that import fails too (a stale build whose chunk is gone after a
// deploy), the next Retry reloads the page (src/v2/switch/ChunkErrorState precedent). Own file: the mocked
// module fails until a test lets it load; the escalation test runs first, before the chunk is cached.

const editor = vi.hoisted(() => ({ fail: true, loads: 0 }));

vi.mock("../editor-module", () => {
  editor.loads += 1;
  if (editor.fail) throw new TypeError("Failed to fetch dynamically imported module");
  return {
    EDITOR_CHUNK_MARKER: "mock-chunk-marker",
    MarkdownViewer: ({ content }: { content: string }) => <div data-testid="markdown-viewer">{content}</div>,
    Editor: ({ value }: { value: string }) => <div data-testid="inline-editor">{value}</div>,
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Document body fallback", () => {
  it("offers Reload once a re-import has failed too, blurring the focused element before reloading", async () => {
    vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    let activeAtReload: Element | null = null;
    const reload = vi.fn(() => {
      activeAtReload = document.activeElement;
    });
    vi.stubGlobal("location", { ...window.location, reload });
    const user = userEvent.setup();
    const before = editor.loads;
    render(<Document title="Stale" icon={{ text: "ST" }} value="stale body" />);
    await user.click(within(await screen.findByRole("alert")).getByRole("button", { name: "Retry" }));
    // The first Retry imports again (it fails again: the chunk is still unavailable)...
    await waitFor(() => expect(editor.loads).toBe(before + 2));
    expect(reload).not.toHaveBeenCalled();
    // ...then the action is Reload (ChunkErrorState wording), which fetches the current build's chunks.
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    const reloadButton = await screen.findByRole("button", { name: "Reload" });
    await user.click(reloadButton);
    expect(reload).toHaveBeenCalledTimes(1);
    // The focused element is blurred first, so a focused editor elsewhere flushes its pending edit.
    expect(activeAtReload).toBe(document.body);
    expect(editor.loads).toBe(before + 2);
    expect(screen.getByText("stale body")).toBeInTheDocument();
  });

  it("shows the text as plain text with an ErrorState; Retry loads the body; focus on Retry is not editing (R-03)", async () => {
    // The unexpected-error path of toUserError logs once by design.
    const log = vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();
    const before = editor.loads;
    // jsdom's default matchMedia answers false: the mobile layout, where editing focus hides the dock.
    render(
      <>
        <Document title="Offline" icon={{ text: "OF" }} value={"line one\nline two"} />
        <Document
          title="Editable"
          icon={{ text: "ED" }}
          value="editable body"
          onChange={() => {}}
          dockActions={[{ id: "links", label: "Links", onSelect: () => {} }]}
        />
      </>,
    );
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    const [viewerAlert, editorAlert] = screen.getAllByRole("alert");
    const bodies = document.querySelectorAll('[data-part="body"]');
    expect([...bodies].map((body) => body.getAttribute("aria-busy"))).toEqual(["false", "false"]);
    expect(screen.getByText(/line one\s+line two/)).toBeInTheDocument();
    expect(screen.queryByTestId("markdown-viewer")).not.toBeInTheDocument();
    expect(log).toHaveBeenCalled();

    // Focus on the failed body's Retry is not editing focus: the mobile dock stays.
    const editorRetry = within(editorAlert).getByRole("button", { name: "Retry" });
    act(() => editorRetry.focus());
    expect(screen.getByRole("toolbar", { name: "Panels" })).toBeInTheDocument();

    editor.fail = false;
    await user.click(editorRetry);
    expect(await screen.findByTestId("inline-editor")).toHaveTextContent("editable body");
    expect(screen.getByRole("toolbar", { name: "Panels" })).toBeInTheDocument();
    await user.click(within(viewerAlert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("markdown-viewer")).toHaveTextContent("line one");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(editor.loads).toBe(before + 2);
  });
});
