// Initial-JS budget check (ALY-67: AC-11, AC-12, BR-09, D-09).
//
//   node scripts/check-bundle.mjs [--desktop]      (bun run check:bundle [-- --desktop])
//
// After `bun run build`, reads dist/.vite/manifest.json (vite.config.ts: build.manifest), takes the
// initial JS = every entry chunk plus its transitive static imports (never dynamic imports), each
// file once, gzips the built bytes and compares the sum with bundle-budget.json
// { "initial": <kB>, "baseline": <kB> }: only `initial` is enforced; `baseline` records the measured
// baseline and is printed. The budget only goes down: lower `initial` when the bundle shrinks, never
// raise it without a decision (BR-09). kB = 1000 bytes and gzip = node:zlib defaults, as in Vite's build
// report; it refuses to run under Bun, whose zlib gives different sizes (the package script calls node).
// Exit 1 when over the budget or when the manifest or the budget is missing or invalid.
// --desktop (after `bun run build:desktop`) also fails on absolute or cross-origin chunk/asset URLs.
// Both modes also assert the self-hosted fonts (ALY-68 AC-10, BR-07): assertFonts(), and that the
// dev-only Live demo harness (live-demo.html, src/v2/screens/live/dev/) is absent (ALY-215 AC-18): assertNoLiveDemo(),
// and that the lazy v2 modules (LAZY_V2_MODULES) load on demand only (ALY-70 NFR-01): assertLazyV2Modules().
// The service worker part (ALY-273.2): assertServiceWorker() wants a non-empty sw.js that is not part of the Vite manifest (AC-01, AC-04),
// assertSidecar() reads dist/.vite/precache-manifest.json (AC-05, AC-06), assertEmbeddedHashes() wants the
// sha256 of the final index.html and theme-boot.js inside sw.js (AC-10), assertWorkerSources() scans src/sw (AC-07),
// assertWorkerBundle() scans the emitted sw.js (AC-07) and assertWorkboxPins() wants exact workbox versions (AC-07).
// Kill mode (ALY-273.7, AC-24): with VITE_PWA_KILL exactly "1" in the environment (web only; --desktop ignores it) sw.js must be the
// kill worker (assertKillWorker(): no fetch handler, no precache, skipWaiting, unregister, caches.delete, navigate), the sidecar must
// be absent (assertNoPrecacheSidecar()) and no script may register a worker; the sidecar and embedded-hash checks do not apply.
// The installable-app part (ALY-272): assertPwaManifest() wants manifest.webmanifest with the D-04 values (web) or
// no manifest, manifest link or sw.js (--desktop), and assertHtmlHead() wants the viewport-fit, the one theme-color
// meta before the theme-boot.js script, the three apple-mobile-web-app metas and icon/touch/startup/manifest hrefs
// that start with the web base and resolve to real files (web) or stay relative (--desktop).
// Types: check-bundle.d.mts. Tests: src/test/__tests__/check-bundle.test.ts.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  appShellKey,
  assertPrecacheSidecar,
  buildPrecacheSidecar,
  initialChunks,
  PRECACHE_LIMIT_BYTES,
  PRECACHE_REVISIONED_FILES,
  PRECACHE_SIDECAR_FILE,
  precacheFiles,
  sha256Hex,
} from "./lib/initial-chunks.mjs";

/** apps/web, from this file's location (scripts/), whatever the process cwd is. */
const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Where Vite 5 writes the manifest with `build.manifest: true`, relative to dist/. */
export const MANIFEST = ".vite/manifest.json";
export const BUDGET_FILE = "bundle-budget.json";
/** Bytes per kB, as in Vite's build report. */
export const KB = 1000;
/** The web build's base, as in vite.config.ts (`base: '/hq/'` outside desktop mode). */
const WEB_BASE = "/hq/";
/** The approved headroom above the measured initial JS (spec ALY-67 Contracts, +2%), in percent. */
const HEADROOM_PERCENT = 2;

/** @typedef {import("./lib/initial-chunks.d.mts").ManifestChunk} ManifestChunk Vite build-manifest entry (Vite 5: dist/.vite/manifest.json). */

/** Thrown for every expected failure (missing or invalid input); the CLI prints it and exits 1. */
export class CheckError extends Error {}

const USAGE = "usage: check-bundle.mjs [--desktop]";

/**
 * @param {string[]} argv
 * @returns {{ desktop: boolean }}
 */
export function parseArgs(argv) {
  let desktop = false;
  for (const arg of argv) {
    // `bun run check:bundle -- --desktop` may forward the separator itself.
    if (arg === "--") continue;
    if (arg === "--desktop") desktop = true;
    // A typo such as --destkop must not silently skip the desktop check.
    else throw new CheckError(`unknown argument "${arg}" (${USAGE})`);
  }
  return { desktop };
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * @param {string} file
 * @param {string} what name used in the messages
 * @param {string} [hint] appended when the file does not exist
 */
function readJson(file, what, hint = "") {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (failure) {
    if (failure.code === "ENOENT") throw new CheckError(`${what} not found at ${file}${hint}`);
    throw new CheckError(`${what} at ${file} cannot be read (${failure.message})`);
  }
  try {
    return JSON.parse(text);
  } catch (failure) {
    throw new CheckError(`${what} at ${file} is not valid JSON (${failure.message})`);
  }
}

/**
 * Reads and validates dist/.vite/manifest.json: every chunk has a file, list fields are string
 * lists, every static import is a key of the manifest, and at least one chunk is an entry.
 * @param {string} distDir
 * @returns {Record<string, ManifestChunk>}
 */
export function readManifest(distDir) {
  const file = path.join(distDir, MANIFEST);
  const manifest = readJson(file, "Vite manifest", " (run `bun run build` first; vite.config.ts keeps build.manifest on)");
  const invalid = (/** @type {string} */ why) => new CheckError(`Vite manifest at ${file} is invalid: ${why}`);
  if (!isObject(manifest)) throw invalid("expected an object of chunks");
  for (const [key, chunk] of Object.entries(manifest)) {
    if (!isObject(chunk) || typeof chunk.file !== "string" || chunk.file === "") throw invalid(`"${key}" has no file`);
    for (const field of ["imports", "dynamicImports", "css", "assets"]) {
      const list = chunk[field];
      if (list !== undefined && !(Array.isArray(list) && list.every((item) => typeof item === "string"))) {
        throw invalid(`"${key}".${field} is not a list of strings`);
      }
    }
    for (const dep of chunk.imports ?? []) {
      if (!Object.hasOwn(manifest, dep)) throw invalid(`"${key}" imports "${dep}", which is not in it`);
    }
  }
  if (!Object.values(manifest).some((chunk) => chunk.isEntry === true)) {
    throw new CheckError(`Vite manifest at ${file} has no entry chunk (isEntry)`);
  }
  return manifest;
}

/** @param {unknown} value */
const isPositiveNumber = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * Reads bundle-budget.json = { "initial": <kB gzip>, "baseline"?: <kB gzip> }. Only `initial` is
 * enforced; `baseline` records the measured baseline and is printed, but a present non-number is an
 * error so a typo cannot hide.
 * @param {string} file path of bundle-budget.json
 * @returns {{ initial: number, baseline?: number }} kB (gzip)
 */
export function readBudget(file) {
  const budget = readJson(file, BUDGET_FILE);
  const initial = isObject(budget) ? budget.initial : undefined;
  if (!isPositiveNumber(initial)) {
    throw new CheckError(`${BUDGET_FILE} at ${file} must be { "initial": <kB gzip> } with a positive number`);
  }
  if (!Object.hasOwn(budget, "baseline")) return { initial };
  if (!isPositiveNumber(budget.baseline)) {
    throw new CheckError(`${BUDGET_FILE} at ${file}: "baseline" must be a positive number (kB gzip) when present`);
  }
  return { initial, baseline: budget.baseline };
}

// initialChunks (every `isEntry` chunk plus its transitive static `imports`, never `dynamicImports`) and the service
// worker precache plan (ALY-273.1: appShellKey, precacheFiles, PRECACHE_LIMIT_BYTES, assertPrecacheSidecar) live in
// scripts/lib/initial-chunks.mjs, shared with vite.config.ts (which builds the sidecar with it). Re-exported here under
// the same names; run() reads the sidecar through assertSidecar() below.
export { appShellKey, assertPrecacheSidecar, buildPrecacheSidecar, initialChunks, PRECACHE_LIMIT_BYTES, PRECACHE_SIDECAR_FILE, precacheFiles, sha256Hex };

/**
 * Raw and gzip size of each file, read from the build output.
 * @param {string} distDir
 * @param {string[]} files paths relative to distDir
 * @returns {{ file: string, raw: number, gzip: number }[]}
 */
export function measure(distDir, files) {
  return files.map((file) => {
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(distDir, file));
    } catch {
      throw new CheckError(`initial chunk ${file} (listed in the Vite manifest) is missing from ${distDir}`);
    }
    return { file, raw: bytes.length, gzip: gzipSync(bytes).length };
  });
}

