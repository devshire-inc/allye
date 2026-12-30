import type { GlyphName } from "@v2/assets/icons/glyphs";

// Command palette model (ALY-71.8, AC-08, D-02). One typed item shape and a list of sections: ALY-71.9
// adds the KB search section by appending to the sections (see extension.ts), nothing else changes.

export type PaletteItemKind = "recent" | "nav" | "project" | "spec" | "kb" | "action";

export interface PaletteItem {
  /** Unique across sections (also the DOM option id suffix). */
  id: string;
  kind: PaletteItemKind;
  label: string;
  /** Secondary line (key, status, path...). */
  sub?: string;
  /** In-app path the Enter key navigates to. */
  href: string;
  /** Short text shown in the tile when there is no pixel glyph. */
  tile?: string;
  /** Pixel glyph of a navigation destination. */
  glyph?: GlyphName;
  /** Indexes of `label` that matched the query (highlight). */
  hits: readonly number[];
  /** Team the item belongs to; items of another team are never shown (BR-08). */
  teamId?: string;
}

export interface PaletteSection {
  id: string;
  /** Header text without the `// ` prefix. */
  label: string;
  items: PaletteItem[];
  /** Non-selectable status line (e.g. a failed source) shown under the header; keeps the section visible. */
  notice?: string;
}
