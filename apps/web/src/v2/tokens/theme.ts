// Pure theme resolution (ALY-68 BR-02, AC-03): no React, no DOM. Every value that comes from storage or the
// server goes through resolveTheme before it can reach <html> or storage.
import { DEFAULT_DARK, DEFAULT_LIGHT, THEMES, isThemeId } from "./themes.generated";
import type { ThemeId } from "./themes.generated";

export type ThemeMode = "light" | "dark";

export function modeOf(id: ThemeId): ThemeMode {
  return THEMES[id].light ? "light" : "dark";
}

/** A valid id maps to itself; legacy light/dark/system map to the default themes; anything else to `allye`. */
export function resolveTheme(
  raw: string | null | undefined,
  prefersDark: boolean,
): { id: ThemeId; mode: ThemeMode } {
  let id: ThemeId = DEFAULT_DARK;
  if (isThemeId(raw)) id = raw;
  else if (raw === "light") id = DEFAULT_LIGHT;
  else if (raw === "dark") id = DEFAULT_DARK;
  else if (raw === "system") id = prefersDark ? DEFAULT_DARK : DEFAULT_LIGHT;
  return { id, mode: modeOf(id) };
}
