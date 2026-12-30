import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";

import { buttonVariants, type ButtonVariantProps } from "./button-variants";
import { cn } from "./cn";

// IconButton (ALY-69.1, AC-01, NFR-01): square icon-only button. `label` is required and becomes
// the accessible name. Sizes: sm 28 (desktop >= 24), md 40, lg 52; `coarse:` resolves all to 52 (>= 44).

const SQUARE = {
  sm: "h-ay-28 w-ay-28 px-ay-0 coarse:h-ay-52 coarse:w-ay-52",
  md: "h-ay-40 w-ay-40 px-ay-0 coarse:h-ay-52 coarse:w-ay-52",
  lg: "h-ay-52 w-ay-52 px-ay-0",
} as const;

export interface IconButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "children" | "dangerouslySetInnerHTML">,
    ButtonVariantProps {
  /** Accessible name (aria-label). Required and non-empty. */
  label: string;
  /** The icon to render, usually a PixelIcon. */
  icon: ReactNode;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, icon, variant = "ghost", size, className, type = "button", ...props },
  ref,
) {
  if (import.meta.env.DEV && !label.trim()) {
    console.error("IconButton: `label` must be a non-empty accessible name.");
  }
  const step = size ?? "md";
  return (
    <button
      ref={ref}
      type={type}
      {...props}
      aria-label={label}
      className={cn(buttonVariants({ variant, size: step }), SQUARE[step], className)}
    >
      {icon}
    </button>
  );
});
