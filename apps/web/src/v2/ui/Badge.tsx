import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef, type HTMLAttributes } from "react";

import { cn } from "./cn";

const badge = cva("inline-flex shrink-0 items-center justify-center rounded-ay-pill", {
  variants: {
    variant: {
      count: "h-ay-16 min-w-ay-16 bg-ay-a px-ay-4 text-ay-2xs font-bold text-ay-bg",
      dot: "h-ay-8 w-ay-8 bg-ay-a",
    },
  },
  defaultVariants: { variant: "count" },
});

export interface BadgeProps
  extends Omit<HTMLAttributes<HTMLSpanElement>, "children" | "dangerouslySetInnerHTML">, VariantProps<typeof badge> {
  /** Count shown by the `count` variant. */
  count?: number;
  /** Counts above max render `${max}+`. */
  max?: number;
  /** Accessible name for the `dot` variant. */
  label?: string;
}

export const Badge = forwardRef<HTMLSpanElement, BadgeProps>(function Badge(
  { variant = "count", count = 0, max = 99, label, className, ...rest },
  ref,
) {
  if (variant === "dot") {
    return (
      <span
        ref={ref}
        {...rest}
        role={label ? "img" : undefined}
        aria-label={label}
        aria-hidden={label ? undefined : true}
        className={cn(badge({ variant }), className)}
      />
    );
  }
  const safeMax = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 99;
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const text = safeCount > safeMax ? `${safeMax}+` : String(safeCount);
  return (
    <span ref={ref} {...rest} className={cn(badge({ variant }), className)}>
      {text}
    </span>
  );
});
