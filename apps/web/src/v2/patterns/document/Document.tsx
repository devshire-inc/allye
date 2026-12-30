import { cva } from "class-variance-authority";
import { forwardRef, useState, type HTMLAttributes, type ReactNode, type Ref, type UIEventHandler } from "react";

import { useMediaQuery } from "@/hooks/use-media-query";
import { PixelIcon } from "@v2/assets";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { DotGrid, type UserError } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import type { EditorMode, EditorPresetName, EditorServices } from "../editor";
import { PropertyPill, type PropertyItem, type ReadOnlyPropertyItem } from "../property-panel";
import { DocumentBody, type DocumentBodyAttributes, type DocumentBodyProps, type DocumentViewerAnchors, type DocumentViewerKb } from "./DocumentBody";
import { DocumentDock } from "./DocumentDock";
import { DocumentTitle } from "./DocumentTitle";
import type { DocumentCover, DocumentDockAction, DocumentIcon } from "./types";

// Document (ALY-70.1, AC-01, AC-03, BR-07, D-06, D-07): the KB note / spec document layout. Presentational
// (D-03): props in, intents out. Prototype KB-Note, P-Spec, P-Task (desktop) and KB-Mobile-Note, PM-Spec,
// PM-Task (mobile):
// - Root: fills its parent's height and scrolls its own content (prototype main > absolute inset-0
//   overflow-y-auto); the floating dock is anchored to the root, outside the scroll region (AC-03). The
//   scroller is its own stacking context and the dock sits above it (z-10), so sticky bars inside the body
//   never cover the dock; with a dock, scroll-padding-bottom equals the body clearance, so an element
//   scrolled into view (focus, find) is never hidden under the dock.
// - Cover strip: 76 / 104 high, as background, b2 dot grid 16 / 14, b bottom border (desktop); the caller's
//   bar sits at top 12, left/right 20 (mobile top 48, left/right 12).
// - Column: 720 centered (desktop), 0 20 padding (mobile); gap 16 / 14; bottom clearance 120 under the dock.
// - Icon tile: 56 / 48, margin-top -24 / -20, radius 14 / 13, p background, b2 border, shadow 0 10px 30px
//   (mobile 0 8px 20px), mono 700 accent text (20/15/14 desktop, 14/13 mobile).
// - Title: mono with the accent `_` (DocumentTitle). Property pills: PropertyPill (contract C4), wrapping
//   row gap 8 (desktop), one scrolling row bleeding to the screen edges (mobile; `wrapProperties` makes it wrap, ALY-175).
// - Body: DocumentBody: the lazy MarkdownViewer (strict content policy by default), or, with `onChange` and
//   not `readOnly`, the lazy v2 Editor from the same chunk (ALY-73.17), with the `preset` prop (default
//   `base`; the `kb` preset of ALY-73.18 adds page links and attachments). Rise entry on the column.
// - Mobile editing (KB-Mobile-Note): while the body editor has focus below md, the dock is not rendered:
//   the editor's own floating controls take its place. The body clearance and scroll padding stay, so
//   nothing jumps when the dock comes back on blur. Focus is tracked on the body wrapper (focus and blur
//   bubble from the editor and its menus; moves inside the body keep it).
// Normalized (D-06 deviation 1): titles KB-Note 34, P-Spec 30, P-Task 28 -> 32 (4xl) and mobile 22 / 21
// (PM-Task) -> 20 (2xl), mobile line-height 1.25 -> 1.35 (the 2xl step); desktop dot tile 16 -> 14 (DotGrid
// steps 14 / 24); mobile cover border: KB-Mobile-Note draws one, PM-Spec and PM-Task (the majority) do not
// -> none on mobile; radius 14 -> 16 and 13 -> 12; tile shadows -> float / sm recipes; tile text 20/15/14 ->
// lg (16), 14/13 -> base (14); gap 18 (P-Task) -> 16; mobile tile margin -24 (KB) -> -20; body clearance 150
// (KB mobile) -> 120 and, without a dock, 40 (KB-Note) / 80 (P-Task) -> 40; dock z-index 8 (P-Spec) / 5
// (KB-Mobile-Note) / none (KB-Note) -> z-10 over an isolated scroller. Dropped: the editable h1 inset of
// KB-Mobile-Note (padding 2 4, margin-left -4). A 20 gutter keeps the 720 column off the edges below 760.
// Read-only (`readOnly`): no edit affordance anywhere: the title is a heading, every property renders as a
// plain Pill (editable items included) and the body has no edit hook.

/** Title size of each layout (MonoTitle steps). */
const TITLE_SIZE = { desktop: "4xl", mobile: "2xl" } as const;
/** PixelIcon size of a glyph icon in the tile (no prototype glyph: the tile's text weight). */
const TILE_ICON_SIZE = { desktop: 24, mobile: 20 } as const;
/** DotGrid step of the cover strip (prototype 16 desktop, 14 mobile). */
const COVER_DOT_GRID = 14 as const;

