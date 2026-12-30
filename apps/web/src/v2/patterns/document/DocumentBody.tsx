import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type HTMLAttributes, type PointerEvent, type Ref } from "react";

import { ChunkFailure } from "../shared/ChunkFailure";
import { DEFAULT_EDITOR_PRESET, LazyMarkdownViewer, type EditorImages, type EditorMode, type EditorPresetName, type EditorServices } from "../editor";
import { isEditorFloatingControl } from "./editor-controls";

// Document body (ALY-70.1, ALY-70.2, ALY-73.17; AC-01, AC-02, BR-02, BR-08, D-02, D-07, NFR-01, contract C7).
// Internal, not in the barrel. The editor chunk (./editor-module: the v2 MarkdownViewer and the v2 Editor of
// patterns/editor) is loaded here and only here, through one shared dynamic import() when a body mounts, so it
// never reaches the initial JS or the barrel (check:bundle lists it in LAZY_V2_MODULES). Both components live in
// that one chunk.
// - Loading (ALY-133, BR-04): the viewer's rendered markup, never a skeleton, so the first paint already has the
//   final geometry (aria-busy on the body). A read-only body renders the chunk's own viewer through one lazy
//   component, loading and ready, so it is never remounted. An editable body renders the real viewer from its own
//   light chunk and starts loading the editor chunk on idle or on the first hover/focus/touch intent; a press and
//   release without movement on the text before the editor exists records the text offset, and the caret is placed
//   there once it loads (a tap on a coarse pointer is such a click: editing starts on tap, recorded deviation).
//   Only until the viewer's chunk arrives is the raw text shown in the viewer's surface.
// - Read-only, or no `onChange`: MarkdownViewer renders `value` (Mermaid renders on demand inside it: the
//   mermaid library is imported by the viewer's MermaidBlock only when a diagram renders). No `onEdit`.
// - Editable (`onChange` and not `readOnly`): the v2 Editor in controlled mode with the caller's `preset` (default
//   `base`), `onChange` coalesced per typing pause (300 ms); Cmd/Ctrl+S only flushes (FLUSH_ONLY: the Editor
//   flushes the pending edit through `onChange` before calling `onSave`, which then has nothing to add). The
//   Mermaid NodeView, slash, bubble and block menus come from the preset; the Document adds only, unless the
//   caller opted into the trusted historical mode, the Editor's `images` option (strict: inert alt text, never a remote <img>).
// - Import rejected: the text stays readable as plain text, with an ErrorState (the raw rejection goes
//   through toUserError inside ErrorState: no copy is built here, BR-08) and Retry. Viewer and editor share
//   the chunk, so there is no viewer to fall back to. Retry imports again; once a re-import has failed too
//   (a deploy replaced the build: the old chunk URL is gone), the action becomes "Reload" (the wording of
//   src/v2/switch/ChunkErrorState): it blurs the focused element (a focused editor elsewhere flushes) and
//   reloads the page, which fetches the current build's chunks. Unsaved caller state is lost, as with any
//   reload. That failure state is ../shared/ChunkFailure.tsx (with ../shared/reload.ts), shared with
//   GraphViewport since ALY-70.5.
// Content policy (viewer only): the viewer gets the caller's `kb` (KB page policy) or `anchors` (spec
// anchors); without either it renders under the STRICT KB policy (`kb: {}`, which is also the viewer's own default; raw
// HTML as text, no remote images, only http(s)/mailto/# links with forced rel/target, hardened Mermaid). Only
// `kb: "default"` opts into the viewer's historical rendering through its explicit `trusted` prop (trusted content
// only: spec bodies); `anchors` is spec content (trusted too). `kb` wins
// over `anchors` (the viewer ignores anchors under a KB policy). In the editor the policy sets the images:
// strict (any `kb` object, or none) renders them inert; kb="default" or `anchors` keeps the preset's <img>. The
// editor never parses raw HTML (`html: false`, every mode). The policy types are read from the editor
// module with `typeof import()` (type-only), so the module stays referenced by this file only.

