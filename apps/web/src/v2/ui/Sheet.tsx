import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type ComponentPropsWithoutRef,
  type ElementRef,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { cva } from "class-variance-authority";
import { Drawer } from "vaul";

import { PixelIcon } from "@v2/assets";

import { useMediaQuery } from "@/hooks/use-media-query";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

import { cn } from "./cn";
import { IconButton } from "./IconButton";
import {
  DIALOG_DESCRIPTION,
  DIALOG_FOOTER,
  DIALOG_HEADER,
  DIALOG_TITLE,
  SCRIM,
  STICKY_FOOTER,
  STICKY_HEADER,
} from "./overlay-classes";

// Sheet (ALY-69.5, AC-05, AC-10, BR-05, D-06, D-07): one API, two renderings. At `md` and above a right
// drawer on Radix Dialog (prototype Team.dc.html `.drawer`: bg bg, border-left b2, shadow `-24px 0 60px sh`,
// 520 wide, translateX); below `md` a vaul bottom sheet (KB-Mobile-*.dc.html `.sheet`: bg r, border-top b2,
// top radius 24, padding 10/16/34, gap 8). Normalized: drawer width 520 -> max-w-lg (512), sheet top radius
// 24 -> rounded-t-ay-16, padding 34 -> 32, max-height 640/600px -> max-h-dvh (no height token exists).
//
// Motion (AC-10): the drawer uses the token classes (animate-ay-drawer, animate-ay-dim) and is instant on
// close. DEVIATION on the bottom sheet: vaul injects `[data-vaul-drawer]` / `[data-vaul-overlay]` CSS
// (transform/opacity slide, 0.5s, exit waits for animationend) whose specificity beats any token class, so
// `animate-ay-sheet` would be dead and is not applied. The gesture/slide is transform + opacity only; under
// prefers-reduced-motion `motion-reduce:!animate-none motion-reduce:!transition-none` removes it.
//
// Touch scroll: the bottom sheet scrolls on vaul's own element, and vaul sets `touch-action: none` on it, so a finger
// could never pan a sheet longer than the screen (a wheel still could). `pan-y` gives the pan back and vaul still drags
// to dismiss from the top of the scroll; `overscroll-contain` keeps the page behind still. vaul's `::after` (200% tall,
// below the sheet, to cover an over-drag) would count as scrollable content and leave a long blank end, so it is off.
//
// Breakpoint: MD_MEDIA_QUERY (tokens/scales.ts, asserted equal to Tailwind's screens.md in
// tailwind-config.test.ts). The mode is latched while the sheet is open (a viewport change would otherwise
// remount the tree and lose children state) and re-evaluated after it closes.
//
// Safe areas (ALY-272.6, AC-13, BR-05): the primitive carries the insets so no screen has to. The drawer is a right
// panel, so it pads top, right and bottom with the inset (`pt/pr/pb-ay-safe-*`; `padded` keeps its 24px as
// `max(24px, inset)`, `ay-inset-24-*`). The bottom sheet pads left and right as `max(16px, inset)` (`ay-inset-*`) and
// the bottom as `max(32px, inset)` (`ay-sheet-pad-bottom`), which replaces the `pb-safe` spacer some Live sheets used.
// A sticky footer adds the bottom inset itself and a sticky drawer header the top one (a sticky slot pins over the
// panel padding). A screen that wants a full-height sheet passes `h-ay-dvh-safe max-h-ay-dvh-safe` (100dvh minus the top
// inset) instead of `h-dvh max-h-dvh`. At zero insets every class resolves to the old length.
//
// modalRequired (on Sheet root, or on SheetContent; either wins): Esc, outside click and swipe-down do not
// close. It does NOT block a controlled `open`/`onOpenChange` driven by the caller or SheetClose, so every
// modalRequired sheet must render a visible Close/Cancel control.

const CLOSE_ICON = 16 as const;

interface SheetContextValue {
  drawer: boolean;
  modalRequired: boolean;
  setContentModalRequired: (value: boolean) => void;
  /** Closes through the Sheet's own state (vaul ignores close requests while non-dismissible). */
  close: () => void;
}

const SheetContext = createContext<SheetContextValue>({
  drawer: true,
  modalRequired: false,
  setContentModalRequired: () => {},
  close: () => {},
});

export interface SheetProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Esc, outside click and swipe-down do not close; SheetClose and the caller's `open` still do. */
  modalRequired?: boolean;
  children?: ReactNode;
}

