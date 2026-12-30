// v2 assets barrel. Blocks are delimited per concern (parallel slices append their own).
// --- brand (ALY-68.8) ---
export { AllyeLogo } from "./brand/AllyeLogo";
export type {
  AllyeLogoMotion,
  AllyeLogoProps,
  AllyeLogoSize,
  AllyeLogoVariant,
} from "./brand/AllyeLogo";
// --- /brand ---
// --- icons (ALY-68.7) ---
export { PixelIcon } from "./icons/PixelIcon";
export type { PixelIconProps, PixelIconSize } from "./icons/PixelIcon";
export { GLYPHS, GLYPH_NAMES } from "./icons/glyphs";
export type { GlyphName } from "./icons/glyphs";
export { glyphFor, LUCIDE_TO_GLYPH, STAY_LUCIDE } from "./icons/lucide-map";
// --- /icons ---
