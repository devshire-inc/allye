// Static brand geometry shared by the icon generators (email-logos.mjs, app-icons.mjs).
// Geometry is copied from src/v2/assets/brand/logo-body.ts and guarded by
// src/v2/assets/brand/__tests__/app-icons.test.ts (BR-03): change both together.
// Colors are the `allye` theme tokens of src/v2/tokens/themes.json; layout is the `appicon`
// variant of AllyeLogo.tsx (tile p, inset ring b2, radius 0.24 x size, mark 62% of the tile).

export const GRID_WIDTH = 13;
export const GRID_HEIGHT = 12;
export const BODY_NO_TIP =
  "M6 1h1v1h-1zM4 2h5v1h-5zM2 3h9v1h-9zM1 4h11v1h-11zM1 5h11v1h-11zM1 6h11v1h-11zM1 7h11v1h-11zM2 8h9v1h-9zM2 9h1v1h-1zM4 9h2v1h-2zM7 9h2v1h-2zM10 9h1v1h-1zM1 10h1v1h-1zM4 10h1v1h-1zM8 10h1v1h-1zM11 10h1v1h-1zM1 11h1v1h-1zM11 11h1v1h-1z";
export const ANTENNA = { x: 5, y: 0, width: 3, height: 1 };
export const VISOR = { x: 3, y: 5, width: 7, height: 2 };
export const GLINT = { x: 8, y: 5, width: 1, height: 1 };
export const CURSOR = { x: 4, y: 6, width: 3, height: 1 };
export const GLINT_OPACITY = 0.55;

// Tokens from themes.json (a = accent, bg, t = text, g = green, p = panel, b2 = border).
export const THEMES = {
  light: { a: "#147B3B", bg: "#F3F7F3", t: "#08140C", g: "#147B3B" }, // allyelight
  dark: { a: "#4ADE80", bg: "#0A0C0A", t: "#F0FAF0", g: "#4ADE80" }, // allye
};
export const APPICON_TOKENS = { ...THEMES.dark, p: "#0D150D", b2: "#2A4A2A" };

// AllyeLogo appicon layout.
export const TILE_RADIUS_RATIO = 0.24;
export const MARK_WIDTH_RATIO = 0.62;
/** Inset ring width as a fraction of the tile (1 px at the 40 px step of AllyeLogo). */
export const RING_RATIO = 1 / 40;

export const rect = ({ x, y, width, height }, fill, extra = "") =>
  `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${fill}"${extra}/>`;

/** The 13x12 mark as SVG elements in grid units. */
export const markElements = ({ a, bg, t, g }) => [
  `<path d="${BODY_NO_TIP}" fill="${a}"/>`,
  rect(ANTENNA, a),
  rect(VISOR, bg),
  rect(GLINT, t, ` opacity="${GLINT_OPACITY}"`),
  rect(CURSOR, g),
];

/** Static `appicon` tile (no motion, no wordmark) as an SVG string, `size` x `size` user units. */
export function appIconSvg(size, tokens = APPICON_TOKENS) {
  const radius = TILE_RADIUS_RATIO * size;
  const ring = RING_RATIO * size;
  const markWidth = MARK_WIDTH_RATIO * size;
  const scale = markWidth / GRID_WIDTH;
  const markHeight = GRID_HEIGHT * scale;
  const tx = (size - markWidth) / 2;
  const ty = (size - markHeight) / 2;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">`,
    `<rect width="${size}" height="${size}" rx="${radius}" fill="${tokens.p}"/>`,
    `<rect x="${ring / 2}" y="${ring / 2}" width="${size - ring}" height="${size - ring}" rx="${radius - ring / 2}" fill="none" stroke="${tokens.b2}" stroke-width="${ring}"/>`,
    `<g transform="translate(${tx} ${ty}) scale(${scale})" shape-rendering="crispEdges">`,
    ...markElements(tokens),
    `</g>`,
    `</svg>`,
  ].join("\n");
}

