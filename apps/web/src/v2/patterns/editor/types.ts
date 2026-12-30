import type { AnyExtension } from "@tiptap/core";
import type { Editor as TiptapEditor } from "@tiptap/react";
import type { ReactNode } from "react";

import type { AnchorRenderOptions } from "@/lib/markdown-anchors";
import type { KbRenderOptions } from "@/components/kb/editor/sanitize";
import type { UserError } from "@v2/ui";

import type { EditorPresetName } from "./presets";

// Editor pattern types (ALY-73.13; BR-02, D-01, D-07). Type-only module: it loads nothing at runtime
// (type imports of the KB sanitize and markdown-anchors modules are erased), so the barrel can export it.

/** Editor presets (the names live in presets.ts, the registry in presets/registry.ts): `base` is the default. */
export type EditorPreset = EditorPresetName;
export type { EditorPresetName };

/** Colour mode of a Mermaid diagram (Mermaid has a light and a dark theme only). */
export type MermaidTheme = "light" | "dark";

/** What the viewer needs from an attachment resolver: a signed URL by attachment id (structurally the KB resolver). */
export interface ViewerAttachmentResolver {
  url: (id: string, options?: { fresh?: boolean }) => Promise<string>;
}

/**
 * Binds the sanitized `data-kb-attachment*` placeholders of a rendered root to the resolver (lazy signed images,
 * file buttons) and returns the cleanup. The binding logic lives with the data layer (the KB screens inject
 * `bindKbAttachments` of lib/kb-attachments): a pattern cannot import it (BR-01).
 */
export type ViewerAttachmentBinder = (
  root: HTMLElement,
  resolver: ViewerAttachmentResolver,
  options: { onFileError?: () => void },
) => () => void;

/** KB content policy of the viewer (the `kb` page policy: no raw HTML, D-08 targets only, no remote images). */
export interface ViewerKb extends KbRenderOptions {
  /**
   * Click on a `kb-page:` link (default navigation is prevented when set). The short id and fragment are
   * re-validated, but they come from document content: treat them as untrusted input.
   */
  onPageNavigate?: (shortId: string, fragment: string | null) => void;
  /** Signed-URL resolver of the page. Without it (or without `bindAttachments`) attachments stay inert alt text. */
  attachments?: ViewerAttachmentResolver;
  /** Injected binder for `attachments` (see ViewerAttachmentBinder). */
  bindAttachments?: ViewerAttachmentBinder;
  /** A file link could not be opened. */
  onAttachmentError?: () => void;
}

/** Spec anchors rendering of the viewer (trusted content only): `[AC-03]` chips, clarification marks. */
export interface ViewerAnchors extends AnchorRenderOptions {
  onAnchorClick?: (id: string, el: HTMLElement) => void;
  onAnchorHover?: (id: string | null, el: HTMLElement | null) => void;
}

export interface MarkdownViewerProps {
  /** Markdown source. */
  content: string;
  className?: string;
  /** KB page policy; `{}` is the strict policy, which is also the default when `kb`, `anchors` and `trusted` are all
   *  omitted. Wins over `anchors` and `trusted`. */
  kb?: ViewerKb;
  /** Spec anchors (trusted content: spec bodies). Ignored under a `kb` policy. Selects the trusted rendering
   *  (marked + DOMPurify) with the anchor chips. */
  anchors?: ViewerAnchors;
  /** Explicit opt-in to the historical trusted rendering (marked + DOMPurify, as the v1 viewer): trusted content
   *  only (spec bodies). Default false: without `kb`, `anchors` or `trusted` the viewer is strict, as `kb={{}}`. */
  trusted?: boolean;
  /** Diagram colour mode; default: the page theme (`data-theme` of the document element). */
  theme?: MermaidTheme;
  /** Shown for empty content. */
  emptyText?: string;
}

export type EditorAttachmentKind = "image" | "file";

