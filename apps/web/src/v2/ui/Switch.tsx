import * as SwitchPrimitive from "@radix-ui/react-switch";
import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from "react";

import { cn } from "./cn";
import { FOCUS_RING } from "./focus";

// Switch (ALY-76.11) on Radix: role="switch", Space/Enter toggle. Track 32x20, thumb 16, on = accent.
// The consumer provides the accessible name (`aria-label`, `aria-labelledby` or a <label htmlFor> + `id`).
export interface SwitchProps
  extends Omit<ComponentPropsWithoutRef<typeof SwitchPrimitive.Root>, "children" | "asChild" | "dangerouslySetInnerHTML"> {
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
}

export const Switch = forwardRef<ElementRef<typeof SwitchPrimitive.Root>, SwitchProps>(function Switch(
  { className, ...props },
  ref,
) {
  return (
    <SwitchPrimitive.Root
      ref={ref}
      {...props}
      className={cn(
        "inline-flex h-ay-20 w-ay-32 shrink-0 items-center rounded-ay-pill border border-ay-b2 bg-ay-p p-ay-2 transition-colors duration-ay-dim ease-ay motion-reduce:transition-none data-[state=checked]:border-ay-a data-[state=checked]:bg-ay-a disabled:cursor-not-allowed disabled:opacity-50",
        FOCUS_RING,
        className,
      )}
    >
      <SwitchPrimitive.Thumb className="block size-ay-12 rounded-ay-pill bg-ay-t2 transition-transform duration-ay-dim ease-ay motion-reduce:transition-none data-[state=checked]:translate-x-ay-12 data-[state=checked]:bg-ay-ai" />
    </SwitchPrimitive.Root>
  );
});
