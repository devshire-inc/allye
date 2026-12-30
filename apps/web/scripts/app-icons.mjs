// Regenerates every web and desktop app icon from one SVG source: the static `appicon` tile of
// AllyeLogo (allye theme, no motion, no wordmark), see scripts/brand-static.mjs.
// Usage: node apps/web/scripts/app-icons.mjs
// Not part of the build; run it when the brand changes. Needs /usr/bin/rsvg-convert and /usr/bin/magick
// (ImageMagick, only to pack .ico files). Output is deterministic: a second run leaves git clean.
// Writes: public/{allye-logo.png (512), favicon.svg, favicon.ico (16/32/48), logos/favicon-32.png} and
// apps/desktop/resources/icons/{icon.png (256), 32x32.png, 128x128.png, 128x128@2x.png (256),
// source-1024.png, icon.ico (16..256), icon.icns (ic07..ic10 PNG chunks)}.
// Also writes public/icons/{icon-192,icon-512,maskable-192,maskable-512,apple-touch-180}.png and the seven
// public/splash/splash-<w>x<h>.png iPhone images (see ICON_SET and SPLASH_DEVICES in brand-static.mjs).
// public/logos/email and the brand-kit SVGs are not touched (see email-logos.mjs).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ICON_SET, SPLASH_DEVICES, appIconSvg, fullBleedIconSvg, icnsFile, splashSvg } from "./brand-static.mjs";

const RSVG = "/usr/bin/rsvg-convert";
const MAGICK = "/usr/bin/magick";
const SOURCE_SIZE = 1024;
const WEB_FAVICON_SIZES = [16, 32, 48];
const DESKTOP_ICO_SIZES = [16, 32, 48, 64, 128, 256];
const ICNS_TYPES = [
  ["ic07", 128],
  ["ic08", 256],
  ["ic09", 512],
  ["ic10", 1024],
];

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = join(web, "public");
const desktopDir = join(web, "..", "desktop", "resources", "icons");
mkdirSync(join(publicDir, "logos"), { recursive: true });
mkdirSync(desktopDir, { recursive: true });

const tmp = mkdtempSync(join(tmpdir(), "app-icons-"));
try {
  const svgPath = join(tmp, "appicon.svg");
  writeFileSync(svgPath, appIconSvg(SOURCE_SIZE));

  // Every raster is rendered straight from the SVG at its own size (no resampling of rasters).
  const sizes = new Set([32, 64, 128, 256, 512, SOURCE_SIZE, ...WEB_FAVICON_SIZES, ...DESKTOP_ICO_SIZES]);
  const png = {};
  for (const size of sizes) {
    png[size] = join(tmp, `${size}.png`);
    execFileSync(RSVG, ["-w", String(size), "-h", String(size), "-b", "none", "-o", png[size], svgPath]);
  }
  const ico = (out, list) => execFileSync(MAGICK, [...list.map((s) => png[s]), out]);

  // Web.
  writeFileSync(join(publicDir, "favicon.svg"), appIconSvg(32) + "\n");
  writeFileSync(join(publicDir, "allye-logo.png"), readFileSync(png[512]));
  writeFileSync(join(publicDir, "logos", "favicon-32.png"), readFileSync(png[32]));
  ico(join(publicDir, "favicon.ico"), WEB_FAVICON_SIZES);

  // Desktop.
  const copy = (name, size) => writeFileSync(join(desktopDir, name), readFileSync(png[size]));
  copy("icon.png", 256);
  copy("32x32.png", 32);
  copy("128x128.png", 128);
  copy("128x128@2x.png", 256);
  copy("source-1024.png", SOURCE_SIZE);
  ico(join(desktopDir, "icon.ico"), DESKTOP_ICO_SIZES);
  writeFileSync(
    join(desktopDir, "icon.icns"),
    icnsFile(ICNS_TYPES.map(([type, size]) => ({ type, data: readFileSync(png[size]) }))),
  );
  // Installable icons (ALY-272 D-05) and iPhone splash (D-07), all from the same mark geometry.
  // tile: the appicon tile above (transparent corners, purpose any). maskable and apple-touch: opaque full bleed
  // bg square with the mark scaled into the 80% safe circle. apple-touch uses the same full bleed look as the
  // maskable icon: iOS rounds it itself and fills transparency, so a tile with transparent corners would show
  // black corners, and the frame-less look keeps the three consistent.
  const render = (svg, name, width, height, out) => {
    const svgFile = join(tmp, `${name}.svg`);
    writeFileSync(svgFile, svg);
    execFileSync(RSVG, ["-w", String(width), "-h", String(height), "-b", "none", "-o", out, svgFile]);
  };
  const iconsDir = join(publicDir, "icons");
  const splashDir = join(publicDir, "splash");
  mkdirSync(iconsDir, { recursive: true });
  mkdirSync(splashDir, { recursive: true });
  for (const { file, size, kind } of ICON_SET) {
    const svg = kind === "tile" ? appIconSvg(size) : fullBleedIconSvg(size);
    render(svg, file, size, size, join(iconsDir, file));
  }
  for (const { file, pxWidth, pxHeight } of SPLASH_DEVICES) {
    render(splashSvg(pxWidth, pxHeight), file, pxWidth, pxHeight, join(splashDir, file));
  }
  console.log(`icons written to ${publicDir} and ${desktopDir}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
