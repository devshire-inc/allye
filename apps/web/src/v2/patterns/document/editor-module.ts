import type { ComponentProps } from "react";

import { Editor } from "../editor/Editor";
import { MarkdownViewer } from "../editor/viewer/MarkdownViewer";

// The editor chunk of the Document pattern (ALY-70.1, ALY-73.17, contract C7; BR-02, D-02, D-07, NFR-01): the v2
// Editor and MarkdownViewer of patterns/editor. Loaded ONLY
// through `import("./editor-module")` in DocumentBody: no other module imports it statically and no barrel
// re-exports it, so TipTap/marked stay out of the initial JS.

export { Editor, MarkdownViewer };
export type MarkdownViewerProps = ComponentProps<typeof MarkdownViewer>;
export type EditorProps = ComponentProps<typeof Editor>;

/**
 * Unique marker of this chunk (check:bundle LAZY_V2_MODULES, NFR-01). DocumentBody reads it at runtime
 * (`data-editor-chunk`), so the bundler keeps the string in whatever chunk holds this module: check:bundle
 * fails when it shows up in an initial chunk (e.g. after a static import folded the module into the entry).
 */
export const EDITOR_CHUNK_MARKER = "__ALLYE_V2_DOCUMENT_EDITOR_CHUNK__";
