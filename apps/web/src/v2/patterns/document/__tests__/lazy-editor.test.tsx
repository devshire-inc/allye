import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Document } from "@v2/patterns";

// Editor chunk (ALY-70.1, ALY-73.17, contract C7, NFR-01, BR-02): ./editor-module (the v2 MarkdownViewer + Editor
// of patterns/editor) is evaluated only when a Document body mounts, never by importing the
// @v2/patterns barrel; the viewer and the editor come from that one chunk. Own file: the
// module registry starts fresh, so the load counter starts at zero.

const editor = vi.hoisted(() => ({ loads: 0 }));

vi.mock("../editor-module", () => {
  editor.loads += 1;
  return {
    EDITOR_CHUNK_MARKER: "mock-chunk-marker",
    MarkdownViewer: ({ content }: { content: string }) => <div data-testid="markdown-viewer">{content}</div>,
    Editor: ({ value }: { value: string }) => <div data-testid="inline-editor">{value}</div>,
  };
});

describe("Document editor chunk (C7)", () => {
  it("is not loaded by importing @v2/patterns, and is loaded once when Document bodies mount", async () => {
    expect(Document).toBeTypeOf("object");
    expect(editor.loads).toBe(0);
    // Documents mounting together share one import of the chunk, viewers and the inline editor alike.
    render(
      <>
        <Document title="Lazy" icon={{ text: "LZ" }} value="lazy body" />
        <Document title="Other" icon={{ text: "OT" }} value="other body" />
        <Document title="Edit" icon={{ text: "ED" }} value="edited body" onChange={() => {}} />
      </>,
    );
    await waitFor(() => expect(screen.getAllByTestId("markdown-viewer")).toHaveLength(2));
    expect(screen.getAllByTestId("markdown-viewer").map((node) => node.textContent)).toEqual(["lazy body", "other body"]);
    expect(await screen.findByTestId("inline-editor")).toHaveTextContent("edited body");
    expect(editor.loads).toBe(1);
    // The chunk marker is read at runtime (so the bundler keeps it wherever the module lands, check:bundle).
    for (const body of document.querySelectorAll('[data-part="body"]')) {
      expect(body.getAttribute("data-editor-chunk")).toBe("mock-chunk-marker");
    }
  });

});
