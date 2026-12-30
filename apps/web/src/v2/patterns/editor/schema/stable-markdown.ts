import type { Editor } from "@tiptap/core";

import { getEditorMarkdown as adapterMarkdown } from "@/lib/markdown-tiptap";

// The v2 reader of the editor's Markdown (ALY-73.13; AC-09, BR-02, D-07): the shared adapter's single reader (it
// returns the original string after a parse failure). The stable output rules live in the adapter (lib/markdown-tiptap).

/** The current Markdown of an editor. */
export function getEditorMarkdown(editor: Editor): string {
  return adapterMarkdown(editor);
}
