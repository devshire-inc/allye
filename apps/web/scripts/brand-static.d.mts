// Types for scripts/brand-static.mjs. Keep in sync with its exports.

export interface GridRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface MarkTokens {
  a: string;
  bg: string;
  t: string;
  g: string;
}
export interface AppIconTokens extends MarkTokens {
  p: string;
  b2: string;
}

export declare const GRID_WIDTH: number;
export declare const GRID_HEIGHT: number;
export declare const BODY_NO_TIP: string;
export declare const ANTENNA: GridRect;
export declare const VISOR: GridRect;
export declare const GLINT: GridRect;
export declare const CURSOR: GridRect;
export declare const GLINT_OPACITY: number;
export declare const THEMES: { light: MarkTokens; dark: MarkTokens };
export declare const APPICON_TOKENS: AppIconTokens;
export declare const TILE_RADIUS_RATIO: number;
export declare const MARK_WIDTH_RATIO: number;
export declare const RING_RATIO: number;

export interface IconSetEntry {
  file: string;
  size: number;
  kind: "tile" | "maskable" | "apple-touch";
}
export interface SplashDevice {
  width: number;
  height: number;
  scale: number;
  pxWidth: number;
  pxHeight: number;
  file: string;
  media: string;
}
export declare const SAFE_CIRCLE_RATIO: number;
export declare const MASKABLE_MARK_WIDTH_RATIO: number;
export declare const SPLASH_MARK_RATIO: number;
export declare const ICON_SET: IconSetEntry[];
export declare const SPLASH_DEVICES: SplashDevice[];

export declare function markDiagonalRatio(widthRatio: number): number;
export declare function fullBleedIconSvg(size: number, tokens?: AppIconTokens): string;
export declare function splashSvg(width: number, height: number, tokens?: AppIconTokens): string;
export declare function rect(r: GridRect, fill: string, extra?: string): string;
export declare function markElements(tokens: MarkTokens): string[];
export declare function appIconSvg(size: number, tokens?: AppIconTokens): string;
export declare function icnsFile(chunks: { type: string; data: Buffer }[]): Buffer;