/** Result of the client-side check of a file (a plain shape, structurally the KB `validateKbAttachmentFile`). */
export interface EditorAttachmentValidation {
  ok: boolean;
  /** Set when `ok`. */
  kind?: EditorAttachmentKind;
  /** Set when not `ok`: `type`, `imageSize`, `fileSize` or `empty` for the KB adapter (the caller maps it to copy). */
  reason?: string;
}

/**
 * The attachments the kb preset needs from the data layer (BR-01: a pattern never imports `lib/kb-attachments`).
 * The KB screens adapt it from `lib/kb-attachments` for one page: `validate` = `validateKbAttachmentFile`,
 * `upload` = `uploadKbAttachment(pageId, ...)` mapped to `{ id: attachment.id, kind }`, `isAborted` = `isKbUploadAborted`,
 * `accept` = `KB_IMAGE_MIME_TYPES` / `KB_FILE_MIME_TYPES`, `label` = `kbAttachmentLabel`, `ref` = `kbAttachmentRef`,
 * `openAttachment` = `openKbAttachment(resolver, id, { onFileError })` that rejects on failure.
 */
export interface EditorAttachmentsService {
  validate: (file: File) => EditorAttachmentValidation;
  /** Uploads one file; rejects on failure. A cancel aborts `signal` (the promise may reject or resolve, the result is then ignored). */
  upload: (
    file: File,
    options: { signal: AbortSignal; onProgress?: (fraction: number) => void },
  ) => Promise<{ id: string; kind: EditorAttachmentKind }>;
  /** True for the rejection of a cancelled upload (no message is shown). Default: never (the signal decides). */
  isAborted?: (error: unknown) => boolean;
  /** MIME types the picker offers per kind. */
  accept: { image: readonly string[]; file: readonly string[] };
  /** Alt text / link text of an uploaded file (text only, cleaned): `fallback` when nothing printable is left. */
  label: (filename: string, fallback: string) => string;
  /** Reference written to the document for an attachment. Default `kb-attachment:<id>`. */
  ref?: (id: string) => string;
  /** Opens an attachment (a fresh signed URL in a new tab). Rejects when it cannot be opened. */
  openAttachment: (id: string) => Promise<void>;
}

/** What went wrong with an attachment; the caller maps it to feedback with its own `toUserError`/copy (never raw strings here). */
export type EditorAttachmentIssue =
  | { type: "rejected"; file: File; reason: string }
  | { type: "upload"; file: File; error: unknown }
  | { type: "open"; id: string; error: unknown };

/** One result of the `[[` page picker. */
export interface EditorPageHit {
  shortId: string;
  title: string;
  /** Heading titles from the page root to the matched section (the last one becomes the link fragment). */
  headingPath?: readonly string[];
  /** A personal note: linking it from a shared page asks for confirmation first. */
  personal?: boolean;
}

/** What the Editor needs from the outside; every field is optional and injected by the screen (BR-01: a pattern never imports a service).
 *  The extensions of a preset are built ONCE at mount: a service read by an extension is the one passed at mount,
 *  so callbacks must be stable (or read a ref) and `canWrite` may be a function to follow a live value. */
