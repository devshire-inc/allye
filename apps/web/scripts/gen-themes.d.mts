// Types for scripts/gen-themes.mjs (ALY-68.2), so typed callers such as
// src/v2/tokens/__tests__/themes.test.ts import it without an implicit any. Keep in sync with its exports.

export interface ThemeInput {
  name?: string;
  by?: string;
  source?: string;
  light: boolean;
  tokens: Record<string, string>;
}

/** Parsed themes.json: theme id -> theme, in insertion order. */
export type ThemesInput = Record<string, ThemeInput>;

export declare const THEMES_JSON: string;
export declare const CSS_FILE: string;
export declare const TS_FILE: string;
export declare const BOOT_FILE: string;
export declare const TOKEN_NAMES: readonly string[];
export declare const SHADCN_VAR_NAMES: readonly string[];
export declare const DEFAULT_DARK: "allye";
export declare const DEFAULT_LIGHT: "allyelight";

/** `#rrggbb` -> `H S% L%` (integer rounding). */
export declare function hexToHsl(hex: string): string;
/** Compatibility variable name (no `--`) -> HSL triplet, for one theme. */
export declare function shadcnVars(id: string, tokens: Record<string, string>): Record<string, string>;
/** Throws on an invalid id, token set or value. */
export declare function buildCss(themes: unknown): string;
export declare function buildRegistry(themes: unknown): string;
/** The ES5 boot script text (public/theme-boot.js). Throws on invalid themes. */
export declare function buildBoot(themes: unknown): string;
/** Writes themes.generated.css, themes.generated.ts and theme-boot.js. */
export declare function main(options?: { themesFile?: string; outDir?: string; log?: (line: string) => void }): Promise<void>;
