import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef, type TextareaHTMLAttributes } from "react";

import { cn } from "./cn";
import { FOCUS_RING } from "./focus";

// Textarea (ALY-76.11): the multi-line sibling of Input (same border, radius, error and disabled looks).
const textarea = cva(
  `block min-h-ay-52 w-full resize-y border bg-ay-bg px-ay-14 py-ay-10 text-ay-base text-ay-t rounded-ay-12 placeholder:text-ay-m disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_RING}`,
  {
    variants: { invalid: { true: "border-ay-red", false: "border-ay-bc" } },
    defaultVariants: { invalid: false },
  },
);

export interface TextareaProps
  extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "dangerouslySetInnerHTML">,
    VariantProps<typeof textarea> {
  /** Error state: sets aria-invalid and the red border. */
  invalid?: boolean;
}

/** Multi-line text field. Provide an accessible name (`aria-label`, `aria-labelledby` or `<label htmlFor>`). */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { invalid = false, className, rows = 4, ...props },
  ref,
) {
  return (
    <textarea
      ref={ref}
      rows={rows}
      {...props}
      aria-invalid={invalid || props["aria-invalid"] || undefined}
      className={cn(textarea({ invalid }), className)}
    />
  );
});
