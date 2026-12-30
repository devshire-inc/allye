import { lazy } from "react";

// The viewer chunk (ALY-73.13; NFR-01): markdown-it, marked, DOMPurify, the KB sanitizers and the Mermaid view
// load only when a viewer renders. The barrel exports this lazy component and never the viewer module itself
// (editor-barrel.test.ts walks the import graph to prove it).
export const LazyMarkdownViewer = lazy(() =>
  import("./viewer/MarkdownViewer").then((module) => ({ default: module.MarkdownViewer })),
);

// The editor chunk (ALY-73.14; NFR-01): TipTap, the schema, the presets and the editor styles load only when an
// editor renders. Images are strict by default (`images="strict"`: inert alt text, nothing fetched on open;
// `images="trusted"` for trusted content): consumers use this component as is and can drop any area-local
// StrictImageEditor wrapper and any deep import of document/editor-module. (Document loads it through its editor-module, ALY-73.17). Never import ./Editor statically.
export const LazyEditor = lazy(() => import("./Editor").then((module) => ({ default: module.Editor })));
