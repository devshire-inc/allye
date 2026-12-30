import { useCallback, useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ReactElement } from "react";
import { createPortal } from "react-dom";

import type { Editor } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { moveKbBlock, selectedKbBlockPos, useKbCoarsePointer } from "@/components/kb/editor/drag-utils";
import { useKbEditorTick } from "@/components/kb/editor/slash-utils";
import { kbStrings } from "@/lib/kb-strings";
import { PixelIcon } from "@v2/assets";
import { IconButton } from "@v2/ui";

import { BlockControls } from "./BlockControls";
import { BlockMenu } from "./BlockMenu";
import { HANDLE_CLASS, HANDLE_WRAP_CLASS } from "./menu-classes";

// Block drag handle (ALY-73.16; AC-02, BR-03): v2-owned copy of the behavior of KbDragHandle. A grip at the left
// of the top-level block under the pointer (or holding the caret). Drag reorders blocks through ProseMirror's own
// drop handling (the dragged slice is a whole block, so the document stays valid Markdown); Alt+Arrow moves the
// block from the keyboard (an extension for the editor, `BlockMove`, and the handle itself); click opens the
// block menu. Touch: block dragging is off while the primary pointer is coarse or the last pointer was a finger,
// so touch scrolling is never hijacked; a long press on a block opens its menu instead.

const t = kbStrings.menus.handle;

/** Press duration and movement tolerance of the touch long press that opens the block menu. */
export const LONG_PRESS_MS = 500;
export const LONG_PRESS_MOVE_PX = 10;
/** After a release, how long a trailing `contextmenu` still counts as part of the long press. */
export const LONG_PRESS_RESET_MS = 100;

/** Handle width (IconButton `sm`, 28) plus the gap to the block, in px. */
const HANDLE_OFFSET = 32;

/** Top-level block position of a DOM node inside the editor, or `null`. */
function blockPosOf(view: EditorView, target: EventTarget | null): number | null {
  let node = target as Node | null;
  while (node && node.parentNode !== view.dom) node = node.parentNode;
  if (!node || node === view.dom) return null;
  try {
    const at = view.posAtDOM(node, 0);
    const $at = view.state.doc.resolve(at);
    const pos = $at.depth >= 1 ? $at.before(1) : at;
    return view.state.doc.nodeAt(pos) ? pos : null;
  } catch {
    return null;
  }
}

export interface DragHandleProps {
  editor: Editor | null;
  /** `url_path` of the page ("Copy link to heading" in the block menu). Absent: the item is not offered. */
  urlPath?: string;
  /** Pointer dragging of blocks. Off for touch; the keyboard and the menu still work. */
  dragEnabled?: boolean;
}

