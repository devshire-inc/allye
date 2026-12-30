import type { Editor } from "@tiptap/react";
import { useCallback, useEffect, useRef, type MutableRefObject } from "react";

import { isManagedImageRef } from "@/lib/managed-image-ref";
import { normalizeMarkdown } from "@/lib/markdown-normalize";

import { getEditorMarkdown } from "./schema/stable-markdown";
import type { EditorMode } from "./types";

// Sync logic of the v2 Editor (ALY-73.14; AC-02, BR-03, D-07), ported as BEHAVIOR from the v1 MarkdownEditor /
// InlineMarkdownEditor (never imported): typing-idle sync of an outside value, debounced and flushed `onChange`,
// image insertion with a blob preview, focus helpers.

/** An outside `value` is not written into a focused editor until typing pauses this long. */
export const TYPING_IDLE_MS = 1000;

/** How long after mounting a container taking the focus back is undone (see `guardEditorFocus`). */
export const FOCUS_GUARD_MS = 1000;

/** The latest value in a ref: handlers built once (TipTap options must not change per render) read it. */
export function useLatest<T>(value: T): MutableRefObject<T> {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

export interface ChangeEmitter {
  /** TipTap `onUpdate`: records the local edit and emits (or schedules) the markdown. Stable identity. */
  onUpdate: (props: { editor: Editor }) => void;
  /** Emits the pending debounced value now (blur, Esc, Cmd+S, unmount). Stable identity. */
  flush: () => void;
  /** Markdown values emitted since the last outside value (echoes of them are never written back). */
  emitted: MutableRefObject<string[]>;
  /** Time of the last local edit (an outside value never overwrites the editor right after one). */
  lastLocalEdit: MutableRefObject<number>;
}

/**
 * `onChange` with `changeDebounceMs` coalescing. Flushes the pending value on unmount (never loses the last edit).
 * Uncontrolled mode keeps no echo bookkeeping: nothing is ever written back.
 */
export function useChangeEmitter(
  onChange: ((markdown: string) => void) | undefined,
  changeDebounceMs: number,
  mode: EditorMode,
): ChangeEmitter {
  const onChangeRef = useLatest(onChange);
  const delayRef = useLatest(changeDebounceMs);
  const modeRef = useLatest(mode);
  const emitted = useRef<string[]>([]);
  const lastLocalEdit = useRef(0);
  const pending = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const value = pending.current;
    if (value === null) return;
    pending.current = null;
    onChangeRef.current?.(value);
  }, [onChangeRef]);

  const onUpdate = useCallback(
    ({ editor }: { editor: Editor }) => {
      lastLocalEdit.current = Date.now();
      const markdown = getEditorMarkdown(editor);
      if (modeRef.current === "controlled") {
        emitted.current.push(markdown);
        if (emitted.current.length > 50) emitted.current.splice(0, emitted.current.length - 50);
      }
      const delay = delayRef.current;
      if (delay > 0) {
        pending.current = markdown;
        if (timer.current !== null) clearTimeout(timer.current);
        timer.current = setTimeout(flush, delay);
        return;
      }
      onChangeRef.current?.(markdown);
    },
    [delayRef, flush, modeRef, onChangeRef],
  );

  useEffect(() => flush, [flush]);

  return { onUpdate, flush, emitted, lastLocalEdit };
}

/**
 * Applies an outside `value` to the editor (controlled mode only; value to editor, never back). Guards, in order:
 *  - same markdown as the editor (normalized) -> nothing to do;
 *  - one of our own `onChange` values echoed back by the parent (possibly late) -> skip;
 *  - the value we last wrote ourselves -> skip (a non-canonical value would otherwise be rewritten forever);
 *  - the editor has the focus and the user typed within TYPING_IDLE_MS -> deferred to the pause or the blur.
 * The write never emits `onUpdate`, so it cannot feed back into `onChange`. Returns the blur handler's helper.
 */
