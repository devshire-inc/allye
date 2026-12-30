import DOMPurify from "dompurify";
import { Marked } from "marked";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";

import { cn } from "@v2/ui/cn";

import { parseKbNavTarget, renderKbMarkdown, type KbRenderResult } from "@/components/kb/editor/sanitize";
import { KB_MERMAID_MAX_EDGES, KB_MERMAID_MAX_TEXT_SIZE, extractMermaidBlocks } from "@/components/ui/mermaid-block";
import { ANCHOR_SANITIZE_ATTRS, renderMarkdownWithAnchors, type AnchorRenderOptions } from "@/lib/markdown-anchors";
import { parseManagedImageRef } from "@/lib/managed-image-ref";
import { blockRemoteResources } from "@/lib/remote-images";

import { MermaidView } from "../mermaid/MermaidView";
import { editorSurface } from "../styles/editor-classes";
import type { MarkdownViewerProps, ViewerAnchors } from "../types";

import { useManagedImages } from "./managed-images";

import "../styles/editor.css";

// v2 Markdown viewer (ALY-73.13, ALY-73.24; AC-02, AC-09, BR-02, BR-09, NFR-01, D-01). A new implementation (the v1
// MarkdownViewer is visual and frozen); only the non-visual logic is shared, by name. STRICT BY DEFAULT: with
// none of `kb`, `anchors` or `trusted` the viewer renders exactly as `kb={{}}`. Three policies, as DocumentBody
// maps them (viewerPolicy):
// - `kb` (an object; `{}` is the STRICT policy, and also what you get with no props): renderKbMarkdown of the KB sanitize module (markdown-it, no raw
//   HTML as elements, D-08 link targets, no remote images, ```mermaid fences as slots) filled by the v2
//   MermaidView through portals, hardened. In-app page links go to `onPageNavigate` (modified clicks stay with
//   the browser); `attachments` + `bindAttachments` make attachment images lazy. `managedImages` (ALY-334, default off)
//   shows images of exactly `/api/storage/<uuid>` through the shell's ManagedImagesProvider instead.
// - `anchors` (without `kb`): spec content. marked + the anchors renderer + DOMPurify; class and style attributes
//   are forbidden (the chips are styled by data attributes: data-anchor, data-deprecated, data-resolved,
//   data-clarification).
// - `trusted` (explicit, without `kb` and `anchors`): the historical trusted rendering (marked + DOMPurify),
//   trusted content only (spec bodies). `kb` wins over `trusted`.
// No context menu and no lightbox (v1 visuals): not part of the v2 viewer.

const markdown = new Marked({ gfm: true, breaks: true });

/**
 * Never reach the DOM from trusted Markdown: class and style (the surface styles by element and data attribute), and
 * the attributes that let a button in a text open or close something on the page (DOMPurify allows them by default).
 */
const FORBID_ATTR = ["class", "style", "command", "commandfor", "popovertarget", "popovertargetaction"];
/** No form and no style sheet from a text: a page of the app never asks for input inside a document. */
const FORBID_TAGS = ["form", "button", "select", "option", "optgroup", "textarea", "fieldset", "dialog", "style"];

/**
 * The check boxes of task lists are the only inputs that stay, and nobody can use them. Nothing loads from another
 * host: a remote picture becomes a link (ALY-368).
 */
function restrictContent(purify: typeof DOMPurify): typeof DOMPurify {
  purify.addHook("afterSanitizeAttributes", (node) => {
    blockRemoteResources(node);
    if (node.nodeName !== "INPUT") return;
    if ((node.getAttribute("type") ?? "").toLowerCase() !== "checkbox") node.remove();
    else node.setAttribute("disabled", "");
  });
  return purify;
}

let trustedPurify: typeof DOMPurify | null = null;
function trustedPurifier(): typeof DOMPurify {
  trustedPurify ??= restrictContent(DOMPurify(window));
  return trustedPurify;
}

// Managed images (ALY-220, D-22): a dedicated DOMPurify instance, used only when the shell provides the resolver. An
// `<img>` whose src is exactly `/api/storage/<uuid>` (lowercase) becomes a placeholder span; the signed URL is applied
// later by the binder, never by the sanitizer. Every other `<img>` stays only when its address is ours (BR-03, ALY-368).
let managedPurify: typeof DOMPurify | null = null;
function managedPurifier(): typeof DOMPurify {
  if (managedPurify) return managedPurify;
  const instance = restrictContent(DOMPurify(window));
  instance.addHook("afterSanitizeAttributes", (node) => {
    if (node.nodeName !== "IMG") return;
    const id = parseManagedImageRef(node.getAttribute("src"));
    if (!id) return;
    const alt = node.getAttribute("alt") ?? "";
    const slot = node.ownerDocument.createElement("span");
    slot.setAttribute("data-kb-attachment-image", id);
    slot.setAttribute("aria-label", alt);
    slot.textContent = alt;
    node.replaceWith(slot);
  });
  managedPurify = instance;
  return instance;
}