export function DragHandle({ editor, urlPath, dragEnabled = true }: DragHandleProps): ReactElement | null {
  useKbEditorTick(editor);
  const [hoverPos, setHoverPos] = useState<number | null>(null);
  const [pinnedPos, setPinnedPos] = useState<number | null>(null);
  const [menuPos, setMenuPos] = useState<number | null>(null);
  const [announce, setAnnounce] = useState("");
  const handleRef = useRef<HTMLButtonElement>(null);
  const coarse = useKbCoarsePointer();
  // The last pointer type seen: a finger on a hybrid device also turns dragging off.
  const [touching, setTouching] = useState(false);
  const canDrag = dragEnabled && !coarse && !touching;
  const longPressFired = useRef(false);
  // True while the open menu came from a long press: its items ignore the release of that gesture.
  const [menuGuarded, setMenuGuarded] = useState(false);
  // True between our dragstart and the end of that drag: only then do we own `view.dragging`.
  const draggingRef = useRef(false);

  const usable = !!editor && !editor.isDestroyed && editor.isEditable;

  useEffect(() => {
    if (!editor || editor.isDestroyed) return undefined;
    let dom: HTMLElement;
    try {
      dom = editor.view.dom;
    } catch {
      return undefined;
    }
    const onMove = (event: MouseEvent) => {
      const pos = blockPosOf(editor.view, event.target);
      if (pos !== null) setHoverPos(pos);
    };
    const onLeave = (event: MouseEvent) => {
      const to = event.relatedTarget as HTMLElement | null;
      if (to?.closest?.("[data-kb-block-handle-wrap]")) return;
      setHoverPos(null);
    };
    const onTransaction = ({ transaction }: { transaction: { docChanged: boolean; mapping: { map: (pos: number) => number } } }) => {
      if (!transaction.docChanged) return;
      const map = (pos: number | null) => (pos === null ? null : transaction.mapping.map(pos));
      setHoverPos(map);
      setPinnedPos(map);
      setMenuPos(map);
    };
    dom.addEventListener("mousemove", onMove);
    dom.addEventListener("mouseleave", onLeave);
    editor.on("transaction", onTransaction);
    return () => {
      dom.removeEventListener("mousemove", onMove);
      dom.removeEventListener("mouseleave", onLeave);
      editor.off("transaction", onTransaction);
    };
  }, [editor]);

  // Pointer type tracking (capture: before any handler can stop the event).
  useEffect(() => {
    const onDown = (event: PointerEvent) => setTouching(event.pointerType === "touch");
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, []);

  // Long press (touch only): opens the block menu of the pressed block. Movement beyond the tolerance, a scroll,
  // a release or a cancel abort it; mouse and pen are untouched. The native long press is also the touch text
  // selection gesture, so nothing native is suppressed while it is pending: `selectstart` is never prevented, and
  // the menu opens at fire time only when the selection is still collapsed and the target is not a link or an
  // image (their native menus stay reachable). A long press on a link or image, or over an expanded selection,
  // does not open the block menu (the native menus win); images stay reachable through the handle tap.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return undefined;
    let dom: HTMLElement;
    try {
      dom = editor.view.dom;
    } catch {
      return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    let resetTimer: ReturnType<typeof setTimeout> | null = null;
    let start: { x: number; y: number; target: EventTarget | null } | null = null;
    const cancel = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      start = null;
    };
    const fire = () => {
      const target = start?.target ?? null;
      cancel();
      if (editor.isDestroyed || !editor.isEditable || !editor.state.selection.empty) return;
      if (target instanceof Element && target.closest("a, img")) return;
      const pos = blockPosOf(editor.view, target);
      if (pos === null) return;
      longPressFired.current = true;
      setPinnedPos(null);
      setMenuGuarded(true);
      setMenuPos(pos);
    };
    const clearReset = () => {
      if (resetTimer !== null) clearTimeout(resetTimer);
      resetTimer = null;
    };
    const onDown = (event: PointerEvent) => {
      cancel();
      clearReset();
      longPressFired.current = false;
      if (event.pointerType !== "touch" || !event.isPrimary) return;
      start = { x: event.clientX, y: event.clientY, target: event.target };
      timer = setTimeout(fire, LONG_PRESS_MS);
    };
    const onMove = (event: PointerEvent) => {
      if (!start) return;
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > LONG_PRESS_MOVE_PX) cancel();
    };
    // A trailing `contextmenu` right after the release is still the same gesture; after a short tick the flag is
    // cleared so a keyboard context menu or a later selection is never suppressed.
    const onUp = () => {
      cancel();
      clearReset();
      if (longPressFired.current) {
        resetTimer = setTimeout(() => {
          longPressFired.current = false;
          resetTimer = null;
        }, LONG_PRESS_RESET_MS);
      }
    };
    // Some browsers raise `contextmenu` on a long press: it is the same gesture.
    const onContextMenu = (event: Event) => {
      if (start && timer !== null) fire();
      if (longPressFired.current) event.preventDefault();
    };
    dom.addEventListener("pointerdown", onDown);
    dom.addEventListener("pointermove", onMove);
    dom.addEventListener("pointerup", onUp);
    dom.addEventListener("pointercancel", onUp);
    dom.addEventListener("contextmenu", onContextMenu);
    document.addEventListener("scroll", cancel, true);
    return () => {
      cancel();
      clearReset();
      dom.removeEventListener("pointerdown", onDown);
      dom.removeEventListener("pointermove", onMove);
      dom.removeEventListener("pointerup", onUp);
      dom.removeEventListener("pointercancel", onUp);
      dom.removeEventListener("contextmenu", onContextMenu);
      document.removeEventListener("scroll", cancel, true);
    };
  }, [editor]);

  // A drag that never ends here (dropped outside, cancelled, handle unmounted) must not leave a slice behind for
  // a later foreign drop. Bubble phase: ProseMirror's own drop handling has already run.
  useEffect(() => {
    if (!editor) return undefined;
    const clear = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      try {
        if (!editor.isDestroyed) editor.view.dragging = null;
      } catch {
        // The view is already gone: nothing to clear.
      }
    };
    document.addEventListener("dragend", clear);
    document.addEventListener("drop", clear);
    return () => {
      document.removeEventListener("dragend", clear);
      document.removeEventListener("drop", clear);
      clear();
    };
  }, [editor]);

  const focusHandle = useCallback(() => handleRef.current?.focus(), []);

  if (!usable || !editor) return null;
  const { doc } = editor.state;
  const valid = (pos: number | null) => (pos !== null && pos <= doc.content.size && doc.resolve(pos).depth === 0 && doc.nodeAt(pos) ? pos : null);
  const activePos = valid(menuPos) ?? valid(pinnedPos) ?? valid(hoverPos) ?? (editor.isFocused ? valid(selectedKbBlockPos(editor)) : null);
  if (activePos === null) return <BlockControls editor={editor} pos={null} />;

  const dom = editor.view.nodeDOM(activePos) as HTMLElement | null;
  const rect = dom?.getBoundingClientRect?.();

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    const next = moveKbBlock(editor, activePos, event.key === "ArrowUp" ? -1 : 1);
    if (next !== null) {
      setPinnedPos(next);
      // A changed string makes a screen reader announce a second identical move again.
      setAnnounce((prev) => (prev === t.moved ? `${t.moved}.` : t.moved));
    }
  };

  const onDragStart = (event: DragEvent<HTMLButtonElement>) => {
    const view = editor.view;
    const data = event.dataTransfer;
    if (!canDrag || !data || editor.state.doc.nodeAt(activePos)?.type.name === "kbFrontMatter") {
      event.preventDefault();
      return;
    }
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, activePos)));
    const slice = view.state.selection.content();
    const { dom: fragment, text } = view.serializeForClipboard(slice);
    data.clearData();
    data.setData("text/html", fragment.innerHTML);
    data.setData("text/plain", text);
    data.effectAllowed = "copyMove";
    if (dom && data.setDragImage) data.setDragImage(dom, 0, 0);
    // ProseMirror's own drop handler performs the move and deletes the source block.
    view.dragging = { slice, move: true };
    draggingRef.current = true;
  };

  return (
    <>
      {createPortal(
        <div
          data-kb-block-handle-wrap=""
          style={{ position: "fixed", top: (rect?.top ?? 0) + 2, left: Math.max(0, (rect?.left ?? 0) - HANDLE_OFFSET) }}
          className={HANDLE_WRAP_CLASS}
        >
          <IconButton
            ref={handleRef}
            size="sm"
            label={t.label}
            title={t.hint}
            icon={<PixelIcon name="draghandle" />}
            data-kb-block-handle=""
            draggable={canDrag}
            aria-haspopup="menu"
            aria-expanded={menuPos !== null}
            onFocus={() => setPinnedPos(activePos)}
            onBlur={() => setPinnedPos(null)}
            onClick={() => {
              setMenuGuarded(false);
              setMenuPos(activePos);
            }}
            onKeyDown={onKeyDown}
            onDragStart={onDragStart}
            onDragEnd={() => {
              draggingRef.current = false;
              editor.view.dragging = null;
            }}
            className={HANDLE_CLASS}
          />
          {menuPos !== null ? (
            <BlockMenu
              editor={editor}
              pos={menuPos}
              guardActivation={menuGuarded}
              urlPath={urlPath}
              getAnchorRect={() => handleRef.current?.getBoundingClientRect() ?? null}
              onOpenChange={(open) => !open && setMenuPos(null)}
              onCloseFocus={() => (handleRef.current ? focusHandle() : !editor.isDestroyed && editor.commands.focus())}
            />
          ) : null}
          <span role="status" aria-live="polite" className="sr-only">
            {announce}
          </span>
        </div>,
        document.body,
      )}
      <BlockControls editor={editor} pos={activePos} />
    </>
  );
}
