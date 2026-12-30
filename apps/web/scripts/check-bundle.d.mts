// Types for scripts/check-bundle.mjs (ALY-67: AC-11, AC-12, BR-09, D-09), so typed callers such as
// src/test/__tests__/check-bundle.test.ts import it without an implicit any. TypeScript resolves an
// import of "./check-bundle.mjs" to this file. Keep it in sync with the exports of check-bundle.mjs.

import type { Manifest } from "./lib/initial-chunks.mjs";

// The initial-chunk logic and the precache plan live in lib/initial-chunks.mjs (ALY-273.1); check-bundle re-exports them.
export type { Manifest, ManifestChunk, PrecacheSidecar, PrecacheSidecarEntry, SidecarCheckOptions } from "./lib/initial-chunks.mjs";
export {
  appShellKey,
  assertPrecacheSidecar,
  buildPrecacheSidecar,
  initialChunks,
  PRECACHE_LIMIT_BYTES,
  PRECACHE_SIDECAR_FILE,
  precacheFiles,
  sha256Hex,
} from "./lib/initial-chunks.mjs";

/** bundle-budget.json, in kB gzip (1 kB = 1000 bytes). Only `initial` is enforced. */
export interface Budget {
  initial: number;
  /** The measured baseline, printed for reference. */
  baseline?: number;
}

export interface ChunkSize {
  file: string;
  /** Bytes of the built file. */
  raw: number;
  /** Bytes after gzip (node:zlib defaults). */
  gzip: number;
}

export interface UrlOffender {
  /** Path of the built file holding the URL, relative to dist/. */
  file: string;
  url: string;
  /** Where the URL was found, e.g. "<script src>" or "CSS url()". */
  kind: string;
}

export interface RunOptions {
  /** apps/web; default: the parent folder of scripts/. */
  appDir?: string;
  /** Runtime versions; default process.versions. A `bun` entry makes the check refuse to measure. */
  versions?: { readonly [runtime: string]: string | undefined };
  log?: (line: string) => void;
  error?: (line: string) => void;
  /** Environment variables; default process.env. `VITE_PWA_KILL` exactly "1" (and not --desktop) selects kill mode (ALY-273 AC-24). */
  env?: { readonly [name: string]: string | undefined };
}

export declare const MANIFEST: ".vite/manifest.json";
export declare const BUDGET_FILE: "bundle-budget.json";
export declare const KB: 1000;

/** Expected failure (missing or invalid input); run() prints it and returns 1. */
export declare class CheckError extends Error {}