// --desktop (AC-12). Electron loads dist/index.html from file://, so every chunk and asset URL must
// be relative to the file that holds it: an absolute path ("/hq/assets/x.js") resolves to the
// filesystem root, and a protocol-relative or schemed URL ("//cdn/x.js", "https://other/x.js") is
// another origin. Only what references a chunk or asset is checked, never every string, so API
// URLs, links and routes in app code cannot fail it:
//   - HTML: <script src> and <link href>: what Vite injects for the entry, its CSS and modulepreloads,
//     plus the icons of index.html. Links that load nothing are skipped: preconnect, dns-prefetch,
//     canonical and alternate (an "alternate stylesheet" is still checked).
//   - CSS: every url(...) and @import, which always fetch a resource (data: and #fragment are inline).
//   - JS: every `import("…")` call argument (a dynamic import is always a module fetch, with or
//     without an extension); static `from "…"` / `import "…"` specifiers that name a module or style
//     file (.js, .mjs, .cjs, .css, .json, .wasm), so prose such as 'imported from "https://…"' passes;
//     bare names pass. The base in Vite's preload helper (`function(dep){return"<base>"+dep}`,
//     emitted only for a non-relative base; the relative form is `new URL(dep, importerUrl)`). And
//     every string that ends with the name of a file the build wrote to dist/, which covers the
//     __vite__mapDeps lists and imported-asset URLs: a content-hashed manifest file is ours wherever
//     it appears; an unhashed public file (logo.png) only at its own root-relative path ("/logo.png")
//     or under the web base ("/hq/logo.png", hand-written; Vite never writes /hq/ into a desktop
//     build), not "/media/u/logo.png" or "https://elsewhere/logo.png". So on the web build (base /hq/)
//     --desktop reports 4 URLs: the preload-helper base, "/hq/allye-logo.png" and the 2 index.html refs.
// Known false-positive shapes (JS is scanned with patterns, not parsed): a string literal holding
// import source text with an absolute or cross-origin module, e.g. 'from "https://cdn.x/lib.js"' or
// 'import("https://esm.sh/x")'; and a string equal to a public file's root-relative or web-base
// path, e.g. "/favicon.ico", which is a broken URL under file:// anyway. Neither occurs in today's
// web or desktop build.

/** True when `url` stays inside dist/ for a page loaded from file://.../dist/index.html. */
export function isRelativeUrl(url) {
  return !/^(?:[a-z][a-z\d+.-]*:|[/\\])/i.test(url.trim());
}

/** @param {string} url */
const isInline = (url) => /^\s*(?:data:|#)/i.test(url);

/**
 * Paths of the files in `dir`, relative to it with "/" separators; dist/.vite is metadata.
 * @param {string} dir
 * @param {string} [prefix] sub-folder being listed, relative to dir
 * @returns {string[]}
 */
function listFiles(dir, prefix = "") {
  return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return rel === ".vite" ? [] : listFiles(dir, rel);
    return [rel];
  });
}

/** @param {string} text */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A <link> whose href is not fetched as a chunk or asset: connection hints, the canonical URL and
 * alternate versions of the page (but an "alternate stylesheet" loads CSS).
 * @param {string} rel
 */
function loadsNothing(rel) {
  const tokens = rel.toLowerCase().split(/\s+/);
  if (tokens.some((token) => token === "preconnect" || token === "dns-prefetch" || token === "canonical")) return true;
  return tokens.includes("alternate") && !tokens.includes("stylesheet");
}

/** The attributes of a tag's attribute text, by lower-case name. @param {string} attrs @returns {Record<string, string>} */
function parseAttrs(attrs) {
  return Object.fromEntries(
    [...attrs.matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)].map(([, name, dq, sq, bare]) => [
      name.toLowerCase(),
      dq ?? sq ?? bare,
    ]),
  );
}

/** @param {string} html @returns {{ url: string, kind: string }[]} */
function htmlRefs(html) {
  const refs = [];
  for (const [, tag, attrs] of html.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<(script|link)\b([^>]*)>/gi)) {
    const attr = parseAttrs(attrs);
    if (tag.toLowerCase() === "script" && attr.src !== undefined) refs.push({ url: attr.src, kind: "<script src>" });
    if (tag.toLowerCase() === "link" && attr.href !== undefined && !loadsNothing(attr.rel ?? "")) {
      refs.push({ url: attr.href, kind: `<link rel="${attr.rel ?? ""}" href>` });
    }
  }
  return refs;
}

