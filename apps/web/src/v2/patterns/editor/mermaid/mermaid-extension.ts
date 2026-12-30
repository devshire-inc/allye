import { ReactNodeViewRenderer } from "@tiptap/react";

import { KbMermaid } from "@/components/kb/editor/blocks";

import { V2MermaidNodeView } from "./MermaidNodeView";

// The KB Mermaid block with the v2 NodeView (ALY-73.13; D-01, BR-02). `KbMermaid` of the KB blocks module is
// allowed ONLY here and ONLY as `KbMermaid.extend({ addNodeView })`: its own NodeView is a v1 visual and must
// never be used as is (__tests__/mermaid-nodeview.test.tsx enforces it). Parse, serialize, upgrade and keyboard
// rules stay those of the KB node, so the Markdown round trip is unchanged.
export const mermaidExtension = KbMermaid.extend({
  addNodeView() {
    return ReactNodeViewRenderer(V2MermaidNodeView);
  },
});