export function useExternalValueSync(
  editor: Editor | null,
  value: string,
  mode: EditorMode,
  emitter: Pick<ChangeEmitter, "flush" | "emitted" | "lastLocalEdit">,
): void {
  const { flush, emitted, lastLocalEdit } = emitter;
  const valueRef = useLatest(value);
  const lastSynced = useRef<string | null>(null);
  const deferred = useRef(false);
  const deferredTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncRef = useRef<() => void>(() => undefined);

  const sync = useCallback(() => {
    if (!editor || editor.isDestroyed) return;
    const next = valueRef.current;
    const normalized = normalizeMarkdown(next);
    if (normalized === normalizeMarkdown(getEditorMarkdown(editor))) return;
    if (emitted.current.some((markdown) => normalizeMarkdown(markdown) === normalized)) return;
    if (lastSynced.current === normalized) return;
    const sinceEdit = Date.now() - lastLocalEdit.current;
    if (editor.isFocused && sinceEdit < TYPING_IDLE_MS) {
      deferred.current = true;
      if (deferredTimer.current !== null) clearTimeout(deferredTimer.current);
      deferredTimer.current = setTimeout(() => {
        deferredTimer.current = null;
        syncRef.current();
      }, TYPING_IDLE_MS - sinceEdit);
      return;
    }
    deferred.current = false;
    lastSynced.current = normalized;
    emitted.current = [];
    // `kbReplaceDocument`: a whole-document replacement of loaded or remote text skips the kb document guards.
    editor.chain().setMeta("kbReplaceDocument", true).setContent(next, { emitUpdate: false, contentType: "markdown" }).run();
  }, [editor, emitted, lastLocalEdit, valueRef]);
  syncRef.current = sync;

  useEffect(() => {
    if (mode === "controlled") sync();
  }, [mode, sync, value]);

  // Blur: emit a debounced change right away, then apply an outside value deferred while focused.
  useEffect(() => {
    if (!editor) return;
    const onBlur = () => {
      flush();
      if (mode === "controlled" && deferred.current) sync();
    };
    editor.on("blur", onBlur);
    return () => {
      editor.off("blur", onBlur);
    };
  }, [editor, flush, mode, sync]);

  useEffect(
    () => () => {
      if (deferredTimer.current !== null) clearTimeout(deferredTimer.current);
    },
    [],
  );
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

function preloadImage(url: string): Promise<void> {
  return new Promise((resolve) => {
    const img = new window.Image();
    img.onload = () => resolve();
    img.onerror = () => resolve(); // swap anyway, a broken image is visible
    img.src = url;
  });
}

function replaceImageSrc(editor: Editor, oldSrc: string, newSrc: string) {
  const { doc, tr } = editor.state;
  doc.descendants((node, pos) => {
    if (node.type.name === "image" && node.attrs.src === oldSrc) {
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, src: newSrc });
      return false;
    }
    return true;
  });
  editor.view.dispatch(tr);
}

function removeImageBySrc(editor: Editor, src: string) {
  const { doc, tr } = editor.state;
  doc.descendants((node, pos) => {
    if (node.type.name === "image" && node.attrs.src === src) {
      tr.delete(pos, pos + node.nodeSize);
      return false;
    }
    return true;
  });
  editor.view.dispatch(tr);
}

/** An uploaded URL is never base64 or a script: only what an image `src` may be. */
function isAcceptableUploadedUrl(url: unknown): url is string {
  return typeof url === "string" && url.length > 0 && !/^\s*(data|javascript|vbscript):/i.test(url);
}