// overflow-x-hidden (ALY-175 BR-01): nothing in the cover or body may widen the scroller and drag the page sideways.
const scroller = cva("absolute inset-0 isolate overflow-y-auto overflow-x-hidden", {
  variants: { dock: { shown: "scroll-pb-ay-dock-clear", none: "" } },
});

const cover = cva("relative shrink-0 bg-ay-as", {
  variants: { layout: { desktop: "h-ay-cover border-b border-ay-b", mobile: "h-ay-cover-mobile" } },
});

const coverBar = cva("absolute flex items-center gap-ay-8", {
  variants: {
    layout: { desktop: "inset-x-ay-20 top-ay-12", mobile: "inset-x-ay-12 top-ay-cover-bar-mobile" },
  },
});

const column = cva("relative flex animate-ay-rise flex-col px-ay-20", {
  variants: {
    layout: { desktop: "mx-auto box-content max-w-ay-doc gap-ay-16", mobile: "gap-ay-14" },
    dock: { shown: "pb-ay-dock-clear", none: "pb-ay-40" },
  },
});

const tile = cva(
  "relative flex shrink-0 items-center justify-center self-start border border-ay-b2 bg-ay-p font-mono font-bold text-ay-a",
  {
    variants: {
      layout: {
        desktop: "-mt-ay-24 size-ay-tile rounded-ay-16 text-ay-lg shadow-ay-float",
        mobile: "-mt-ay-20 size-ay-tile-mobile rounded-ay-12 text-ay-base shadow-ay-sm",
      },
    },
  },
);

const pills = cva("flex gap-ay-8", {
  variants: {
    layout: {
      desktop: "flex-wrap",
      mobile: "hide-scrollbar -mx-ay-20 -my-ay-4 overflow-x-auto px-ay-20 py-ay-4",
      // Opt-in (`wrapProperties`, ALY-175 BR-05): the mobile row wraps instead of scrolling, so no pill is clipped without a cue.
      wrapped: "flex-wrap",
    },
  },
});

/**
 * Props of the Document pattern.
 *
 * Layout contract:
 * - The parent must give the Document a definite height (e.g. `flex-1 min-h-0` in a flex column, or
 *   `h-dvh`): the root is `h-full` and scrolls its own content, with the dock anchored to it.
 * - `ref` is the root element (not the scroller); `onScroll` is forwarded to the scrolling region.
 * - The export name `Document` shadows the DOM `Document` type in the importing module: alias it on
 *   import (`import { Document as DocumentView } from "@v2/patterns"`) where the DOM type is needed.
 * - Key the Document by the entity id when switching entities (each PropertyPill's in-flight save tracker
 *   lives in the pill); pass one owner per property.
 */
