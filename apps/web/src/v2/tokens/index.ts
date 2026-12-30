// v2 design tokens (ALY-68). The generated registry; the token table (THEME_TOKENS) is a separate
// export so it only ships to code that imports it.
export {
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  THEME_IDS,
  THEME_TOKENS,
  THEMES,
  isThemeId,
} from "./themes.generated";
export type { ThemeId, ThemeMeta, ThemeTokens } from "./themes.generated";
export { modeOf, resolveTheme } from "./theme";
