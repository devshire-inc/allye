import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type KeyboardEvent, type ReactElement } from "react";

import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";

import { useKbToolbarRegistration } from "@/components/kb/editor/bubble-utils";
import { selectedKbBlockPos, useKbCoarsePointer } from "@/components/kb/editor/drag-utils";
import { kbSlashKey } from "@/components/kb/editor/slash-utils";
import { useIsMobileBreakpoint } from "@/hooks/use-media-query";
import { PixelIcon } from "@v2/assets";
import { IconButton } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { kbServicesOf } from "../page-links/kb-services";
import { actionsFor, contextOf, type DockAction, type DockContext, type DockGroup, type DockOptions } from "./dock-model";
import { dockStrings as t } from "./dock-strings";
import { applyLink } from "./link-command";
import {
  ACCESSORY_BUTTON_CLASS,
  ACCESSORY_CLASS,
  ACCESSORY_ICON_BUTTON_CLASS,
  DOCK_BUTTON_CLASS,
  DOCK_CLASS,
  DOCK_DIVIDER_CLASS,
  DOCK_ICON_BUTTON_CLASS,
  DOCK_LABEL_CLASS,
  LINK_ACTION_CLASS,
  LINK_ERROR_CLASS,
  LINK_INPUT_CLASS,
  MENU_ITEM_CLASS,
} from "./menu-classes";
import { TOOLBAR_ATTR } from "./toolbar-focus";
import { useKeyboardInset } from "./use-keyboard-inset";
import { VirtualAnchorPopover, type AnchorRect } from "./VirtualAnchorPopover";

// EditorDock (ALY-136.2; AC-01..AC-04, AC-06, AC-08, AC-09, BR-02, BR-04, D-02, D-08, NFR-02, NFR-03): the block
// tools that follow the block under the caret of an EDITABLE editor, fed by the one action registry (dock-model.ts).
//
// How it differs from `DocumentDock` (patterns/document): DocumentDock is the section-actions dock of a PAGE
// (save status, outline, share...) and knows nothing of the editor; EditorDock belongs to ONE editor, follows its
// caret and runs commands on it. They share a name, not a concern.
//
// Rules (all proved in __tests__/menus-dock-ui.test.tsx):
//  - Hidden: read-only editor, a non-empty TextSelection (the bubble owns it, keeps Link), while the slash menu is
//    open, and while the person types or composes. A NodeSelection or CellSelection keeps it (BR-04). The dock's
//    OWN menus (Turn into, Callout kind, the link input) keep it open: they hang from it.
//  - Typing hides it IMPERATIVELY (style on the element, no React render) and a debounce brings it back; while
//    `view.composing` nothing renders and the anchor rectangle is frozen (no layout read), so an IME is never disturbed.
//  - A press never takes the focus (mousedown is prevented), so the caret and the selection stay (AC-01).
//  - Alt+F10 (ToolbarFocus) reaches it through the toolbar registry; a dock hidden by typing is shown first (capture
//    listener on the editor DOM), so the shortcut always lands. Roving tabindex, arrows/Home/End, Esc to the editor.
//  - Adding a link needs a selection and a selection hides the dock, so the dock's Link edits or removes the link
//    under the caret; adding stays in the bubble. Every href goes through `applyLink`.
//  - NOT a Radix layer (correction round 1): `VirtualAnchorPopover` is a DismissableLayer, and the top layer swallows
//    Esc (`preventDefault`) and stops every Dialog/Sheet/Composer under it from closing. The floating dock is a plain
//    fixed-position element rendered inline in the editor root (so a modal Dialog's focus trap and `inert` outside
//    content keep working), positioned from the block rect (deviation from D-08's VirtualAnchorPopover). Its menus still use VirtualAnchorPopover: they are real layers while open. Esc with the focus in
//    the dock is handled by a window capture listener (before any Radix layer) and returns the focus to the editor.
//  - `variant="accessory"` (ALY-136.4; AC-07, D-07) is the SAME component as a bar fixed above the on-screen keyboard
//    (bottom = the `visualViewport` inset), full width, one horizontally scrolling row of touch-sized controls. It
//    has no anchor and no typing-hide (it stays while the editor is focused), its menus open ABOVE it, and on a
//    non-empty text selection it keeps Format and Turn into: on touch the bubble menu is not a reliable target, and
//    BR-04's hiding is the floating dock's rule. Diagrams are read-first on a phone: only deleting the block is
//    offered (D-07). Tables get the same table tools as the floating dock (ALY-137.3, AC-04/AC-06: they replace the
//    floating table controls, which phones had too). `marksOnly` limits it to the basic marks (the future comment
//    preset on coarse pointers, BR-02). `EditorMenus` picks the variant with `useDockVariant`.
//  - Table tools (ALY-137.3; AC-04, D-03, NFR-02): `toggle` actions carry `aria-pressed` (column alignment, the
//    Header row control); a disabled control with a reason is described by it (`aria-describedby`, plus the title);
//    an `explain` control (Header row: always on, always disabled) stays in the roving order so the reason is read.

