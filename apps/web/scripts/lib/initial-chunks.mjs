// Initial chunks and the service worker precache plan (ALY-273.1: AC-05, AC-06, D-05).
//
// One module, two callers: scripts/check-bundle.mjs (which re-exports it) and, from ALY-273.2, vite.config.ts
// (`integration.beforeBuildServiceWorker` runs `injectShellPrecache`, which calls `buildPrecacheSidecar` and fills
// `additionalManifestEntries`), so the budget check and the precache use the same logic. It reads the
// Vite build manifest (dist/.vite/manifest.json) and knows nothing else; plain Node ESM with no dependency, and
// every failure is a plain Error (check-bundle wraps it in its own CheckError where it needs to, so this file
// never imports check-bundle). Types: initial-chunks.d.mts. Tests: src/test/__tests__/check-bundle.test.ts.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The one fixed precache budget, raw bytes (AC-06). Raised only by a decision; there is no ratchet. */
export const PRECACHE_LIMIT_BYTES = 2 * 1024 * 1024;
/** Where the sidecar is written, relative to dist/ (removed with .vite before deploy, AC-05). */
export const PRECACHE_SIDECAR_FILE = ".vite/precache-manifest.json";
/** The only `version` of the sidecar this module reads. */
export const PRECACHE_SIDECAR_VERSION = 1;
/** The two non-chunk files that carry a revision (sha256 hex) in the sidecar. */
export const PRECACHE_REVISIONED_FILES = ["index.html", "theme-boot.js"];

/** Source suffix of the app shell, as the manifest `src` of its chunk. */
const APP_SHELL_SRC = "src/v2/shell/AppShell.tsx";
/** The name that Vite gives its chunk. */
const APP_SHELL_NAME = "AppShell";

/**
 * @typedef {object} ManifestChunk Vite build-manifest entry (Vite 5: dist/.vite/manifest.json).
 * @property {string} file
 * @property {string} [src]
 * @property {boolean} [isEntry]
 * @property {boolean} [isDynamicEntry]
 * @property {string[]} [imports] static imports: manifest keys
 * @property {string[]} [dynamicImports] lazy imports: manifest keys, never initial
 * @property {string[]} [css]
 * @property {string[]} [assets]
 */

/** @param {string} file */
const isJs = (file) => /\.[cm]?js$/.test(file);

/**
 * Walks `roots` and their transitive static `imports`, each key once.
 * @param {Record<string, ManifestChunk>} manifest
 * @param {string[]} roots manifest keys
 * @returns {ManifestChunk[]} the visited chunks, in visit order
 */
function staticClosure(manifest, roots) {
  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {ManifestChunk[]} */
  const chunks = [];
  /** @param {string} key */
  const visit = (key) => {
    if (visited.has(key)) return;
    visited.add(key);
    const chunk = manifest[key];
    chunks.push(chunk);
    for (const dep of chunk.imports ?? []) visit(dep);
  };
  for (const key of roots) visit(key);
  return chunks;
}

/** @param {Record<string, ManifestChunk>} manifest */
const entryKeys = (manifest) => Object.keys(manifest).filter((key) => manifest[key].isEntry === true);

/**
 * Files of the initial JS: every `isEntry` chunk plus its transitive static `imports`, each file
 * once. `dynamicImports` are lazy chunks and never part of it; CSS and other assets are not JS.
 * @param {Record<string, ManifestChunk>} manifest
 * @returns {string[]}
 */
export function initialChunks(manifest) {
  return [...new Set(staticClosure(manifest, entryKeys(manifest)).map((chunk) => chunk.file).filter(isJs))];
}

/**
 * The manifest key of the AppShell chunk: the one whose `src` ends in `src/v2/shell/AppShell.tsx`. Vite 8 leaves `src`
 * out when other chunks import the chunk too; then it is the one with the name of the module, without a `src`, that a
 * chunk imports dynamically.
 * @param {Record<string, ManifestChunk>} manifest
 * @returns {string}
 */