/** Inserts an image with a blob preview, uploads it in the background and swaps the real URL in (or removes it). */
export function insertImageFile(
  editorRef: MutableRefObject<Editor | null>,
  file: File,
  upload: (file: File) => Promise<string>,
  onError?: (file: File, error: unknown) => void,
): void {
  const editor = editorRef.current;
  if (!editor || editor.isDestroyed) return;
  const blobUrl = URL.createObjectURL(file);
  editor.chain().focus().setImage({ src: blobUrl, alt: file.name }).run();
  const fail = (error: unknown) => {
    const current = editorRef.current;
    if (current && !current.isDestroyed) removeImageBySrc(current, blobUrl);
    URL.revokeObjectURL(blobUrl);
    onError?.(file, error);
  };
  upload(file)
    .then(async (url) => {
      if (!isAcceptableUploadedUrl(url)) throw new Error("Refused upload URL");
      // A managed reference (`/api/storage/<uuid>`) is never requested directly: it needs the bearer (ALY-220, D-24).
      if (!isManagedImageRef(url)) await preloadImage(url);
      const current = editorRef.current;
      if (!current || current.isDestroyed) return;
      replaceImageSrc(current, blobUrl, url);
      URL.revokeObjectURL(blobUrl);
    })
    .catch(fail);
}

/**
 * Paste/drop of files. Returns true when the event was handled (so ProseMirror leaves it alone):
 *  - no `upload` service: files are ignored (default prevented, nothing inserted: never base64);
 *  - with `upload`: image files are uploaded; other files are left to the default.
 */
export function handleFileInput(
  files: FileList | readonly File[] | undefined | null,
  event: Event,
  upload: ((file: File) => Promise<string>) | undefined,
  insert: (file: File, upload: (file: File) => Promise<string>) => void,
): boolean {
  if (!files || files.length === 0) return false;
  if (!upload) {
    event.preventDefault();
    return true;
  }
  const images = Array.from(files).filter((file) => file.type.startsWith("image/"));
  if (images.length === 0) return false;
  event.preventDefault();
  for (const file of images) insert(file, upload);
  return true;
}

// ---------------------------------------------------------------------------
// Focus
// ---------------------------------------------------------------------------

/**
 * Caret at the end and focus NOW. `commands.focus()` focuses in a `requestAnimationFrame`, which a hidden or
 * throttled tab may delay indefinitely: keys typed meanwhile went to the surrounding container and were lost.
 */
export function focusEditorNow(editor: Editor): void {
  if (editor.isDestroyed) return;
  editor.commands.focus("end");
  try {
    if (editor.view.dom.isConnected) editor.view.focus();
  } catch {
    // View not mounted yet: the rAF focus above takes over.
  }
}

/**
 * Opening the editor can unmount the focused trigger; a dialog's focus trap then moves the focus to the dialog
 * container, after the editor took it. For FOCUS_GUARD_MS, focus moving to an ANCESTOR of the editor or to
 * <body> is sent back to the editor. Any pointer or key input by the user ends the guard, so a deliberate click
 * elsewhere is never undone. Returns the stop function.
 */
export function guardEditorFocus(editor: Editor): () => void {
  if (typeof document === "undefined" || editor.isDestroyed) return () => undefined;
  let dom: HTMLElement;
  try {
    dom = editor.view.dom as HTMLElement;
  } catch {
    return () => undefined;
  }
  const refocus = () => {
    if (editor.isDestroyed || !dom.isConnected) return stop();
    const active = document.activeElement;
    if (!active || active === document.body || (active !== dom && active.contains(dom))) {
      try {
        editor.view.focus();
      } catch {
        stop();
      }
    }
  };
  const onFocusChange = () => queueMicrotask(refocus);
  const timer = setTimeout(() => stop(), FOCUS_GUARD_MS);
  function stop() {
    clearTimeout(timer);
    document.removeEventListener("focusin", onFocusChange, true);
    document.removeEventListener("focusout", onFocusChange, true);
    document.removeEventListener("pointerdown", stop, true);
    document.removeEventListener("keydown", onKey, true);
  }
  // Typing keys (they go to the editor) keep the guard; navigation, Esc and shortcuts end it.
  function onKey(event: KeyboardEvent) {
    if (event.key === "Tab" || event.key === "Escape" || event.metaKey || event.ctrlKey || event.altKey) stop();
  }
  document.addEventListener("focusin", onFocusChange, true);
  document.addEventListener("focusout", onFocusChange, true);
  document.addEventListener("pointerdown", stop, true);
  document.addEventListener("keydown", onKey, true);
  refocus();
  return stop;
}