export interface EditorServices {
  /**
   * Uploads an image file and resolves its final URL. Without it images are NOT uploaded: a pasted or dropped file
   * is ignored (default prevented, nothing inserted); a resolved `data:` URL is refused. Never base64.
   * (Base preset. The kb preset uploads through `attachments` instead.)
   */
  upload?: (file: File) => Promise<string>;
  /** An upload failed (or resolved a refused URL); the preview was removed. The caller shows its own `toUserError` feedback. */
  onUploadError?: (file: File, error: unknown) => void;
  /** Signed-URL resolver of the page's attachments (kb preset: lazy images of the editor). */
  resolver?: ViewerAttachmentResolver;
  /** Binder of the attachment placeholders (viewer only). */
  bindAttachments?: ViewerAttachmentBinder;
  /** The viewer may write (kb preset). A function is read at every use. Default true. */
  canWrite?: boolean | (() => boolean);
  /** Href of a `kb-page:` link (viewer only). */
  pageHref?: (shortId: string, fragment: string | null) => string;
  /** Click on a `kb-page:` link (viewer only). */
  onPageNavigate?: (shortId: string, fragment: string | null) => void;
  /** kb preset: upload, validation and opening of attachments. Without it the image and file slash items are absent. */
  attachments?: EditorAttachmentsService;
  /** kb preset: an attachment was refused, failed to upload or could not be opened. */
  onAttachmentError?: (issue: EditorAttachmentIssue) => void;
  /** kb preset: page search of the `[[` picker. Aborted (`signal`) when the query changes or the picker closes. */
  searchPages?: (query: string, options: { signal: AbortSignal }) => Promise<readonly EditorPageHit[]>;
  /** kb preset: pages known without a request (e.g. cached tree titles), shown before and with the search results. */
  localPages?: (query: string) => readonly EditorPageHit[];
  /** kb preset: `toUserError` of the caller, to show a failed page search with `ErrorState`. */
  describeError?: (error: unknown) => UserError;
  /** kb preset: the edited page is in a personal space (no confirmation to link a personal note). */
  hostPersonal?: boolean;
  /** kb preset: `url_path` of the page, for "Copy link to heading" in the block menu. */
  urlPath?: string;
}

/** `controlled`: an outside `value` is applied when the editor is idle (Document); `uncontrolled`: seeded once from `value`, never echoed. */
export type EditorMode = "controlled" | "uncontrolled";

/** `data-*` attributes forwarded to the content root (e.g. `data-kb-page-content`). */
export type EditorDataAttributes = { [K in `data-${string}`]?: string | number | boolean | undefined };

/** Image rendering: "strict" = inert alt text (role img), never an <img>, nothing fetched; "trusted" = stock <img> for an
 *  address of the app or the API, inert for every other host (ALY-368). */
export type EditorImages = "strict" | "trusted";

export interface EditorOwnProps {
  /** Markdown. Controlled mode: the document; uncontrolled: the seed (read once). */
  value: string;
  mode?: EditorMode;
  /** Markdown after every edit (through the stable serializer), coalesced by `changeDebounceMs`. */
  onChange?: (markdown: string) => void;
  /** Cmd/Ctrl+S: the pending change is flushed through `onChange` first. A rejection is the caller's to report. */
  onSave?: (markdown: string) => void | Promise<void>;
  /** Coalesces `onChange`; the pending value is flushed on blur, Esc, Cmd/Ctrl+S and unmount. Default 0 (every edit). */
  changeDebounceMs?: number;
  readOnly?: boolean;
  preset?: EditorPresetName;
  /**
   * Image rendering, read at mount (a Document keys the editor by it). Default "strict": images render as inert
   * alt text (role img), no <img> is created, so opening content never fetches a remote or data: src; the node
   * stays and the markdown round-trips. "trusted" keeps the stock <img> (allowBase64 false; own addresses only) for trusted content
   * only (spec bodies with anchors, kb="default"). Ignored by the `kb` preset (its attachments view is the only
   * image view).
   */
  images?: EditorImages;
  services?: EditorServices;
  /** Esc inside the editor (after the pending change was flushed). */
  onEscape?: () => void;
  /** Called with the live editor once it exists. */
  onEditorReady?: (editor: TiptapEditor) => void;
  placeholder?: string;
  className?: string;
  /** Caret at the end on mount, guarded against a surrounding container stealing the focus. */
  autoFocus?: boolean;
  /** Accessible name of the editing area. */
  "aria-label"?: string;
  /** Slot of the menus (slash, bubble, block; ALY-73.16): receives the live editor, rendered inside the content root. */
  menus?: (editor: TiptapEditor) => ReactNode;
  /** Extra TipTap extensions appended once to the preset's (the menus' plugins). Read at mount. */
  extensions?: AnyExtension[];
}

export type EditorProps = EditorOwnProps & EditorDataAttributes;