export const DOCK_DEBOUNCE_MS = 180;

export type EditorDockVariant = "floating" | "accessory";

/** Tailwind's `md` is 768px: below it, or with a coarse primary pointer, the dock is the accessory bar. */
export function useDockVariant(): EditorDockVariant {
  const narrow = useIsMobileBreakpoint();
  const coarse = useKbCoarsePointer();
  return narrow || coarse ? "accessory" : "floating";
}

export interface EditorDockProps {
  editor: Editor | null;
  variant?: EditorDockVariant;
  /** An upload service exists (the Image insert needs it). Default: the kb preset's `services.attachments`. */
  uploadAvailable?: boolean;
  /** Only the basic marks (bold, italic, strikethrough, inline code), for editors that take no blocks (comments). */
  marksOnly?: boolean;
}

type MenuId = "turnInto" | "calloutKind";

// ---- composition-aware tick ---------------------------------------------------------------------------------------

interface DockTick {
  /** The person is typing/composing: the dock is hidden and frozen until the debounce settles. */
  typing: React.MutableRefObject<boolean>;
  /** Hides/shows the element without a render. */
  attach: (element: HTMLElement | null) => void;
}

/**
 * Re-renders the dock when the editor changes, WITHOUT re-rendering per keystroke (`useKbEditorTick` would):
 * a transaction that changes the document (or happens during a composition) hides the dock through the DOM and
 * (re)arms a debounce; the render happens once the editor has been quiet and no composition is running. Selection-only
 * transactions, focus and blur render on the next frame (never while composing).
 */
function useDockTick(editor: Editor | null, force: () => void, hideWhileTyping: boolean): DockTick {
  const typing = useRef(false);
  const element = useRef<HTMLElement | null>(null);
  const attach = useCallback((el: HTMLElement | null) => {
    element.current = el;
    if (el && typing.current && hideRef.current) el.style.visibility = "hidden";
  }, []);
  const hideRef = useRef(hideWhileTyping);
  hideRef.current = hideWhileTyping;

  useEffect(() => {
    if (!editor) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let frame = 0;
    const composing = () => !editor.isDestroyed && (editor.view as unknown as { composing?: boolean }).composing === true;
    const settle = () => {
      timer = null;
      if (composing()) {
        timer = setTimeout(settle, DOCK_DEBOUNCE_MS);
        return;
      }
      typing.current = false;
      if (element.current) element.current.style.visibility = "";
      force();
    };
    const hide = () => {
      typing.current = true;
      if (element.current && hideRef.current) element.current.style.visibility = "hidden";
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(settle, DOCK_DEBOUNCE_MS);
    };
    const soon = () => {
      if (typing.current || composing() || frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!typing.current && !composing()) force();
      });
    };
    const onTransaction = ({ transaction }: { transaction: { docChanged: boolean } }) => {
      // A change made from inside the dock itself (not typing) must not hide it nor drop the focus inside it.
      const insideDock = !composing() && !!element.current?.contains(document.activeElement);
      if ((transaction.docChanged || composing()) && !insideDock) hide();
      else soon();
    };
    // Alt+F10 must always land: show a dock hidden by typing before the ToolbarFocus extension looks for it.
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "F10" || !event.altKey || !typing.current || composing()) return;
      if (timer !== null) clearTimeout(timer);
      settle();
    };
    editor.on("transaction", onTransaction);
    editor.on("focus", soon);
    editor.on("blur", soon);
    const dom = editor.view.dom;
    dom.addEventListener("keydown", onKeyDown, true);
    return () => {
      editor.off("transaction", onTransaction);
      editor.off("focus", soon);
      editor.off("blur", soon);
      dom.removeEventListener("keydown", onKeyDown, true);
      if (timer !== null) clearTimeout(timer);
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [editor, force]);

  return { typing, attach };
}

