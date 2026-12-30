import type { AnyExtension } from "@tiptap/core";

import { baseMenuExtensions } from "../menus";
import { buildEditorExtensions } from "../schema/extensions";
import { strictImageExtensions } from "../schema/strict-images";
import type { EditorImages, EditorServices } from "../types";

// The base preset (ALY-73.14, ALY-73.16; D-07): the schema list WITHOUT the KB link policy, so a spec or epic body
// keeps its relative links and remote images on the first edit (the v1 spec editor had no KB policy), with the KB
// document guards and its own table cell keys and paste (ALY-137.1, see schema/kb-blocks.ts) and the Markdown
// fidelity extensions kept so the round trip stays byte safe, plus the
// extensions of the menus (slash trigger, Alt+F10 toolbar focus, Alt+Arrow block moves). Its menus are
// `EditorMenus` without the heading link and the page link (registry.ts).
// Images are inert alt text by default (ALY-73.25); `images: "trusted"` keeps the stock <img> of our own addresses.
export function baseExtensions(_services: EditorServices, placeholder?: string, images: EditorImages = "strict"): AnyExtension[] {
  return [
    ...buildEditorExtensions({ kbPolicy: false, ...(placeholder === undefined ? {} : { placeholder }) }),
    ...baseMenuExtensions(),
    ...strictImageExtensions(images),
  ];
}
