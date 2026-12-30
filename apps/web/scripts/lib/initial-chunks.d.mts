// Types for scripts/lib/initial-chunks.mjs (ALY-273.1: AC-05, AC-06, D-05), so typed callers such as
// src/test/__tests__/check-bundle.test.ts and vite.config.ts import it without an implicit any. Keep in sync
// with the exports of initial-chunks.mjs.

/** Vite build-manifest entry (Vite 5: dist/.vite/manifest.json). */
export interface ManifestChunk {
  file: string;
  name?: string;
  src?: string;
  isEntry?: boolean;
  isDynamicEntry?: boolean;
  /** Static imports (manifest keys): part of the initial JS when reached from an entry. */
  imports?: string[];
  /** Lazy imports (manifest keys): never part of the initial JS. */
  dynamicImports?: string[];
  css?: string[];
  assets?: string[];
}

export type Manifest = Record<string, ManifestChunk>;

/** One precached file in the sidecar. `revision` is a sha256 hex on index.html and theme-boot.js only, `null` elsewhere. */
export interface PrecacheSidecarEntry {
  /** Path relative to dist/, no leading slash. */
  url: string;
  revision: string | null;
  /** Raw bytes of the built file. */
  size: number;
}

/** dist/.vite/precache-manifest.json (version 1). */
export interface PrecacheSidecar {
  version: 1;
  /** Sum of the entry sizes, raw bytes. */
  total: number;
  entries: PrecacheSidecarEntry[];
}

export interface SidecarCheckOptions {
  /** The Vite manifest: enables the lazy-screen check (an entry outside the shell set fails). */
  manifest?: Manifest;
  /** Reads a dist-relative file: enables the HTML-at-asset-URL and size checks. */
  readFile?: (url: string) => Uint8Array | string;
  /** The dist folder: same as `readFile`, reading from disk. */
  dist?: string;
}

/** The one fixed precache budget, raw bytes (2 MiB). Raised only by a decision; no ratchet. */
export declare const PRECACHE_LIMIT_BYTES: number;
/** Where the sidecar is written, relative to dist/. */
export declare const PRECACHE_SIDECAR_FILE: ".vite/precache-manifest.json";
export declare const PRECACHE_SIDECAR_VERSION: 1;
/** The two non-chunk files that carry a revision in the sidecar. */
export declare const PRECACHE_REVISIONED_FILES: readonly string[];

/** JS files of the initial chunks: every entry plus its transitive static imports, each once; never dynamic imports. */
export declare function initialChunks(manifest: Manifest): string[];
/** The manifest key whose `src` ends in `src/v2/shell/AppShell.tsx`; throws a plain Error when missing or ambiguous. */
export declare function appShellKey(manifest: Manifest): string;
/** The shell precache set besides index.html and theme-boot.js: initial chunks plus the AppShell closure and their CSS. No lazy screens, fonts, icons or maps. */
export declare function precacheFiles(manifest: Manifest): { js: string[]; css: string[] };
/** Fails (plain Error) on a .map entry, a lazy-screen entry, HTML at an asset URL or a total above PRECACHE_LIMIT_BYTES. */
export declare function assertPrecacheSidecar(sidecar: PrecacheSidecar, options?: SidecarCheckOptions): { entries: number; total: number };
/** Lowercase hex sha256 of the bytes (the revision of index.html and theme-boot.js; never workbox's md5). */
export declare function sha256Hex(bytes: Uint8Array | string): string;
/** The sidecar of a finished build: index.html and theme-boot.js with the sha256 of their final bytes, then the shell JS and CSS with a null revision. */
export declare function buildPrecacheSidecar(manifest: Manifest, readFile: (url: string) => Uint8Array): PrecacheSidecar;
