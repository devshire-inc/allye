import { useCallback, useEffect, useId, useRef, type KeyboardEvent, type ReactElement } from "react";

import type { Editor } from "@tiptap/core";

import {
  KB_TURN_INTO_IDS,
  VERBATIM_BLOCKS,
  copyKbCode,
  deleteKbBlock,
  duplicateKbBlock,
  isConvertible,
  kbBlockKind,
  kbHeadingFragmentAt,
  kbTableRowIndex,
  kbTurnIntoDisabledReason,
  offerKbUndo,
  runKbTableCommand,
  turnKbBlockInto,
  type TableCommand,
} from "@/components/kb/editor/block-ops";
import { copyKbLink } from "@/components/kb/editor/page-context";
import { kbStrings } from "@/lib/kb-strings";
import { PixelIcon } from "@v2/assets";
import { cn } from "@v2/ui/cn";

import {
  MENU_HEADING_CLASS,
  MENU_ITEM_CLASS,
  MENU_ITEM_DANGER_CLASS,
  MENU_SEPARATOR_CLASS,
} from "./menu-classes";
import { VirtualAnchorPopover, type AnchorRect } from "./VirtualAnchorPopover";

// Block menu (ALY-73.16; AC-02, BR-03): the v2 menu opened from the drag handle (or by a touch long press): Turn
// into, Duplicate, Delete (with an Undo notice), Copy link to heading (only when the preset gives `urlPath`),
// and Copy code / table actions for those blocks. The surface is the shared Popover through VirtualAnchorPopover
// (no artboard: overlay tokens); the rows keep the DOM contract of the KB menu (`menu`, `menuitem`,
// `menuitemradio`, `aria-disabled` with the lossy reason as `title`). The operations are the shared block-ops.

const t = kbStrings.menus;

/** After the press that opened the menu ends, items stay inert this long (a long-press release must not activate one). */
export const RELEASE_GUARD_MS = 300;

export interface BlockMenuProps {
  editor: Editor;
  /** Position of the top-level block the menu acts on. */
  pos: number;
  /** The menu closes: Escape, an outside press, or after an item ran. */
  onOpenChange: (open: boolean) => void;
  /** Screen rectangle of the anchor (the handle). */
  getAnchorRect: () => AnchorRect | null;
  /** `url_path` of the page. Present only when the preset offers "Copy link to heading" (kb). */
  urlPath?: string;
  /** Where the focus goes after the menu closes (the handle). */
  onCloseFocus?: () => void;
  /**
   * Opened by a touch long press: the menu appears under the finger, so the release of that same gesture must
   * not activate an item. Items are ignored until the next pointerdown, or until `RELEASE_GUARD_MS` after the
   * opening press ends (pointerup / pointercancel).
   */
  guardActivation?: boolean;
}

const ITEMS = '[role="menuitem"]:not([aria-disabled="true"]), [role="menuitemradio"]:not([aria-disabled="true"])';

interface ItemProps {
  label: string;
  role?: "menuitem" | "menuitemradio";
  checked?: boolean;
  disabled?: boolean;
  title?: string;
  danger?: boolean;
  onActivate: () => void;
}

function Item({ label, role = "menuitem", checked, disabled, title, danger, onActivate }: ItemProps): ReactElement {
  const activate = () => {
    if (!disabled) onActivate();
  };
  return (
    <div
      role={role}
      aria-checked={role === "menuitemradio" ? !!checked : undefined}
      aria-disabled={disabled ? true : undefined}
      tabIndex={-1}
      title={title}
      onClick={activate}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        activate();
      }}
      className={cn(MENU_ITEM_CLASS, danger && MENU_ITEM_DANGER_CLASS)}
    >
      {role === "menuitemradio" ? <span className="flex h-ay-16 w-ay-16 shrink-0 items-center">{checked ? <PixelIcon name="check" /> : null}</span> : null}
      {label}
    </div>
  );
}

