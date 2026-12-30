import { cva, type VariantProps } from "class-variance-authority";
import {
  forwardRef,
  useImperativeHandle,
  useRef,
  type InputHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from "react";

import { cn } from "./cn";
import { FOCUS_WITHIN_RING } from "./focus";

// Input (ALY-69.1, AC-01). Prototype (Auth.dc.html input): 44px height, radius 10, 14px, bg + b2 border,
// error border = red. Normalized: 44 -> 40 (md), radius 10 -> 12; focus ring = accent outline (token).
// `coarse:` resolves every size to step 52 (>= 44px touch, NFR-01).

const wrapper = cva(["flex w-full items-center gap-ay-8 border bg-ay-bg text-ay-t", FOCUS_WITHIN_RING], {
  variants: {
    size: {
      sm: "h-ay-32 coarse:h-ay-52 px-ay-10 text-ay-sm rounded-ay-8",
      md: "h-ay-40 coarse:h-ay-52 px-ay-14 text-ay-base rounded-ay-12",
      lg: "h-ay-52 px-ay-14 text-ay-base rounded-ay-12",
    },
    invalid: { true: "border-ay-red", false: "border-ay-bc" },
    disabled: { true: "opacity-50", false: "" },
  },
  defaultVariants: { size: "md", invalid: false, disabled: false },
});

export interface InputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "size" | "dangerouslySetInnerHTML">,
    Pick<VariantProps<typeof wrapper>, "size"> {
  /** Error state: sets aria-invalid and the red border. */
  invalid?: boolean;
  /** Slot before the text (icon, prefix). Clicking it focuses the input. */
  leading?: ReactNode;
  /** Slot after the text (icon, button, hint). Clicking it focuses the input. */
  trailing?: ReactNode;
  /** Classes for the outer wrapper; the ref and every other prop go to the <input>. */
  wrapperClassName?: string;
  /** Click on anywhere in the wrapper (slots included). */
  onWrapperClick?: (event: MouseEvent<HTMLDivElement>) => void;
}

/**
 * Text field. It has no visible label of its own: the consumer must provide an accessible name
 * (`aria-label`, `aria-labelledby` or a `<label htmlFor>` with a matching `id`).
 */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { size, invalid = false, leading, trailing, disabled, wrapperClassName, onWrapperClick, className, ...props },
  ref,
) {
  const inputRef = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => inputRef.current as HTMLInputElement);
  return (
    // The wrapper click only forwards focus to the input; the input itself is the interactive element.
    <div
      className={cn(wrapper({ size, invalid, disabled: !!disabled }), wrapperClassName)}
      onClick={(event) => {
        if (event.target !== inputRef.current) inputRef.current?.focus();
        onWrapperClick?.(event);
      }}
    >
      {leading}
      <input
        ref={inputRef}
        {...props}
        disabled={disabled}
        aria-invalid={invalid || props["aria-invalid"] || undefined}
        className={cn(
          "h-full min-w-ay-0 flex-1 bg-transparent text-inherit outline-none placeholder:text-ay-m disabled:cursor-not-allowed",
          className,
        )}
      />
      {trailing}
    </div>
  );
});
