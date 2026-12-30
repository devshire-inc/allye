import { cva } from "class-variance-authority";
import { forwardRef, type HTMLAttributes } from "react";

import { cn } from "@v2/ui/cn";

// Priority mark (ALY-149.1, AC-04): glyph + label colored by priority, as in the Todos prototype
// (Urgent red ▲▲, High warn ▲, Medium blue ■, Low muted ▼). Own union: patterns never import screens.

export type TodoPriorityLevel = "low" | "medium" | "high" | "urgent";

const GLYPH: Record<TodoPriorityLevel, string> = { urgent: "▲▲", high: "▲", medium: "■", low: "▼" };
const LABEL: Record<TodoPriorityLevel, string> = { urgent: "Urgent", high: "High", medium: "Medium", low: "Low" };

const priorityMarkVariants = cva("inline-flex items-center gap-ay-4 text-ay-2xs font-semibold", {
  variants: {
    priority: {
      urgent: "text-ay-red",
      high: "text-ay-warn",
      medium: "text-ay-blue",
      low: "text-ay-m",
    },
  },
  defaultVariants: { priority: "medium" },
});

export interface PriorityMarkProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  priority: TodoPriorityLevel;
  /** Visible label; hidden visually (still read) when false. */
  showLabel?: boolean;
}

export const PriorityMark = forwardRef<HTMLSpanElement, PriorityMarkProps>(function PriorityMark(
  { priority, showLabel = true, className, ...rest },
  ref,
) {
  return (
    <span ref={ref} {...rest} data-priority={priority} className={cn(priorityMarkVariants({ priority }), className)}>
      <span aria-hidden="true">{GLYPH[priority]}</span>
      <span className={showLabel ? undefined : "sr-only"}>{LABEL[priority]}</span>
    </span>
  );
});
