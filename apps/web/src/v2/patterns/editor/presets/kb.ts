import type { AnyExtension } from "@tiptap/core";

import { getKbPageLinkExtensions } from "@/components/kb/editor/page-links";

import { V2Attachments } from "../attachments";
import { baseMenuExtensions } from "../menus";
import { kbServicesExtension } from "../page-links/kb-services";
import { buildEditorExtensions } from "../schema/extensions";
import type { EditorImages, EditorServices } from "../types";

// The kb preset (ALY-73.18; AC-03, AC-09, BR-09, D-07): base + the KB content policy (the KB link policy and the
// document guards, as the KB pages of v1: only D-08 link targets, remote images turned to verbatim text,
// one paragraph per table cell...) + page links (`KbPageLinks`: heading ids, `[[`, URL paste) + attachments
// (v2-owned extension on `services.attachments`). The services travel to the kb menus in the editor storage.
// Every extension is registered once (the image NodeView belongs to the attachments extension alone).
// The `images` option is ignored here (the attachments NodeView is the only image view).
export function kbExtensions(services: EditorServices, placeholder?: string, _images?: EditorImages): AnyExtension[] {
  return [
    ...buildEditorExtensions({ kbPolicy: true, ...(placeholder === undefined ? {} : { placeholder }) }),
    ...baseMenuExtensions(),
    ...getKbPageLinkExtensions(),
    kbServicesExtension(services),
    V2Attachments.configure({ services }),
  ];
}
