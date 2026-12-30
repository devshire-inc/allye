import { forwardRef, useRef, type ElementRef } from "react";

import { Popover, PopoverAnchor, PopoverContent, type PopoverContentProps } from "@v2/ui";

// Popover positioned from editor coordinates (ALY-73.15; D-07): the anchor is a virtual element measured from
// `getRect` (screen coordinates, e.g. `editor.view.coordsAtPos`), not a DOM node. Built on the v2 Popover so the
// surface, collision handling and `pop` entry are the shared overlay ones. It is controlled by `open`, never
// takes the focus (the editor keeps it) and is not dismissed by outside presses: the owner decides. Radix
// consumes Escape at the document (capture) and marks it handled, so the owner reacts to it through
// `onEscapeKeyDown`, not through an editor key handler.

export interface AnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface VirtualAnchorPopoverProps extends Omit<PopoverContentProps, "children"> {
  open: boolean;
  /** Screen rectangle to anchor to, measured lazily on every position update. `null`: zero rectangle. */
  getRect: () => AnchorRect | null;
  children: React.ReactNode;
}

function toDomRect(rect: AnchorRect | null): DOMRect {
  const { left, right, top, bottom } = rect ?? { left: 0, right: 0, top: 0, bottom: 0 };
  return {
    x: left,
    y: top,
    left,
    right,
    top,
    bottom,
    width: right - left,
    height: bottom - top,
    toJSON: () => ({ left, right, top, bottom }),
  };
}

export const VirtualAnchorPopover = forwardRef<ElementRef<typeof PopoverContent>, VirtualAnchorPopoverProps>(
  function VirtualAnchorPopover(
    { open, getRect, children, side = "bottom", align = "start", onOpenAutoFocus, onCloseAutoFocus, onInteractOutside, onEscapeKeyDown, ...props },
    ref,
  ) {
    const latest = useRef(getRect);
    latest.current = getRect;
    // One stable measurable: Popper re-reads it on every update.
    const anchor = useRef({ getBoundingClientRect: () => toDomRect(latest.current()) });
    return (
      <Popover open={open}>
        <PopoverAnchor virtualRef={anchor} />
        <PopoverContent
          ref={ref}
          side={side}
          align={align}
          updatePositionStrategy="always"
          {...props}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            onOpenAutoFocus?.(event);
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onCloseAutoFocus?.(event);
          }}
          onInteractOutside={(event) => {
            event.preventDefault();
            onInteractOutside?.(event);
          }}
          onEscapeKeyDown={onEscapeKeyDown}
        >
          {children}
        </PopoverContent>
      </Popover>
    );
  },
);