// Installable icons and iPhone splash (ALY-272 D-05, D-07). Same mark geometry as the tile, different frame.
/** Radius of the maskable safe circle as a fraction of the icon side (W3C: 80% diameter, so 0.4 radius). */
export const SAFE_CIRCLE_RATIO = 0.8;
/** Diagonal of the mark's 13x12 bounding box as a fraction of the icon side, for a mark of `widthRatio`. */
export const markDiagonalRatio = (widthRatio) => (widthRatio * Math.hypot(GRID_WIDTH, GRID_HEIGHT)) / GRID_WIDTH;
/** Mark width on maskable and apple-touch icons, as a fraction of the side. The tile's 0.62 puts the diagonal at
 *  about 0.84 (over the 0.8 safe circle); the largest width that fits is 0.8 x 13 / hypot(13, 12) = 0.5878, and
 *  0.58 leaves a little room. */
export const MASKABLE_MARK_WIDTH_RATIO = 0.58;
/** Mark width on the splash, as a fraction of the shorter side. */
export const SPLASH_MARK_RATIO = 0.3;

/** Icon files of public/icons: `tile` keeps the rounded transparent tile (purpose any); `maskable` and
 *  `apple-touch` are opaque full bleed squares (iOS fills transparency, Android masks the maskable one). */
export const ICON_SET = [
  { file: "icon-192.png", size: 192, kind: "tile" },
  { file: "icon-512.png", size: 512, kind: "tile" },
  { file: "maskable-192.png", size: 192, kind: "maskable" },
  { file: "maskable-512.png", size: 512, kind: "maskable" },
  { file: "apple-touch-180.png", size: 180, kind: "apple-touch" },
];

/** Portrait iPhone sizes of D-07: CSS size and device pixel ratio. */
const SPLASH_CSS_SIZES = [
  [375, 667, 2],
  [390, 844, 3],
  [393, 852, 3],
  [402, 874, 3],
  [420, 912, 3],
  [430, 932, 3],
  [440, 956, 3],
];
export const SPLASH_DEVICES = SPLASH_CSS_SIZES.map(([width, height, scale]) => {
  const pxWidth = width * scale;
  const pxHeight = height * scale;
  return {
    width,
    height,
    scale,
    pxWidth,
    pxHeight,
    file: `splash-${pxWidth}x${pxHeight}.png`,
    media: `(device-width: ${width}px) and (device-height: ${height}px) and (-webkit-device-pixel-ratio: ${scale}) and (orientation: portrait)`,
  };
});

/** The mark centred on a bg fill, `width` x `height` user units, mark `markWidth` wide. */
function markOnBgSvg(width, height, markWidth, tokens) {
  const scale = markWidth / GRID_WIDTH;
  const tx = (width - markWidth) / 2;
  const ty = (height - GRID_HEIGHT * scale) / 2;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="${tokens.bg}"/>`,
    `<g transform="translate(${tx} ${ty}) scale(${scale})" shape-rendering="crispEdges">`,
    ...markElements(tokens),
    `</g>`,
    `</svg>`,
  ].join("\n");
}

/** Opaque full bleed square (no rounded corners, no ring) for the maskable and apple-touch icons. */
export const fullBleedIconSvg = (size, tokens = APPICON_TOKENS) =>
  markOnBgSvg(size, size, MASKABLE_MARK_WIDTH_RATIO * size, tokens);

/** Opaque splash: bg fill with the mark centred, no tile. */
export const splashSvg = (width, height, tokens = APPICON_TOKENS) =>
  markOnBgSvg(width, height, SPLASH_MARK_RATIO * Math.min(width, height), tokens);

/** Builds an .icns file: 'icns' + big-endian total length, then [type, length, data] chunks.
 *  `chunks` is [{ type: "ic08", data: <PNG buffer> }, ...]. */
export function icnsFile(chunks) {
  const parts = chunks.map(({ type, data }) => {
    if (type.length !== 4) throw new Error(`bad icns type ${type}`);
    const head = Buffer.alloc(8);
    head.write(type, 0, "ascii");
    head.writeUInt32BE(8 + data.length, 4);
    return Buffer.concat([head, data]);
  });
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.write("icns", 0, "ascii");
  head.writeUInt32BE(8 + body.length, 4);
  return Buffer.concat([head, body]);
}