// ---- pieces -------------------------------------------------------------------------------------------------------

/** The roving order: enabled items plus the explained disabled ones (`explain`, the Header row control). */
const ENABLED_ITEM = '[data-ay-dock-item]:not([aria-disabled="true"]), [data-ay-dock-item][data-ay-dock-explain]';
const MENU_ITEMS = '[role="menuitemradio"]:not([aria-disabled="true"])';

function slashOpen(editor: Editor): boolean {
  const state = kbSlashKey.getState(editor.state);
  return !!(state?.open && state.range);
}

interface MenuProps {
  id: string;
  label: string;
  group: DockGroup;
  editor: Editor;
  anchor: () => AnchorRect | null;
  run: (action: DockAction) => void;
  onClose: () => void;
  side: "top" | "bottom";
}

function DockMenu({ id, label, group, editor, anchor, run, onClose, side }: MenuProps): ReactElement {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const attach = useCallback((element: HTMLDivElement | null) => {
    menuRef.current = element;
    if (!element) return;
    (element.querySelector<HTMLElement>('[aria-checked="true"]:not([aria-disabled="true"])') ?? element.querySelector<HTMLElement>(MENU_ITEMS) ?? element).focus();
  }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      // Tab leaves the menu: it closes and the focus goes back to its button (the next Tab moves on from there).
      event.preventDefault();
      onClose();
      return;
    }
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>(MENU_ITEMS) ?? []);
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const at = items.indexOf(document.activeElement as HTMLElement);
    let next: number;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else if (event.key === "ArrowDown") next = at === -1 ? 0 : (at + 1) % items.length;
    else next = at === -1 ? items.length - 1 : (at + items.length - 1) % items.length;
    items[next].focus();
  };
  return (
    <VirtualAnchorPopover open getRect={anchor} side={side} align="start" role="presentation" onEscapeKeyDown={onClose}>
      <div ref={attach} id={id} role="menu" aria-label={label} tabIndex={-1} data-ay-dock-menu="" onKeyDown={onKeyDown} className="flex min-w-ay-listbox flex-col gap-ay-2 focus:outline-none">
        {group.actions.map((action) => {
          const availability = action.isEnabled(editor);
          const disabled = !availability.enabled;
          const activate = () => {
            if (!disabled) run(action);
          };
          return (
            <div
              key={action.id}
              role="menuitemradio"
              aria-checked={action.isActive(editor)}
              aria-disabled={disabled ? true : undefined}
              title={availability.reason}
              tabIndex={-1}
              onClick={activate}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                activate();
              }}
              className={MENU_ITEM_CLASS}
            >
              <span className="flex h-ay-16 w-ay-16 shrink-0 items-center">{action.isActive(editor) ? <PixelIcon name="check" /> : null}</span>
              {action.label}
            </div>
          );
        })}
      </div>
    </VirtualAnchorPopover>
  );
}

/** Bar height used when the layout cannot be measured: the 44px dock item scale plus the bar's padding (4 + 4). */
const ACCESSORY_RESERVE = 52;

type ScrollRect = { top: number; right: number; bottom: number; left: number };
function scrollRect(value: number | ScrollRect | undefined, fallback: number): ScrollRect {
  if (typeof value === "number") return { top: value, right: value, bottom: value, left: value };
  return value ?? { top: fallback, right: fallback, bottom: fallback, left: fallback };
}

// ---- accessory rules ----------------------------------------------------------------------------------------------

/**
 * The context the dock reads. The floating dock uses `contextOf` as is (BR-04: a non-empty text selection hides it). The
 * accessory has no bubble beside it on touch, so a non-empty TextSelection is treated as "text" (Format and Turn
 * into stay); `marksOnly` is "text" whatever the selection (marks apply to what is typed next).
 */
function contextFor(editor: Editor, accessory: boolean, marksOnly: boolean): DockContext {
  const context = contextOf(editor);
  if (!accessory) return context;
  const { selection } = editor.state;
  if (marksOnly) return { kind: "text", pos: selectedKbBlockPos(editor), label: t.blockLabels.text };
  if (context.kind === "hidden" && selection instanceof TextSelection && !selection.empty) {
    return { kind: "text", pos: selectedKbBlockPos(editor), label: t.blockLabels.text };
  }
  return context;
}

