import * as ContextMenuPrimitive from "@radix-ui/react-context-menu";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { PixelIcon } from "@v2/assets";
import { cva } from "class-variance-authority";
import { useId, useState, type ComponentType, type ReactNode, type KeyboardEvent, type SyntheticEvent } from "react";

import { cn } from "./cn";
import { MENU_SURFACE } from "./overlay-classes";
import { FOCUS_RING } from "./focus";
import { IconButton } from "./IconButton";

// RowMenu (ALY-69.4, AC-04, D-02, D-06, D-07): the single replacement for the hand-rolled ⋯ menus.
// One `items` description renders through one `renderEntries` into two Radix menus: a DropdownMenu opened
// from the ⋯ button and, when `children` (the row) are given, a ContextMenu opened by right-click and by
// the touch long-press (Radix ContextMenu's own behavior; no timers here).
// Prototype menu: bg r, border b2, radius 14 -> 12, padding 6, gap 2, shadow menu, `pop`; item hint 10px
// mono muted. Normalized: width 170-230 -> content-sized (the token scale has no widths), radius 14 -> 12.
// The ⋯ button is a sibling of the row (outside the ContextMenu trigger), so right-click / touch on it never
// arms the row's context menu; right-click on ⋯ opens the dropdown instead. Menu and ⋯ events do not
// bubble (React bubbles portal events) to the caller's row handlers. Trade-off: click and contextmenu
// are stopped for that, so native bubble-phase click listeners on document/window do not see clicks
// made on the ⋯ button or inside the menus; keydown only stops the keys the menu handles (MENU_KEYS).
// Disabled-with-reason items stay focusable (aria-disabled, not Radix `disabled`), never activate, and
// expose the reason via title + aria-describedby (not part of the accessible name).

export interface RowMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  /** Visible hint, also exposed as aria-keyshortcuts. It does not bind the key. */
  shortcut?: string;
  /** Style only. Destructive actions should still confirm. */
  danger?: boolean;
  disabled?: boolean;
  /** Why the item is disabled; shown as title and as the accessible description. */
  disabledReason?: string;
  onSelect?: () => void;
}
export interface RowMenuSeparator {
  type: "separator";
}
export type RowMenuEntry = RowMenuItem | RowMenuSeparator;

export interface RowMenuProps {
  items: readonly RowMenuEntry[];
  /** Accessible name of the ⋯ button. */
  label?: string;
  /**
   * The row. When given, it is wrapped in a `min-w-0 flex-1` box that is the ContextMenu trigger
   * (right-click / long-press); the ⋯ button sits next to it. The component's root is a flex row, so the
   * parent should give it the row's width. Without children only the ⋯ dropdown is rendered.
   */
  children?: ReactNode;
  /** Class of the root flex wrapper (only when `children` is given). */
  className?: string;
  align?: "start" | "center" | "end";
  /** ghost: square radius 8 (list rows); outline: circular bordered (page headers). */
  triggerVariant?: "ghost" | "outline";
  /** Side of the ⋯ button the dropdown opens on (default `bottom`; Radix still flips on collision). Bars pinned to the bottom edge use `top`. */
  side?: "top" | "bottom";
}

const CONTENT =
  `${MENU_SURFACE} flex min-w-ay-52 flex-col gap-ay-2`;
const ITEM =
  "flex min-h-ay-32 coarse:min-h-ay-52 cursor-pointer select-none items-center gap-ay-8 rounded-ay-8 px-ay-10 text-ay-md text-ay-t outline-none data-[highlighted]:bg-ay-p aria-disabled:cursor-not-allowed aria-disabled:opacity-50";
const SEPARATOR = "my-ay-2 h-ay-0 border-t border-ay-b";

interface MenuItemLikeProps {
  className?: string;
  "aria-disabled"?: boolean;
  "aria-keyshortcuts"?: string;
  "aria-describedby"?: string;
  title?: string;
  textValue?: string;
  onSelect?: (event: Event) => void;
  children?: ReactNode;
}
interface MenuParts {
  Item: ComponentType<MenuItemLikeProps>;
  Separator: ComponentType<{ className?: string }>;
}
const DROPDOWN_PARTS: MenuParts = DropdownMenuPrimitive;
const CONTEXT_PARTS: MenuParts = ContextMenuPrimitive;

