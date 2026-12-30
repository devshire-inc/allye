import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef, type HTMLAttributes } from "react";

import { cn } from "./cn";

// Skeleton (ALY-69.3, AC-02, AC-10): opacity-only token pulse (animate-ay-pulse, duration zero under reduced motion). The prototype has
// no skeleton board; shapes follow its text line, panel and avatar proportions on the token scales.
const skeletonVariants = cva("animate-ay-pulse bg-ay-r", {
  variants: {
    shape: {
      line: "h-ay-12 w-full rounded-ay-4",
      block: "h-ay-40 w-full rounded-ay-12",
      circle: "h-ay-32 w-ay-32 rounded-ay-pill",
    },
  },
  defaultVariants: { shape: "line" },
});

export interface SkeletonProps
  extends HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof skeletonVariants> {}

export const Skeleton = forwardRef<HTMLDivElement, SkeletonProps>(function Skeleton(
  { shape, className, ...props },
  ref,
) {
  return <div ref={ref} aria-hidden="true" className={cn(skeletonVariants({ shape }), className)} {...props} />;
});
