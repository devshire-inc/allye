import { readFileSync } from "node:fs";
import path from "node:path";

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { DotGrid } from "../DotGrid";

// jsdom drops gradient values, so the dot share is read from the source constants.
const SOURCE = readFileSync(path.resolve(import.meta.dirname, "../DotGrid.tsx"), "utf8");
const DOT_SHARE = Object.fromEntries(
  [...(/const DOT_SHARE[^{]*\{([^}]*)\}/.exec(SOURCE)?.[1] ?? "").matchAll(/(\d+): "([^"]+)"/g)].map((m) => [m[1], m[2]]),
);

describe("DotGrid", () => {
  it("is a decorative, non interactive overlay", () => {
    render(<DotGrid data-testid="d" />);
    const d = screen.getByTestId("d");
    expect(d).toHaveAttribute("aria-hidden", "true");
    expect(d).toHaveClass("pointer-events-none", "absolute", "inset-0");
  });

  it("keeps an explicit tone b", () => {
    render(<DotGrid data-testid="d" tone="b" />);
    expect(screen.getByTestId("d")).toHaveAttribute("data-tone", "b");
  });

  it("adds the Live star tiles 17 and 34 with an exact 1px dot (ALY-215 D-14)", () => {
    // closest-side: the gradient radius is half the tile, so a 1px dot is 2/size of it.
    expect(DOT_SHARE).toEqual({ 14: "14%", 22: "14%", 24: "14%", 17: "calc(200% / 17)", 34: "calc(200% / 34)" });
    expect(SOURCE).toContain("export type DotGridSize = 14 | 17 | 22 | 24 | 34;");
    for (const size of [17, 34] as const) {
      const { getByTestId, unmount } = render(<DotGrid data-testid="d" size={size} tone="b2" />);
      expect(getByTestId("d").style.backgroundSize).toBe(`${size}px ${size}px`);
      unmount();
    }
  });

  it("tiles dots with the token color and the spacing step", () => {
    render(<DotGrid data-testid="d" tone="b2" size={14} />);
    // jsdom drops gradient values, so the tone is asserted through its data attribute.
    expect(screen.getByTestId("d")).toHaveAttribute("data-tone", "b2");
    expect(screen.getByTestId("d").style.backgroundSize).toBe("14px 14px");
  });

  it("page variant is tone b on a 22 tile, still decorative (ALY-130 AC-08, BR-05)", () => {
    render(<DotGrid data-testid="d" page className="-z-10" />);
    const d = screen.getByTestId("d");
    expect(d).toHaveAttribute("data-tone", "b");
    expect(d.style.backgroundSize).toBe("22px 22px");
    expect(d).toHaveAttribute("aria-hidden", "true");
    expect(d).toHaveClass("pointer-events-none", "absolute", "inset-0", "-z-10");
  });

  it("an explicit tone or size wins over the page variant", () => {
    render(<DotGrid data-testid="d" page tone="b2" size={14} />);
    expect(screen.getByTestId("d")).toHaveAttribute("data-tone", "b2");
    expect(screen.getByTestId("d").style.backgroundSize).toBe("14px 14px");
  });

  it("defaults to the b2 tone on a 24 tile (ALY-117 AC-10)", () => {
    render(<DotGrid data-testid="d" />);
    expect(screen.getByTestId("d")).toHaveAttribute("data-tone", "b2");
    expect(screen.getByTestId("d").style.backgroundSize).toBe("24px 24px");
  });
});