const stop = (e: SyntheticEvent) => e.stopPropagation();
// Keys the menu itself consumes. Only these are isolated from ancestor row handlers; every other key
// (shortcuts like ctrl+k, "?", Escape) must keep reaching document/window listeners, because React's
// stopPropagation also stops the native event before it gets there.
const MENU_KEYS = new Set(["Enter", " ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);
const stopMenuKeys = (e: KeyboardEvent<Element>) => {
  if (MENU_KEYS.has(e.key)) e.stopPropagation();
};

// The ⋯ keeps the ghost look (hover surface, focus-visible ring). Radix hands focus back to it when the menu
// closes, and browsers may then match :focus-visible even after a mouse open: while the menu was opened by a
// pointer (`data-input="pointer"`, cleared by any key on the trigger or in the menu, or by leaving the trigger)
// that returned focus draws no ring, so a mouse user never sees a stuck outline box.
const triggerVariants = cva(
  "h-ay-32 w-ay-32 shrink-0 coarse:h-ay-52 coarse:w-ay-52 data-[input=pointer]:focus-visible:outline-none",
  {
    variants: {
      triggerVariant: {
        ghost: "rounded-ay-8",
        outline: "rounded-ay-pill",
      },
    },
    defaultVariants: { triggerVariant: "ghost" },
  },
);

function renderEntries(P: MenuParts, entries: readonly RowMenuEntry[], idPrefix: string): ReactNode {
  return entries.map((entry, i) => {
    if ("type" in entry) return <P.Separator key={`sep-${i}`} className={SEPARATOR} />;
    const blocked = entry.disabled === true;
    const reasonId = blocked && entry.disabledReason ? `${idPrefix}-${i}-reason` : undefined;
    return (
      <P.Item
        key={entry.id}
        className={cn(ITEM, FOCUS_RING, entry.danger && "text-ay-red")}
        aria-disabled={blocked || undefined}
        aria-keyshortcuts={entry.shortcut}
        aria-describedby={reasonId}
        textValue={entry.label}
        title={blocked ? entry.disabledReason : undefined}
        onSelect={(e) => {
          if (blocked) {
            e.preventDefault();
            return;
          }
          entry.onSelect?.();
        }}
      >
        {entry.icon}
        <span className="flex-1 text-left">{entry.label}</span>
        {entry.shortcut ? (
          <span aria-hidden="true" className="font-mono text-ay-2xs text-ay-m">
            {entry.shortcut}
          </span>
        ) : null}
        {reasonId ? (
          <span id={reasonId} hidden>
            {entry.disabledReason}
          </span>
        ) : null}
      </P.Item>
    );
  });
}

export function RowMenu({
  items,
  label = "More actions",
  children,
  className,
  align = "end",
  triggerVariant = "ghost",
  side = "bottom",
}: RowMenuProps) {
  const idPrefix = useId();
  const [open, setOpen] = useState(false);
  const [pointerOpen, setPointerOpen] = useState(false);
  const dropdown = (
    <DropdownMenuPrimitive.Root open={open} onOpenChange={setOpen}>
      <DropdownMenuPrimitive.Trigger asChild>
        <IconButton
          label={label}
          variant={triggerVariant === "outline" ? "secondary" : "ghost"}
          icon={<PixelIcon name="more" />}
          className={triggerVariants({ triggerVariant })}
          data-input={pointerOpen ? "pointer" : undefined}
          onPointerDown={() => setPointerOpen(true)}
          onClick={stop}
          onKeyDown={(e) => {
            setPointerOpen(false);
            stopMenuKeys(e);
          }}
          onBlur={(e) => {
            // Focus moving into the open menu keeps the flag; leaving the closed trigger clears it.
            if (e.currentTarget.getAttribute("data-state") !== "open") setPointerOpen(false);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setPointerOpen(true);
            setOpen(true);
          }}
        />
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content
          side={side}
          align={align}
          sideOffset={6}
          className={CONTENT}
          onClick={stop}
          onContextMenu={stop}
          onKeyDown={(e) => {
            setPointerOpen(false);
            stopMenuKeys(e);
          }}
        >
          {renderEntries(DROPDOWN_PARTS, items, `${idPrefix}d`)}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
  if (children === undefined) return dropdown;
  return (
    <div className={cn("flex items-center gap-ay-4", className)}>
      <ContextMenuPrimitive.Root>
        <ContextMenuPrimitive.Trigger asChild>
          <div className="min-w-0 flex-1">{children}</div>
        </ContextMenuPrimitive.Trigger>
        <ContextMenuPrimitive.Portal>
          <ContextMenuPrimitive.Content className={CONTENT} onClick={stop} onContextMenu={stop} onKeyDown={stopMenuKeys}>
            {renderEntries(CONTEXT_PARTS, items, `${idPrefix}c`)}
          </ContextMenuPrimitive.Content>
        </ContextMenuPrimitive.Portal>
      </ContextMenuPrimitive.Root>
      {dropdown}
    </div>
  );
}
