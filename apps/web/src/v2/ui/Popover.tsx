import * as PopoverPrimitive from "@radix-ui/react-popover";
import {
  createContext,
  forwardRef,
  useContext,
  type ComponentPropsWithoutRef,
  type ElementRef,
} from "react";

import { cn } from "./cn";
import { MENU_SURFACE } from "./overlay-classes";

// Popover (ALY-69.4, AC-05, D-07) on Radix. Surface from the prototype menus/popovers: bg r, border b2,
// radius 12, padding 6, menu shadow, `pop` entry (token class, zero under reduced motion).
// Esc and outside click close it and focus returns to the trigger (Radix). `modalRequired` marks a
// popover that must be answered: it traps focus (modal) and ignores Esc, outside click and focus-out;
// the content then needs its own PopoverClose or a controlled `open`.
const ModalRequiredContext = createContext(false);

export interface PopoverProps extends ComponentPropsWithoutRef<typeof PopoverPrimitive.Root> {
  /** Cannot be dismissed by Esc or outside click; traps focus. */
  modalRequired?: boolean;
}

export function Popover({ modalRequired = false, modal, ...props }: PopoverProps) {
  return (
    <ModalRequiredContext.Provider value={modalRequired}>
      <PopoverPrimitive.Root modal={modalRequired ? true : modal} {...props} />
    </ModalRequiredContext.Provider>
  );
}

/** Pass `asChild` to render your own button (the child receives the trigger props). */
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverAnchor = PopoverPrimitive.Anchor;
export const PopoverClose = PopoverPrimitive.Close;

export type PopoverContentProps = Omit<
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>,
  "dangerouslySetInnerHTML"
>;

export const PopoverContent = forwardRef<ElementRef<typeof PopoverPrimitive.Content>, PopoverContentProps>(
  function PopoverContent({ className, sideOffset = 6, onEscapeKeyDown, onInteractOutside, ...props }, ref) {
    const modalRequired = useContext(ModalRequiredContext);
    return (
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          ref={ref}
          sideOffset={sideOffset}
          {...props}
          onEscapeKeyDown={(e) => {
            onEscapeKeyDown?.(e);
            if (modalRequired) e.preventDefault();
          }}
          onInteractOutside={(e) => {
            onInteractOutside?.(e);
            if (modalRequired) e.preventDefault();
          }}
          className={cn(
            MENU_SURFACE,
            className,
          )}
        />
      </PopoverPrimitive.Portal>
    );
  },
);