type EditorModule = typeof import("./editor-module");
type TiptapEditor = Parameters<NonNullable<ComponentProps<EditorModule["Editor"]>["onEditorReady"]>>[0];
type ViewerProps = ComponentProps<EditorModule["MarkdownViewer"]>;

/** KB content policy of the body viewer (MarkdownViewer `kb`: pageHref, onPageNavigate, attachments). */
export type DocumentViewerKb = NonNullable<ViewerProps["kb"]>;
/** Spec anchors rendering of the body viewer (MarkdownViewer `anchors`). */
export type DocumentViewerAnchors = NonNullable<ViewerProps["anchors"]>;

/** The strict KB policy: an empty `kb` (stable identity, so the viewer's memoized HTML is kept). */
const STRICT_POLICY: DocumentViewerKb = {};

/** Editor `onChange` coalescing (ms): one Document re-render per typing pause, not per keystroke. The
 *  property pills are Radix poppers, and a re-render per keystroke under them hits React #185 (the
 *  editor's `changeDebounceMs` note; TaskDrawer uses the same 300). Pending edits flush on blur, Esc,
 *  Cmd/Ctrl+S and unmount. */
const CHANGE_DEBOUNCE_MS = 300;
/** Cmd/Ctrl+S: the editor flushes the pending edit through `onChange` before calling `onSave`, so the
 *  Document has nothing more to report (the caller persists from `onChange`). */
const FLUSH_ONLY = () => Promise.resolve();
type BodyState =
  | { status: "loading" }
  | { status: "ready"; editor: EditorModule }
  | { status: "failed"; error: unknown; failures: number };

/** The editor chunk, imported once and shared by every mounted body (several Documents on one page start a
 *  single import); a failed import is forgotten, so Retry imports again. */
let editorChunk: Promise<EditorModule> | undefined;
function loadEditorChunk(): Promise<EditorModule> {
  editorChunk ??= import("./editor-module").catch((error: unknown) => {
    editorChunk = undefined;
    throw error;
  });
  return editorChunk;
}

/** Images of the editor: trusted (the base <img>) only in the historical mode the caller opted into. */
function imagePolicy(kb: DocumentViewerKb | "default" | undefined, anchors: DocumentViewerAnchors | undefined): EditorImages {
  return kb === "default" || (kb === undefined && anchors !== undefined) ? "trusted" : "strict";
}

/** The `kb` / `anchors` props the viewer receives for the caller's policy. */
function viewerPolicy(kb: DocumentViewerKb | "default" | undefined, anchors: DocumentViewerAnchors | undefined) {
  if (kb === "default") return { kb: undefined, anchors, trusted: true };
  if (kb) return { kb, anchors: undefined };
  if (anchors) return { kb: undefined, anchors };
  return { kb: STRICT_POLICY, anchors: undefined };
}

/** Attributes the caller may put on the body root: `data-*`, `role` and `aria-*` only (no class, style, handler or html). */
export type DocumentBodyAttributes = {
  [K in `data-${string}` | `aria-${string}`]?: string | number | boolean | undefined;
} & { role?: HTMLAttributes<HTMLDivElement>["role"] };

/** The allowed attributes of an untyped bag (the type is not a runtime guarantee). */
function safeBodyAttributes(attributes: DocumentBodyAttributes | undefined): Record<string, unknown> {
  if (!attributes) return {};
  return Object.fromEntries(Object.entries(attributes).filter(([key]) => key === "role" || key.startsWith("data-") || key.startsWith("aria-")));
}

