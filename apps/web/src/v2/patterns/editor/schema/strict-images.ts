import { Extension, type AnyExtension } from "@tiptap/react";
import { DOMSerializer, type Node as ProseNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";

import { isOwnResource } from "@/lib/remote-images";

// Strict images of the v2 Editor (ALY-70.2, ALY-73.17, ALY-73.25; AC-02, BR-09). Internal to the editor
// chunk: imported by the presets only.
// - Strict (`images: "strict"`, the default of every preset but kb): every image node renders as inert alt text
//   (role img), never an <img>, so opening an editor never fetches a remote src, preloads or resolves a data: URL.
//   The node and its attributes stay as they are, so the markdown (`![alt](src)`) round-trips unchanged. An image
//   without alt text (empty or blank) is still an editable node, so the chip is never an empty, nameless img: it
//   shows `image` and is named "Image".
// - Trusted (`images: "trusted"`): the schema's own <img> (allowBase64 false) for an address of the app or the API; an
//   image of another host is inert like above, because loading it tells its owner who opened the text (ALY-368).
// - The kb preset never uses this: its attachments NodeView is its only image view.

/** Image rendering of the Editor: "strict" (inert alt text) or "trusted" (the stock <img> for our own addresses). */
export type EditorImagePolicy = "strict" | "trusted";

/** Name and text of an inert image whose alt text is empty or blank. */
const NO_ALT_LABEL = "Image";
const NO_ALT_TEXT = "image";

/** An image node shown as its alt text, never fetching its src (KB attachments' inert placeholder). */
function inertImageView(initial: ProseNode, accepts: (node: ProseNode) => boolean = () => true) {
  let current = initial;
  const dom = document.createElement("span");
  dom.className = "inline-block rounded-ay-4 border border-dashed border-ay-b2 px-ay-6 text-ay-sm text-ay-m";
  dom.setAttribute("role", "img");
  dom.setAttribute("data-editor-image", "inert");
  const render = () => {
    const alt = String(current.attrs.alt ?? "");
    const blank = alt.trim() === "";
    dom.setAttribute("aria-label", blank ? NO_ALT_LABEL : alt);
    dom.textContent = blank ? NO_ALT_TEXT : alt;
  };
  render();
  return {
    dom,
    update(next: ProseNode) {
      if (next.type !== current.type || !accepts(next)) return false;
      current = next;
      render();
      return true;
    },
    ignoreMutation: () => true,
  };
}

/** The image NodeView of the strict policy, set through plugin props as the KB attachments do. */
const StrictImages = Extension.create({
  name: "editorStrictImages",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("editorStrictImages"),
        props: { nodeViews: { image: (node) => inertImageView(node) } },
      }),
    ];
  },
});

const isRemote = (node: ProseNode) => !isOwnResource(node.attrs.src);

/** The image NodeView of the trusted policy: an image of another host is inert, every other one is the schema's own. */
const OwnImages = Extension.create({
  name: "editorOwnImages",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("editorOwnImages"),
        props: {
          nodeViews: {
            image: (node) => {
              const { toDOM } = node.type.spec;
              return isRemote(node) || !toDOM ? inertImageView(node, isRemote) : DOMSerializer.renderSpec(document, toDOM(node));
            },
          },
        },
      }),
    ];
  },
});

/** The extensions of an image policy (the editor builds its list once, at mount). */
export function strictImageExtensions(images: EditorImagePolicy): AnyExtension[] {
  return [images === "strict" ? StrictImages : OwnImages];
}
