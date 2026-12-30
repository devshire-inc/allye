import { cva } from "class-variance-authority";
import { forwardRef, type HTMLAttributes } from "react";

import { cn } from "@v2/ui/cn";

// Due chip (ALY-149.1, AC-04): the caller passes the label it computed (model/labels) and the flags.
// Red when overdue and not done, accent for today, neutral otherwise (prototype dueStyle).

const dueChipVariants = cva("inline-flex items-center rounded-ay-pill px-ay-8 py-ay-2 font-mono text-ay-2xs", {
  variants: {
    tone: {
      overdue: "bg-ay-rs text-ay-red",
      today: "bg-ay-as text-ay-a",
      default: "bg-ay-r text-ay-m",
    },
  },
  defaultVariants: { tone: "default" },
});

export interface DueChipProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  label: string;
  overdue?: boolean;
  today?: boolean;
  /** A done todo is never red. */
  done?: boolean;
}

export const DueChip = forwardRef<HTMLSpanElement, DueChipProps>(function DueChip(
  { label, overdue = false, today = false, done = false, className, ...rest },
  ref,
) {
  const tone = done ? "default" : overdue ? "overdue" : today ? "today" : "default";
  return (
    <span ref={ref} {...rest} data-tone={tone} className={cn(dueChipVariants({ tone }), className)}>
      {label}
    </span>
  );
});
