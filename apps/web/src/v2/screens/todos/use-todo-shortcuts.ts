import { createContext, useContext, useEffect, useMemo, type KeyboardEvent, type RefObject } from "react";

import type { TodoItem } from "@/services/todo.service";

import { useTodoActions } from "./todo-actions-context";
import { TODO_PRIORITIES, type TodoPriorityValue } from "./model/constants";
import type { TodoRowReorder } from "./TodoRowMenu";
import type { TodosViewContext } from "./todos-types";

// Todos keyboard shortcuts (ALY-150.4, AC-06, AC-07, AC-08, BR-03, D-04). One handler on the list/panel REGION of
// the Todos screen (a React onKeyDown on that element, never document or window): a key pressed anywhere else, or
// inside a portal (row menu, dialog, sheet), never reaches it. It never binds Cmd/Ctrl+K (the shell palette) or the
// KB hotkeys (Cmd/Ctrl+/, Alt+N): every modifier combination outside the map returns before anything is done, and
// the only preventDefault calls are on keys the map owns. It reads no clipboard and no storage; actions are the
// screen's TodoActions (the row menu's own handlers), so shortcuts and menus cannot drift apart.

/** The map, in the order the Keys card and the help list it. `keys` is display text. */
export const SHORTCUTS: readonly { keys: string; what: string }[] = [
  { keys: "N", what: "focus the quick-add" },
  { keys: "/", what: "focus the search" },
  { keys: "J / K or ↓ / ↑", what: "move the selection" },
  { keys: "Enter", what: "open the selected todo" },
  { keys: "X", what: "complete or reopen" },
  { keys: "1 – 4", what: "priority: urgent, high, medium, low" },
  { keys: "T", what: "schedule for today" },
  { keys: "S", what: "send to Someday (no date)" },
  { keys: "M", what: "open the actions menu (dates)" },
  { keys: "Ctrl/⌘ + ↑ / ↓", what: "move the todo up or down" },
  { keys: "?", what: "show these shortcuts" },
  { keys: "Esc", what: "close the panel" },
  { keys: "Tab", what: "move between controls" },
];

/** Priority of the keys 1 to 4 (urgent first). */
const PRIORITY_KEYS: Record<string, TodoPriorityValue> = {
  "1": TODO_PRIORITIES[3],
  "2": TODO_PRIORITIES[2],
  "3": TODO_PRIORITIES[1],
  "4": TODO_PRIORITIES[0],
};

const ROW_SELECTOR = "[data-todo-row]";
const QUICK_ADD_LABEL = "Quick add todo";
const SEARCH_LABEL = "Search todos";
const OVERLAY_SELECTOR = '[role="menu"], [role="dialog"], [role="alertdialog"], [data-radix-popper-content-wrapper]';
const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="spinbutton"]';
const MENU_TRIGGER_SELECTOR = '[aria-haspopup="menu"]';

/** What a row publishes to the handler: its todo and its reorder state. */
export interface TodoRowEntry {
  todo: TodoItem;
  reorder?: TodoRowReorder;
}

const rowEntries = new WeakMap<HTMLElement, TodoRowEntry>();

/** Called by TodoRow on every render (layout effect) with its element, or with null when it unmounts. */
export function publishTodoRow(element: HTMLElement, entry: TodoRowEntry | null): void {
  if (entry) rowEntries.set(element, entry);
  else rowEntries.delete(element);
}

/** Opens the shortcut help; null outside a TodosScreen (the callers then hide their entry). */
export const ShortcutsHelpContext = createContext<(() => void) | null>(null);

export function useOpenShortcutsHelp(): (() => void) | null {
  return useContext(ShortcutsHelpContext);
}

function isEditable(target: HTMLElement): boolean {
  return target.isContentEditable || target.closest(EDITABLE_SELECTOR) !== null;
}

