// Class strings of the editor menus (ALY-73.15; D-07). No prototype artboard exists for the slash or block
// menus: the surface derives from the v2 overlay tokens of Popover and RowMenu (bg r, border b2, radius 12,
// padding 6, menu shadow, `pop` entry: the Popover surface itself), tokens only. The bubble pill follows NoteBlocks `.fmt`.

/** Listbox inside the surface: min width and max height from the listbox SIZES (220, 300). */
export const LISTBOX_CLASS = "flex max-h-ay-listbox-max min-w-ay-listbox flex-col gap-ay-2 overflow-y-auto focus:outline-none";

export const OPTION_CLASS =
  "flex cursor-pointer select-none flex-col gap-ay-2 rounded-ay-8 px-ay-10 py-ay-6 text-ay-md text-ay-t aria-selected:bg-ay-p aria-disabled:cursor-default aria-disabled:text-ay-m";

export const OPTION_DESCRIPTION_CLASS = "text-ay-xs text-ay-m";

/** NoteBlocks `.fmt`: pill, padding 4, gap 2, bg r, border b2, float shadow, 12px text. */
export const BUBBLE_CLASS =
  "flex items-center gap-ay-2 rounded-ay-pill border border-ay-b2 bg-ay-r p-ay-4 text-ay-sm text-ay-t shadow-ay-float";

export const BUBBLE_BUTTON_CLASS = "rounded-ay-pill aria-pressed:bg-ay-as aria-pressed:text-ay-a";

export const BUBBLE_DIVIDER_CLASS = "mx-ay-4 h-ay-16 w-px bg-ay-b2";

export const LINK_INPUT_CLASS =
  "h-ay-28 w-ay-palette-aside rounded-ay-pill border border-ay-b2 bg-ay-bg px-ay-12 text-ay-sm text-ay-t placeholder:text-ay-m focus-visible:outline focus-visible:outline-2 focus-visible:outline-ay-a";

export const LINK_ACTION_CLASS =
  "h-ay-28 rounded-ay-pill px-ay-10 text-ay-sm text-ay-t2 hover:bg-ay-p hover:text-ay-t focus-visible:outline focus-visible:outline-2 focus-visible:outline-ay-a";

export const LINK_ERROR_CLASS = "w-full px-ay-8 text-ay-xs text-ay-red";

/** Block menu (no artboard: the Popover surface, rows as RowMenu items). `aria-checked` marks the current block type. */
export const MENU_ITEM_CLASS =
  "flex cursor-pointer select-none items-center gap-ay-8 rounded-ay-8 px-ay-10 py-ay-6 text-ay-md text-ay-t hover:bg-ay-p focus:bg-ay-p focus:outline-none aria-disabled:cursor-default aria-disabled:text-ay-m aria-disabled:hover:bg-transparent";

export const MENU_ITEM_DANGER_CLASS = "text-ay-red";

export const MENU_HEADING_CLASS = "px-ay-10 py-ay-4 font-mono text-ay-xs uppercase text-ay-m";

export const MENU_SEPARATOR_CLASS = "my-ay-4 h-px bg-ay-b2";

/** Drag handle: fixed beside the block, `ay-28` square from IconButton. */
export const HANDLE_WRAP_CLASS = "z-40";
export const HANDLE_CLASS = "cursor-grab text-ay-m hover:text-ay-t";

/** Floating controls of code blocks (NoteBlocks code figure header: padding, mono, border b). Tables use the dock (ALY-137.3). */
export const CONTROLS_CLASS =
  "z-40 flex -translate-x-full items-center gap-ay-4 rounded-ay-8 border border-ay-b2 bg-ay-r p-ay-2 text-ay-xs text-ay-t2 shadow-ay-float";

export const CODE_LANG_INPUT_CLASS =
  "h-ay-24 w-ay-panel-label rounded-ay-4 border border-transparent bg-ay-as px-ay-8 py-ay-2 font-mono text-ay-xs text-ay-a placeholder:text-ay-m focus-visible:outline focus-visible:outline-2 focus-visible:outline-ay-a";

