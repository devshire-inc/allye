// Editor preset names (ALY-73.14; D-07): `base` (blocks, slash, bubble, drag handle) is the default of every
// editable Document; `kb` (base + the KB content policy, page links, attachments; ALY-73.18) is listed HERE and registered in presets/registry.ts
// (`PRESETS`, which a type check ties to this list). Only the names live in this module so the barrel stays light:
// the registry pulls TipTap and the schema and loads through the lazy chunk.
export const EDITOR_PRESETS = ["base", "kb"] as const;
export type EditorPresetName = (typeof EDITOR_PRESETS)[number];
export const DEFAULT_EDITOR_PRESET: EditorPresetName = "base";