export function Sheet({
  open,
  defaultOpen = false,
  onOpenChange,
  modalRequired = false,
  children,
}: SheetProps) {
  const live = useMediaQuery(MD_MEDIA_QUERY);
  const [innerOpen, setInnerOpen] = useState(defaultOpen);
  const isOpen = open ?? innerOpen;
  const [frozen, setFrozen] = useState<boolean | null>(null);
  const [contentRequired, setContentRequired] = useState(false);

  useEffect(() => {
    setFrozen((prev) => (isOpen ? (prev ?? live) : null));
  }, [isOpen, live]);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (open === undefined) setInnerOpen(next);
      onOpenChange?.(next);
    },
    [open, onOpenChange],
  );

  const drawer = isOpen && frozen !== null ? frozen : live;
  const required = modalRequired || contentRequired;
  const value: SheetContextValue = {
    drawer,
    modalRequired: required,
    setContentModalRequired: setContentRequired,
    close: () => handleOpenChange(false),
  };

  return (
    <SheetContext.Provider value={value}>
      {drawer ? (
        <DialogPrimitive.Root open={isOpen} onOpenChange={handleOpenChange}>
          {children}
        </DialogPrimitive.Root>
      ) : (
        <Drawer.Root
          open={isOpen}
          onOpenChange={handleOpenChange}
          dismissible={!required}
        >
          {children}
        </Drawer.Root>
      )}
    </SheetContext.Provider>
  );
}

export const SheetTrigger = forwardRef<
  ElementRef<typeof DialogPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Trigger>
>(function SheetTrigger(props, ref) {
  const { drawer } = useContext(SheetContext);
  const Trigger = drawer ? DialogPrimitive.Trigger : Drawer.Trigger;
  return <Trigger ref={ref} {...props} />;
});

export const SheetClose = forwardRef<
  ElementRef<typeof DialogPrimitive.Close>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Close>
>(function SheetClose({ onClick, ...props }, ref) {
  const { drawer, modalRequired, close } = useContext(SheetContext);
  const Close = drawer ? DialogPrimitive.Close : Drawer.Close;
  return (
    <Close
      ref={ref}
      {...props}
      onClick={(event) => {
        onClick?.(event);
        // vaul drops Radix close requests while dismissible=false; an explicit Close must still work.
        if (!drawer && modalRequired && !event.defaultPrevented) close();
      }}
    />
  );
});

export interface SheetContentProps extends Omit<
  ComponentPropsWithoutRef<typeof DialogPrimitive.Content>,
  "dangerouslySetInnerHTML"
> {
  /** Same as `modalRequired` on Sheet (either is enough). Prefer the Sheet root. */
  modalRequired?: boolean;
  /** Opt-in desktop drawer padding and gap (`md:p-ay-24 md:gap-ay-12`); the bottom sheet is unchanged. */
  padded?: boolean;
}

const drawerContent = cva(
  "fixed inset-y-ay-0 right-ay-0 z-50 flex w-full max-w-lg flex-col overflow-y-auto border-l border-ay-b2 bg-ay-bg pb-ay-safe-bottom pr-ay-safe-right pt-ay-safe-top text-ay-base text-ay-t shadow-ay-drawer animate-ay-drawer",
  {
    variants: {
      padded: {
        true: "md:gap-ay-12 md:pb-ay-inset-24-bottom md:pl-ay-24 md:pr-ay-inset-24-right md:pt-ay-inset-24-top",
        false: "",
      },
    },
    defaultVariants: { padded: false },
  },
);

const MOTION_REDUCE =
  "motion-reduce:!animate-none motion-reduce:!transition-none";

export const SheetContent = forwardRef<
  ElementRef<typeof DialogPrimitive.Content>,
  SheetContentProps
