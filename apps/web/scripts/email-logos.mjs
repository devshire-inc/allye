// Regenerates the email logo PNGs (static v2 AllyeLogo lockup) with rsvg-convert.
// Usage: node apps/web/scripts/email-logos.mjs
// Not part of the build; run it when the brand changes. Needs `rsvg-convert` and
// the JetBrains Mono font (Nerd Font build) installed.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GRID_WIDTH, THEMES, markElements } from "./brand-static.mjs";

// Layout from AllyeLogo.tsx: 3 px per grid pixel, gap 0.28 x 36 ~ 10, font 0.8 x 36 = 28.8, letter-spacing -0.03em.
const SCALE = 3;
const GAP = 10;
const WORDMARK_X = GRID_WIDTH * SCALE + GAP; // 49
const WORDMARK_Y = 28.4;
const FONT_SIZE = 28.8;
const LETTER_SPACING = -0.864;
const WIDTH = 149;
const HEIGHT = 36;
const FONT_FAMILY = "JetBrainsMono Nerd Font, JetBrains Mono, monospace";

// A thin white edge around the name: unseen on white, it keeps the name readable where a mail client darkens the card
// and keeps the light logo. Half of the stroke is under the fill, so 1 unit shows (2 px in the PNG).
const LIGHT_EDGE = ' stroke="#FFFFFF" stroke-width="2" stroke-linejoin="round" paint-order="stroke"';

const buildSvg = (tokens, edge = "") => {
  const { a, t } = tokens;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">`,
    `<g transform="scale(${SCALE})" shape-rendering="crispEdges">`,
    ...markElements(tokens),
    `</g>`,
    `<text x="${WORDMARK_X}" y="${WORDMARK_Y}" font-family="${FONT_FAMILY}" font-weight="700" font-size="${FONT_SIZE}" letter-spacing="${LETTER_SPACING}" fill="${t}"${edge}>allye<tspan fill="${a}">_</tspan></text>`,
    `</svg>`,
  ].join("\n");
};

const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "logos", "email");
mkdirSync(outDir, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), "email-logos-"));
try {
  for (const [name, tokens] of Object.entries(THEMES)) {
    const svg = join(tmp, `logo-${name}.svg`);
    const png = join(outDir, `logo-${name}.png`);
    writeFileSync(svg, buildSvg(tokens, name === "light" ? LIGHT_EDGE : ""));
    execFileSync("rsvg-convert", ["-z", "2", "-b", "none", "-o", png, svg]);
    console.log(`${png} ${statSync(png).size} bytes`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
