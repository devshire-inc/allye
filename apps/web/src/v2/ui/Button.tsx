import { Slot } from "@radix-ui/react-slot";
import {
  forwardRef,
  useId,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";

import { buttonVariants, type ButtonVariantProps } from "./button-variants";
import { cn } from "./cn";

// Button (ALY-69.1, AC-01, D-08). See button-variants.ts for the prototype normalizations.

export interface ButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "dangerouslySetInnerHTML">, ButtonVariantProps {
  /** Busy state: aria-busy + aria-disabled, interaction swallowed, stays focusable. */
  loading?: boolean;
  /** Why the button is disabled. With a reason the button is aria-disabled (focusable) instead of natively disabled. */
  disabledReason?: string;
  /** Icon rendered before the label. */
  leadingIcon?: ReactNode;
  /**
   * Render the single child element (e.g. a link) with the button styles; leadingIcon is ignored.
   * For a blocked anchor child drop `href`: middle-click and the context menu are not covered.
   * Blocked activation is swallowed in the capture phase; the child's own `title`, `aria-disabled`
   * and `tabIndex` props may still override the ones set here.
   */
  asChild?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant,
    size,
    loading = false,
    disabled = false,
    disabledReason,
    leadingIcon,
    asChild = false,
    className,
    children,
    type = "button",
    onClick,
    onKeyDown,
    onKeyDownCapture,
    onClickCapture,
    title,
    ...props
  },
  ref,
) {
  const reasonId = useId();
  const blocked = disabled || loading;
  const hasReason = blocked && !!disabledReason;
  const soft = loading || hasReason; // aria-disabled, focusable
  const native = disabled && !soft; // plain native disabled
  const classes = cn(buttonVariants({ variant, size }), className);
  const describedBy =
    [props["aria-describedby"], hasReason ? reasonId : undefined].filter(Boolean).join(" ") || undefined;

  const swallow = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const swallowKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Enter" || event.key === " ") event.preventDefault();
  };
  // Capture phase: stops the child's own onKeyDown from running while blocked.
  const swallowKeyCapture = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const reasonSpan = hasReason ? (
    <span id={reasonId} className="sr-only">
      {disabledReason}
    </span>
  ) : null;

  if (asChild) {
    return (
      <>
        <Slot
          ref={ref}
          {...props}
          className={classes}
          title={hasReason ? disabledReason : title}
          onClick={blocked ? undefined : onClick}
          onClickCapture={blocked ? swallow : onClickCapture}
          onKeyDown={blocked ? swallowKey : onKeyDown}
          onKeyDownCapture={blocked ? swallowKeyCapture : onKeyDownCapture}
          tabIndex={blocked ? -1 : props.tabIndex}
          aria-disabled={blocked ? true : props["aria-disabled"]}
          aria-busy={loading || undefined}
          aria-describedby={describedBy}
        >
          {children}
        </Slot>
        {reasonSpan}
      </>
    );
  }

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (soft) return swallow(event);
    onClick?.(event);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (soft) return swallowKey(event);
    onKeyDown?.(event);
  };

  return (
    <>
      <button
        ref={ref}
        type={type}
        {...props}
        className={classes}
        title={hasReason ? disabledReason : title}
        disabled={native}
        onClick={handleClick}
        onClickCapture={soft ? undefined : onClickCapture}
        onKeyDown={handleKeyDown}
        onKeyDownCapture={onKeyDownCapture}
        aria-disabled={soft ? true : props["aria-disabled"]}
        aria-busy={loading || undefined}
        aria-describedby={describedBy}
      >
        {loading ? (
          <span aria-hidden="true" className="flex gap-ay-2">
            <span className="h-ay-4 w-ay-4 bg-current animate-ay-pulse motion-reduce:animate-none" />
            <span className="h-ay-4 w-ay-4 bg-current animate-ay-pulse motion-reduce:animate-none" />
            <span className="h-ay-4 w-ay-4 bg-current animate-ay-pulse motion-reduce:animate-none" />
          </span>
        ) : (
          leadingIcon
        )}
        {children}
      </button>
      {reasonSpan}
    </>
  );
});
