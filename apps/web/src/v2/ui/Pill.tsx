import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef, type HTMLAttributes, type ReactNode } from "react";

import { PixelIcon } from "@v2/assets";

import { cn } from "./cn";
import { FOCUS_RING } from "./focus";
import { PILL_TONE_BG } from "./pill-tone";

const ICON_SIZE = 12 as const;
// Prototype P-Spec property pill: 30px high, 999 radius, 12px side padding, 8px gap, 13px text,
// p background + b border. D-07 normalization: 30 -> 32 (h), 13 stays text-md.
const pill = cva("inline-flex shrink-0 items-center rounded-ay-pill border border-ay-b bg-ay-p text-ay-t", {
  variants: {
    size: {
      sm: "h-ay-24 gap-ay-6 px-ay-10 text-ay-xs",
      md: "h-ay-32 gap-ay-8 px-ay-12 text-ay-md",
    },
    // Prototype statusPill open state: r background, a border.
    state: {
      default: "",
      open: "border-ay-a bg-ay-r",
    },
  },
  defaultVariants: { size: "md", state: "default" },
});

const dot = cva("h-ay-8 w-ay-8 shrink-0 rounded-ay-pill", {
  variants: { tone: PILL_TONE_BG },
  defaultVariants: { tone: "neutral" },
});

export type PillTone = keyof typeof PILL_TONE_BG;

export interface PillProps
  extends Omit<HTMLAttributes<HTMLSpanElement>, "children" | "dangerouslySetInnerHTML">, VariantProps<typeof pill> {
  /** Trailing chevron (menu trigger look). */
  trailing?: "chevron";
  children: string;
  /** Long labels (ALY-176, BR-04): the pill may shrink to its container, the text truncates and the full label is the title. */
  truncate?: boolean;
  /** Colored leading dot. Omit for no dot. */
  tone?: PillTone;
  /** Optional leading icon node (use PixelIcon). */
  icon?: ReactNode;
  /** When set, renders a remove control labelled `Remove <children>`. */
  onRemove?: () => void;
}

export const Pill = forwardRef<HTMLSpanElement, PillProps>(function Pill(
  { children, tone, size, state, trailing, icon, onRemove, truncate = false, className, ...rest },
  ref,
) {
  return (
    <span
      ref={ref}
      title={truncate ? children : undefined}
      {...rest}
      data-tone={tone}
      className={cn(pill({ size, state }), truncate && "min-w-ay-0 max-w-full shrink", className)}
    >
      {tone ? <span aria-hidden="true" className={dot({ tone })} /> : null}
      {icon}
      <span className={truncate ? "min-w-ay-0 truncate" : undefined}>{children}</span>
      {trailing === "chevron" ? <PixelIcon name="chevrondown" size={ICON_SIZE} /> : null}
      {onRemove ? (
        <button
          type="button"
          aria-label={`Remove ${children}`}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className={cn(
            "inline-flex shrink-0 items-center justify-center rounded-ay-pill p-ay-6 coarse:-m-ay-10 coarse:p-ay-16 text-ay-m transition-opacity duration-ay-dim ease-ay hover:text-ay-t motion-reduce:transition-none",
            FOCUS_RING,
          )}
        >
          <PixelIcon name="close" size={ICON_SIZE} />
        </button>
      ) : null}
    </span>
  );
});