/** @param {string} css @returns {{ url: string, kind: string }[]} */
function cssRefs(css) {
  const refs = [];
  for (const [, dq, sq, bare] of css.matchAll(/\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi)) {
    refs.push({ url: dq ?? sq ?? bare, kind: "CSS url()" });
  }
  for (const [, dq, sq] of css.matchAll(/@import\s+(?:"([^"]*)"|'([^']*)')/gi)) refs.push({ url: dq ?? sq, kind: "CSS @import" });
  return refs.filter(({ url }) => url !== "");
}

/**
 * @param {string} js
 * @param {{ pattern: RegExp | null, byName: Map<string, { rel: string, hashed: boolean }[]> }} emitted
 * @returns {{ url: string, kind: string, ours?: boolean }[]}
 */
function jsRefs(js, emitted) {
  const refs = [];
  // The keyword must not end a string ("from" as a literal) and the specifier holds URL characters
  // only, so text that merely sits between two string literals is not taken for an import.
  const specifier = String.raw`(["'])([^"'\`\s,;(){}<>$\\]+)\1`;
  // import("x") or import("x", options): the argument of a dynamic import is always a module fetch.
  for (const [, , url] of js.matchAll(new RegExp(String.raw`(?<![\w$."'\`])import\s*\(\s*${specifier}\s*[,)]`, "g"))) {
    refs.push({ url, kind: "dynamic import()" });
  }
  for (const [, , url] of js.matchAll(new RegExp(String.raw`(?<![\w$."'\`])(?:import\s*|from\s*)${specifier}`, "g"))) {
    // Only a module or style file is a chunk reference; "/api/v1/specs" or "https://site/docs"
    // quoted after "from" inside a message string is not.
    if (/\.(?:[cm]?js|css|json|wasm)$/i.test(url.replace(/[?#].*$/, ""))) refs.push({ url, kind: "import specifier" });
  }
  const helper = /function\s*\(\s*([\w$]+)\s*\)\s*\{\s*return\s*(["'`])([^"'`]*)\2\s*\+\s*\1\s*;?\s*\}\s*[,;]\s*(?:(?:const|let|var)\s+)?[\w$]+\s*=\s*\{\s*\}/g;
  for (const [, , , base] of js.matchAll(helper)) refs.push({ url: base, kind: "Vite preload helper base" });
  if (emitted.pattern) {
    for (const match of js.matchAll(emitted.pattern)) {
      // The URL around the file name: back to the opening delimiter (quote, paren, space, ...).
      let start = match.index;
      while (start > 0 && /[\w\-.~:/@%?#&!$]/.test(js[start - 1])) start--;
      const url = js.slice(start, match.index + match[0].length);
      // A content-hashed name is ours wherever it appears; an unhashed public file only at its own
      // root-relative path or under the web base (relative forms pass either way).
      const ours = (emitted.byName.get(match[0]) ?? []).some(
        ({ rel, hashed }) => hashed || url === `/${rel}` || url === `${WEB_BASE}${rel}`,
      );
      refs.push({ url, kind: "chunk/asset URL in JS", ours });
    }
  }
  return refs;
}

/**
 * Every chunk/asset URL of the build that is absolute or cross-origin (see the comment above).
 * @param {string} distDir
 * @param {Record<string, ManifestChunk>} manifest
 * @returns {{ checked: number, offenders: { file: string, url: string, kind: string }[] }}
 */
export function nonRelativeUrls(distDir, manifest) {
  const files = listFiles(distDir);
  const hashed = new Set(Object.values(manifest).flatMap((chunk) => [chunk.file, ...(chunk.css ?? []), ...(chunk.assets ?? [])]));
  /** @type {Map<string, { rel: string, hashed: boolean }[]>} */
  const byName = new Map();
  for (const rel of files) {
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    byName.set(name, [...(byName.get(name) ?? []), { rel, hashed: hashed.has(rel) }]);
  }
  const names = [...byName.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const emitted = { byName, pattern: names.length ? new RegExp(`(?<![\\w.-])(?:${names.join("|")})(?![\\w.-])`, "g") : null };

  let checked = 0;
  const offenders = [];
  const seen = new Set();
  for (const file of files) {
    let refs;
    if (/\.html?$/i.test(file)) refs = htmlRefs(fs.readFileSync(path.join(distDir, file), "utf8"));
    else if (/\.css$/i.test(file)) refs = cssRefs(fs.readFileSync(path.join(distDir, file), "utf8"));
    else if (/\.[cm]?js$/i.test(file)) refs = jsRefs(fs.readFileSync(path.join(distDir, file), "utf8"), emitted);
    else continue;
    for (const { url, kind, ours = true } of refs) {
      checked++;
      if (!ours || isInline(url) || isRelativeUrl(url)) continue;
      const key = `${file}\n${url}\n${kind}`;
      if (!seen.has(key)) offenders.push({ file, url, kind });
      seen.add(key);
    }
  }
  return { checked, offenders };
}

// Fonts (ALY-68: AC-10, BR-07, D-08). Inter and JetBrains Mono come from the @fontsource-variable
// packages, bundled by Vite as hashed woff2 assets (inter-latin-wght-normal-<hash>.woff2). The
// Electron CSP allows font-src 'self' data: only, so the build must hold at least one woff2 per
// family and no font loaded from another origin.

/** Font families the build must emit as woff2: the file-name prefix the packages use. */
export const FONT_FAMILIES = [
  { family: "Inter", prefix: "inter-" },
  { family: "JetBrains Mono", prefix: "jetbrains-mono-" },
];
/** Third-party font hosts, wherever their name appears in dist text files. */
const FONT_HOSTS = /fonts\.(?:googleapis|gstatic)\.com/i;

/**
 * Fails (CheckError, naming the file) when a font family has no emitted .woff2 in dist/, or when a
 * dist CSS/HTML/JS file references a third-party font host or loads an @font-face / @import URL
 * that is absolute or protocol-relative.
 * @param {string} distDir
 * @returns {{ woff2: Record<string, string[]> }} emitted woff2 files by family
 */
export function assertFonts(distDir) {
  const files = listFiles(distDir);
  /** @type {Record<string, string[]>} */
  const woff2 = {};
  for (const { family, prefix } of FONT_FAMILIES) {
    woff2[family] = files.filter((rel) => {
      const name = rel.slice(rel.lastIndexOf("/") + 1).toLowerCase();
      return name.endsWith(".woff2") && name.startsWith(prefix);
    });
    if (woff2[family].length === 0) {
      throw new CheckError(
        `no ${family} .woff2 emitted in ${distDir} (expected a file named ${prefix}*.woff2 from @fontsource-variable; ` +
          "fonts must be self-hosted, see src/v2/tokens/fonts.css)",
      );
    }
  }
  for (const file of files) {
    if (!/\.(?:html?|css|[cm]?js)$/i.test(file)) continue;
    const text = fs.readFileSync(path.join(distDir, file), "utf8");
    const host = text.match(FONT_HOSTS);
    if (host) throw new CheckError(`third-party font host "${host[0]}" referenced in ${path.join(distDir, file)}`);
    const isHtml = /\.html?$/i.test(file);
    if (!isHtml && !/\.css$/i.test(file)) continue;
    // CSS files, and the <style> blocks and style="" attributes of HTML, plus <script src> / <link href>.
    const css = isHtml
      ? [...text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n") +
        [...text.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map((m) => m[1] ?? m[2]).join("\n")
      : text;
    for (const { url, kind } of [...cssRefs(css), ...(isHtml ? htmlRefs(text) : [])]) {
      if (isInline(url) || isRelativeUrl(url)) continue;
      // Root-relative ("/hq/assets/x") stays on the origin; a scheme or "//host" is another origin.
      if (/^(?:[a-z][a-z\d+.-]*:)?\/\//i.test(url.trim()) || /^[a-z][a-z\d+.-]*:/i.test(url.trim())) {
        throw new CheckError(`absolute or cross-origin URL "${url}" (${kind}) in ${path.join(distDir, file)}`);
      }
    }
  }
  return { woff2 };
}

// Live demo harness (ALY-215: AC-18, BR-11, D-19). live-demo.html and src/v2/screens/live/dev/ are a
// dev-server-only entry: a production or desktop build must hold no trace of them. A trace is a dist file or
// manifest entry named live-demo.html or under screens/live/dev/, or text (HTML, CSS, JS, source maps) naming one
// of those, carrying the marker constant of src/v2/screens/live/dev/main.tsx or the `window.__liveDemo` global.

/** Unique marker of the harness sources (LIVE_DEMO_MARKER in src/v2/screens/live/dev/main.tsx). */
export const LIVE_DEMO_MARKER = "__ALLYE_LIVE_DEMO__";
const LIVE_DEMO_PATH = /(?:^|[\\/])live-demo\.html$|screens[\\/]live[\\/]dev[\\/]/i;
const LIVE_DEMO_TEXT = /live-demo\.html|screens[\\/]live[\\/]dev[\\/]|__ALLYE_LIVE_DEMO__|__liveDemo/;

/**
 * Fails (CheckError, naming the file) when the build holds the Live demo harness.
 * @param {string} distDir
 * @param {Record<string, ManifestChunk>} [manifest] checked by key and file when given
 */
export function assertNoLiveDemo(distDir, manifest = {}) {
  const found = (/** @type {string} */ where, /** @type {string} */ what) =>
    new CheckError(`the dev-only Live demo harness must not be part of the build: ${what} in ${where} (see ALY-215 D-19)`);
  for (const [key, chunk] of Object.entries(manifest)) {
    for (const name of [key, chunk.file, chunk.src ?? ""]) {
      if (name && LIVE_DEMO_PATH.test(name)) throw found(path.join(distDir, MANIFEST), `"${name}"`);
    }
  }
  for (const file of listFiles(distDir)) {
    if (LIVE_DEMO_PATH.test(file)) throw found(path.join(distDir, file), "a harness file");
    if (!/\.(?:html?|css|[cm]?js|map)$/i.test(file)) continue;
    const match = fs.readFileSync(path.join(distDir, file), "utf8").match(LIVE_DEMO_TEXT);
    if (match) throw found(path.join(distDir, file), `"${match[0]}"`);
  }
}

// Lazy v2 modules (ALY-70: NFR-01, "v2 adds no editor/engine code to the initial JS"). The v2 modules that must
// load on demand only, each with the unique marker constant its source exports (and that is read at runtime, so
// minification and tree-shaking keep it in whatever chunk holds the module): the Document editor chunk
// (ALY-70.2, ALY-73.17: the v2 MarkdownViewer + Editor, TipTap, marked; read by DocumentBody) and the two
// GraphViewport engine chunks (ALY-70.5: @xyflow/react, react-force-graph-2d; read by the loaders of
// src/v2/patterns/graph/adapter.ts into the engine's `data-engine-chunk`).
// Two signals:
//   1. Marker (decisive): the module fails when its marker is in any initial chunk. A static import folds
//      the module into its importer's chunk and leaves no manifest key for it, so a key-based check alone
//      would report "not in this build" for exactly the violation it exists to catch.
//   2. Manifest key (second signal): when the module has its own chunk, no chunk may import it statically
//      and that chunk must not be an entry or reached from one through static imports.
// "not in this build" only when no dist JS file holds the marker and the manifest has no key.
// Honest scope: no v2 screen is registered yet, so v2/patterns is unreachable from the production entry and
// today's build prints "not in this build" for every module (the assertion is vacuous until a screen renders a
// Document or a GraphViewport). The proofs that hold today are the fixture tests
// (src/test/__tests__/check-bundle.test.ts) and the import-graph tests of the barrel
// (src/v2/patterns/document/__tests__/lazy-editor.test.tsx, src/v2/patterns/graph/__tests__/lazy-engines.test.tsx).
// It looks at the module's own marker only, not at shared dependencies: v1 code may still bundle the same
// editor or engine code (ProseMirror/TipTap are in today's v1 initial chunk; v1's task and memory graphs import
// @xyflow/react and react-force-graph-2d on their own terms, which this check does not change).

/** The v2 modules that must stay lazy: manifest source key and marker constant. */
export const LAZY_V2_MODULES = [
  { module: "src/v2/patterns/document/editor-module.ts", marker: "__ALLYE_V2_DOCUMENT_EDITOR_CHUNK__" },
  { module: "src/v2/patterns/graph/adapters/xyflow.tsx", marker: "__ALLYE_V2_GRAPH_XYFLOW_CHUNK__" },
  { module: "src/v2/patterns/graph/adapters/force-graph.tsx", marker: "__ALLYE_V2_GRAPH_FORCE_GRAPH_CHUNK__" },
  // The connect-agent dialog and its guide data (ALY-254 NFR-04); the marker is CONNECT_DIALOG_CHUNK_MARKER, read as data-chunk.
  { module: "src/v2/shell/connect/ConnectAgentDialog.tsx", marker: "__ALLYE_V2_CONNECT_DIALOG_CHUNK__" },
];

/**
 * Fails (CheckError naming the module and the chunk or importer) when a listed module's marker is in an
 * initial chunk, when any chunk imports its own chunk statically, or when that chunk is part of the initial
 * JS; returns each module with the chunk file holding it (undefined when it is not in this build).
 * @param {string} distDir
 * @param {Record<string, ManifestChunk>} manifest
 * @param {readonly { module: string, marker: string }[]} [modules]
 * @returns {{ module: string, file: string | undefined }[]}
 */
export function assertLazyV2Modules(distDir, manifest, modules = LAZY_V2_MODULES) {
  const initial = initialChunks(manifest);
  /** @type {Map<string, string>} */
  const texts = new Map();
  const text = (/** @type {string} */ file) => {
    if (!texts.has(file)) {
      try {
        texts.set(file, fs.readFileSync(path.join(distDir, file), "utf8"));
      } catch {
        throw new CheckError(`chunk ${file} (listed in the Vite manifest) is missing from ${distDir}`);
      }
    }
    return /** @type {string} */ (texts.get(file));
  };
  const jsFiles = listFiles(distDir).filter((file) => /\.[cm]?js$/i.test(file));
  return modules.map(({ module, marker }) => {
    const fail = (/** @type {string} */ why) => new CheckError(`${module} must load on demand only (NFR-01): ${why}`);
    for (const file of initial) {
      if (text(file).includes(marker)) throw fail(`its marker is in the initial chunk ${file}`);
    }
    /** @type {string | undefined} */
    let file;
    if (Object.hasOwn(manifest, module)) {
      const chunk = manifest[module];
      if (typeof chunk.file !== "string" || chunk.file === "") throw new CheckError(`${module}: the manifest entry has no file`);
      const importers = Object.keys(manifest).filter((key) => (manifest[key].imports ?? []).includes(module));
      if (importers.length > 0) throw fail(`imported statically by ${importers.join(", ")}`);
      if (chunk.isEntry === true || initial.includes(chunk.file)) throw fail(`it is part of the initial JS (${chunk.file})`);
      file = chunk.file;
    }
    file ??= jsFiles.find((candidate) => text(candidate).includes(marker));
    return { module, file };
  });
}

// Installable app (ALY-272: AC-01, AC-02, AC-03, AC-05, AC-06, D-04, D-06, D-13). The web build (base /hq/) holds
// vite-plugin-pwa's manifest.webmanifest and the link it injects; the desktop build (Electron, file://) holds
// neither a manifest, a link nor a worker. index.html (both builds) carries the iOS tags: the web hrefs are
// absolute under the base so Add to Home Screen from a deep route finds the files, the desktop ones stay relative.

/** The default theme's `bg` (src/v2/tokens/themes.json, guarded by a test): manifest theme_color/background_color and the theme-color meta. */
export const PWA_THEME_COLOR = "#0A0C0A";
const PWA_MANIFEST_FILE = "manifest.webmanifest";
const PWA_WORKER_FILE = "sw.js";
/** Manifest values of D-04 that are plain strings. */
const PWA_MANIFEST_VALUES = {
  id: WEB_BASE,
  name: "Allye",
  short_name: "Allye",
  lang: "en",
  start_url: WEB_BASE,
  scope: WEB_BASE,
  display: "standalone",
  theme_color: PWA_THEME_COLOR,
  background_color: PWA_THEME_COLOR,
};
/** Fields D-04 leaves out on purpose. */
const PWA_MANIFEST_FORBIDDEN = ["orientation", "prefer_related_applications"];
/** The icons Chrome needs (192 and 512) in both purposes. */
const PWA_ICONS = [192, 512].flatMap((size) => ["any", "maskable"].map((purpose) => ({ sizes: `${size}x${size}`, purpose })));
/** index.html tags that must be exactly these (D-06): name -> content. */
const PWA_APPLE_METAS = {
  "apple-mobile-web-app-capable": "yes",
  "apple-mobile-web-app-title": "Allye",
  "apple-mobile-web-app-status-bar-style": "default",
};
/** `<link rel>` tokens whose href is an icon, a startup image or the manifest. */
const PWA_LINK_RELS = ["icon", "apple-touch-icon", "apple-touch-icon-precomposed", "apple-touch-startup-image", "manifest"];

/**
 * The meta, link and script tags of an HTML text, in order, with their offset.
 * @param {string} html
 * @returns {{ tag: string, attr: Record<string, string>, index: number }[]}
 */
function htmlTags(html) {
  return [...html.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<(meta|link|script)\b([^>]*)>/gi)].map((match) => ({
    tag: match[1].toLowerCase(),
    attr: parseAttrs(match[2]),
    index: match.index,
  }));
}

/** @param {string} distDir */
function readIndexHtml(distDir) {
  const file = path.join(distDir, "index.html");
  try {
    return { file, html: fs.readFileSync(file, "utf8") };
  } catch (failure) {
    if (failure.code === "ENOENT") throw new CheckError(`index.html not found at ${file}`);
    throw new CheckError(`index.html at ${file} cannot be read (${failure.message})`);
  }
}

/** The `<link>` tags of `tags` whose rel holds `token`. */
const linksWithRel = (/** @type {ReturnType<typeof htmlTags>} */ tags, /** @type {string} */ token) =>
  tags.filter(({ tag, attr }) => tag === "link" && (attr.rel ?? "").toLowerCase().split(/\s+/).includes(token));

/** True when `rel` (a path under dist) names a regular file other than the SPA's own index.html. */
function isAssetFile(distDir, rel) {
  if (rel === "" || rel === "index.html" || rel.split("/").includes("..")) return false;
  try {
    return fs.statSync(path.join(distDir, rel)).isFile();
  } catch {
    return false;
  }
}

/**
 * Fails (CheckError) unless the build holds what ALY-272 AC-01/AC-02 say: on web, a valid manifest.webmanifest with the
 * D-04 values, a 192 and a 512 icon of purpose any and of purpose maskable (each file in dist), linked from index.html;
 * on desktop, no manifest file, no manifest link and no sw.js.
 * @param {string} distDir
 * @param {boolean} desktop
 * @returns {{ present: boolean, icons: number }}
 */
export function assertPwaManifest(distDir, desktop) {
  const manifestFile = path.join(distDir, PWA_MANIFEST_FILE);
  const { file: indexFile, html } = readIndexHtml(distDir);
  const links = linksWithRel(htmlTags(html), "manifest");
  if (desktop) {
    for (const name of [PWA_MANIFEST_FILE, PWA_WORKER_FILE]) {
      const found = path.join(distDir, name);
      if (fs.existsSync(found)) throw new CheckError(`the desktop build must not hold ${name} (found at ${found}; vite.config.ts adds the PWA plugin only outside desktop mode)`);
    }
    if (links.length > 0) {
      throw new CheckError(`desktop build: index.html at ${indexFile} holds a manifest link (<link rel="manifest" href="${links[0].attr.href ?? ""}">), but the Electron build must have none`);
    }
    return { present: false, icons: 0 };
  }
  const manifest = readJson(manifestFile, PWA_MANIFEST_FILE, " (run `bun run build` first; vite-plugin-pwa writes it on the web build)");
  const invalid = (/** @type {string} */ why) => new CheckError(`${PWA_MANIFEST_FILE} at ${manifestFile} is invalid: ${why}`);
  if (!isObject(manifest)) throw invalid("expected an object");
  for (const [field, expected] of Object.entries(PWA_MANIFEST_VALUES)) {
    const value = manifest[field];
    const same = typeof value === "string" && (field.endsWith("_color") ? value.toLowerCase() === expected.toLowerCase() : value === expected);
    if (!same) throw invalid(`"${field}" is ${JSON.stringify(value)}, expected ${JSON.stringify(expected)} (D-04)`);
  }
  for (const field of PWA_MANIFEST_FORBIDDEN) {
    if (Object.hasOwn(manifest, field)) throw invalid(`"${field}" must not be set (D-04)`);
  }
  const icons = Array.isArray(manifest.icons) ? manifest.icons.filter(isObject) : [];
  for (const icon of icons) {
    const src = typeof icon.src === "string" ? icon.src : "";
    // The manifest is served at /hq/manifest.webmanifest: a relative src resolves against /hq/.
    const rel = src.startsWith(WEB_BASE) ? src.slice(WEB_BASE.length) : /^(?:[a-z][a-z\d+.-]*:|[/\\])/i.test(src) ? "" : src.replace(/^\.\//, "");
    if (!isAssetFile(distDir, rel.replace(/[?#].*$/, ""))) throw invalid(`icon "${src}" does not resolve to a file in dist`);
  }
  for (const { sizes, purpose } of PWA_ICONS) {
    if (!icons.some((icon) => icon.sizes === sizes && (icon.purpose ?? "any") === purpose)) {
      throw invalid(`no ${sizes} icon of purpose ${purpose} (Chrome install criteria, D-04)`);
    }
  }
  if (!links.some(({ attr }) => attr.href === `${WEB_BASE}${PWA_MANIFEST_FILE}`)) {
    throw new CheckError(`index.html at ${indexFile} does not link the manifest (<link rel="manifest" href="${WEB_BASE}${PWA_MANIFEST_FILE}"> is added by vite-plugin-pwa)`);
  }
  return { present: true, icons: icons.length };
}

/**
 * Fails (CheckError) unless index.html has what ALY-272 AC-05/AC-06 say: `viewport-fit=cover`, exactly one theme-color
 * meta with the default theme bg placed before the theme-boot.js script, the three apple-mobile-web-app metas (D-06),
 * and icon / apple-touch / startup-image / manifest hrefs that resolve to real files: under the web base on web
 * (a relative href breaks on a deep route), relative on desktop.
 * @param {string} distDir
 * @param {boolean} desktop
 * @returns {{ links: number }} how many icon, touch, startup and manifest links were resolved
 */
export function assertHtmlHead(distDir, desktop) {
  const { file, html } = readIndexHtml(distDir);
  const fail = (/** @type {string} */ why) => new CheckError(`index.html at ${file}: ${why}`);
  const tags = htmlTags(html);
  const metas = tags.filter(({ tag }) => tag === "meta");
  const metaNamed = (/** @type {string} */ name) => metas.filter(({ attr }) => (attr.name ?? "").toLowerCase() === name);

  const viewport = metaNamed("viewport");
  const fit = viewport.some(({ attr }) => (attr.content ?? "").split(",").some((part) => part.trim().toLowerCase() === "viewport-fit=cover"));
  if (!fit) throw fail('the viewport meta must hold viewport-fit=cover (AC-05)');

  const themes = metaNamed("theme-color");
  if (themes.length !== 1) throw fail(`it must hold exactly one theme-color meta, found ${themes.length} (AC-05)`);
  const color = themes[0].attr.content ?? "";
  if (color.toLowerCase() !== PWA_THEME_COLOR.toLowerCase()) {
    throw fail(`the theme-color meta is ${JSON.stringify(color)}, expected ${PWA_THEME_COLOR} (the default theme bg)`);
  }
  const boot = tags.find(({ tag, attr }) => tag === "script" && /(?:^|\/)theme-boot\.js(?:[?#].*)?$/.test(attr.src ?? ""));
  if (!boot) throw fail("the theme-boot.js script tag was not found");
  if (themes[0].index > boot.index) throw fail("the theme-color meta must come before the theme-boot.js script (theme-boot.js keeps it in sync with the theme)");

  for (const [name, expected] of Object.entries(PWA_APPLE_METAS)) {
    const found = metaNamed(name);
    if (found.length !== 1 || found[0].attr.content !== expected) {
      throw fail(`the ${name} meta must be present once with content ${JSON.stringify(expected)} (D-06), found ${JSON.stringify(found.map(({ attr }) => attr.content))}`);
    }
  }

  let links = 0;
  for (const { tag, attr } of tags) {
    const rel = (attr.rel ?? "").toLowerCase();
    if (tag !== "link" || !rel.split(/\s+/).some((token) => PWA_LINK_RELS.includes(token))) continue;
    const href = attr.href ?? "";
    const what = `<link rel="${attr.rel}" href="${href}">`;
    let target;
    if (desktop) {
      if (!isRelativeUrl(href)) throw fail(`${what} must stay relative on desktop (Electron loads dist/ from file://)`);
      target = href.replace(/^\.\//, "");
    } else {
      if (!href.startsWith(WEB_BASE)) throw fail(`${what} must start with "${WEB_BASE}" (a relative href resolves against the current route and misses on a deep route, AC-06)`);
      target = href.slice(WEB_BASE.length);
    }
    if (!isAssetFile(distDir, target.replace(/[?#].*$/, ""))) {
      throw fail(`${what} does not resolve to a file in dist (an unknown path under ${WEB_BASE} answers the SPA HTML, AC-06)`);
    }
    links++;
  }
  return { links };
}

// Service worker (ALY-273.2: AC-01, AC-04 to AC-07, AC-10). The worker is src/sw/sw.ts built by vite-plugin-pwa
// (injectManifest) into dist/sw.js, outside the app's Rollup entries; vite.config.ts also writes the precache sidecar.

const SW_SOURCE_DIR = path.join("src", "sw");
/** Source calls the worker must never make (BR-01, D-06, D-08): no run-time cache write, no extra route, no imported script. */
const SW_FORBIDDEN_SOURCE = [
  { name: "caches.open", pattern: /\bcaches\s*\.\s*open\b/ },
  { name: ".put(", pattern: /\.\s*put\s*\(/ },
  { name: ".add(", pattern: /\.\s*add\s*\(/ },
  { name: ".addAll(", pattern: /\.\s*addAll\s*\(/ },
  { name: "registerRoute", pattern: /\bregisterRoute\b/ },
  { name: "importScripts", pattern: /\bimportScripts\b/ },
];
/** What the emitted sw.js must not contain: dynamic code and third-party script hosts (word-boundary regexes only). */
const SW_FORBIDDEN_BUNDLE = [
  { name: "importScripts", pattern: /\bimportScripts\b/ },
  { name: "eval(", pattern: /\beval\s*\(/ },
  { name: "new Function", pattern: /\bnew\s+Function\b/ },
  {
    name: "a CDN host",
    pattern: /\b(?:unpkg\.com|(?:cdn\.)?jsdelivr\.net|cdnjs\.cloudflare\.com|cdnjs\.com|esm\.sh|skypack\.dev|ajax\.googleapis\.com|googleapis\.com|gstatic\.com|code\.jquery\.com|stackpath\.bootstrapcdn\.com|maxcdn\.bootstrapcdn\.com)\b/i,
  },
];
/** Exact semver: `1.2.3`, with an optional pre-release; no range, tag, URL or protocol. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** @param {string} file @param {string} what */
function readText(file, what) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (failure) {
    if (failure.code === "ENOENT") throw new CheckError(`${what} not found at ${file}`);
    throw new CheckError(`${what} at ${file} cannot be read (${failure.message})`);
  }
}

/** sha256 hex of a dist file. @param {string} distDir @param {string} rel */
function sha256OfDistFile(distDir, rel) {
  const file = path.join(distDir, rel);
  try {
    return sha256Hex(fs.readFileSync(file));
  } catch (failure) {
    throw new CheckError(`${rel} cannot be read at ${file} (${failure.message})`);
  }
}

/**
 * Fails (CheckError) unless the web build holds a non-empty sw.js that the Vite manifest does not know (AC-01, AC-04):
 * the worker is built by vite-plugin-pwa outside the app's Rollup entries, so it is neither a manifest key nor a chunk file
 * and never part of the initial chunks. Desktop builds are checked by assertPwaManifest (no sw.js at all).
 * @param {string} distDir
 * @param {Record<string, ManifestChunk>} manifest
 * @returns {{ bytes: number }}
 */
export function assertServiceWorker(distDir, manifest) {
  const file = path.join(distDir, PWA_WORKER_FILE);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new CheckError(`${PWA_WORKER_FILE} not found at ${file} (the web build emits the service worker; run \`bun run build\`)`);
  }
  if (!stat.isFile()) throw new CheckError(`${PWA_WORKER_FILE} at ${file} is not a file`);
  const bytes = stat.size;
  if (bytes === 0) throw new CheckError(`${PWA_WORKER_FILE} at ${file} is empty (the service worker was not built)`);
  const known = Object.entries(manifest).find(
    ([key, chunk]) => /(?:^|\/)sw\.(?:ts|m?js)$/.test(key) || /(?:^|\/)sw\.m?js$/.test(chunk.file) || /(?:^|\/)src\/sw\//.test(chunk.src ?? ""),
  );
  if (known) {
    throw new CheckError(
      `the Vite manifest lists the service worker ("${known[0]}" -> ${known[1].file}): sw.js must be built outside the app's Rollup entries, so it never counts in the initial chunks (AC-01)`,
    );
  }
  return { bytes };
}

/**
 * Reads dist/.vite/precache-manifest.json and runs the shared sidecar validator on it (AC-05, AC-06): no .map entry, no
 * lazy chunk, no HTML at an asset URL, sizes equal the files, total at most 2 MiB; and each revision equals the sha256 of
 * the final dist file (a sidecar written before index.html or theme-boot.js were final would not).
 * @param {string} distDir
 * @param {Record<string, ManifestChunk>} manifest
 * @returns {{ entries: number, total: number }}
 */
export function assertSidecar(distDir, manifest) {
  const file = path.join(distDir, PRECACHE_SIDECAR_FILE);
  const sidecar = readJson(file, "precache sidecar", " (run `bun run build` first; vite.config.ts writes it next to the Vite manifest)");
  let result;
  try {
    result = assertPrecacheSidecar(sidecar, { manifest, dist: distDir });
  } catch (failure) {
    throw new CheckError(failure instanceof Error ? failure.message : String(failure));
  }
  for (const url of PRECACHE_REVISIONED_FILES) {
    const entry = sidecar.entries.find((candidate) => candidate.url === url);
    if (!entry) throw new CheckError(`precache sidecar: ${url} is missing (the shell cannot start offline without it)`);
    const actual = sha256OfDistFile(distDir, url);
    if (entry.revision !== actual) {
      throw new CheckError(`precache sidecar: the revision of ${url} is not the sha256 of the final file (${entry.revision} vs ${actual}); it must be written after ${url} is final`);
    }
  }
  return result;
}

/**
 * Fails (CheckError) unless sw.js embeds the sha256 of the final index.html and of the final theme-boot.js (AC-10): the
 * worker serves them offline only when the cached bytes hash to these values.
 * @param {string} distDir
 * @returns {{ hashes: Record<string, string> }}
 */
export function assertEmbeddedHashes(distDir) {
  const worker = readText(path.join(distDir, PWA_WORKER_FILE), PWA_WORKER_FILE);
  /** @type {Record<string, string>} */
  const hashes = {};
  for (const url of PRECACHE_REVISIONED_FILES) {
    const expected = sha256OfDistFile(distDir, url);
    if (!worker.includes(expected)) {
      throw new CheckError(`${PWA_WORKER_FILE} does not embed the sha256 of the final ${url} (${expected}): the offline fallback would be refused or checked against a stale value (AC-10)`);
    }
    hashes[url] = expected;
  }
  return { hashes };
}

/** @param {string} dir @param {string[]} [found] @returns {string[]} source files under dir, tests excluded */
function workerSourceFiles(dir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__") workerSourceFiles(file, found);
    } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name)) {
      found.push(file);
    }
  }
  return found;
}

/**
 * Scans the sources of the worker (src/sw, tests excluded) and fails (CheckError naming the file and the call) on
 * `caches.open`, `.put(`, `.add(`, `.addAll(`, `registerRoute` or `importScripts` (AC-07, BR-01, D-06, D-08). Raw text,
 * comments included: the worker's prose does not need those names.
 * @param {string} appDir
 * @returns {{ files: number }}
 */
export function assertWorkerSources(appDir) {
  const dir = path.join(appDir, SW_SOURCE_DIR);
  let files;
  try {
    files = workerSourceFiles(dir);
  } catch {
    throw new CheckError(`the worker sources were not found at ${dir}`);
  }
  if (!files.some((file) => path.basename(file) === "sw.ts")) throw new CheckError(`${path.join(dir, "sw.ts")} not found (the worker source)`);
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const { name, pattern } of SW_FORBIDDEN_SOURCE) {
      if (pattern.test(text)) {
        throw new CheckError(`${path.relative(appDir, file)} uses ${name}: the worker never writes a run-time cache, adds a route or imports a script (AC-07)`);
      }
    }
  }
  return { files: files.length };
}

/**
 * Scans the emitted sw.js with word-boundary regexes for `importScripts`, `eval(`, `new Function` and CDN hosts (AC-07);
 * it does not look for `caches.open` or `.put(`, which Workbox's own precache code legitimately holds.
 * @param {string} distDir
 */
export function assertWorkerBundle(distDir) {
  const worker = readText(path.join(distDir, PWA_WORKER_FILE), PWA_WORKER_FILE);
  for (const { name, pattern } of SW_FORBIDDEN_BUNDLE) {
    if (pattern.test(worker)) throw new CheckError(`${PWA_WORKER_FILE} contains ${name}: the worker holds no dynamic code and loads nothing from a third party (AC-07)`);
  }
}

/** A call of `serviceWorker.register(`, with any whitespace or `?.` between the parts (also minified). */
const SW_REGISTER_CALL = /serviceWorker\s*(?:\?\.|\.)\s*register\s*\(/;

/**
 * Fails (CheckError, naming the file) when any script in dist (.js, .mjs, .cjs, lazy chunks and files the Vite manifest does
 * not list included) calls `serviceWorker.register(`: the Electron build never registers a worker, and the MODE check in
 * PwaBridge removes the lazy module that does (ALY-273 AC-03, BR-05); the kill build registers none either, because
 * PwaBridge skips the import when VITE_PWA_KILL is 1 (AC-24).
 * @param {string} distDir
 * @param {boolean} [kill] the kill build instead of the desktop build (changes the message only)
 */
export function assertNoWorkerRegistration(distDir, kill = false) {
  for (const file of listFiles(distDir)) {
    if (!/\.[cm]?js$/i.test(file)) continue;
    if (SW_REGISTER_CALL.test(fs.readFileSync(path.join(distDir, file), "utf8"))) {
      throw new CheckError(
        kill
          ? `the kill build must hold no service worker registration: ${path.join(distDir, file)} calls serviceWorker.register( ` +
              "(PwaBridge skips the import of sw-update when import.meta.env.VITE_PWA_KILL is 1; see ALY-273 AC-24)"
          : `the desktop build must hold no service worker registration: ${path.join(distDir, file)} calls serviceWorker.register( ` +
              "(PwaBridge imports sw-update only when import.meta.env.MODE is not desktop; see ALY-273 AC-03)",
      );
    }
  }
}

/** What the kill worker (the vite-plugin-pwa `selfDestroying` template, ALY-273 D-12) must not hold: a fetch handler. */
const KILL_FORBIDDEN_FETCH = [
  { name: "addEventListener('fetch')", pattern: /addEventListener\s*\(\s*["'`]fetch["'`]/ },
  { name: "onfetch", pattern: /\bonfetch\b/ },
];
/** ... nor any precache or Workbox text. */
const KILL_FORBIDDEN_PRECACHE = [
  { name: "precache", pattern: /precache/i },
  { name: "__WB_MANIFEST", pattern: /__WB_MANIFEST/ },
  { name: "workbox", pattern: /workbox/i },
];
/** What it must do: activate at once, delete its caches, unregister and reload the clients it controlled. */
const KILL_REQUIRED = [
  { name: "skipWaiting", pattern: /\bskipWaiting\b/ },
  { name: "unregister", pattern: /\bunregister\b/ },
  { name: "caches.delete", pattern: /\bcaches\s*\.\s*delete\b/ },
  { name: "navigate", pattern: /\.\s*navigate\s*\(/ },
];

/**
 * Fails (CheckError) unless dist/sw.js is the kill worker (ALY-273 AC-24, D-12): non-empty, no `fetch` handler, no
 * precache, `__WB_MANIFEST` or Workbox text, and it calls `skipWaiting`, `unregister`, `caches.delete` and `navigate`.
 * Structural, on the emitted text; localStorage is not reachable from a worker, so it stays untouched by construction.
 * @param {string} distDir
 * @returns {{ bytes: number }}
 */
export function assertKillWorker(distDir) {
  const file = path.join(distDir, PWA_WORKER_FILE);
  const worker = readText(file, PWA_WORKER_FILE);
  if (worker.trim() === "") throw new CheckError(`${PWA_WORKER_FILE} at ${file} is empty (the kill worker was not built)`);
  for (const { name, pattern } of KILL_FORBIDDEN_FETCH) {
    if (pattern.test(worker)) throw new CheckError(`the kill worker at ${file} has a fetch handler (${name}): it must answer no request, only remove itself (AC-24)`);
  }
  for (const { name, pattern } of KILL_FORBIDDEN_PRECACHE) {
    if (pattern.test(worker)) throw new CheckError(`the kill worker at ${file} holds ${name}: it is a precache or Workbox worker, not the kill worker (AC-24)`);
  }
  for (const { name, pattern } of KILL_REQUIRED) {
    if (!pattern.test(worker)) throw new CheckError(`the kill worker at ${file} never calls ${name}: it must activate at once, delete its caches, unregister and reload its clients (AC-24)`);
  }
  return { bytes: Buffer.byteLength(worker) };
}

/**
 * Fails (CheckError) when dist/.vite/precache-manifest.json exists: the kill build has no precache (AC-05, AC-24).
 * @param {string} distDir
 */
export function assertNoPrecacheSidecar(distDir) {
  const file = path.join(distDir, PRECACHE_SIDECAR_FILE);
  if (fs.existsSync(file)) {
    throw new CheckError(`the precache sidecar is present at ${file}, but the kill build has no precache (vite.config.ts writes it only outside kill mode; AC-24)`);
  }
}

/**
 * Fails (CheckError) when a `workbox-*` dependency of apps/web (dependencies or devDependencies) is not an exact version:
 * a range, tag or protocol could change the worker between two builds (AC-07).
 * @param {string} appDir
 * @returns {{ packages: string[] }}
 */
export function assertWorkboxPins(appDir) {
  const file = path.join(appDir, "package.json");
  const pkg = readJson(file, "package.json");
  const packages = [];
  for (const section of ["dependencies", "devDependencies"]) {
    const deps = isObject(pkg) && isObject(pkg[section]) ? pkg[section] : {};
    for (const [name, version] of Object.entries(deps)) {
      if (!/^workbox-/.test(name)) continue;
      if (typeof version !== "string" || !EXACT_VERSION.test(version)) {
        throw new CheckError(`${file}: ${section}.${name} is ${JSON.stringify(version)}; workbox packages are pinned to an exact version (AC-07)`);
      }
      packages.push(`${name}@${version}`);
    }
  }
  return { packages };
}

const sizeFormat = new Intl.NumberFormat("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Same unit and format as Vite's build report: kB = 1000 bytes, two decimals. */
const kB = (bytes) => `${sizeFormat.format(bytes / KB)} kB`;
/** An overrun below the 0.01 kB print step is shown in bytes, so it never reads "0.00 kB". */
const overrun = (bytes) => (bytes < 10 ? `${bytes} byte${bytes === 1 ? "" : "s"}` : kB(bytes));
/**
 * The smallest `initial` (kB, two decimals) that passes for `bytes`: rounded up, written as it goes
 * in bundle-budget.json, so the ratchet works by copy-paste.
 * @param {number} bytes
 */
const smallestPassing = (bytes) => (Math.ceil(bytes / 10) / 100).toFixed(2);
/**
 * The `initial` to suggest after the bundle shrank, in 0.01 kB steps (10 bytes): the measurement
 * plus the approved headroom, rounded up. Never the bare measurement: the deploy build (VITE_* env
 * inlined, ~1,161.78 kB today) and the desktop build (~1,161.03 kB) weigh more than the PR build,
 * and the budget cannot be raised back without a decision.
 * @param {number} bytes
 * @returns {number} hundredths of a kB
 */
const withHeadroom = (bytes) => Math.ceil((bytes * (100 + HEADROOM_PERCENT)) / 1000);

/**
 * The CLI without process globals, so tests can run it on fixtures.
 * @param {string[]} argv
 * @param {import("./check-bundle.d.mts").RunOptions} [options]
 * @returns {0 | 1} exit code
 */
export function run(argv, { appDir = APP_DIR, versions = process.versions, log = console.log, error = console.error, env = process.env } = {}) {
  // Bun's zlib compresses the same bytes to a different size (+0.8% on the main chunk), so a
  // measurement under Bun would not match CI or the committed budget. `bun run check:bundle` is
  // fine: the package script calls the real `node`.
  if (versions.bun) {
    error("check:bundle must run under Node (Bun's zlib gives different gzip sizes); use `node scripts/check-bundle.mjs`");
    return 1;
  }
  try {
    const { desktop } = parseArgs(argv);
    const distDir = path.join(appDir, "dist");
    const manifest = readManifest(distDir);
    const { initial, baseline } = readBudget(path.join(appDir, BUDGET_FILE));

    const sizes = measure(distDir, initialChunks(manifest));
    const total = sizes.reduce((sum, { gzip }) => sum + gzip, 0);
    log(`initial chunks (${sizes.length}):`);
    for (const { file, raw, gzip } of sizes) log(`  ${kB(gzip).padStart(13)} gzip  ${kB(raw).padStart(13)} raw  ${file}`);
    const recorded = baseline === undefined ? "" : ` (baseline ${kB(baseline * KB)})`;
    log(`initial JS (gzip): ${kB(total)} vs budget ${kB(initial * KB)}${recorded}`);
    // Compared in whole bytes: initial * 1000 in floating point can land a hair below the integer.
    const budgetBytes = Math.round(initial * KB);
    let ok = true;
    if (total > budgetBytes) {
      ok = false;
      error(
        `check:bundle: the initial JS is over the budget by ${overrun(total - budgetBytes)} ` +
          `(smallest passing "initial": ${smallestPassing(total)}). ` +
          "Move code out of the initial chunks (lazy routes, on-demand engines). The budget only goes down (BR-09): " +
          "lower `initial` when the bundle shrinks; never raise it without a decision.",
      );
    } else if (withHeadroom(total) * 10 < budgetBytes) {
      log(
        `info: the initial JS shrank: you may lower "initial" in bundle-budget.json to ${(withHeadroom(total) / 100).toFixed(2)}, ` +
          `which keeps the approved ${HEADROOM_PERCENT}% headroom (it covers the heavier deploy and desktop builds); ` +
          "the budget only goes down.",
      );
    }

    if (desktop) {
      const { checked, offenders } = nonRelativeUrls(distDir, manifest);
      if (offenders.length === 0) {
        log(`desktop: ${checked} chunk/asset URLs checked, none absolute or cross-origin`);
      } else {
        ok = false;
        error(
          `check:bundle --desktop: ${offenders.length} absolute or cross-origin chunk/asset URL(s); ` +
            "Electron loads dist/ from file://, so each must be relative (build with `bun run build:desktop`):",
        );
        for (const { file, url, kind } of offenders) error(`  ${file}: "${url}" (${kind})`);
      }
    }
    try {
      const fonts = assertFonts(distDir);
      const list = Object.entries(fonts.woff2).map(([family, files]) => `${family} ${files.length} woff2`);
      log(`fonts: ${list.join(", ")}, none third-party`);
    } catch (failure) {
      if (!(failure instanceof CheckError)) throw failure;
      ok = false;
      error(`check:bundle: ${failure.message}`);
    }
    try {
      assertNoLiveDemo(distDir, manifest);
      log("live demo: no Live demo harness in the build");
    } catch (failure) {
      if (!(failure instanceof CheckError)) throw failure;
      ok = false;
      error(`check:bundle: ${failure.message}`);
    }
    try {
      const pwa = assertPwaManifest(distDir, desktop);
      log(
        pwa.present
          ? `pwa: ${PWA_MANIFEST_FILE} present (${pwa.icons} icons), linked from index.html`
          : "pwa: no manifest, no manifest link, no service worker (desktop)",
      );
    } catch (failure) {
      if (!(failure instanceof CheckError)) throw failure;
      ok = false;
      error(`check:bundle: ${failure.message}`);
    }
    /** Runs one assertion: a CheckError is reported and fails the run, anything else is a bug and propagates. */
    const step = (/** @type {() => void} */ assertion) => {
      try {
        assertion();
      } catch (failure) {
        if (!(failure instanceof CheckError)) throw failure;
        ok = false;
        error(`check:bundle: ${failure.message}`);
      }
    };
    // Kill mode (ALY-273.7, AC-24): VITE_PWA_KILL exactly "1" on a web build. The worker is then the kill worker and there is
    // no sidecar. The desktop build ignores the variable (it never has a worker).
    const kill = !desktop && env.VITE_PWA_KILL === "1";
    step(() => {
      const pins = assertWorkboxPins(appDir);
      log(`worker: workbox pinned (${pins.packages.join(", ")})`);
    });
    step(() => {
      const sources = assertWorkerSources(appDir);
      log(`worker: ${sources.files} source file(s) in src/sw hold no run-time cache write, route or imported script`);
    });
    if (desktop) {
      step(() => {
        assertNoWorkerRegistration(distDir);
        log("worker: no service worker registration in the desktop build");
      });
    } else {
      step(() => {
        const worker = assertServiceWorker(distDir, manifest);
        if (kill) {
          assertKillWorker(distDir);
          log(`worker: kill worker sw.js ${kB(worker.bytes)}, no fetch handler, no precache, no sidecar`);
        } else {
          log(`worker: sw.js ${kB(worker.bytes)}, not in the Vite manifest`);
        }
        assertWorkerBundle(distDir);
        log("worker: sw.js holds no importScripts, eval(, new Function or CDN host");
      });
      if (kill) {
        step(() => {
          assertNoPrecacheSidecar(distDir);
        });
        step(() => {
          assertNoWorkerRegistration(distDir, true);
          log("worker: no service worker registration in the kill build");
        });
      } else {
        step(() => {
          const sidecar = assertSidecar(distDir, manifest);
          log(`precache: ${sidecar.entries} entries, ${kB(sidecar.total)} raw (limit ${kB(PRECACHE_LIMIT_BYTES)})`);
        });
        step(() => {
          assertEmbeddedHashes(distDir);
          log("worker: sw.js embeds the sha256 of the final index.html and theme-boot.js");
        });
      }
    }
    try {
      const head = assertHtmlHead(distDir, desktop);
      log(`html head: viewport-fit=cover, theme-color ${PWA_THEME_COLOR} before theme-boot.js, apple metas, ${head.links} icon/manifest links resolve to files`);
    } catch (failure) {
      if (!(failure instanceof CheckError)) throw failure;
      ok = false;
      error(`check:bundle: ${failure.message}`);
    }
    try {
      for (const { module, file } of assertLazyV2Modules(distDir, manifest)) {
        log(file === undefined ? `lazy: ${module} not in this build` : `lazy: ${module} -> ${file} (on demand only)`);
      }
    } catch (failure) {
      if (!(failure instanceof CheckError)) throw failure;
      ok = false;
      error(`check:bundle: ${failure.message}`);
    }
    return ok ? 0 : 1;
  } catch (failure) {
    if (!(failure instanceof CheckError)) throw failure;
    error(`check:bundle: ${failure.message}`);
    return 1;
  }
}

/** True when this file is the process entry point (node scripts/check-bundle.mjs), not an import. */
function isMain() {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = run(process.argv.slice(2));
