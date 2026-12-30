import type { Node as ProseNode } from "@tiptap/pm/model";

import { parseKbLinkTarget } from "@/components/kb/editor/sanitize";
import { kbStrings } from "@/lib/kb-strings";

import type { ViewerAttachmentResolver } from "../types";
import { IMAGE_CLASS, IMAGE_FAILED_CLASS, IMAGE_NODE_CLASS, IMAGE_RETRY_CLASS, IMAGE_SLOT_CLASS } from "./attachment-classes";
import type { VisibilityObserver } from "./visibility";

// The image NodeView of the kb preset (ALY-73.18; AC-09, BR-09): lazy, signed, never a remote src. v2-owned: the
// logic of createImageNodeView / mountKbAttachmentImage (v1) with new DOM and tokens, on the INJECTED resolver.
// It is the ONLY image NodeView of the kb preset. DOM APIs only (no HTML strings, no innerHTML).

const ATTACHMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Signed URLs are used only when https (http only for a local development storage): never `javascript:` or `data:`. */
export function isSafeSignedUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw === "") return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

const t = kbStrings.attachments.image;

function buildSlot(alt: string, id: string): HTMLElement {
  const slot = document.createElement("span");
  slot.className = IMAGE_SLOT_CLASS;
  slot.setAttribute("role", "img");
  slot.setAttribute("aria-label", alt);
  slot.setAttribute("data-kb-attachment-image", id);
  slot.textContent = alt;
  return slot;
}

function buildImage(url: string, alt: string): HTMLImageElement {
  const img = document.createElement("img");
  img.setAttribute("referrerpolicy", "no-referrer");
  img.setAttribute("loading", "lazy");
  img.setAttribute("alt", alt);
  img.className = IMAGE_CLASS;
  img.src = url;
  return img;
}

function buildFailure(id: string, alt: string, onRetry: () => void): HTMLElement {
  const slot = buildSlot(alt, id);
  slot.className = `${IMAGE_SLOT_CLASS} ${IMAGE_FAILED_CLASS}`;
  slot.setAttribute("data-kb-state", "failed");
  const text = document.createElement("span");
  text.textContent = t.failed;
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = IMAGE_RETRY_CLASS;
  retry.textContent = t.retry;
  retry.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onRetry();
  });
  slot.replaceChildren(text, retry);
  return slot;
}

/** Resolves the slot when it becomes visible and swaps it for an `<img>` with the signed URL; a failure becomes a retry state. */
function mountImage(host: HTMLElement, slot: HTMLElement, id: string, alt: string, resolver: ViewerAttachmentResolver, visibility: VisibilityObserver): () => void {
  let current: HTMLElement = slot;
  let disposed = false;
  const swap = (next: HTMLElement) => {
    if (disposed || current.parentNode !== host) return;
    current.replaceWith(next);
    current = next;
  };
  const fail = () => swap(buildFailure(id, alt, () => load(true)));
  const load = (fresh: boolean) => {
    current.setAttribute("aria-busy", "true");
    resolver.url(id, { fresh }).then(
      (url) => {
        if (disposed) return;
        if (!isSafeSignedUrl(url)) {
          fail();
          return;
        }
        const img = buildImage(url, alt);
        img.addEventListener("error", fail, { once: true });
        swap(img);
      },
      () => fail(),
    );
  };
  const stop = visibility.observe(slot, () => load(false));
  return () => {
    disposed = true;
    stop();
  };
}

export function createImageNodeView(initial: ProseNode, resolver: ViewerAttachmentResolver | undefined, visibility: () => VisibilityObserver) {
  let current = initial;
  let dispose: () => void = () => undefined;
  const dom = document.createElement("div");
  dom.className = IMAGE_NODE_CLASS;
  dom.setAttribute("data-kb-image-node", "");

  const render = () => {
    dispose();
    dispose = () => undefined;
    dom.replaceChildren();
    const alt = String(current.attrs.alt ?? "");
    const target = parseKbLinkTarget(String(current.attrs.src ?? ""));
    // Anything but an attachment reference stays inert text (BR-09): no `<img>` with a foreign src.
    if (target?.kind !== "kb-attachment" || !ATTACHMENT_ID.test(target.attachmentId)) {
      const inert = document.createElement("span");
      inert.className = IMAGE_SLOT_CLASS;
      inert.setAttribute("role", "img");
      inert.setAttribute("aria-label", alt);
      inert.textContent = alt;
      dom.appendChild(inert);
      return;
    }
    const slot = buildSlot(alt, target.attachmentId);
    dom.appendChild(slot);
    if (resolver) dispose = mountImage(dom, slot, target.attachmentId, alt, resolver, visibility());
  };
  render();

  return {
    dom,
    update(next: ProseNode) {
      if (next.type !== current.type) return false;
      const changed = next.attrs.src !== current.attrs.src || next.attrs.alt !== current.attrs.alt;
      current = next;
      if (changed) render();
      return true;
    },
    destroy() {
      dispose();
    },
  };
}
