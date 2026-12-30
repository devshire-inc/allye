import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { MarkdownText } from "../group/MarkdownField";

// MarkdownText is the single read path of every untrusted Projects markdown surface: task notes, comments,
// project description, app descriptions. It must use the strict viewer policy.
const HOSTILE = [
  "Hello **world**",
  '<img src="https://evil.example/x.png" onerror="alert(1)">',
  "<script>alert(1)</script>",
  "[click](javascript:alert(1))",
  "![pixel](https://evil.example/p.png)",
].join("\n\n");

describe("MarkdownText strict policy", () => {
  it("renders markdown but no script, img, onerror or javascript: href", async () => {
    const { container } = render(<MarkdownText content={HOSTILE} />);
    await waitFor(() => expect(screen.getByText("world")).toBeInTheDocument());

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[onerror]")).toBeNull();
    for (const a of Array.from(container.querySelectorAll("a"))) {
      expect(a.getAttribute("href") ?? "").not.toMatch(/^\s*javascript:/i);
    }
  });
});