export function BlockMenu({ editor, pos, onOpenChange, getAnchorRect, urlPath, onCloseFocus, guardActivation = false }: BlockMenuProps): ReactElement {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const headingId = useId();
  const armed = useRef(!guardActivation);

  // The popover content mounts after this component (Radix portal): the menu takes the focus when it attaches.
  const attach = useCallback((element: HTMLDivElement | null) => {
    menuRef.current = element;
    element?.focus();
  }, []);

  useEffect(() => {
    if (!guardActivation) {
      armed.current = true;
      return undefined;
    }
    armed.current = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      armed.current = true;
    };
    const onDown = () => {
      if (timer !== null) clearTimeout(timer);
      arm();
    };
    const onEnd = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(arm, RELEASE_GUARD_MS);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointerup", onEnd, true);
    document.addEventListener("pointercancel", onEnd, true);
    return () => {
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("pointerup", onEnd, true);
      document.removeEventListener("pointercancel", onEnd, true);
    };
  }, [guardActivation]);

  /** Wraps an item action: ignored (and the menu kept open) while the opening gesture is releasing; closes after. */
  const run = (action: () => void) => () => {
    if (!armed.current) return;
    action();
    onOpenChange(false);
  };

  const node = editor.state.doc.nodeAt(pos);
  const kind = node ? kbBlockKind(node) : null;
  const name = node?.type.name;
  const rowIndex = node && name === "table" ? kbTableRowIndex(editor, pos) : null;
  const fragment = name === "heading" ? kbHeadingFragmentAt(editor, pos) : null;
  const m = t.blockMenu;
  const table = (command: TableCommand) => run(() => void runKbTableCommand(editor, pos, command));

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>(ITEMS) ?? []);
    if (items.length === 0) return;
    event.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    let next: number;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else if (event.key === "ArrowDown") next = at === -1 ? 0 : (at + 1) % items.length;
    else next = at === -1 ? items.length - 1 : (at + items.length - 1) % items.length;
    items[next].focus();
  };

  return (
    <VirtualAnchorPopover
      open
      getRect={getAnchorRect}
      side="right"
      align="start"
      role="presentation"
      onEscapeKeyDown={() => onOpenChange(false)}
      onInteractOutside={(event) => {
        // The handle toggles the menu itself.
        if ((event.target as Element | null)?.closest?.("[data-kb-block-handle-wrap]")) return;
        onOpenChange(false);
      }}
      onCloseAutoFocus={() => onCloseFocus?.()}
    >
      <div
        ref={attach}
        role="menu"
        aria-label={m.label}
        tabIndex={-1}
        data-kb-block-menu=""
        onKeyDown={onKeyDown}
        className="flex min-w-ay-listbox flex-col gap-ay-2 focus:outline-none"
      >
        {node && isConvertible(node) ? (
          <>
            <div id={headingId} role="presentation" className={MENU_HEADING_CLASS}>
              {m.turnInto}
            </div>
            <div role="group" aria-labelledby={headingId} className="flex flex-col gap-ay-2">
              {KB_TURN_INTO_IDS.map((id) => {
                const reason = kbTurnIntoDisabledReason(node, id);
                return (
                  <Item
                    key={id}
                    role="menuitemradio"
                    label={m.types[id]}
                    checked={id === kind}
                    disabled={!!reason}
                    title={reason ?? undefined}
                    onActivate={run(() => void turnKbBlockInto(editor, pos, id))}
                  />
                );
              })}
            </div>
            <div role="separator" className={MENU_SEPARATOR_CLASS} />
          </>
        ) : null}
        {name === "codeBlock" || name === "kbMermaid" ? <Item label={m.copyCode} onActivate={run(() => void copyKbCode(editor, pos))} /> : null}
        {name === "table" ? (
          <>
            <Item label={m.table.addRow} onActivate={table("addRow")} />
            <Item label={m.table.addColumn} onActivate={table("addColumn")} />
            <Item label={m.table.deleteRow} disabled={!(rowIndex !== null && rowIndex > 0)} onActivate={table("deleteRow")} />
            <Item label={m.table.deleteColumn} onActivate={table("deleteColumn")} />
            <Item label={m.table.deleteTable} onActivate={table("deleteTable")} />
            <div role="separator" className={MENU_SEPARATOR_CLASS} />
          </>
        ) : null}
        {fragment !== null && urlPath ? <Item label={m.copyLinkToHeading} onActivate={run(() => void copyKbLink(urlPath, fragment))} /> : null}
        <Item
          label={m.duplicate}
          disabled={!!name && VERBATIM_BLOCKS.has(name)}
          onActivate={run(() => {
            if (duplicateKbBlock(editor, pos)) offerKbUndo(editor, m.duplicated);
          })}
        />
        <Item
          label={m.delete}
          danger
          onActivate={run(() => {
            if (deleteKbBlock(editor, pos)) offerKbUndo(editor, m.deleted.block);
          })}
        />
      </div>
    </VirtualAnchorPopover>
  );
}