function renderTrustedHtml(content: string, anchors?: AnchorRenderOptions, managed = false): string {
  const purify = managed ? managedPurifier() : trustedPurifier();
  if (!anchors) {
    return purify.sanitize(markdown.parse(content, { async: false }), {
      ADD_ATTR: ["target", "rel"],
      ADD_TAGS: ["input"],
      FORBID_ATTR,
      FORBID_TAGS,
    });
  }
  return purify.sanitize(renderMarkdownWithAnchors(content, anchors), {
    ADD_ATTR: ["target", "rel", ...ANCHOR_SANITIZE_ATTRS],
    ADD_TAGS: ["input", "mark"],
    FORBID_ATTR,
    FORBID_TAGS,
  });
}

function TrustedTextBlock({ content, anchors, managed }: { content: string; anchors?: AnchorRenderOptions; managed: boolean }) {
  const html = useMemo(() => renderTrustedHtml(content, anchors, managed), [content, anchors, managed]);
  const innerHtml = useMemo(() => ({ __html: html }), [html]);
  return <div dangerouslySetInnerHTML={innerHtml} />;
}

interface MermaidSlot {
  el: HTMLElement;
  code: string;
}

export function MarkdownViewer({
  content,
  className,
  kb,
  anchors,
  trusted = false,
  theme,
  emptyText = "No description provided",
}: MarkdownViewerProps) {
  // Strict by default (ALY-73.24): the trusted marked + DOMPurify path needs `trusted` or spec `anchors`.
  const hasKb = !!kb || (!trusted && !anchors);
  const hasAnchors = !!anchors && !hasKb;
  // Managed images: the trusted paths (anchors, trusted) have them; the strict `kb` policy only when it opts in.
  const managedImages = useManagedImages();
  const managed = !hasKb && managedImages !== null;
  // Mixed trusted rendering: Mermaid fences split the text only outside the KB policy.
  const blocks = useMemo(() => (content && !hasKb ? extractMermaidBlocks(content) : []), [content, hasKb]);

  // Render options only (callbacks excluded) so the HTML is not recomputed on every hover.
  const deprecated = anchors?.deprecated;
  const hrefFor = anchors?.hrefFor;
  const highlightClarifications = anchors?.highlightClarifications;
  const resolved = anchors?.resolved;
  const renderOptions = useMemo<AnchorRenderOptions | undefined>(
    () => (hasAnchors ? { deprecated, hrefFor, highlightClarifications, resolved } : undefined),
    [hasAnchors, deprecated, hrefFor, highlightClarifications, resolved],
  );

  const kbManagedImages = !!kb?.managedImages;
  const kbPageHref = kb?.pageHref;
  const onKbPageNavigate = kb?.onPageNavigate;
  const kbAttachments = kb?.attachments;
  const bindAttachments = kb?.bindAttachments;
  const onKbAttachmentError = kb?.onAttachmentError;

  // KB: one parse renders text and Mermaid fences (as slots), so fences in quotes, lists or `~~~` blocks follow
  // the same rules as the content inspection.
  const kbResult = useMemo<KbRenderResult | null>(
    () => (content && hasKb ? renderKbMarkdown(content, { pageHref: kbPageHref, managedImages: kbManagedImages }) : null),
    [content, hasKb, kbPageHref, kbManagedImages],
  );
  const html = useMemo(() => {
    if (!content) return "";
    if (kbResult) return kbResult.html;
    return renderTrustedHtml(content, renderOptions, managed);
  }, [content, renderOptions, kbResult, managed]);

  const rootRef = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState<MermaidSlot[]>([]);
  useLayoutEffect(() => {
    if (!kbResult || !rootRef.current) {
      setSlots((previous) => (previous.length === 0 ? previous : []));
      return;
    }
    const found: MermaidSlot[] = [];
    rootRef.current.querySelectorAll<HTMLElement>("[data-kb-mermaid-slot]").forEach((el) => {
      const code = kbResult.mermaid[Number(el.getAttribute("data-kb-mermaid-slot"))];
      if (code === undefined) return;
      el.replaceChildren();
      found.push({ el, code });
    });
    setSlots(found);
  }, [kbResult]);

  // KB attachments: the placeholders of the sanitized HTML become lazily signed images / file buttons.
  useLayoutEffect(() => {
    const root = rootRef.current;
    // With `managedImages` the placeholders are stored images, which the effect below binds.
    if (!kbResult || !root || kbManagedImages || !kbAttachments || !bindAttachments) return undefined;
    return bindAttachments(root, kbAttachments, { onFileError: onKbAttachmentError });
  }, [kbResult, kbManagedImages, kbAttachments, bindAttachments, onKbAttachmentError]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!kbResult || !root || !kbManagedImages || !managedImages) return undefined;
    return managedImages.bind(root, managedImages.resolver, {});
  }, [kbResult, kbManagedImages, managedImages]);

  // Managed images: the placeholders of the sanitized trusted HTML become lazily signed images (ALY-220, D-22). The
  // dependencies are the inputs of the HTML, so the binding follows every re-render of the content.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!managed || !managedImages || !root) return undefined;
    return managedImages.bind(root, managedImages.resolver, {});
  }, [managed, managedImages, html, content]);

  // Stable object: React re-applies innerHTML whenever it changes, which would replace the DOM (and lose hover
  // and selection) on every re-render even when the HTML is the same.
  const innerHtml = useMemo(() => ({ __html: html }), [html]);

  const onAnchorClick = anchors?.onAnchorClick;
  const handleClick = useCallback(
    (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (hasKb) {
        const pageLink = target.closest?.("a[data-kb-page]");
        if (pageLink && onKbPageNavigate) {
          // Modified / non-primary clicks (new tab, new window, download) are left to the browser: the anchor
          // already carries the right href.
          if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          const nav = parseKbNavTarget(pageLink.getAttribute("data-kb-page"), pageLink.getAttribute("data-kb-fragment"));
          if (nav) onKbPageNavigate(nav.shortId, nav.fragment);
        }
        return;
      }
      if (!hasAnchors) return;
      const link = target.closest?.("a[data-anchor-link]") as HTMLElement | null;
      const anchorEl = link ?? (target.closest?.("[data-anchor]") as HTMLElement | null);
      const holder = anchorEl?.closest("[data-anchor]") as HTMLElement | null;
      if (holder) {
        event.stopPropagation();
        event.preventDefault();
        onAnchorClick?.(holder.getAttribute("data-anchor") ?? "", holder);
      }
    },
    [hasAnchors, hasKb, onAnchorClick, onKbPageNavigate],
  );

  const onAnchorHover = (anchors as ViewerAnchors | undefined)?.onAnchorHover;
  const handleOver = useCallback(
    (event: SyntheticEvent) => {
      const holder = (event.target as HTMLElement).closest?.("[data-anchor]");
      if (holder) onAnchorHover?.(holder.getAttribute("data-anchor"), holder as HTMLElement);
    },
    [onAnchorHover],
  );
  const handleOut = useCallback(
    (event: MouseEvent) => {
      const from = (event.target as HTMLElement).closest?.("[data-anchor]");
      const to = (event.relatedTarget as HTMLElement | null)?.closest?.("[data-anchor]");
      if (from && from !== to) onAnchorHover?.(null, null);
    },
    [onAnchorHover],
  );
  const hoverHandlers = hasAnchors ? { onMouseOver: handleOver, onMouseOut: handleOut, onFocus: handleOver } : {};

  if (!content || content.trim() === "") {
    // The empty state keeps the surface root (same classes as a filled viewer: the minimum height of the empty
    // state is editor.css's `[data-empty]` rule, ALY-133 BR-04).
    return (
      <div data-ay-editor="viewer" data-empty="true" className={cn(editorSurface({ mode: "viewer" }), className)}>
        <p>{emptyText}</p>
      </div>
    );
  }

  const surface = cn(editorSurface({ mode: "viewer" }), className);
  const mixed = blocks.some((block) => block.type === "mermaid");

  if (mixed) {
    return (
      <div ref={managed ? rootRef : undefined} data-ay-editor="viewer" className={surface} onClick={handleClick} {...hoverHandlers}>
        {blocks.map((block, index) =>
          block.type === "mermaid" ? (
            <MermaidView key={index} code={block.content} theme={theme} className="my-ay-16" />
          ) : (
            <TrustedTextBlock key={index} content={block.content} anchors={renderOptions} managed={managed} />
          ),
        )}
      </div>
    );
  }

  return (
    <>
      <div
        ref={hasKb || managed ? rootRef : undefined}
        data-ay-editor="viewer"
        className={surface}
        dangerouslySetInnerHTML={innerHtml}
        onClick={handleClick}
        {...hoverHandlers}
      />
      {slots.map((slot, index) =>
        createPortal(
          <MermaidView
            code={slot.code}
            theme={theme}
            hardened
            maxTextSize={KB_MERMAID_MAX_TEXT_SIZE}
            maxEdges={KB_MERMAID_MAX_EDGES}
            className="my-ay-16"
          />,
          slot.el,
          `kb-mermaid-${index}`,
        ),
      )}
    </>
  );
}