/** The row of an element: the row itself or inside it, or the row beside a drag handle in the same list item. */
function rowOfElement(element: HTMLElement): HTMLElement | null {
  const row = element.closest<HTMLElement>(ROW_SELECTOR) ?? element.closest("li")?.querySelector<HTMLElement>(ROW_SELECTOR) ?? null;
  return row && rowEntries.has(row) ? row : null;
}

function rowsOf(region: HTMLElement): HTMLElement[] {
  return [...region.querySelectorAll<HTMLElement>(ROW_SELECTOR)].filter((row) => rowEntries.has(row));
}

function focusField(root: HTMLElement | null, label: string): boolean {
  const field = root?.querySelector<HTMLElement>(`input[aria-label="${label}"]`);
  if (!field) return false;
  field.focus();
  return true;
}

export interface UseTodoShortcutsOptions {
  ctx: TodosViewContext;
  /** The screen root (quick-add and search live outside the region). */
  rootRef: RefObject<HTMLElement | null>;
  /** The list/panel region the handler is attached to. */
  regionRef: RefObject<HTMLElement | null>;
  onHelp: () => void;
}

/**
 * Returns the `onKeyDown` of the region and keeps one row tabbable (roving tabindex). Must run under the screen's
 * TodoActionsProvider (it reads the actions); without it the handler only does the actions that need none.
 */
