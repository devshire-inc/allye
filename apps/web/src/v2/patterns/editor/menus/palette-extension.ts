import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";

// Cmd/Ctrl+K inside an editor (ALY-136.3; AC-05, BR-05, D-05): the editor palette, never the global switchers.
//
// Two cooperating pieces, both in the lazy editor chunk:
//  1. `PaletteKey` (ProseMirror `handleKeyDown`): the key pressed with the focus in the editable ProseMirror DOM
//     opens that editor's palette.
//  2. ONE document-level CAPTURE keydown listener, installed while a v2 editor palette is mounted (ref-counted):
//     it runs before the shell palette (window), the KB quick switcher (window) and the header CommandBar
//     (document), which all skip a `defaultPrevented` event. It leaves the key to `PaletteKey` when the target is
//     the ProseMirror DOM of a v2 editor (ProseMirror ignores events that are already prevented). It calls `preventDefault` for the key pressed in any
//     editor surface: the editor root (dock, accessory bar, link inputs), the portaled menus and popovers
//     (marked with a data attribute) and ANY editable `.ProseMirror` (the v1 comment input is a TipTap editor we
//     cannot edit). It opens the palette only for a v2 editable editor; a foreign editor only gets the prevent.
//
// Rules: a read-only editor is left alone (the shell palette opens); during an IME composition nothing opens but the
// key is still prevented (the global palettes must not open mid-composition either); Shift/Alt chords are ignored.

/** The root element of every v2 editor (`Editor.tsx`) and of its portaled menus below. */
const ROOT_SELECTOR = "[data-ay-editor]";
/** Portaled editor surfaces (no editor root ancestor): bubble, slash, block and dock menus, the palette itself. */
const SURFACE_SELECTOR = "[data-kb-bubble-menu], [data-kb-slash-menu], [data-kb-block-menu], [data-ay-dock-menu], [data-ay-editor-palette]";
const PROSEMIRROR_SELECTOR = ".ProseMirror";
/** Attribute of the palette surface (contract for the accessory bar, ALY-136.4). */
export const PALETTE_ATTR = "data-ay-editor-palette";

const openers = new Map<Editor, () => void>();
let lastActive: Editor | null = null;

function composing(editor: Editor, event: KeyboardEvent): boolean {
  return event.isComposing || (!editor.isDestroyed && (editor.view as unknown as { composing?: boolean }).composing === true);
}

export function isPaletteChord(event: KeyboardEvent): boolean {
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k";
}

/** Opens the palette of `editor`. False when it is not mounted, destroyed or read-only (BR-05: nothing to open). */
export function openEditorPalette(editor: Editor): boolean {
  const open = openers.get(editor);
  if (!open || editor.isDestroyed || !editor.isEditable) return false;
  open();
  return true;
}

function editorFor(target: Element): Editor | null {
  const root = target.closest(ROOT_SELECTOR);
  const pm = target.closest(PROSEMIRROR_SELECTOR);
  for (const editor of openers.keys()) {
    if (editor.isDestroyed) continue;
    if (pm && (editor.view.dom === pm || pm.contains(editor.view.dom))) return editor;
    if (root && !pm && root.contains(editor.view.dom)) return editor;
  }
  // A portaled surface has no editor ancestor: the editor that was last focused.
  if (!root && !pm && target.closest(SURFACE_SELECTOR) && lastActive && openers.has(lastActive) && !lastActive.isDestroyed) return lastActive;
  return null;
}

function onKeyDownCapture(event: KeyboardEvent): void {
  if (!isPaletteChord(event)) return;
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const foreign = target.closest(PROSEMIRROR_SELECTOR); // the ProseMirror DOM the target is in (v2 or not)
  const inSurface = !!target.closest(`${ROOT_SELECTOR}, ${SURFACE_SELECTOR}`);
  if (!foreign && !inSurface) return;
  const editor = editorFor(target);
  if (editor) {
    // A v2 editor: read-only lets the shell palette through.
    if (!editor.isEditable) return;
    if (foreign) {
      // The ProseMirror DOM: ProseMirror ignores an event that is already `defaultPrevented`, so `PaletteKey` must see
      // it untouched and prevents it itself. ProseMirror skips its key handlers during a composition, so that case
      // is prevented here (nothing opens: the global palettes must not open mid-composition either).
      if (composing(editor, event)) event.preventDefault();
      return;
    }
    // Everything else around the editor (dock, accessory bar, link inputs, portaled menus): prevent and open.
    event.preventDefault();
    if (!composing(editor, event)) openEditorPalette(editor);
    return;
  }
  // A foreign editor (a comment input): only keep the global palettes closed while it is editable.
  if (foreign && foreign.getAttribute("contenteditable") === "true") {
    event.preventDefault();
    return;
  }
  // The v2 editor root with no editor resolved (read-only editor or non-editable chrome): leave it alone.
}

let installed = 0;

/** Registers the opener of a mounted editor palette and installs the shared capture listener. Returns the cleanup. */
export function registerEditorPalette(editor: Editor, open: () => void): () => void {
  openers.set(editor, open);
  const remember = () => {
    lastActive = editor;
  };
  editor.on("focus", remember);
  if (installed === 0) document.addEventListener("keydown", onKeyDownCapture, true);
  installed += 1;
  return () => {
    openers.delete(editor);
    editor.off("focus", remember);
    if (lastActive === editor) lastActive = null;
    installed -= 1;
    if (installed === 0) document.removeEventListener("keydown", onKeyDownCapture, true);
  };
}

const paletteKey = new PluginKey("v2EditorPalette");

/** Mod-k in the editable ProseMirror DOM: prevent, stop and open (unless composing). Read-only: not handled. */
export const PaletteKey = Extension.create({
  name: "v2EditorPalette",
  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      new Plugin({
        key: paletteKey,
        props: {
          handleKeyDown: (_view, event) => {
            if (!isPaletteChord(event) || !editor.isEditable) return false;
            event.preventDefault();
            event.stopPropagation();
            if (!composing(editor, event)) openEditorPalette(editor);
            return true;
          },
        },
      }),
    ];
  },
});
