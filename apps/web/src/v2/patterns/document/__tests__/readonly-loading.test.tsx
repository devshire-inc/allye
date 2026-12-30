import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Document } from "@v2/patterns";

// A read-only body while the editor chunk loads (ALY-133, AC-04, BR-04): the viewer's rendered markup, not the
// markdown source, and the viewer node is the same one once the chunk has loaded (no remount, so no flash and no
// second bind). Real chunk, no mock of the editor module.

vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn() } }));

describe("Document read-only body while loading", () => {
  it("renders the viewer's markup (never the raw source) and keeps the same viewer node when the chunk is ready", async () => {
    render(<Document title="Doc" icon={{ text: "DO" }} value={"## Section\n\nSome **bold** text"} readOnly />);
    const body = document.querySelector('[data-part="body"]') as HTMLElement;
    const heading = await screen.findByRole("heading", { level: 2, name: "Section" });
    const root = body.querySelector('[data-ay-editor="viewer"]') as HTMLElement;
    expect(root).not.toBeNull();
    expect(root).toContainElement(heading);
    expect(root.querySelector("strong")).toHaveTextContent("bold");
    expect(body).not.toHaveTextContent("##");
    await waitFor(() => expect(body).toHaveAttribute("data-editor-chunk"));
    expect(body.querySelector('[data-ay-editor="viewer"]')).toBe(root);
    expect(screen.getByRole("heading", { level: 2, name: "Section" })).toBe(heading);
  });
});
