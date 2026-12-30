import { forwardRef, type HTMLAttributes } from "react";

import { cn } from "./cn";

// DotGrid (ALY-69.3, AC-02): prototype `radial-gradient(c.b 1px, transparent 1px)` tiled 22px (14px in
// small panels). Normalized: 22 -> 24 (spacing step). The 1px dot is a share of the tile radius
// (token-guard forbids raw color literals): 14% on the 14/22/24 tiles; the Live star tiles 17 and 34
// (ALY-215 D-14, Live.dc.html stars) use the exact 1px share, 2/size of the closest-side radius.
export type DotGridSize = 14 | 17 | 22 | 24 | 34;

/** Dot share of the tile radius per size. */
const DOT_SHARE: Record<DotGridSize, string> = {
  14: "14%",
  22: "14%",
  24: "14%",
  17: "calc(200% / 17)",
  34: "calc(200% / 34)",
};
export type DotGridTone = "b" | "b2";

/**
 * Decorative dot background, `absolute inset-0`: the parent must be positioned (for example `relative`)
 * so the grid fills it.
 */
export interface DotGridProps extends HTMLAttributes<HTMLDivElement> {
  size?: DotGridSize;
  tone?: DotGridTone;
  /**
   * Page background (ALY-130 D-03, D-08): tone `b` on a 22 tile, the board's page grid. Callers put it
   * `-z-10` inside a `relative isolate` wrapper, on desktop only. It scrolls with the page content (D-09).
   * An explicit `tone` or `size` still wins. Default (covers, strips) stays `b2` / 24.
   */
  page?: boolean;
}

export const DotGrid = forwardRef<HTMLDivElement, DotGridProps>(function DotGrid(
  { page = false, size = page ? 22 : 24, tone = page ? "b" : "b2", className, style, ...props },
  ref,
) {
  return (
    <div
      ref={ref}
      aria-hidden
      data-tone={tone}
      className={cn("pointer-events-none absolute inset-0", className)}
      style={{
        backgroundImage: `radial-gradient(circle closest-side,var(--ay-${tone}) ${DOT_SHARE[size]},transparent ${DOT_SHARE[size]})`,
        // Both axes: a bare number is `22px auto`, and an `auto` height of a gradient is the whole box (one dotted line).
        backgroundSize: `${size}px ${size}px`,
        ...style,
      }}
      {...props}
    />
  );
});
