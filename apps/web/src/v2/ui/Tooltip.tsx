import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  createContext,
  forwardRef,
  useContext,
  type ComponentPropsWithoutRef,
  type ElementRef,
  type ReactElement,
  type ReactNode,
} from "react";

import { cn } from "./cn";

// Tooltip (ALY-69.3, AC-02, AC-10, D-07) on Radix. The prototype has no tooltip board (it uses native
// title); styled as a small raised label: bg r, border b2, text t, 11px, radius 8, menu shadow. Entry is
// the opacity-only `animate-ay-dim` token, which is zero under reduced motion.
// Without an ancestor TooltipProvider the Tooltip adds its own Provider, so it never crashes.
const HasProviderContext = createContext(false);

/**
 * Optional shared provider: mount it around neighbouring tooltips to share delayDuration and
 * skipDelayDuration. Tooltips add their own Provider only when no TooltipProvider is above them.
 */
export function TooltipProvider({ children, ...props }: ComponentPropsWithoutRef<typeof TooltipPrimitive.Provider>) {
  return (
    <HasProviderContext.Provider value>
      <TooltipPrimitive.Provider {...props}>{children}</TooltipPrimitive.Provider>
    </HasProviderContext.Provider>
  );
}

export interface TooltipProps extends Omit<
  ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>,
  "content" | "children"
> {
  content: ReactNode;
  /** Controlled open state (Radix Root). */
  open?: boolean;
  /** Initial open state when uncontrolled. */
  defaultOpen?: boolean;
  /** Called when the open state should change. */
  onOpenChange?: (open: boolean) => void;
  /** Single element that receives the trigger props (asChild). */
  children: ReactElement;
}

export const Tooltip = forwardRef<ElementRef<typeof TooltipPrimitive.Content>, TooltipProps>(function Tooltip(
  { content, children, className, sideOffset = 6, open, defaultOpen, onOpenChange, ...props },
  ref,
) {
  const hasProvider = useContext(HasProviderContext);
  const root = (
    <TooltipPrimitive.Root open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          ref={ref}
          sideOffset={sideOffset}
          className={cn(
            "z-50 max-w-xs rounded-ay-8 border border-ay-b2 bg-ay-r px-ay-8 py-ay-4 text-ay-xs text-ay-t shadow-ay-menu animate-ay-dim",
            className,
          )}
          {...props}
        >
          {content}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
  return hasProvider ? root : <TooltipPrimitive.Provider>{root}</TooltipPrimitive.Provider>;
});
