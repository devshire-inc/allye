// Class strings shared by the overlay surfaces (ALY-69.4, ALY-69.5): Dialog and Sheet section slots,
// the scrim, and the menu surface of Popover and RowMenu. One place so they never drift.

export const DIALOG_HEADER = "flex flex-col gap-ay-8";
export const DIALOG_TITLE = "m-ay-0 font-mono text-ay-2xl font-bold tracking-tight text-ay-t";
export const DIALOG_DESCRIPTION = "m-ay-0 text-ay-base text-ay-m";
export const DIALOG_FOOTER = "mt-ay-4 flex items-center justify-end gap-ay-10";

/** Scrim of the Dialog and of the Sheet drawer overlay (the vaul bottom overlay has its own). */
export const SCRIM = "bg-ay-scrim animate-ay-dim";

/** Surface of Popover and RowMenu content. */
export const MENU_SURFACE =
  "z-50 rounded-ay-12 border border-ay-b2 bg-ay-r p-ay-6 text-ay-md text-ay-t shadow-ay-menu animate-ay-pop focus:outline-none";

/** Sticky header and footer of a scrolling Sheet or Dialog body (ALY-176): they stay in view while the body scrolls.
 *  Safe areas (ALY-272.6, AC-13): a sticky slot pins to the scrollport edge, over the panel padding, so the footer
 *  carries the bottom inset itself (`pb-ay-safe-bottom`, 0 at zero insets) and its controls clear the home indicator
 *  while it is stuck. The header takes no top inset here: only a Sheet drawer at a screen edge adds one (Sheet.tsx). */
export const STICKY_HEADER = "sticky top-ay-0 z-10";
export const STICKY_FOOTER = "sticky bottom-ay-0 z-10 pb-ay-safe-bottom";