export interface DocumentProps
  extends Omit<HTMLAttributes<HTMLDivElement>, "title" | "onChange" | "onScroll" | "children" | "dangerouslySetInnerHTML"> {
  title: string;
  /** Present (and not `readOnly`) = the title is editable; receives every change. */
  onTitleChange?: (next: string) => void;
  /** Accessible name of the editable title (default "Title"). */
  titleLabel?: string;
  /** The tile overlapping the cover strip. */
  icon: DocumentIcon;
  cover?: DocumentCover;
  /** Property pills (contract C4): editable ones open PropertyPanel popovers, unless `readOnly`. */
  properties?: readonly PropertyItem[];
  /** Mobile: wrap the property pills onto several rows instead of one scrolling row (default false: the prototype row). */
  wrapProperties?: boolean;
  /** The caller's `UserError` for the last rejected property save (toUserError), shown only in the popover
   *  whose save failed. */
  error?: UserError;
  /** Markdown body. */
  value: string;
  /**
   * Content policy of the body. Omitted (and no `anchors`) = STRICT:
   * - viewer: the strict KB policy (`kb: {}`: raw HTML as text, no remote images, only http(s)/mailto/#
   *   links with forced rel/target, hardened Mermaid). Safe for untrusted text, but it has no `pageHref`,
   *   so `kb-page:` links are not routed: KB screens must pass their page policy (pageHref, onPageNavigate,
   *   attachments).
   * - editor: images render as inert alt text, never an <img> (no remote fetch); the markdown keeps them.
   *   Raw HTML is never parsed (the editor's `html: false`, in every mode).
   * A KB page policy object is strict for images too. "default" opts into the historical rendering of both
   * (viewer sanitizer, editor <img>): trusted content only (spec bodies). Wins over `anchors`.
   * A KB policy sets how the viewer renders and how the editor shows images; the KB editing behaviour itself
   * (page links, attachments, link policy) is the `kb` `preset` (ALY-73.18).
   */
  kb?: DocumentViewerKb | "default";
  /** Spec anchors rendering (MarkdownViewer `anchors`), used in place of the strict default; like
   *  kb="default" it is the historical rendering (viewer sanitizer, editor <img>): trusted content only
   *  (spec bodies). */
  anchors?: DocumentViewerAnchors;
  /**
   * Present (and not `readOnly`) = the body is the v2 Editor (lazy, same chunk as the viewer) in the editor
   * `preset` (default `base`: blocks, slash menu, bubble menu, drag handle, live Mermaid blocks), always
   * editing, with a stable markdown round-trip (anchors stay verbatim) and the image policy of `kb`.
   * - Receives the markdown of every edit, coalesced per typing pause (300 ms); pending edits are flushed
   *   on blur, Esc, Cmd/Ctrl+S and unmount (also when the Document turns read-only).
   * - The markdown is the Editor's own, byte for byte: stable (anchors verbatim, alternating bullet markers) and
   *   it keeps the final-newline convention of the loaded text (the editor's kb fidelity layer, every preset):
   *   a `value` loaded without a trailing newline is reported without one ("Body" -> "Body one"), one loaded
   *   with it (or empty) is reported with exactly one ("Body\n" -> "Body one\n"); empty content is "". Do not
   *   compare it with `value` byte for byte: normalize or compare for changes only.
   * - Cmd/Ctrl+S is that flush only: persist from `onChange`. Pressed in the title or properties it only
   *   suppresses the browser's save dialog (nothing is pending there). Callers coalesce and serialize their saves
   *   (one in-flight mutation, the latest value wins, e.g. a mutation queue) and the server validates the
   *   size: the Document neither throttles saves nor limits the length.
   * - Controlled: `value` must reflect what `onChange` reported (an Esc on a menu control reverts the
   *   editor to `value`, dropping edits `value` does not hold).
   * - Key the Document by the document id: the editor keeps its own state across `value` changes.
   * - The `base` preset has no KB link policy and no KB document guards (spec and epic bodies keep relative
   *   links and remote images in the Markdown); KB pages use the `kb` preset (ALY-73.18).
   */
  onChange?: (next: string) => void;
  /** Editor preset of the editable body (additive; default `base`: blocks, slash, bubble menu, drag handle; `kb`:
   *  page links and attachments, which need `services`). Under `kb` the preset's attachments image view is the only
   *  image view: the Document's strict images are not applied, whatever `kb` is. */
  preset?: EditorPresetName;
  /** Services of the editor (kb preset: attachments, resolver, searchPages, ...), forwarded to the Editor, which reads
   *  them once at mount. The read-only viewer does not read them: its page policy is `kb` (pageHref, onPageNavigate,
   *  attachments, bindAttachments), so a KB screen passes both. */
  services?: EditorServices;
  /**
   * `controlled` (default): an outside `value` is applied when the editor is idle. `uncontrolled`: `value` seeds the
   * editor once and is never echoed (a KB session owns the text); key the Document by the page id (and by the session
   * when it restarts), because a new `value` is ignored.
   */
  mode?: EditorMode;
  /**
   * Cmd/Ctrl+S in the editor: called AFTER the pending change was flushed through `onChange` (KB: `session.flushNow()`).
   * Omitted = flush only. A rejection is swallowed by the editor: the caller reports it.
   */
  onSave?: () => void | Promise<unknown>;
  /** Coalescing of `onChange` in ms (default 300; a caller that debounces itself passes 0). */
  changeDebounceMs?: number;
  /** Esc inside the editor, after the pending change was flushed. */
  onEscape?: () => void;
  /** Placeholder shown by the empty editor (editable body only); default: the Editor's own "Start typing...". */
  placeholder?: string;
  /** Called with the live TipTap editor once it exists. */
  onEditorReady?: DocumentBodyProps["onEditorReady"];
  /**
   * No edit affordance at all (title, properties, body). Default false.
   */
  readOnly?: boolean;
  /** The floating dock; omitted or empty = no dock. */
  dockActions?: readonly DocumentDockAction[];
  /** Accessible name of the dock toolbar (default "Panels", as in the prototype). */
  dockLabel?: string;
  /**
   * Content rendered inside the doc column directly below the body (after the last block, before the bottom
   * clearance), with the column's gutter and no wrapper of its own; in read-only and editable mode alike.
   * Omitted = no extra DOM.
   */
  footer?: ReactNode;
  /** Rendered in the doc column right above the body (conflict or recovery panels); no wrapper of its own. */
  bodyBefore?: ReactNode;
  /** Rendered in the doc column right below the body, above `footer`; no wrapper of its own. */
  bodyAfter?: ReactNode;
  /**
   * Attributes of the element that wraps the body (the viewer or editor root a KB screen queries for its outline,
   * heading ids and fragment scroll): `data-*`, `role` and `aria-*` only (anything else is dropped). The Document's
   * own `data-part`, `aria-busy` and `data-editor-chunk` win.
   */
  bodyProps?: DocumentBodyAttributes;
  /** Ref of that body wrapper (set in editable and read-only mode alike). */
  bodyRef?: Ref<HTMLDivElement>;
  /** Scroll events of the scrolling region (the root itself never scrolls). */
  onScroll?: UIEventHandler<HTMLDivElement>;
}

