import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef, type HTMLAttributes } from "react";

import { cn } from "./cn";

// Card (ALY-69.3, AC-02, D-07). Prototype panel: padding 18, radius 18, bg p, 1px border b.
// Normalized: 18 -> 16 (padding and radius, D-13 deviation 1). Panels are flat (no shadow).
// Cited uses: panel = Dashboard sections (padding 18, gap 12; Dashboard line 76 uses gap 6), dashed =
// Skills/M-Todos empty boxes (padding 36/22), padding 12 = Memories queue chip, 24/40 = empty boxes.
const cardVariants = cva("flex flex-col border", {
  variants: {
    tone: {
      panel: "bg-ay-p border-ay-b",
      dashed: "border-dashed border-ay-b2 bg-transparent",
    },
    padding: {
      "0": "p-ay-0",
      "12": "p-ay-12",
      "16": "p-ay-16",
      "24": "p-ay-24",
      "40": "p-ay-40",
    },
    gap: {
      "0": "gap-ay-0",
      "6": "gap-ay-6",
      "12": "gap-ay-12",
    },
  },
  defaultVariants: { tone: "panel", padding: "16", gap: "12" },
});

export interface CardProps
  extends HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof cardVariants> {}

export const Card = forwardRef<HTMLDivElement, CardProps>(function Card(
  { tone, padding, gap, className, ...props },
  ref,
) {
  return <div ref={ref} className={cn(cardVariants({ tone, padding, gap }), "rounded-ay-16", className)} {...props} />;
});
