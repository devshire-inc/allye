import { cva } from "class-variance-authority";
import { forwardRef, type HTMLAttributes } from "react";

import { cn } from "@v2/ui/cn";

// Checklist ticks (ALY-149.1, AC-04, AC-10): one small square per item (green when done) and "n/m".
// Long checklists draw at most MAX_TICKS squares, proportionally; the text always carries the true count.

const MAX_TICKS = 12;

const tick = cva("size-ay-6 rounded-ay-4", {
  variants: { state: { done: "bg-ay-g", open: "bg-ay-b2" } },
  defaultVariants: { state: "open" },
});

export interface ChecklistTicksProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  done: number;
  total: number;
}

export const ChecklistTicks = forwardRef<HTMLSpanElement, ChecklistTicksProps>(function ChecklistTicks(
  { done, total, className, ...rest },
  ref,
) {
  if (total <= 0) return null;
  const doneCount = Math.max(0, Math.min(done, total));
  const drawn = Math.min(total, MAX_TICKS);
  const drawnDone = drawn === total ? doneCount : Math.round((doneCount / total) * drawn);
  return (
    <span
      ref={ref}
      {...rest}
      aria-label={`Checklist: ${doneCount} of ${total} done`}
      className={cn("inline-flex items-center gap-ay-6 font-mono text-ay-2xs text-ay-t2", className)}
    >
      <span aria-hidden="true" className="flex gap-ay-2">
        {Array.from({ length: drawn }, (_, i) => (
          <span key={i} data-tick={i < drawnDone ? "done" : "open"} className={tick({ state: i < drawnDone ? "done" : "open" })} />
        ))}
      </span>
      <span aria-hidden="true">{`${doneCount}/${total}`}</span>
    </span>
  );
});