function asReadOnly(property: PropertyItem): ReadOnlyPropertyItem {
  if (property.editable === false) return property;
  const { id, label, value, tone, icon } = property;
  return { id, label, value, tone, icon, editable: false };
}

export const Document = forwardRef<HTMLDivElement, DocumentProps>(function Document(
  {
    title,
    onTitleChange,
    titleLabel = "Title",
    icon,
    cover: coverProps,
    properties = [],
    wrapProperties = false,
    error,
    value,
    kb,
    anchors,
    onChange,
    preset,
    readOnly = false,
    dockActions = [],
    dockLabel = "Panels",
    onScroll,
    footer,
    bodyBefore,
    bodyAfter,
    bodyProps,
    bodyRef,
    services,
    mode,
    onSave,
    changeDebounceMs,
    onEscape,
    onEditorReady,
    placeholder,
    className,
    ...rest
  },
  ref,
) {
  const layout = useMediaQuery(MD_MEDIA_QUERY) ? "desktop" : "mobile";
  const shown = readOnly ? properties.map(asReadOnly) : properties;
  const dock = dockActions.length > 0 ? "shown" : "none";
  const [editorFocused, setEditorFocused] = useState(false);
  // KB-Mobile-Note: the editor's mobile format bar replaces the dock while the body editor has focus.
  const bodyEditable = !readOnly && onChange !== undefined;
  const dockHidden = layout === "mobile" && bodyEditable && editorFocused;
  return (
    // `isolate`: the dock's z-10 and the scroller's own stacking context stay local to the Document.
    <div
      ref={ref}
      {...rest}
      className={cn("relative isolate h-full overflow-hidden", className)}
      onKeyDown={(event) => {
        rest.onKeyDown?.(event);
        // Cmd/Ctrl+S in the title or properties: the browser's save dialog is never wanted in an editable
        // Document. Nothing to flush (the editor flushes on blur; the title reports every keystroke), so this is
        // not a save. The body editor handles its own Cmd/Ctrl+S (it already prevented the default).
        if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "s" || event.defaultPrevented) return;
        if (bodyEditable || (!readOnly && onTitleChange)) event.preventDefault();
      }}
    >
      <div data-part="scroll" onScroll={onScroll} className={scroller({ dock })}>
        <div data-part="cover" className={cover({ layout })}>
          <DotGrid size={COVER_DOT_GRID} tone="b2" />
          {coverProps?.bar ? (
            <div data-part="cover-bar" className={coverBar({ layout })}>
              {coverProps.bar}
            </div>
          ) : null}
        </div>
        <article data-part="column" className={column({ layout, dock })}>
          <span data-part="tile" aria-hidden="true" className={tile({ layout })}>
            {"glyph" in icon ? <PixelIcon name={icon.glyph} size={TILE_ICON_SIZE[layout]} /> : icon.text}
          </span>
          <DocumentTitle
            title={title}
            onTitleChange={readOnly ? undefined : onTitleChange}
            label={titleLabel}
            size={TITLE_SIZE[layout]}
          />
          {shown.length > 0 ? (
            <div role="group" aria-label="Properties" data-part="properties" className={pills({ layout: layout === "mobile" && wrapProperties ? "wrapped" : layout })}>
              {shown.map((property) => (
                <PropertyPill key={property.id} property={property} error={error} />
              ))}
            </div>
          ) : null}
          {bodyBefore}
          <DocumentBody
            value={value}
            kb={kb}
            anchors={anchors}
            readOnly={readOnly}
            onChange={onChange}
            preset={preset}
            services={services}
            mode={mode}
            onSave={onSave}
            changeDebounceMs={changeDebounceMs}
            onEscape={onEscape}
            onEditorReady={onEditorReady}
            placeholder={placeholder}
            bodyProps={bodyProps}
            bodyRef={bodyRef}
            onEditorFocusChange={setEditorFocused}
          />
          {bodyAfter}
          {footer}
        </article>
      </div>
      {dock === "shown" && !dockHidden ? <DocumentDock actions={dockActions} label={dockLabel} layout={layout} /> : null}
    </div>
  );
});