export interface DocumentBodyProps {
  /** Markdown source. */
  value: string;
  /** KB page policy, or "default" for the viewer's historical rendering; omitted = strict (see above). */
  kb?: DocumentViewerKb | "default";
  /** Spec anchors; replaces the strict default when `kb` is omitted. */
  anchors?: DocumentViewerAnchors;
  /** True = always the viewer. */
  readOnly: boolean;
  /** Present (and not `readOnly`) = the body is the inline editor; receives the markdown of every edit. */
  onChange?: (next: string) => void;
  /** Editor preset of the editable body; the editor's own default (`base`) when omitted. */
  preset?: EditorPresetName;
  /** Focus entered (true) or left (false) the mounted editor; false is also reported when the editor leaves
   *  while focused. Never called for the viewer, the skeleton or the failure state. */
  onEditorFocusChange?: (focused: boolean) => void;
  /** Editor wiring (see DocumentProps): forwarded to the Editor only. */
  mode?: EditorMode;
  services?: EditorServices;
  onSave?: () => void | Promise<unknown>;
  changeDebounceMs?: number;
  onEscape?: () => void;
  /** Placeholder of the empty editor; the Editor's own default when omitted. */
  placeholder?: string;
  onEditorReady?: ComponentProps<EditorModule["Editor"]>["onEditorReady"];
  /** Attributes of the body root. */
  bodyProps?: DocumentBodyAttributes;
  /** Ref of the body root. */
  bodyRef?: Ref<HTMLDivElement>;
}

/** Idle deadline (ms) of the editor preload: it starts by then even when the browser never goes idle. */
const IDLE_PRELOAD_MS = 1500;
/** A click that moves more than this (px) between press and release is a scroll or a selection drag. */
const CLICK_SLOP_PX = 6;

/** Runs `task` when the browser is idle; without `requestIdleCallback` (Safari, jsdom) it runs at once. Returns the cancel function. */
function whenIdle(task: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(task, { timeout: IDLE_PRELOAD_MS });
    return () => window.cancelIdleCallback(id);
  }
  task();
  return () => {};
}

/** The viewer's root classes (editorSurface({ mode: "viewer" }), a heavy-editor import this module may not make);
 *  editable-body.test.tsx asserts both stay equal. */
const VIEWER_SURFACE = "ay-editor min-w-ay-0 break-words font-sans text-ay-lg text-ay-t2";

const nonSpace = (text: string) => text.replace(/\s/g, "").length;

/** Count of non-whitespace characters between the start of `root` and the point under (x, y), or null. */
function clickedTextOffset(root: HTMLElement, x: number, y: number): number | null {
  const doc = root.ownerDocument;
  let node: Node | null = null;
  let offset = 0;
  if (typeof doc.caretPositionFromPoint === "function") {
    const position = doc.caretPositionFromPoint(x, y);
    if (position) ({ offsetNode: node, offset } = position);
  } else if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(x, y);
    if (range) ({ startContainer: node, startOffset: offset } = range);
  }
  if (!node || !root.contains(node)) return null;
  const before = doc.createRange();
  before.setStart(root, 0);
  before.setEnd(node, offset);
  return nonSpace(before.toString());
}

/** The editor position after `offset` non-whitespace characters of text (the rendered text, ignoring block structure). */
// eslint-disable-next-line react-refresh/only-export-components -- exported for its unit test, not a component module
export function positionForTextOffset(editor: Pick<TiptapEditor, "state">, offset: number): number {
  let remaining = offset;
  let found: number | null = null;
  let last = 1;
  editor.state.doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (!node.isText || !node.text) return true;
    last = pos + node.text.length;
    const count = nonSpace(node.text);
    if (remaining > count) {
      remaining -= count;
      return true;
    }
    let seen = 0;
    let index = 0;
    for (; index < node.text.length && seen < remaining; index += 1) if (!/\s/.test(node.text[index])) seen += 1;
    found = pos + index;
    return false;
  });
  return found ?? last;
}

