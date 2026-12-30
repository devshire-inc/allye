import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import { PixelIcon } from "@v2/assets";
import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from "react";

import { cn } from "./cn";
import { FOCUS_RING } from "./focus";

const ICON_SIZE = 12 as const;

// Checkbox (ALY-76.11) on Radix: role="checkbox", aria-checked true | false | mixed (indeterminate).
// The consumer provides the accessible name (`aria-label`, `aria-labelledby` or a <label htmlFor> + `id`).
export interface CheckboxProps
  extends Omit<
    ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root>,
    "children" | "asChild" | "dangerouslySetInnerHTML" | "checked" | "onCheckedChange"
  > {
  checked?: boolean | "indeterminate";
  onCheckedChange?: (checked: boolean | "indeterminate") => void;
}

export const Checkbox = forwardRef<ElementRef<typeof CheckboxPrimitive.Root>, CheckboxProps>(function Checkbox(
  { className, ...props },
  ref,
) {
  return (
    <CheckboxPrimitive.Root
      ref={ref}
      {...props}
      className={cn(
        "inline-flex size-ay-16 shrink-0 items-center justify-center rounded-ay-4 border border-ay-b2 bg-ay-bg text-ay-ai transition-colors duration-ay-dim ease-ay motion-reduce:transition-none data-[state=checked]:border-ay-a data-[state=checked]:bg-ay-a data-[state=indeterminate]:border-ay-a data-[state=indeterminate]:bg-ay-a disabled:cursor-not-allowed disabled:opacity-50",
        FOCUS_RING,
        className,
      )}
    >
      <CheckboxPrimitive.Indicator className="flex items-center justify-center">
        {props.checked === "indeterminate" ? (
          <span aria-hidden="true" className="block h-ay-2 w-ay-8 bg-ay-ai" />
        ) : (
          <PixelIcon name="check" size={ICON_SIZE} />
        )}
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
});