>(function SheetContent(
  {
    modalRequired = false,
    padded = false,
    className,
    children,
    onEscapeKeyDown,
    onInteractOutside,
    style,
    ...rest
  },
  ref,
) {
  const {
    drawer,
    modalRequired: rootRequired,
    setContentModalRequired,
  } = useContext(SheetContext);
  useEffect(() => {
    setContentModalRequired(modalRequired);
    return () => setContentModalRequired(false);
  }, [modalRequired, setContentModalRequired]);
  const required = modalRequired || rootRequired;
  const guards = {
    onEscapeKeyDown: (event: KeyboardEvent) => {
      onEscapeKeyDown?.(event);
      if (required) event.preventDefault();
    },
    onInteractOutside: (
      event: Parameters<NonNullable<typeof onInteractOutside>>[0],
    ) => {
      onInteractOutside?.(event);
      if (required) event.preventDefault();
    },
  };
  if (drawer) {
    return (
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className={`fixed inset-ay-0 z-50 ${SCRIM}`} />
        <DialogPrimitive.Content
          ref={ref}
          {...rest}
          {...guards}
          style={style}
          className={cn(drawerContent({ padded }), className)}
        >
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    );
  }
  return (
    <Drawer.Portal>
      <Drawer.Overlay
        className={cn("fixed inset-ay-0 z-50 bg-ay-scrim", MOTION_REDUCE)}
      />
      <Drawer.Content
        ref={ref}
        {...rest}
        {...guards}
        style={{ ...style, touchAction: "pan-y" }}
        className={cn(
          "fixed inset-x-ay-0 bottom-ay-0 z-50 flex max-h-ay-sheet flex-col gap-ay-8 overflow-y-auto overscroll-contain rounded-t-ay-16 border-t border-ay-b2 bg-ay-r pb-ay-sheet-pad-bottom pl-ay-inset-left pr-ay-inset-right pt-ay-10 text-ay-base text-ay-t",
          "after:!hidden",
          MOTION_REDUCE,
          className,
        )}
      >
        {children}
      </Drawer.Content>
    </Drawer.Portal>
  );
});

export interface SheetStickyProps extends Omit<HTMLAttributes<HTMLDivElement>, "dangerouslySetInnerHTML"> {
  /** Opt-in (ALY-176): pins the slot to the top (header) or bottom (footer) of the scrolling sheet body. */
  sticky?: boolean;
}

/** Background of a pinned slot: the surface of the rendering it sits in (bottom sheet `r`, drawer `bg`). */
function pinned(drawer: boolean, edge: string) {
  return cn(edge, drawer ? "bg-ay-bg" : "bg-ay-r");
}

export const SheetHeader = forwardRef<HTMLDivElement, SheetStickyProps>(function SheetHeader(
  { className, sticky = false, ...rest },
  ref,
) {
  const { drawer } = useContext(SheetContext);
  return (
    <div
      ref={ref}
      {...rest}
      className={cn(DIALOG_HEADER, sticky && pinned(drawer, cn(STICKY_HEADER, drawer && "pt-ay-safe-top")), className)}
    />
  );
});

/** Visible close control (ALY-176, BR-02): an X in the header, so a phone user never depends on Escape. */
export const SheetCloseButton = forwardRef<
  HTMLButtonElement,
  { label?: string; className?: string }
>(function SheetCloseButton({ label = "Close", className }, ref) {
  return (
    <SheetClose asChild>
      <IconButton
        ref={ref}
        label={label}
        size="sm"
        icon={<PixelIcon name="close" size={CLOSE_ICON} />}
        className={className}
      />
    </SheetClose>
  );
});

export const SheetTitle = forwardRef<
  ElementRef<typeof DialogPrimitive.Title>,
  Omit<
    ComponentPropsWithoutRef<typeof DialogPrimitive.Title>,
    "dangerouslySetInnerHTML"
  >
>(function SheetTitle({ className, ...rest }, ref) {
  const { drawer } = useContext(SheetContext);
  const Title = drawer ? DialogPrimitive.Title : Drawer.Title;
  return (
    <Title
      ref={ref}
      {...rest}
      className={cn(
        DIALOG_TITLE,
        className,
      )}
    />
  );
});

export const SheetDescription = forwardRef<
  ElementRef<typeof DialogPrimitive.Description>,
  Omit<
    ComponentPropsWithoutRef<typeof DialogPrimitive.Description>,
    "dangerouslySetInnerHTML"
  >
>(function SheetDescription({ className, ...rest }, ref) {
  const { drawer } = useContext(SheetContext);
  const Description = drawer ? DialogPrimitive.Description : Drawer.Description;
  return (
    <Description
      ref={ref}
      {...rest}
      className={cn(DIALOG_DESCRIPTION, className)}
    />
  );
});

export const SheetFooter = forwardRef<HTMLDivElement, SheetStickyProps>(function SheetFooter(
  { className, sticky = false, ...rest },
  ref,
) {
  const { drawer } = useContext(SheetContext);
  return (
    <div
      ref={ref}
      {...rest}
      className={cn(DIALOG_FOOTER, sticky && pinned(drawer, cn(STICKY_FOOTER, "pt-ay-8")), className)}
    />
  );
});
