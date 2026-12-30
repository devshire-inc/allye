import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";

import { Selection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";

import { PixelIcon } from "@v2/assets";

import { kbServicesOf } from "../page-links/kb-services";
import { DOCK_ACTIONS, isDockActionSupported, type DockAction, type DockGroupId } from "./dock-model";
import { dockStrings as t } from "./dock-strings";
import { applyLink } from "./link-command";
import {
  LINK_ACTION_CLASS,
  LINK_ERROR_CLASS,
  MENU_HEADING_CLASS,
  PALETTE_CLASS,
  PALETTE_INPUT_CLASS,
} from "./menu-classes";
import { MenuList, type MenuListItem } from "./MenuList";
import { PALETTE_ATTR, registerEditorPalette } from "./palette-extension";

// EditorPalette (ALY-136.3; AC-05, AC-08, AC-09, D-05, NFR-02): the Cmd/Ctrl+K palette of ONE editor, fed by the
// action registry of the dock (dock-model.ts) and built on MenuList (no new dependency).
//
// A11y choice (NFR-02): `role="dialog"` named "Editor palette" holding a filter input with `role="combobox"`
// (`aria-controls` the group listboxes, `aria-activedescendant` the active option) and one labelled `listbox` per
// group (Insert, Turn into, Format). The focus lives in the input; the options never take it.
//
// Rules (proved in __tests__/menus-palette.test.tsx):
//  - Lists the whole registry for the groups Insert / Turn into / Format that the schema supports; an action that
//    cannot run here stays listed with its reason and is skipped by the arrows and refused on Enter / click.
//  - Typed characters go to the filter input (the focus is there), never to the document.
//  - Esc (also from the link step) closes and restores the EXACT selection saved on open (text range, node or cell
//    selection) and the focus; an outside press or running an action closes without restoring.
//  - The Link entry applies to the saved non-empty selection (or edits the link under the caret) through `applyLink`;
//    a collapsed caret outside a link disables it with a reason.
//  - Not a Radix layer (same reason as the dock): a fixed element inline in the editor root, with Esc handled by a
//    window capture listener so the editor's own Esc handler and any Dialog hosting the editor never see it.
//  - Read-only editors never open it; it closes when the editor becomes read-only or is destroyed.

const GROUPS: ReadonlyArray<DockGroupId> = ["insert", "turnInto", "format"];

export interface EditorPaletteProps {
  editor: Editor | null;
  /** An upload service exists (Image insert). Default: the kb preset's `services.attachments`. */
  uploadAvailable?: boolean;
}

interface Entry {
  action: DockAction;
  enabled: boolean;
  reason?: string;
}

function matches(action: DockAction, query: string): boolean {
  if (query === "") return true;
  const hay = `${action.label} ${t.groups[action.group]}`.toLowerCase();
  return query.split(/\s+/).every((word) => hay.includes(word));
}

export function EditorPalette({ editor, uploadAvailable }: EditorPaletteProps): ReactElement | null {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [linkStep, setLinkStep] = useState(false);
  const [href, setHref] = useState("");
  const [invalid, setInvalid] = useState(false);
  const saved = useRef<ReturnType<Selection["toJSON"]> | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const linkRef = useRef<HTMLInputElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  const reset = () => {
    setQuery("");
    setActiveId(null);
    setLinkStep(false);
    setHref("");
    setInvalid(false);
  };

  const show = useCallback(() => {
    if (!editor || editor.isDestroyed || !editor.isEditable) return;
    if (openRef.current) {
      (linkRef.current ?? inputRef.current)?.focus();
      return;
    }
    saved.current = editor.state.selection.toJSON();
    reset();
    setOpen(true);
  }, [editor]);

  useEffect(() => (editor ? registerEditorPalette(editor, show) : undefined), [editor, show]);

  /** Closes the palette; `restore` puts the saved selection and the focus back in the editor. */
  const close = useCallback(
    (restore: boolean, focus = true) => {
      setOpen(false);
      reset();
      if (!editor || editor.isDestroyed) return;
      if (restore && saved.current) {
        try {
          const selection = Selection.fromJSON(editor.state.doc, saved.current);
          editor.view.dispatch(editor.state.tr.setSelection(selection));
        } catch {
          // The document changed under the palette: keep whatever selection the editor has now.
        }
      }
      // An outside press keeps the focus where the person clicked.
      if (focus) editor.view.focus();
    },
    [editor],
  );
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (open && !linkStep) inputRef.current?.focus();
    if (open && linkStep) linkRef.current?.focus();
  }, [open, linkStep]);

  // Esc from inside the palette; an outside press; the editor going read-only or away.
  useEffect(() => {
    if (!open || !editor) return undefined;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      if (!rootRef.current?.contains(event.target as Node | null)) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current(true);
    };
    const onDown = (event: Event) => {
      if (!rootRef.current?.contains(event.target as Node | null)) closeRef.current(false, false);
    };
    const onUpdate = () => {
      if (editor.isDestroyed || !editor.isEditable) {
        setOpen(false);
        reset();
      }
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    editor.on("update", onUpdate);
    editor.on("transaction", onUpdate);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
      editor.off("update", onUpdate);
      editor.off("transaction", onUpdate);
    };
  }, [open, editor]);

  // Placement beside the caret (a layout read, jsdom has none: guarded).
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!open || !el || !editor || editor.isDestroyed) return;
    try {
      const rect = editor.view.coordsAtPos(editor.state.selection.head);
      if (![rect.left, rect.bottom].every(Number.isFinite)) return;
      el.style.top = `${Math.min(rect.bottom + 8, Math.max(8, window.innerHeight - el.offsetHeight - 8))}px`;
      el.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - el.offsetWidth - 8))}px`;
    } catch {
      // No layout: the fixed element keeps its default place.
    }
  }, [open, editor, linkStep]);

  const options = { uploadAvailable: uploadAvailable ?? (editor ? !!kbServicesOf(editor).attachments : false) };

  const entries = (): Array<{ id: DockGroupId; label: string; entries: Entry[] }> => {
    if (!editor || editor.isDestroyed) return [];
    const needle = query.trim().toLowerCase();
    return GROUPS.map((id) => ({
      id,
      label: t.groups[id],
      entries: DOCK_ACTIONS.filter((a) => a.group === id && isDockActionSupported(editor, a, options))
        .filter((a) => matches(a, needle))
        .map((action): Entry => {
          const availability = action.isEnabled(editor, options);
          if (action.needsInput && availability.enabled && !editor.isActive("link") && editor.state.selection.empty) {
            return { action, enabled: false, reason: t.reasons.linkNeedsSelection };
          }
          return { action, enabled: availability.enabled, reason: availability.reason };
        }),
    })).filter((g) => g.entries.length > 0);
  };

  // Disabled options are marked on the DOM of MenuList (it has no disabled item): React never sets this attribute there.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!open || !root) return;
    for (const group of entries()) {
      for (const entry of group.entries) {
        const node = document.getElementById(`${uid}-${entry.action.id}`);
        if (!node || !root.contains(node)) continue;
        if (entry.enabled) node.removeAttribute("aria-disabled");
        else node.setAttribute("aria-disabled", "true");
      }
    }
  });

  if (!open || !editor || editor.isDestroyed) return null;

  const groups = entries();
  const flat = groups.flatMap((g) => g.entries);
  const enabled = flat.filter((e) => e.enabled);
  const active = enabled.find((e) => e.action.id === activeId) ?? enabled[0];
  const move = (delta: number | "first" | "last") => {
    if (enabled.length === 0) return;
    const at = active ? enabled.indexOf(active) : -1;
    const next = delta === "first" ? 0 : delta === "last" ? enabled.length - 1 : (at + delta + enabled.length) % enabled.length;
    setActiveId(enabled[next].action.id);
  };

  const run = (entry: Entry | undefined) => {
    if (!entry || !entry.enabled) return;
    if (entry.action.needsInput) {
      setHref(String(editor.getAttributes("link").href ?? ""));
      setInvalid(false);
      setLinkStep(true);
      return;
    }
    close(false);
    entry.action.run(editor, options);
  };

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    switch (event.key) {
      case "ArrowDown":
        move(1);
        break;
      case "ArrowUp":
        move(-1);
        break;
      case "Home":
        move("first");
        break;
      case "End":
        move("last");
        break;
      case "Enter":
        run(active);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  const submitLink = () => {
    const result = applyLink(editor, href);
    if (!result.ok) {
      setInvalid(true);
      return;
    }
    close(false);
  };

  const listIds = groups.map((g) => `${uid}-list-${g.id}`);
  const activeDomId = active ? `${uid}-${active.action.id}` : undefined;

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label={t.palette.label}
      {...{ [PALETTE_ATTR]: "" }}
      // Tab never leaves the palette stranded: it closes, restores the selection and returns to the editor (both steps).
      onKeyDown={(event) => {
        if (event.key !== "Tab" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        close(true);
      }}
      // The focus moved to something outside (a pointer-less move such as a screen reader): same as Tab.
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (next && !event.currentTarget.contains(next)) close(true);
      }}
      style={{ position: "fixed", top: 0, left: 0 }}
      className={PALETTE_CLASS}
    >
      {linkStep ? (
        <form
          className="flex flex-wrap items-center gap-ay-4"
          onSubmit={(event) => {
            event.preventDefault();
            submitLink();
          }}
        >
          <input
            ref={linkRef}
            type="text"
            value={href}
            aria-label={t.link.inputLabel}
            aria-invalid={invalid}
            aria-describedby={invalid ? `${uid}-error` : undefined}
            placeholder={t.link.placeholder}
            maxLength={2048}
            onChange={(event) => {
              setHref(event.target.value);
              setInvalid(false);
            }}
            onKeyDown={(event) => {
              // An Enter that commits an IME composition must not submit the form.
              if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
            }}
            className={PALETTE_INPUT_CLASS}
          />
          <button type="submit" className={LINK_ACTION_CLASS}>
            {t.link.apply}
          </button>
          {invalid ? (
            <p id={`${uid}-error`} role="alert" className={LINK_ERROR_CLASS}>
              {t.link.invalid}
            </p>
          ) : null}
        </form>
      ) : (
        <>
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-label={t.palette.inputLabel}
            aria-expanded
            aria-autocomplete="list"
            aria-controls={listIds.length > 0 ? listIds.join(" ") : undefined}
            aria-activedescendant={activeDomId}
            placeholder={t.palette.placeholder}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveId(null);
            }}
            onKeyDown={onInputKeyDown}
            className={PALETTE_INPUT_CLASS}
          />
          {groups.length === 0 ? (
            <MenuList
              id={`${uid}-list-empty`}
              label={t.palette.label}
              items={[]}
              activeIndex={0}
              onActiveChange={() => undefined}
              onSelect={() => undefined}
              emptyLabel={t.palette.empty}
              optionIdPrefix={`${uid}-`}
            />
          ) : null}
          {groups.map((group) => {
            const items: MenuListItem[] = group.entries.map((entry) => ({
              id: entry.action.id,
              label: entry.action.label,
              description: entry.enabled ? undefined : entry.reason,
              icon: <PixelIcon name={entry.action.glyph} />,
            }));
            return (
              <div key={group.id} role="presentation" className="flex flex-col">
                <div role="presentation" aria-hidden className={MENU_HEADING_CLASS}>
                  {group.label}
                </div>
                <MenuList
                  id={`${uid}-list-${group.id}`}
                  label={group.label}
                  items={items}
                  activeIndex={group.entries.findIndex((e) => e.action.id === active?.action.id)}
                  onActiveChange={(index) => {
                    const entry = group.entries[index];
                    if (entry?.enabled) setActiveId(entry.action.id);
                  }}
                  onSelect={(item) => run(group.entries.find((e) => e.action.id === item.id))}
                  emptyLabel={t.palette.empty}
                  optionIdPrefix={`${uid}-`}
                />
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}
