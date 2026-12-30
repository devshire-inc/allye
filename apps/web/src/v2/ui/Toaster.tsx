import type { ComponentProps } from "react";
import { Toaster as Sonner } from "sonner";

import { PixelIcon } from "@v2/assets";
import { TAILWIND_AY } from "@v2/tokens/scales";

import { cn } from "./cn";
import { FOCUS_RING } from "./focus";

// v2 Toaster (ALY-69.7, BR-04, D-03): the single toast system is sonner, styled with tokens.
// Hooks keep calling sonner `toast()`; mounting this component restyles them.
// Prototype toast: top, centered, gap/padding 12, radius 12, bg r, border b2, shadow float, rise entry,
// text 13 (-> md). The text color comes from the variant class only (g/red/blue/warn), so it reaches the
// icon; title and description set their own colors.
// AC-10: sonner's own `height`/`box-shadow` transitions are library-internal and reduced-motion safe
// (documented deviation); the v2 entry is animate-ay-rise (transform/opacity, token duration).

type SonnerProps = ComponentProps<typeof Sonner>;
export type ToasterProps = Omit<SonnerProps, "unstyled">;

// Safe areas (ALY-272.6, AC-13): sonner positions its list with `--offset-*` (above 600px wide) and
// `--mobile-offset-*` (below), fixed to the screen, and knows nothing about notches. Its defaults are 32px and 16px
// from the edges; each is rebuilt from the same spacing scale as `max(gap, inset)` for the sides and `gap + inset`
// for the top (a toast hangs below the status bar, it does not share it), so at zero insets the offsets are the
// defaults. The values are strings on the safe-area custom properties: no env() and no raw unit in this file.
const GAP_WIDE = TAILWIND_AY.spacing["ay-32"];
const GAP_NARROW = TAILWIND_AY.spacing["ay-16"];
const offsetFor = (gap: string) => ({
  top: `calc(${gap} + var(--ay-safe-top))`,
  right: `max(${gap}, var(--ay-safe-right))`,
  bottom: `max(${gap}, var(--ay-safe-bottom))`,
  left: `max(${gap}, var(--ay-safe-left))`,
});
const TOASTER_OFFSET = offsetFor(GAP_WIDE);
const TOASTER_MOBILE_OFFSET = offsetFor(GAP_NARROW);

const BASE =
  "flex w-full items-center gap-ay-12 rounded-ay-12 border border-ay-b2 bg-ay-r p-ay-12 text-ay-md shadow-ay-float animate-ay-rise";

/**
 * Mount exactly once: v1 `App.tsx` mounts its own Sonner, and the Shell spec switches between the two by
 * UI version. Two mounted Toasters show every toast twice.
 */
export function Toaster({ toastOptions, className, icons, ...props }: ToasterProps) {
  return (
    <Sonner
      position="top-center"
      offset={TOASTER_OFFSET}
      mobileOffset={TOASTER_MOBILE_OFFSET}
      closeButton
      className={cn("toaster", className)}
      icons={{
        success: <PixelIcon name="check" />,
        error: <PixelIcon name="alert" />,
        info: <PixelIcon name="info" />,
        warning: <PixelIcon name="warning" />,
        loading: <PixelIcon name="loader" />,
        close: <PixelIcon name="close" />,
        ...icons,
      }}
      toastOptions={{
        ...toastOptions,
        unstyled: true,
        classNames: {
          toast: BASE,
          title: "text-ay-t",
          description: "text-ay-m",
          success: "text-ay-g",
          error: "text-ay-red",
          info: "text-ay-blue",
          warning: "text-ay-warn",
          icon: "flex shrink-0 items-center",
          actionButton: cn("ml-auto shrink-0 rounded-ay-8 px-ay-8 py-ay-4 text-ay-sm text-ay-a", FOCUS_RING),
          cancelButton: cn("shrink-0 rounded-ay-8 px-ay-8 py-ay-4 text-ay-sm text-ay-m", FOCUS_RING),
          closeButton: cn("shrink-0 text-ay-m", FOCUS_RING),
          ...toastOptions?.classNames,
        },
      }}
      {...props}
    />
  );
}
