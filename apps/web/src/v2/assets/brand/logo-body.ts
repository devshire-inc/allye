// AllyeLogo geometry (ALY-68.8, BR-09). Raw numbers live here (excluded from the token guard):
// the 13x12 pixel alien ported once from the prototype's logo_body.txt and AllyeLogo.dc.html.

export const LOGO_VIEWBOX = "0 0 13 12";
/** Aspect ratio of the mark (width / height). */
export const LOGO_ASPECT = 13 / 12;
/** Inner mark height inside the appicon tile, in percent of the tile. */
export const LOGO_ICON_INNER_PERCENT = "62%";

/** Body incl. head dome and legs (13x12 grid, 1 unit per pixel). */
export const LOGO_BODY_PATH =
  "M5 0h3v1h-3zM6 1h1v1h-1zM4 2h5v1h-5zM2 3h9v1h-9zM1 4h11v1h-11zM1 5h11v1h-11zM1 6h11v1h-11zM1 7h11v1h-11zM2 8h9v1h-9zM2 9h1v1h-1zM4 9h2v1h-2zM7 9h2v1h-2zM10 9h1v1h-1zM1 10h1v1h-1zM4 10h1v1h-1zM8 10h1v1h-1zM11 10h1v1h-1zM1 11h1v1h-1zM11 11h1v1h-1z";

/** The antenna segment of the body path. The prototype draws it as the separate `tip` rect that pulses,
 *  so the rendered body omits it (otherwise the opaque segment hides the pulse). */
export const ANTENNA_SEGMENT = "M5 0h3v1h-3z";
export const LOGO_BODY_NO_TIP = LOGO_BODY_PATH.replace(ANTENNA_SEGMENT, "");

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Antenna tip (pulses). */
export const ANTENNA: Rect = { x: 5, y: 0, width: 3, height: 1 };
/** Visor (dark panel), scanline, eye glint and the terminal cursor that blinks. */
export const VISOR: Rect = { x: 3, y: 5, width: 7, height: 2 };
export const SCAN: Rect = { x: 3, y: 5, width: 1, height: 2 };
export const GLINT: Rect = { x: 8, y: 5, width: 1, height: 1 };
export const GLINT_OPACITY = 0.55;
export const CURSOR: Rect = { x: 4, y: 6, width: 3, height: 1 };

export type FlameColor = "warn" | "red" | "t";
export interface FlameRect {
  dy: number;
  height: number;
  color: FlameColor;
}

/** Three flame frames per jet column, shown in sequence (steps). */
export const FLAME_FRAMES: readonly (readonly FlameRect[])[] = [
  [
    { dy: 0, height: 2, color: "warn" },
    { dy: 2, height: 1, color: "red" },
  ],
  [
    { dy: 0, height: 1, color: "t" },
    { dy: 1, height: 2, color: "warn" },
    { dy: 3, height: 1, color: "red" },
  ],
  [
    { dy: 0, height: 1, color: "warn" },
    { dy: 1, height: 1, color: "red" },
  ],
];

/** Jet columns: x, top y and animation delay in seconds. */
export const JETS = [
  { x: 1, y: 12, delay: 0 },
  { x: 11, y: 12, delay: -0.12 },
  { x: 6, y: 10, delay: -0.24 },
] as const;

/** Sparks falling below the jets: x, y, delay in seconds. */
export const SPARKS = [
  { x: 2, y: 13, delay: 0 },
  { x: 10, y: 14, delay: -0.3 },
  { x: 6, y: 14, delay: -0.6 },
  { x: 5, y: 13, delay: -0.45 },
] as const;

/** One grid pixel in CSS units: the animations translate by multiples of it. */
export const LOGO_UNIT = "1px";
export const PIXEL = 1;

export const WORDMARK = "allye_";