export function appShellKey(manifest) {
  let keys = Object.keys(manifest).filter((key) => (manifest[key].src ?? "").endsWith(APP_SHELL_SRC));
  if (keys.length === 0) {
    const lazy = new Set(Object.values(manifest).flatMap((chunk) => chunk.dynamicImports ?? []));
    keys = Object.keys(manifest).filter((key) => manifest[key].src === undefined && manifest[key].name === APP_SHELL_NAME && lazy.has(key));
  }
  if (keys.length === 0) throw new Error(`no chunk of the Vite manifest has a src ending in ${APP_SHELL_SRC} (the AppShell chunk)`);
  if (keys.length > 1) {
    throw new Error(`more than one chunk of the Vite manifest has a src ending in ${APP_SHELL_SRC} (ambiguous AppShell): ${keys.join(", ")}`);
  }
  return keys[0];
}

/**
 * The files the service worker precaches besides index.html and theme-boot.js: the initial chunks, the AppShell
 * chunk with its transitive static imports, and the CSS of all those chunks. Lazy screens (every other dynamic
 * import), fonts, icons and source maps are never part of it. Paths are relative to dist/, with no leading slash.
 * @param {Record<string, ManifestChunk>} manifest
 * @returns {{ js: string[], css: string[] }}
 */
export function precacheFiles(manifest) {
  const chunks = staticClosure(manifest, [...entryKeys(manifest), appShellKey(manifest)]);
  /** @param {string} file */
  const clean = (file) => file.replace(/^\/+/, "");
  const keep = (/** @type {string} */ file) => !file.endsWith(".map");
  return {
    js: [...new Set(chunks.map((chunk) => clean(chunk.file)).filter((file) => isJs(file) && keep(file)))],
    css: [...new Set(chunks.flatMap((chunk) => (chunk.css ?? []).map(clean)).filter(keep))],
  };
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** True when the first bytes of `body` open an HTML document. @param {Uint8Array | string} body */
function looksLikeHtml(body) {
  const head = typeof body === "string" ? body.slice(0, 1024) : Buffer.from(body.subarray(0, 1024)).toString("utf8");
  return /^[\s\uFEFF]*(?:<!doctype\s+html|<html[\s>])/i.test(head);
}

/**
 * Checks the precache sidecar (AC-06) and returns its entry count and total. Throws a plain Error on a `.map` entry,
 * a lazy-screen (or any other file outside the shell set, given the manifest) entry, HTML served at an asset URL, a
 * total raw size above PRECACHE_LIMIT_BYTES, and on a malformed sidecar. Sidecar shape:
 * `{ version: 1, total, entries: [{ url, revision, size }] }`, `revision` a sha256 hex on index.html and
 * theme-boot.js only, `null` elsewhere. `manifest` enables the lazy-screen check; `readFile` (or `dist`) enables the
 * HTML-at-asset-URL check and compares each size with the file.
 * @param {import("./initial-chunks.d.mts").PrecacheSidecar} sidecar
 * @param {import("./initial-chunks.d.mts").SidecarCheckOptions} [options]
 * @returns {{ entries: number, total: number }}
 */
export function assertPrecacheSidecar(sidecar, { manifest, readFile, dist } = {}) {
  const fail = (/** @type {string} */ why) => new Error(`precache sidecar: ${why}`);
  if (!isObject(sidecar)) throw fail("expected an object");
  if (sidecar.version !== PRECACHE_SIDECAR_VERSION) {
    throw fail(`version is ${JSON.stringify(sidecar.version)}, expected ${PRECACHE_SIDECAR_VERSION}`);
  }
  if (!Number.isSafeInteger(sidecar.total) || /** @type {number} */ (sidecar.total) < 0) throw fail('"total" must be a non-negative integer (raw bytes)');
  if (!Array.isArray(sidecar.entries)) throw fail('"entries" must be a list');
  const read = readFile ?? (dist === undefined ? undefined : (/** @type {string} */ url) => fs.readFileSync(path.join(dist, url)));

  const allowed = manifest === undefined ? undefined : precacheFiles(manifest);
  const allowedFiles = allowed === undefined ? undefined : new Set([...PRECACHE_REVISIONED_FILES, ...allowed.js, ...allowed.css]);
  const lazyFiles = new Set(
    manifest === undefined
      ? []
      : Object.values(manifest).flatMap((chunk) => [chunk.file, ...(chunk.css ?? [])].map((file) => file.replace(/^\/+/, ""))),
  );

  const seen = new Set();
  let sum = 0;
  for (const entry of sidecar.entries) {
    if (!isObject(entry) || typeof entry.url !== "string" || !Number.isSafeInteger(entry.size) || /** @type {number} */ (entry.size) < 0 || !("revision" in entry)) {
      throw fail('each entry must be { "url": string, "revision": string | null, "size": non-negative integer }');
    }
    const { url, revision, size } = /** @type {{ url: string, revision: unknown, size: number }} */ (entry);
    if (url === "" || /^[/\\]|\\|[?#]|^[a-z][a-z\d+.-]*:|(?:^|\/)\.\.?(?:\/|$)/i.test(url)) {
      throw fail(`"${url}" is not a dist-relative path (no leading slash, no query, no scheme, no ..)`);
    }
    if (seen.has(url)) throw fail(`duplicate entry "${url}"`);
    seen.add(url);
    if (/\.map$/i.test(url)) throw fail(`"${url}" is a source map (.map): maps are never precached`);

    if (PRECACHE_REVISIONED_FILES.includes(url)) {
      if (typeof revision !== "string" || !/^[0-9a-f]{64}$/.test(revision)) {
        throw fail(`"${url}" needs a revision, the sha256 hex of its bytes`);
      }
    } else if (revision !== null) {
      throw fail(`"${url}" must have a null revision (only ${PRECACHE_REVISIONED_FILES.join(" and ")} carry one)`);
    }

    if (allowedFiles !== undefined && !allowedFiles.has(url)) {
      throw fail(
        lazyFiles.has(url)
          ? `"${url}" is a lazy chunk (a dynamic import outside the shell): lazy screens are never precached`
          : `"${url}" is not part of the shell precache set (initial chunks, AppShell closure and their CSS)`,
      );
    }

    if (read !== undefined) {
      let body;
      try {
        body = read(url);
      } catch (failure) {
        throw fail(`"${url}" cannot be read (${failure instanceof Error ? failure.message : String(failure)})`);
      }
      if (!/\.html?$/i.test(url) && looksLikeHtml(body)) {
        throw fail(`"${url}" holds HTML (the SPA fallback answered an asset URL), not the asset`);
      }
      const actual = typeof body === "string" ? Buffer.byteLength(body) : body.byteLength;
      if (actual !== size) throw fail(`"${url}" declares size ${size} but the file has ${actual} bytes`);
    }
    sum += size;
  }
  if (sum !== sidecar.total) throw fail(`total ${sidecar.total} is not the sum of the entry sizes (${sum})`);
  if (sum > PRECACHE_LIMIT_BYTES) {
    throw fail(`${sum} raw bytes is above the 2 MiB limit (${PRECACHE_LIMIT_BYTES} bytes); only a decision raises it`);
  }
  return { entries: sidecar.entries.length, total: sum };
}

/**
 * Lowercase hex sha256 of `bytes`: the revision of index.html and theme-boot.js in the sidecar and in sw.js (AC-10).
 * Never workbox's own md5 revision.
 * @param {Uint8Array | string} bytes
 * @returns {string}
 */
export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The precache sidecar of a finished build (ALY-273.2: AC-05, D-05): index.html and theme-boot.js (with the sha256 of
 * their final bytes), then the JS and CSS of the shell set (revision null, their names are hashed). Call it only once
 * both files are final. The entries are the ones sw.js precaches; `size` is the raw bytes of each file.
 * @param {import("./initial-chunks.d.mts").Manifest} manifest
 * @param {(url: string) => Uint8Array} readFile reads a dist-relative file
 * @returns {import("./initial-chunks.d.mts").PrecacheSidecar}
 */
export function buildPrecacheSidecar(manifest, readFile) {
  const { js, css } = precacheFiles(manifest);
  const entries = [...PRECACHE_REVISIONED_FILES, ...js, ...css].map((url) => {
    const body = readFile(url);
    return { url, revision: PRECACHE_REVISIONED_FILES.includes(url) ? sha256Hex(body) : null, size: body.byteLength };
  });
  return { version: PRECACHE_SIDECAR_VERSION, total: entries.reduce((sum, { size }) => sum + size, 0), entries };
}