/** The groups to show: the registry's, minus what a marks-only editor lacks (the accessory has the table tools too). */
function groupsFor(editor: Editor, context: DockContext, options: DockOptions, accessory: boolean, marksOnly: boolean): DockGroup[] {
  const groups = actionsFor(editor, context, options);
  if (!accessory || !marksOnly) return groups;
  return groups
    .filter((g) => g.id === "format")
    .map((g) => ({ ...g, actions: g.actions.filter((a) => a.id !== "link") }))
    .filter((g) => g.actions.length > 0);
}

// ---- the dock -----------------------------------------------------------------------------------------------------

export function EditorDock({ editor, variant = "floating", uploadAvailable, marksOnly = false }: EditorDockProps): ReactElement | null {
  const [, force] = useReducer((n: number) => n + 1, 0);
  const isAccessory = variant === "accessory";
  const { typing, attach } = useDockTick(editor, force, !isAccessory);
  const inset = useKeyboardInset(isAccessory);
  const registerToolbar = useKbToolbarRegistration(editor);
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const inputRef = useRef<HTMLInputElement>(null);
  const lastRect = useRef<AnchorRect | null>(null);
  const posRef = useRef<number | null>(null);
  const [menu, setMenu] = useState<MenuId | null>(null);
  const [linkMode, setLinkMode] = useState(false);
  const [href, setHref] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [hasFocus, setHasFocus] = useState(false);
  const [roving, setRoving] = useState<string | null>(null);
  const openedAt = useRef<{ pos: number | null; kind: string } | null>(null);

  useEffect(() => {
    if (linkMode) inputRef.current?.focus();
  }, [linkMode]);

  const live = !!editor && !editor.isDestroyed;
  const context = live ? contextFor(editor, isAccessory, marksOnly) : null;
  const visible =
    live &&
    editor.isEditable &&
    context !== null &&
    context.kind !== "hidden" &&
    !slashOpen(editor) &&
    (editor.isFocused || hasFocus || menu !== null || linkMode);

  // The accessory bar covers the bottom of the editor: reserve its height so ProseMirror scrolls the caret above the bar,
  // not just above the keyboard. Set on the view only and restored when the bar goes away.
  useEffect(() => {
    if (!editor || editor.isDestroyed || !isAccessory || !visible || !rootRef.current) return undefined;
    const reserve = rootRef.current.offsetHeight || ACCESSORY_RESERVE;
    // View props only: `editor.options` stays untouched, so TipTap's re-render comparison never overwrites them.
    const beforeMargin = editor.view.props.scrollMargin;
    const beforeThreshold = editor.view.props.scrollThreshold;
    const margin = scrollRect(beforeMargin, 5);
    const threshold = scrollRect(beforeThreshold, 0);
    editor.view.setProps({ scrollMargin: { ...margin, bottom: margin.bottom + reserve }, scrollThreshold: { ...threshold, bottom: threshold.bottom + reserve } });
    return () => {
      if (editor.isDestroyed) return;
      // `setProps` merges, so a key cannot be removed: put the original (or ProseMirror's default) back explicitly.
      editor.view.setProps({ scrollMargin: beforeMargin ?? 5, scrollThreshold: beforeThreshold ?? 0 });
    };
  }, [editor, isAccessory, visible]);

  // A dock that goes away closes what hangs from it.
  useEffect(() => {
    if (!visible) {
      setMenu(null);
      setLinkMode(false);
      setInvalid(false);
    }
  }, [visible]);

  const escape = useRef<() => void>(() => undefined);
  const closeAll = () => {
    setMenu(null);
    setLinkMode(false);
    setInvalid(false);
  };

  // What hangs from the dock closes when the block it was opened for is no longer the one under the caret, or when
  // its group is gone (a stale menu would otherwise keep the dock alive).
  useEffect(() => {
    if (menu === null && !linkMode) return;
    const at = openedAt.current;
    const moved = !context || !at || at.pos !== context.pos || at.kind !== context.kind;
    const gone =
      menu !== null &&
      !!editor &&
      !!context &&
      !groupsFor(editor, context, { uploadAvailable: uploadAvailable ?? !!kbServicesOf(editor).attachments }, isAccessory, marksOnly).some((g) => g.id === menu);
    if (moved || gone) closeAll();
  });

  // An outside press closes the menu / link input (the dock is not a dismissable layer, so nobody else would).
  useEffect(() => {
    if (menu === null && !linkMode) return undefined;
    const onDown = (event: Event) => {
      const target = event.target as Element | null;
      if (rootRef.current?.contains(target) || target?.closest?.("[data-ay-dock-menu]")) return;
      closeAll();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [menu, linkMode]);

  // Esc with the focus in the dock (buttons or link input): a window capture listener runs before any Radix layer
  // (a Dialog hosting the editor must not close from here) and returns the focus to the editor.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      const target = event.target as Element | null;
      if (!rootRef.current?.contains(target) || target?.closest?.("[data-ay-dock-menu]")) return;
      event.preventDefault();
      event.stopPropagation();
      escape.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Fixed position from the block rect; re-placed on every render and on scroll/resize without a render.
  const place = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    place.current();
  });
  useEffect(() => {
    const again = () => place.current();
    window.addEventListener("scroll", again, { capture: true, passive: true });
    window.addEventListener("resize", again, { passive: true });
    return () => {
      window.removeEventListener("scroll", again, { capture: true });
      window.removeEventListener("resize", again);
    };
  }, []);

  if (!editor || !context || !visible) return null;
  posRef.current = context.pos;

  const options = { uploadAvailable: uploadAvailable ?? !!kbServicesOf(editor).attachments };
  const groups = groupsFor(editor, context, options, isAccessory, marksOnly);
  if (groups.length === 0) return null;

  const view = editor.view as unknown as { composing?: boolean };
  // The block under the caret, measured lazily by the popover. Frozen while typing or composing (no layout read).
  const getRect = (): AnchorRect | null => {
    if (typing.current || view.composing) return lastRect.current;
    const pos = posRef.current;
    try {
      const dom = pos === null ? null : editor.view.nodeDOM(pos);
      if (dom instanceof Element) {
        const rect = dom.getBoundingClientRect();
        lastRect.current = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
      }
    } catch {
      // A stale position (the document changed under a pending render): keep the last rectangle.
    }
    return lastRect.current;
  };

  // Synchronous (`commands.focus()` defers to a frame): the selection of the state is restored into the DOM.
  const focusEditor = () => {
    editor.view.focus();
  };
  escape.current = () => {
    if (linkMode) closeLink();
    else focusEditor();
  };
  place.current = () => {
    const el = rootRef.current;
    if (isAccessory) return;
    const rect = getRect();
    if (!el || !rect) return;
    const height = el.offsetHeight;
    const above = rect.top - height - 8 >= 0;
    el.style.top = `${above ? rect.top - height - 8 : rect.bottom + 8}px`;
    el.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - el.offsetWidth - 8))}px`;
  };
  const closeMenu = (restore: boolean) => {
    const open = menu;
    setMenu(null);
    if (restore && open) triggerRefs.current.get(open)?.focus();
  };
  const run = (action: DockAction) => {
    if (!action.isEnabled(editor, options).enabled) return;
    action.run(editor, options);
  };
  const keepCaret = (fn: () => void) => {
    const { from, empty } = editor.state.selection;
    fn();
    if (empty && !editor.isDestroyed && editor.state.doc.content.size >= from) editor.commands.setTextSelection(Math.min(from, editor.state.doc.content.size));
  };

  // ---- link (edit / remove under the caret; adding is the bubble's) ----
  const openLink = () => {
    setHref(String(editor.getAttributes("link").href ?? ""));
    setInvalid(false);
    setMenu(null);
    openedAt.current = { pos: context.pos, kind: context.kind };
    setLinkMode(true);
  };
  const closeLink = () => {
    setLinkMode(false);
    setInvalid(false);
    focusEditor();
  };
  const submitLink = () => {
    let ok = false;
    keepCaret(() => {
      ok = applyLink(editor, href).ok;
    });
    if (!ok) {
      setInvalid(true);
      return;
    }
    setLinkMode(false);
    setInvalid(false);
  };
  const removeLink = () => {
    keepCaret(() => void editor.chain().focus().extendMarkRange("link").unsetLink().run());
    setLinkMode(false);
  };

  // ---- roving focus ----
  const items = () => Array.from(rootRef.current?.querySelectorAll<HTMLElement>(ENABLED_ITEM) ?? []);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest('[role="menu"]')) return;
    if (linkMode || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const list = items();
    if (list.length === 0) return;
    event.preventDefault();
    const at = list.indexOf(document.activeElement as HTMLElement);
    let next: number;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = list.length - 1;
    else if (event.key === "ArrowRight") next = at === -1 ? 0 : (at + 1) % list.length;
    else next = at === -1 ? list.length - 1 : (at + list.length - 1) % list.length;
    list[next].focus();
  };

  const entries: Array<{ id: string; enabled: boolean; focusable: boolean }> = [];
  const itemProps = (id: string, enabled: boolean, explain = false) => {
    entries.push({ id, enabled, focusable: enabled || explain });
    return id;
  };
  // Decided after the pass: the roving item is the remembered one when it can still take the focus, else the first enabled.
  const rovingTarget = () => (entries.find((e) => e.id === roving && e.focusable) ?? entries.find((e) => e.enabled))?.id;

  const pieces: Array<{ id: string; render: (tabbable: string | undefined) => ReactElement }> = [];
  const showLabel = context.kind !== "text" && context.kind !== "empty" && context.kind !== "callout";
  // The block label goes before the block's own tools: the table tools, else the Block group.
  const labelGroup = groups.find((g) => g.id === "block" || g.id.startsWith("table"))?.id;
  const common = (id: string, enabled: boolean, tabbable: string | undefined, explain = false) => ({
    "data-ay-dock-item": id,
    tabIndex: tabbable === id ? 0 : -1,
    onMouseDown: (event: React.MouseEvent) => event.preventDefault(),
    onFocus: () => setRoving(id),
    ...(enabled ? {} : { "aria-disabled": true as const }),
    ...(explain ? { "data-ay-dock-explain": "" } : {}),
  });

  for (const group of groups) {
    if (pieces.length > 0) pieces.push({ id: `divider.${group.id}`, render: () => <span key={`divider.${group.id}`} aria-hidden className={DOCK_DIVIDER_CLASS} /> });

    if (group.id === "turnInto" || group.id === "calloutKind") {
      const id = group.id;
      const label = id === "turnInto" ? t.turnInto : t.calloutKind;
      const anyEnabled = group.actions.some((a) => a.isEnabled(editor, options).enabled);
      const reason = anyEnabled ? undefined : group.actions[0]?.isEnabled(editor, options).reason;
      itemProps(id, anyEnabled);
      pieces.push({
        id,
        render: (tabbable) => (
          <button
            key={id}
            ref={(el) => {
              if (el) triggerRefs.current.set(id, el);
              else triggerRefs.current.delete(id);
            }}
            type="button"
            title={reason}
            aria-haspopup="menu"
            aria-expanded={menu === id}
            aria-controls={menu === id ? menuId : undefined}
            {...common(id, anyEnabled, tabbable)}
            onClick={() => anyEnabled && (menu === id ? closeMenu(false) : (setLinkMode(false), (openedAt.current = { pos: context.pos, kind: context.kind }), setMenu(id)))}
            className={cn(DOCK_BUTTON_CLASS, isAccessory && ACCESSORY_BUTTON_CLASS)}
          >
            {label}
            <PixelIcon name="chevrondown" />
          </button>
        ),
      });
      continue;
    }

    if (group.id === labelGroup && showLabel) {
      pieces.push({ id: "label", render: () => <span key="label" data-ay-dock-label="" className={DOCK_LABEL_CLASS}>{context.label}</span> });
    }

    for (const action of group.actions) {
      const availability = action.isEnabled(editor, options);
      const isLink = action.id === "link";
      const active = action.group === "format" || action.toggle ? action.isActive(editor) : undefined;
      let enabled = availability.enabled;
      let reason = availability.reason;
      if (isLink && enabled && !active && editor.state.selection.empty) {
        enabled = false;
        reason = t.reasons.linkNeedsSelection;
      }
      const explain = !enabled && !!action.explain;
      itemProps(action.id, enabled, explain);
      const onClick = () => {
        if (!enabled) return;
        if (isLink) openLink();
        else run(action);
      };
      const asText = action.group === "insert" || !!action.text;
      // A disabled control is described by its reason (NFR-02, BR-03): a hidden node, read through aria-describedby.
      const reasonId = !enabled && reason ? `${menuId}-why-${action.id}` : undefined;
      const described = reasonId ? { "aria-describedby": reasonId } : {};
      const why = reasonId ? (
        <span id={reasonId} hidden>
          {reason}
        </span>
      ) : null;
      pieces.push({
        id: action.id,
        render: (tabbable) => (
          <Fragment key={action.id}>
            {asText ? (
              <button
                type="button"
                title={reason}
                aria-pressed={active}
                {...described}
                {...common(action.id, enabled, tabbable, explain)}
                onClick={onClick}
                className={cn(DOCK_BUTTON_CLASS, isAccessory && ACCESSORY_BUTTON_CLASS)}
              >
                <PixelIcon name={action.glyph} />
                {action.label}
              </button>
            ) : (
              <IconButton
                size="sm"
                label={action.label}
                title={reason ?? action.label}
                aria-pressed={active}
                {...described}
                {...common(action.id, enabled, tabbable, explain)}
                onClick={onClick}
                className={cn(DOCK_ICON_BUTTON_CLASS, isAccessory && ACCESSORY_ICON_BUTTON_CLASS)}
                icon={<PixelIcon name={action.glyph} />}
              />
            )}
            {why}
          </Fragment>
        ),
      });
    }
  }

  const tabbable = rovingTarget();
  const openGroup = menu ? groups.find((g) => g.id === menu) : undefined;
  const triggerRect = (): AnchorRect | null => {
    const rect = menu ? triggerRefs.current.get(menu)?.getBoundingClientRect() : undefined;
    return rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null;
  };

  return (
    <div
      ref={(element) => {
        rootRef.current = element;
        attach(element);
        registerToolbar(element);
      }}
      role="toolbar"
      aria-label={t.toolbarLabel}
      aria-orientation="horizontal"
      {...{ [TOOLBAR_ATTR]: "", "data-ay-editor-dock": variant, "data-ay-dock-context": context.kind }}
      onKeyDown={onKeyDown}
      onFocus={() => setHasFocus(true)}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (rootRef.current?.contains(next) || (next as Element | null)?.closest?.("[data-ay-dock-menu]")) return;
        // The focus left the dock and its menu: the menu and the link input go with it.
        setHasFocus(false);
        closeAll();
      }}
      // Inline and fixed: inside a modal Dialog's content the focus trap and `inert` outside content keep working.
      style={isAccessory ? { position: "fixed", left: 0, right: 0, bottom: inset, pointerEvents: "auto" } : { position: "fixed", top: 0, left: 0, pointerEvents: "auto" }}
      className={isAccessory ? ACCESSORY_CLASS : cn("z-40", DOCK_CLASS)}
    >
      {linkMode ? (
        <form
          className="flex flex-wrap items-center gap-ay-4"
          onSubmit={(event) => {
            event.preventDefault();
            submitLink();
          }}
        >
          <input
            ref={inputRef}
            type="text"
            value={href}
            aria-label={t.link.inputLabel}
            aria-invalid={invalid}
            aria-describedby={invalid ? `${menuId}-error` : undefined}
            placeholder={t.link.placeholder}
            maxLength={2048}
            onChange={(event) => {
              setHref(event.target.value);
              setInvalid(false);
            }}
            className={LINK_INPUT_CLASS}
          />
          <button type="submit" className={LINK_ACTION_CLASS}>
            {t.link.apply}
          </button>
          <button type="button" className={LINK_ACTION_CLASS} onClick={removeLink}>
            {t.formatItems.removeLink}
          </button>
          {invalid ? (
            <p id={`${menuId}-error`} role="alert" className={LINK_ERROR_CLASS}>
              {t.link.invalid}
            </p>
          ) : null}
        </form>
      ) : (
        pieces.map((piece) => piece.render(tabbable))
      )}
      {openGroup && !linkMode ? (
        <DockMenu
          id={menuId}
          label={menu === "turnInto" ? t.turnInto : t.calloutKind}
          group={openGroup}
          editor={editor}
          anchor={triggerRect}
          side={isAccessory ? "top" : "bottom"}
          run={(action) => {
            setMenu(null);
            run(action);
            focusEditor();
          }}
          onClose={() => closeMenu(true)}
        />
      ) : null}
    </div>
  );
}