/** Block dock (ALY-136.2; D-08): the bubble pill's surface, one row of 28px controls (44 on coarse pointers via the dock item scale). */
export const DOCK_CLASS =
  "flex max-w-full items-center gap-ay-2 rounded-ay-pill border border-ay-b2 bg-ay-r p-ay-4 text-ay-sm text-ay-t shadow-ay-float";

export const DOCK_BUTTON_CLASS =
  "inline-flex h-ay-28 shrink-0 items-center gap-ay-4 rounded-ay-pill px-ay-8 text-ay-sm text-ay-t2 hover:bg-ay-p hover:text-ay-t focus-visible:outline focus-visible:outline-2 focus-visible:outline-ay-a aria-pressed:bg-ay-as aria-pressed:text-ay-a aria-expanded:bg-ay-p aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent coarse:h-ay-dock-item-mobile";

export const DOCK_ICON_BUTTON_CLASS = "rounded-ay-pill aria-pressed:bg-ay-as aria-pressed:text-ay-a aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

export const DOCK_LABEL_CLASS = "shrink-0 px-ay-8 font-mono text-ay-xs uppercase text-ay-m";

export const DOCK_DIVIDER_CLASS = "mx-ay-4 h-ay-16 w-px shrink-0 bg-ay-b2";

/** Editor palette (ALY-136.3): the Popover surface, fixed beside the caret; a filter input over grouped listboxes. */
export const PALETTE_CLASS =
  "z-50 flex w-ay-palette-aside max-w-full flex-col gap-ay-4 rounded-ay-12 border border-ay-b2 bg-ay-r p-ay-6 text-ay-md text-ay-t shadow-ay-menu animate-ay-pop focus:outline-none";

export const PALETTE_INPUT_CLASS =
  "h-ay-28 w-full rounded-ay-8 border border-ay-b2 bg-ay-bg px-ay-12 text-ay-sm text-ay-t placeholder:text-ay-m focus-visible:outline focus-visible:outline-2 focus-visible:outline-ay-a";

/** Table size picker (ALY-137.3; AC-03, D-05): the palette surface, fixed beside the caret; a 6 x 6 grid of cells. */
export const TABLE_PICKER_CLASS =
  "z-50 flex flex-col items-center gap-ay-6 rounded-ay-12 border border-ay-b2 bg-ay-r p-ay-8 text-ay-md text-ay-t shadow-ay-menu animate-ay-pop focus:outline-none";

export const TABLE_PICKER_GRID_CLASS = "flex flex-col gap-ay-2";

export const TABLE_PICKER_ROW_CLASS = "flex gap-ay-2";

/** One size cell: 28px, the 44px dock item size on coarse pointers (touch). */
export const TABLE_PICKER_CELL_CLASS =
  "block size-ay-28 rounded-ay-4 border border-ay-b2 bg-ay-bg coarse:size-ay-dock-item-mobile hover:border-ay-a focus-visible:outline focus-visible:outline-2 focus-visible:outline-ay-a";

/** A cell inside the chosen size (rows x columns from the top left). */
export const TABLE_PICKER_CELL_IN_RANGE_CLASS = "border-ay-a bg-ay-as";

export const TABLE_PICKER_READOUT_CLASS = "font-mono text-ay-xs text-ay-m";

/** Phone accessory bar (ALY-136.4; AC-07): the same dock, fixed full width above the keyboard, one scrolling row, no wrapping. */
export const ACCESSORY_CLASS =
  "z-40 flex w-full flex-nowrap items-center gap-ay-2 overflow-x-auto border-t border-ay-b2 bg-ay-r px-ay-8 py-ay-4 text-ay-sm text-ay-t shadow-ay-float";

/** Touch-sized controls (44px dock item scale) for the accessory bar, text and icon buttons alike. */
export const ACCESSORY_BUTTON_CLASS = "h-ay-dock-item-mobile";
export const ACCESSORY_ICON_BUTTON_CLASS = "h-ay-dock-item-mobile w-ay-dock-item-mobile";