export function DocumentBody({
  value,
  kb,
  anchors,
  readOnly,
  onChange,
  preset,
  onEditorFocusChange,
  mode = "controlled",
  services,
  onSave,
  changeDebounceMs = CHANGE_DEBOUNCE_MS,
  onEscape,
  onEditorReady,
  placeholder,
  bodyProps,
  bodyRef,
}: DocumentBodyProps) {
  const editable = !readOnly && onChange !== undefined;
  const [state, setState] = useState<BodyState>({ status: "loading" });
  /** Failed loads of this body: the second one escalates Retry to a page reload. */
  const failures = useRef(0);
  // Editing focus is tracked only while the editor is mounted (loaded and editable): focus on Retry or on
  // the viewer is not editing. When the editor leaves (read-only, unmount, or a remount under a new image
  // policy key) a held focus is reported false, so the Document never keeps a stale "editing" flag (no blur
  // fires for a removed element).
  const tracking = editable && state.status === "ready";
  // The kb preset owns the image view (attachments) and ignores `images`: "trusted" keeps its key stable.
  const images = (preset ?? DEFAULT_EDITOR_PRESET) === "kb" ? "trusted" : imagePolicy(kb, anchors);
  const focused = useRef(false);
  const reportFocus = useRef(onEditorFocusChange);
  useEffect(() => {
    reportFocus.current = onEditorFocusChange;
  });
  const setFocused = (next: boolean) => {
    if (focused.current === next) return;
    focused.current = next;
    reportFocus.current?.(next);
  };
  useEffect(() => {
    if (!tracking) return undefined;
    return () => {
      if (!focused.current) return;
      focused.current = false;
      reportFocus.current?.(false);
    };
  }, [tracking, images]);

  const mounted = useRef(true);
  const attempt = useRef(0);
  const [epoch, setEpoch] = useState(0);
  const started = useRef(false);
  const [clickOffset, setClickOffset] = useState<number | null>(null);
  /** A pointer-down waiting for its pointer-up: the caret is committed only for a click that did not move. */
  const press = useRef<{ x: number; y: number; offset: number } | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Starts (once per attempt) the shared import of the editor chunk. */
  const load = useCallback(() => {
    if (started.current) return;
    started.current = true;
    const mine = attempt.current;
    loadEditorChunk().then(
      (editor) => {
        if (mounted.current && attempt.current === mine) setState({ status: "ready", editor });
      },
      (error: unknown) => {
        if (!mounted.current || attempt.current !== mine) return;
        failures.current += 1;
        // A caret waiting for an editor that will not come must not fire on a later one.
        press.current = null;
        setClickOffset(null);
        setState({ status: "failed", error, failures: failures.current });
      },
    );
  }, []);

  // A read-only body needs the chunk for its viewer right away; an editable one preloads on idle (or on intent).
  useEffect(() => {
    if (!editable) {
      load();
      return undefined;
    }
    return whenIdle(load);
  }, [editable, load]);

  const intent = editable && state.status === "loading" ? load : undefined;
  const waiting = editable && state.status === "loading";
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!waiting || event.button > 0) return;
    const offset = clickedTextOffset(event.currentTarget, event.clientX, event.clientY);
    press.current = offset === null ? null : { x: event.clientX, y: event.clientY, offset };
    load();
  };
  // Movement beyond a few px (a scroll or a selection drag) or a cancel drops the press: it must not steal focus.
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const down = press.current;
    if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > CLICK_SLOP_PX) press.current = null;
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const down = press.current;
    press.current = null;
    if (!down || !waiting) return;
    if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > CLICK_SLOP_PX) return;
    setClickOffset(down.offset);
  };
  const onPointerCancel = () => {
    press.current = null;
  };

  // The caret goes where the person clicked, once the editor exists (one shot).
  const placeCaret = (editor: TiptapEditor) => {
    setClickOffset(null);
    if (clickOffset === null || editor.isDestroyed) return;
    editor.commands.setTextSelection(positionForTextOffset(editor, clickOffset));
    editor.commands.focus();
  };

  const retry = () => {
    setState({ status: "loading" });
    attempt.current += 1;
    setEpoch(attempt.current);
    started.current = false;
    load();
  };

  // A read-only body's viewer: one lazy component of the editor chunk's own MarkdownViewer, used while the chunk
  // loads AND once it has loaded, so the swap never remounts it (no second bind, no flash). A failed import resolves
  // to the plain text; the `failed` state below replaces it at once. One component per attempt (lazy keeps a failure).
  const ReadOnlyViewer = useMemo(
    () =>
      lazy(() =>
        loadEditorChunk().then(
          (chunk) => ({ default: chunk.MarkdownViewer }),
          () => ({ default: ({ content }: ViewerProps) => <p className="m-ay-0 whitespace-pre-wrap">{content}</p> }),
        ),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one lazy per load attempt
    [epoch],
  );
  const loadingStandIn = (
    <div data-ay-editor="viewer-loading" className={VIEWER_SURFACE}>
      <p className="m-ay-0 whitespace-pre-wrap">{value}</p>
    </div>
  );

  let content;
  if (!editable && state.status !== "failed") {
    content = (
      <Suspense fallback={loadingStandIn}>
        <ReadOnlyViewer content={value} {...viewerPolicy(kb, anchors)} />
      </Suspense>
    );
  } else if (state.status === "ready") {
    const { Editor } = state.editor;
    content = (
      // Keyed by the image policy and the preset: the editor builds its extension list once, at mount.
      <Editor
        key={`${images}:${preset ?? DEFAULT_EDITOR_PRESET}`}
        value={value}
        mode={mode}
        preset={preset ?? DEFAULT_EDITOR_PRESET}
        services={services}
        images={images}
        onChange={onChange}
        onSave={onSave ? async () => void (await onSave()) : FLUSH_ONLY}
        changeDebounceMs={changeDebounceMs}
        onEscape={onEscape}
        onEditorReady={
          // Passed through untouched unless a click is waiting for its caret.
          clickOffset === null
            ? onEditorReady
            : (ready) => {
                onEditorReady?.(ready);
                placeCaret(ready);
              }
        }
        placeholder={placeholder}
      />
    );
  } else if (state.status === "failed") {
    // After a failed re-import the action is Reload (ChunkFailure: the chunk is gone after a deploy).
    content = (
      <div className="flex flex-col gap-ay-12">
        <ChunkFailure error={state.error} failures={state.failures} onRetry={retry} />
        <p className="m-ay-0 whitespace-pre-wrap break-words text-ay-base text-ay-t2">{value}</p>
      </div>
    );
  } else {
    // An editable body shows the real viewer from the viewer's own chunk (lighter than the editor's, so the editor
    // preload stays on idle) until the editor replaces it; same root classes, no layout shift on the swap.
    content = (
      <Suspense fallback={loadingStandIn}>
        <LazyMarkdownViewer content={value} {...viewerPolicy(kb, anchors)} />
      </Suspense>
    );
  }

  return (
    <div
      {...safeBodyAttributes(bodyProps)}
      ref={bodyRef}
      data-part="body"
      data-editor-chunk={state.status === "ready" ? state.editor.EDITOR_CHUNK_MARKER : undefined}
      aria-busy={state.status === "loading"}
      className="min-w-ay-0"
      onPointerEnter={intent}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onTouchStart={intent}
      onFocus={tracking ? () => setFocused(true) : (intent ?? undefined)}
      onBlur={
        tracking
          ? (event) => {
              // Moves inside the body, or into a floating control of the editor (portaled to document.body: code
              // language input, table buttons, handle, block/slash/bubble menus), keep the editing focus.
              const next = event.relatedTarget as Node | null;
              if (!event.currentTarget.contains(next) && !isEditorFloatingControl(next)) setFocused(false);
            }
          : undefined
      }
    >
      {content}
    </div>
  );
}