export declare function parseArgs(argv: readonly string[]): { desktop: boolean };
export declare function readManifest(distDir: string): Manifest;
export declare function readBudget(file: string): Budget;
export declare function measure(distDir: string, files: readonly string[]): ChunkSize[];
export declare function isRelativeUrl(url: string): boolean;
export declare function nonRelativeUrls(distDir: string, manifest: Manifest): { checked: number; offenders: UrlOffender[] };
/** Fails (CheckError naming the file) without a woff2 per font family, or with a Google font host or an absolute/protocol-relative URL in dist CSS, HTML (<style>, <link>, <script src>) or JS hosts. */
export declare function assertFonts(distDir: string): { woff2: Record<string, string[]> };
export declare const FONT_FAMILIES: readonly { family: string; prefix: string }[];
/** Marker constant of the Live demo harness sources (ALY-215 D-19); its presence in dist text fails the check. */
export declare const LIVE_DEMO_MARKER: "__ALLYE_LIVE_DEMO__";
/** Fails (CheckError naming the file) when a dist file, manifest entry or text holds the Live demo harness (live-demo.html, screens/live/dev/, the marker, `__liveDemo`). */
export declare function assertNoLiveDemo(distDir: string, manifest?: Manifest): void;
/** A lazy v2 module and the chunk file holding it; `file` is undefined when the module is not in this build. */
export interface LazyModuleReport {
  module: string;
  file: string | undefined;
}
/** A v2 module that must load on demand only: its manifest source key and the marker constant it exports. */
export interface LazyModule {
  module: string;
  marker: string;
}
/** The v2 modules that must load on demand only (ALY-70 NFR-01): the Document editor chunk, the GraphViewport engine chunks (xyflow, force-graph) and the connect-agent dialog (ALY-254 NFR-04). */
export declare const LAZY_V2_MODULES: readonly LazyModule[];
/** Fails (CheckError naming the module and the chunk or importer) when a listed module's marker is in an initial chunk, when any chunk imports its chunk statically, or when that chunk is part of the initial JS. */
export declare function assertLazyV2Modules(distDir: string, manifest: Manifest, modules?: readonly LazyModule[]): LazyModuleReport[];
/** The default theme's `bg` (themes.json): the manifest colours and the theme-color meta (ALY-272 D-04). */
export declare const PWA_THEME_COLOR: "#0A0C0A";
/** Fails (CheckError) unless the web build holds a valid manifest.webmanifest linked from index.html, or the desktop build holds no manifest, manifest link or sw.js (ALY-272 AC-01, AC-02). */
export declare function assertPwaManifest(distDir: string, desktop: boolean): { present: boolean; icons: number };
/** Fails (CheckError) unless index.html has viewport-fit=cover, one theme-color meta before theme-boot.js, the apple metas, and icon/touch/startup/manifest hrefs that resolve to files (ALY-272 AC-05, AC-06). */
export declare function assertHtmlHead(distDir: string, desktop: boolean): { links: number };
/** Fails (CheckError) unless the web build holds a non-empty sw.js that the Vite manifest does not list as a key, chunk file or source (ALY-273 AC-01, AC-04). */
export declare function assertServiceWorker(distDir: string, manifest: Manifest): { bytes: number };
/** Reads dist/.vite/precache-manifest.json and fails (CheckError) on a .map entry, a lazy chunk, HTML at an asset URL, a wrong size, a revision that is not the sha256 of the final file, or a total above 2 MiB (ALY-273 AC-05, AC-06). */
export declare function assertSidecar(distDir: string, manifest: Manifest): { entries: number; total: number };
/** Fails (CheckError) unless sw.js embeds the sha256 of the final index.html and theme-boot.js (ALY-273 AC-10). */
export declare function assertEmbeddedHashes(distDir: string): { hashes: Record<string, string> };
/** Fails (CheckError naming the file) when a .js, .mjs or .cjs file in dist calls serviceWorker.register( (the desktop build, ALY-273 AC-03, BR-05; with `kill`, the kill build, AC-24). */
export declare function assertNoWorkerRegistration(distDir: string, kill?: boolean): void;
/** Fails (CheckError) unless dist/sw.js is the kill worker: non-empty, no fetch handler, no precache or Workbox text, and it calls skipWaiting, unregister, caches.delete and navigate (ALY-273 AC-24). */
export declare function assertKillWorker(distDir: string): { bytes: number };
/** Fails (CheckError) when dist/.vite/precache-manifest.json exists: the kill build has no precache (ALY-273 AC-24). */
export declare function assertNoPrecacheSidecar(distDir: string): void;
/** Scans src/sw (tests excluded) and fails (CheckError) on caches.open, .put(, .add(, .addAll(, registerRoute or importScripts (ALY-273 AC-07). */
export declare function assertWorkerSources(appDir: string): { files: number };
/** Scans the emitted sw.js and fails (CheckError) on importScripts, eval(, new Function or a CDN host (ALY-273 AC-07). */
export declare function assertWorkerBundle(distDir: string): void;
/** Fails (CheckError) when a workbox-* dependency of apps/web is not an exact version (ALY-273 AC-07). */
export declare function assertWorkboxPins(appDir: string): { packages: string[] };
/** The CLI without process globals; returns the exit code. */
export declare function run(argv: readonly string[], options?: RunOptions): 0 | 1;