export function useTodoShortcuts({ ctx, rootRef, regionRef, onHelp }: UseTodoShortcutsOptions): {
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
} {
  const actions = useTodoActions();
  const { openTodoId, setOpenTodoId } = ctx;

  // Roving tabindex: exactly one row is a tab stop (the focused row, else the first). Rows never render tabIndex
  // themselves; this keeps the attribute in step with the DOM, also when rows are added, removed or reordered.
  useEffect(() => {
    const region = regionRef.current;
    if (!region) return undefined;
    let active: string | null = null;
    // Focus kept in the region: the index of the focused row, so that a row that leaves the view (a completed or
    // rescheduled todo under the current sort) hands the focus to its neighbour instead of dropping it on body.
    let focusIndex: number | null = null;
    const sync = () => {
      const rows = rowsOf(region);
      const current = rows.find((row) => row.dataset.todoId === active) ?? rows[0];
      for (const row of rows) row.tabIndex = row === current ? 0 : -1;
      const lost = focusIndex !== null && (document.activeElement === document.body || document.activeElement === null);
      if (lost && rows.length > 0) {
        const next = rows[Math.min(focusIndex!, rows.length - 1)]!;
        focusIndex = null;
        next.focus();
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const row = event.target instanceof HTMLElement ? rowOfElement(event.target) : null;
      if (row?.dataset.todoId) {
        active = row.dataset.todoId;
        focusIndex = rowsOf(region).indexOf(row);
        sync();
      } else {
        focusIndex = null;
      }
    };
    // A blur of an element that is still in the page is the user's; a removed element sends none (or a detached one).
    const onFocusOut = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && event.target.isConnected) focusIndex = null;
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(region, { childList: true, subtree: true });
    region.addEventListener("focusin", onFocusIn);
    region.addEventListener("focusout", onFocusOut);
    return () => {
      observer.disconnect();
      region.removeEventListener("focusin", onFocusIn);
      region.removeEventListener("focusout", onFocusOut);
    };
  }, [regionRef]);

  return useMemo(() => {
    const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
      const native = event.nativeEvent;
      // A key already handled (the palette, a menu, dnd-kit), IME composition and a non-element target are not ours.
      if (event.defaultPrevented || native.isComposing || native.keyCode === 229) return;
      const region = regionRef.current;
      const target = event.target;
      if (!region || !(target instanceof HTMLElement) || !region.contains(target)) return;
      if (isEditable(target)) return;
      // A menu, dialog or sheet is on screen, or a row is being dragged (dnd-kit owns Escape and the arrows then).
      if (document.querySelector(OVERLAY_SELECTOR) || region.querySelector('[data-state="dragging"]')) return;

      // Caps Lock: a letter without Shift is compared in lower case.
      const key = !event.shiftKey && event.key.length === 1 ? event.key.toLowerCase() : event.key;
      const mod = event.metaKey || event.ctrlKey;
      if (event.altKey || (event.metaKey && event.ctrlKey)) return;

      // Also with focus on the drag handle (a sibling of the row in the same list item).
      const rowEl = rowOfElement(target);
      const entry = rowEl ? rowEntries.get(rowEl) : undefined;
      const onRowItself = rowEl !== null && target === rowEl;

      if (mod) {
        // Mod+Up / Mod+Down is the only combination with Cmd/Ctrl in the map.
        if (event.shiftKey || (key !== "ArrowUp" && key !== "ArrowDown")) return;
        if (!rowEl || !entry) return;
        event.preventDefault();
        if (event.repeat) return;
        const move = key === "ArrowUp" ? entry.reorder?.moveUp : entry.reorder?.moveDown;
        if (!move) return; // edge of the list, or reorder is off (the row menu shows the reason)
        move();
        // Moving the element in the DOM can drop its focus: put it back once the list has re-rendered.
        void Promise.resolve().then(() => {
          if (rowEl.isConnected && document.activeElement !== rowEl) rowEl.focus();
        });
        return;
      }

      if (key === "?") {
        if (!event.shiftKey || event.repeat) return;
        event.preventDefault();
        onHelp();
        return;
      }
      if (key === "Escape") {
        if (event.shiftKey || !openTodoId) return;
        setOpenTodoId(null);
        return;
      }

      const navigate = (step: -1 | 1) => {
        const rows = rowsOf(region);
        if (rows.length === 0) return;
        const at = rowEl ? rows.indexOf(rowEl) : -1;
        const next = at < 0 ? (step === 1 ? rows[0] : rows[rows.length - 1]) : rows[at + step];
        event.preventDefault();
        next?.focus();
      };

      if (key === "ArrowDown" || key === "ArrowUp") {
        if (event.shiftKey || !onRowItself) return;
        navigate(key === "ArrowDown" ? 1 : -1);
        return;
      }
      if (key === "/") {
        // Shift is accepted: on some layouts "/" is a Shift character.
        if (!event.repeat && focusField(rootRef.current, SEARCH_LABEL)) event.preventDefault();
        return;
      }
      if (event.shiftKey) return;
      if (key === "j" || key === "k") {
        navigate(key === "j" ? 1 : -1);
        return;
      }
      if (event.repeat) return;

      if (key === "n") {
        if (focusField(rootRef.current, QUICK_ADD_LABEL)) event.preventDefault();
        return;
      }
      if (key === "Enter") {
        if (!onRowItself || !entry || !actions) return;
        event.preventDefault();
        actions.open(entry.todo);
        return;
      }
      if (!entry || !actions || !rowEl) return;
      const { todo } = entry;
      if (key === "x") {
        event.preventDefault();
        void actions.toggleDone(todo);
      } else if (Object.hasOwn(PRIORITY_KEYS, key)) {
        event.preventDefault();
        void actions.setPriority(todo, PRIORITY_KEYS[key]!);
      } else if (key === "t") {
        event.preventDefault();
        void actions.schedule(todo, actions.today);
      } else if (key === "s") {
        event.preventDefault();
        void actions.schedule(todo, null);
      } else if (key === "m") {
        // The row's actions menu holds the Schedule entries. Radix opens a menu on ArrowDown at its trigger.
        const trigger = rowEl.querySelector<HTMLElement>(MENU_TRIGGER_SELECTOR);
        if (!trigger) return;
        event.preventDefault();
        trigger.focus();
        trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      }
    };
    return { onKeyDown };
  }, [actions, onHelp, openTodoId, regionRef, rootRef, setOpenTodoId]);
}
