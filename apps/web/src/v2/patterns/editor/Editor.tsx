import type { EditorView } from "@tiptap/pm/view";
import { EditorContent, useEditor, type Editor as TiptapEditor } from "@tiptap/react";
import { forwardRef, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { getEditorMarkdown, isMarkdownParseFailed, markdownParseFailure } from "@/lib/markdown-tiptap";
import { ErrorState, type UserError } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { isTableEscape } from "./menus/table-commands";
import { DEFAULT_EDITOR_PRESET } from "./presets";
import { extensionsForPreset, menusForPreset } from "./presets/registry";
import { editorSurface } from "./styles/editor-classes";
import { focusEditorNow, guardEditorFocus, handleFileInput, insertImageFile, useChangeEmitter, useExternalValueSync, useLatest } from "./sync";
import type { EditorProps } from "./types";

import "./styles/editor.css";

// The v2 Editor (ALY-73.14; AC-02, BR-03, D-07): the ONE editor of KB pages, spec content and epic descriptions.
// Behind the lazy chunk contract (loaded through ./lazy, never from the barrel). TipTap's options are built ONCE
// (a changing `editorProps` object makes `useEditor` call `setOptions` -> `view.updateState` per keystroke, the
// React #185 loop of the v1 drawers), the component does not re-render per transaction, and every callback is
// read through a ref.
export type { EditorProps } from "./types";

/** What the screen shows when the adapter refused the document: the original is kept and never overwritten. */
const PARSE_FAILURE_ERROR: Record<"too-large" | "parse-error", UserError> = {
  "too-large": {
    title: "This document is too large to edit",
    message: "It is kept as it was saved. Nothing was changed.",
    isUnexpected: false,
  },
  "parse-error": {
    title: "This document could not be opened for editing",
    message: "It is kept as it was saved. Nothing was changed.",
    isUnexpected: false,
  },
};

const isDataAttribute = (key: string) => key.startsWith("data-");

export const Editor = forwardRef<HTMLDivElement, EditorProps>(function Editor(props, ref) {
  const {
    value,
    mode = "controlled",
    onChange,
    onSave,
    changeDebounceMs = 0,
    readOnly = false,
    preset = DEFAULT_EDITOR_PRESET,
    images = "strict",
    services,
    onEscape,
    onEditorReady,
    placeholder = "Start typing...",
    className,
    autoFocus = false,
    menus,
    extensions: extraExtensions,
    "aria-label": ariaLabel,
  } = props;
  const dataAttributes = Object.fromEntries(Object.entries(props).filter(([key]) => isDataAttribute(key)));

  const PresetMenus = menusForPreset(preset);
  const emitter = useChangeEmitter(onChange, changeDebounceMs, mode);
  const { flush } = emitter;
  const editorRef = useRef<TiptapEditor | null>(null);
  const onSaveRef = useLatest(onSave);
  const onEscapeRef = useLatest(onEscape);
  const servicesRef = useLatest(services);
  const readOnlyRef = useLatest(readOnly);

  // Built once per editor instance (useEditor keeps the first configuration).
  const [extensions] = useState(() => [...extensionsForPreset(preset, services ?? {}, placeholder, images), ...(extraExtensions ?? [])]);
  const [seed] = useState(value);
  const [ariaLabelOnce] = useState(ariaLabel);

  const editorProps = useMemo(() => {
    const insert = (file: File, upload: (file: File) => Promise<string>) =>
      insertImageFile(editorRef, file, upload, (failed, error) => servicesRef.current?.onUploadError?.(failed, error));
    return {
      attributes: {
        class: "outline-none",
        role: "textbox",
        "aria-multiline": "true",
        ...(ariaLabelOnce ? { "aria-label": ariaLabelOnce } : {}),
      },
      // ProseMirror always preventDefaults Escape, so a bubbling listener cannot tell "nobody handled it" from
      // "ProseMirror swallowed it": Esc inside the editor is handled here.
      handleKeyDown: (view: EditorView, event: KeyboardEvent) => {
        if (event.key !== "Escape" || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false;
        flush();
        // Already handled before reaching ProseMirror (an open menu, a closing dialog): not ours.
        if (event.isComposing || event.defaultPrevented) return false;
        // The caret in a table: Esc leaves the table first (the table keys take it, ALY-137 AC-05); the next one is ours.
        if (isTableEscape(view, event)) return false;
        const handler = onEscapeRef.current;
        if (!handler) return false;
        handler();
        return true;
      },
      handlePaste: (_view: unknown, event: ClipboardEvent) =>
        readOnlyRef.current ? false : handleFileInput(event.clipboardData?.files, event, servicesRef.current?.upload, insert),
      handleDrop: (_view: unknown, event: DragEvent) =>
        readOnlyRef.current ? false : handleFileInput(event.dataTransfer?.files, event, servicesRef.current?.upload, insert),
    };
  }, [ariaLabelOnce, flush, onEscapeRef, readOnlyRef, servicesRef]);

  const editor = useEditor({
    immediatelyRender: false,
    shouldRerenderOnTransaction: false,
    extensions,
    content: seed,
    editable: !readOnly,
    onUpdate: emitter.onUpdate,
    editorProps,
  });

  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);

  // The adapter's parse-failure state (original kept, editor non-editable) mirrored into React state.
  const [parseFailure, setParseFailure] = useState<"too-large" | "parse-error" | null>(null);
  useEffect(() => {
    if (!editor) return;
    const refresh = () => setParseFailure(isMarkdownParseFailed(editor) ? (markdownParseFailure(editor)?.reason ?? "parse-error") : null);
    refresh();
    editor.on("transaction", refresh);
    return () => {
      editor.off("transaction", refresh);
    };
  }, [editor, value]);

  useEffect(() => {
    if (!editor) return;
    // A document that failed to parse stays read-only whatever the prop says (the original must not be overwritten).
    const wantEditable = !readOnly && !isMarkdownParseFailed(editor);
    if (editor.isEditable !== wantEditable) editor.setEditable(wantEditable);
  }, [editor, readOnly, parseFailure]);

  const onEditorReadyRef = useLatest(onEditorReady);
  useEffect(() => {
    if (!editor) return;
    onEditorReadyRef.current?.(editor);
  }, [editor, onEditorReadyRef]);

  const [autoFocusOnce] = useState(autoFocus);
  useEffect(() => {
    if (!editor || !autoFocusOnce) return;
    focusEditorNow(editor);
    return guardEditorFocus(editor);
  }, [autoFocusOnce, editor]);

  useExternalValueSync(editor, value, mode, emitter);

  // Cmd/Ctrl+S from anywhere inside the root (the editor and its menus); Esc from a control of the root that is not
  // the ProseMirror DOM (a menu button) when nothing else handled it. Esc inside ProseMirror is `handleKeyDown`'s.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!editor || editor.isDestroyed || readOnlyRef.current) return;
      // A document that failed to parse is never saved: the stored original stays as it is.
      if (isMarkdownParseFailed(editor)) return;
      flush();
      const result = onSaveRef.current?.(getEditorMarkdown(editor));
      // A rejection is the caller's to report (toUserError): it must not surface as an unhandled rejection.
      if (result) void Promise.resolve(result).catch(() => undefined);
      return;
    }
    if (event.key === "Escape" && !event.defaultPrevented && editor && !editor.isDestroyed && !editor.view.dom.contains(event.target as Node)) {
      flush();
      onEscapeRef.current?.();
    }
  };

  return (
    <div
      ref={ref}
      data-ay-editor="editor"
      className={cn(editorSurface({ mode: "editor" }), className)}
      {...dataAttributes}
      onKeyDown={onKeyDown}
    >
      {parseFailure ? <ErrorState error={PARSE_FAILURE_ERROR[parseFailure]} variant="section" /> : null}
      <div className={parseFailure ? "hidden" : undefined}>
        <EditorContent editor={editor} />
      </div>
      {editor ? (menus ? menus(editor) : <PresetMenus editor={editor} />) : null}
    </div>
  );
});
