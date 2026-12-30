// editor pattern public API (ALY-73.13/14, AC-02, AC-09, NFR-01, D-01, D-07). Only types, the preset names and
// the lazy components are exported: the editor, its sync logic, the presets registry, the schema, the viewer, the
// Mermaid view and the styles are heavy (TipTap, markdown-it, marked, DOMPurify, the KB sanitizers) and load
// through dynamic import() only. The later slices (menus, Document switch, kb preset) add their entries here.
export { LazyEditor, LazyMarkdownViewer } from "./lazy";
export { DEFAULT_EDITOR_PRESET, EDITOR_PRESETS } from "./presets";
export type {
  EditorAttachmentIssue,
  EditorAttachmentKind,
  EditorAttachmentsService,
  EditorAttachmentValidation,
  EditorDataAttributes,
  EditorImages,
  EditorMode,
  EditorOwnProps,
  EditorPageHit,
  EditorPreset,
  EditorPresetName,
  EditorProps,
  EditorServices,
  MarkdownViewerProps,
  MermaidTheme,
  ViewerAnchors,
  ViewerAttachmentBinder,
  ViewerAttachmentResolver,
  ViewerKb,
} from "./types";
