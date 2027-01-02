// @vitest-environment node
// scripts/check-bundle.mjs (ALY-67: AC-11, AC-12, BR-09, D-09), through its exported functions on
// temporary fixtures written to os.tmpdir(). The script is plain Node ESM outside src/; its types
// come from scripts/check-bundle.d.mts.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertEmbeddedHashes,
  assertFonts,
  assertKillWorker,
  assertLazyV2Modules,
  assertNoLiveDemo,
  assertNoPrecacheSidecar,
  assertNoWorkerRegistration,
  assertHtmlHead,
  assertPwaManifest,
  assertServiceWorker,
  assertSidecar,
  assertWorkboxPins,
  assertWorkerBundle,
  assertWorkerSources,
  LIVE_DEMO_MARKER,
  initialChunks,
  LAZY_V2_MODULES,
  PWA_THEME_COLOR,
  run,
} from "../../../scripts/check-bundle.mjs";
import type { RunOptions } from "../../../scripts/check-bundle.mjs";
import * as checkBundle from "../../../scripts/check-bundle.mjs";
import {
  appShellKey,
  assertPrecacheSidecar,
  buildPrecacheSidecar,
  initialChunks as sharedInitialChunks,
  PRECACHE_LIMIT_BYTES,
  precacheFiles,
  sha256Hex,
} from "../../../scripts/lib/initial-chunks.mjs";
import type { Manifest, PrecacheSidecar } from "../../../scripts/lib/initial-chunks.mjs";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** The emitted font assets of a healthy build (AC-10): one woff2 per family, as Vite names them. */
const FONT_FILES = {
  "dist/assets/inter-latin-wght-normal-a1b2c3.woff2": "inter",
  "dist/assets/jetbrains-mono-latin-wght-normal-d4e5f6.woff2": "jetbrains",
};

/**
 * A temporary apps/web: `files` maps paths relative to it to contents (objects become JSON). The
 * font assets are added unless `fonts` is false, so the budget and URL fixtures stay focused.
 */
function fixtureApp(files: Record<string, string | Buffer | object>, { fonts = true } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-bundle-"));
  tempDirs.push(root);
  for (const [rel, content] of Object.entries(fonts ? { ...FONT_FILES, ...files } : files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const data = typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content);
    fs.writeFileSync(file, data);
  }
  return root;
}

/** `size` bytes that gzip cannot shrink (xorshift32), so their gzip size is about `size`. */
function incompressible(size: number, seed = 2463534242): Buffer {
  const out = Buffer.alloc(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

// The PWA part of a build (ALY-272): index.html with the iOS tags, the manifest and the files they name.
// Most fixtures here are about bytes, fonts or URLs, so `check` completes a fixture with a healthy
// PWA dist for the mode it runs in (only what the fixture lacks); `checkRaw` runs it as given, for the
// tests that break the PWA part on purpose.
const MARK_META = '<meta name="theme-color" content="#0A0C0A" />';
const STARTUP_MEDIA =
  "(device-width: 375px) and (device-height: 667px) and (-webkit-device-pixel-ratio: 2) and (orientation: portrait)";
const WEB_MANIFEST = {
  id: "/hq/",
  name: "Allye",
  short_name: "Allye",
  description: "Allye",
  lang: "en",
  start_url: "/hq/",
  scope: "/hq/",
  display: "standalone",
  theme_color: "#0A0C0A",
  background_color: "#0A0C0A",
  icons: [
    { src: "icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "icons/maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
    { src: "icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
};
/** index.html as Vite writes it: `base` is "/hq/" (web, with the plugin's manifest link last) or "./" (desktop). */
function pwaHtml(base: string, manifestLink: boolean): string {
  return [
    '<!doctype html><html lang="en"><head>',
    '<meta charset="UTF-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />',
    `<link rel="icon" type="image/svg+xml" href="${base}favicon.svg" />`,
    `<link rel="icon" type="image/png" href="${base}allye-logo.png" />`,
    `<link rel="apple-touch-icon" href="${base}icons/apple-touch-180.png" />`,
    `<link rel="apple-touch-startup-image" href="${base}splash/splash-750x1334.png" media="${STARTUP_MEDIA}" />`,
    MARK_META,
    '<meta name="apple-mobile-web-app-capable" content="yes" />',
    '<meta name="apple-mobile-web-app-title" content="Allye" />',
    '<meta name="apple-mobile-web-app-status-bar-style" content="default" />',
    `<script src="${base}theme-boot.js"></script>`,
    `<script type="module" crossorigin src="${base}assets/index.js"></script>`,
    manifestLink ? `<link rel="manifest" href="${base}manifest.webmanifest"></head>` : "</head>",
    '<body><div id="root"></div></body></html>',
  ].join("\n");
}
/** The head of pwaHtml for a desktop fixture that keeps its own scripts and links. */
const DESKTOP_PWA_HEAD = pwaHtml("./", false).split("\n").slice(2, 12).join("\n");
/** A complete healthy dist (PWA part only), relative to apps/web. */
function pwaFiles(desktop: boolean): Record<string, string | object> {
  const files: Record<string, string | object> = {
    "dist/index.html": pwaHtml(desktop ? "./" : "/hq/", !desktop),
    "dist/favicon.svg": "svg",
    "dist/allye-logo.png": "png",
    "dist/theme-boot.js": "//",
    "dist/icons/apple-touch-180.png": "png",
    "dist/icons/icon-192.png": "png",
    "dist/icons/icon-512.png": "png",
    "dist/icons/maskable-192.png": "png",
    "dist/icons/maskable-512.png": "png",
    "dist/splash/splash-750x1334.png": "png",
  };
  if (!desktop) {
    files["dist/manifest.webmanifest"] = WEB_MANIFEST;
  }
  return files;
}

// The service worker part of a build (ALY-273.2): the worker sources and package.json (both modes), and on web the
// sw.js that embeds the sha256 of the final index.html and theme-boot.js, the precache sidecar and an AppShell chunk
// in the Vite manifest. Derived from the files of the fixture, so a fixture that changes index.html stays consistent.
const APP_SHELL_KEY = "src/v2/shell/AppShell.tsx";
const PINNED_PACKAGE = { devDependencies: { "workbox-build": "7.4.1", "workbox-core": "7.4.1", "workbox-precaching": "7.4.1", "workbox-window": "7.4.1" } };
/** The text of a healthy sw.js for the dist at `dist`; `extra` is appended. */
function workerText(dist: string, extra = ""): string {
  const hashes = ["index.html", "theme-boot.js"].map((name) => sha256Hex(fs.readFileSync(path.join(dist, name))));
  return `// sw\nconst REVISIONS=${JSON.stringify(hashes)};\n${extra}`;
}
/**
 * Adds to the fixture at `root` whatever the service worker checks need and it lacks. `replace` are the paths this helper
 * wrote on an earlier run (rewritten, because a fixture file may have changed); `skip` are paths the fixture set itself.
 */
function completeWorker(root: string, desktop: boolean, replace: ReadonlySet<string>, skip: ReadonlySet<string> = new Set()): string[] {
  const written: string[] = [];
  const put = (rel: string, content: string | object) => {
    const file = path.join(root, rel);
    if (skip.has(rel) || (fs.existsSync(file) && !replace.has(file))) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    written.push(file);
  };
  put("package.json", PINNED_PACKAGE);
  put("src/sw/sw.ts", "export {};\n");
  if (desktop) return written;
  const manifestFile = path.join(root, "dist/.vite/manifest.json");
  let manifest: Manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  } catch {
    return written;
  }
  const chunks = typeof manifest === "object" && manifest !== null && !Array.isArray(manifest) ? Object.values(manifest) : [];
  // An invalid manifest is a test of its own: leave it alone.
  if (chunks.length === 0 || !chunks.every((chunk) => typeof chunk?.file === "string") || !chunks.some((chunk) => chunk.isEntry === true)) {
    return written;
  }
  if (!chunks.some((chunk) => (chunk.src ?? "").endsWith(APP_SHELL_KEY))) {
    manifest = { ...manifest, [APP_SHELL_KEY]: { file: "assets/AppShell.js", src: APP_SHELL_KEY, isDynamicEntry: true } };
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    put("dist/assets/AppShell.js", "export {};");
  }
  const dist = path.join(root, "dist");
  try {
    put("dist/.vite/precache-manifest.json", buildPrecacheSidecar(manifest, (url) => fs.readFileSync(path.join(dist, url))));
    put("dist/sw.js", workerText(dist));
  } catch {
    // A file of the fixture is missing: the run reports it.
  }
  return written;
}
/** BUILD plus the PWA part of a `desktop` or web build; a `null` override removes the file. */
function pwaApp(desktop: boolean, overrides: Record<string, string | Buffer | object | null> = {}): string {
  const files: Record<string, string | Buffer | object | null> = {
    "bundle-budget.json": { initial: 1000 },
    ...BUILD,
    ...pwaFiles(desktop),
    ...overrides,
  };
  const root = fixtureApp(Object.fromEntries(Object.entries(files).filter(([, content]) => content !== null)) as Record<string, string | Buffer | object>);
  completeWorker(root, desktop, new Set(), new Set(Object.keys(overrides)));
  return root;
}
/** Files `check` wrote itself, so it can swap them when the same fixture runs in the other mode. */
const provisioned = new Set<string>();
function provision(appDir: string, desktop: boolean) {
  const write = (rel: string, content: string | object, force = false) => {
    const file = path.join(appDir, rel);
    const generated = /index\.html$|manifest\.webmanifest$|sw\.js$/.test(rel);
    if (fs.existsSync(file) && !(force && provisioned.has(file))) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    if (generated) provisioned.add(file);
  };
  for (const [rel, content] of Object.entries(pwaFiles(desktop))) write(rel, content, true);
  for (const file of completeWorker(appDir, desktop, provisioned)) provisioned.add(file);
  if (desktop) {
    for (const rel of ["dist/manifest.webmanifest", "dist/sw.js", "dist/.vite/precache-manifest.json"]) {
      const file = path.join(appDir, rel);
      if (provisioned.delete(file)) fs.rmSync(file, { force: true });
    }
  }
}

/** Runs the CLI logic in `appDir` exactly as given, with the environment `env` (empty: a shell's VITE_PWA_KILL never leaks in). */
function checkWithEnv(appDir: string, env: Record<string, string | undefined>, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = run(argv, { appDir, env, log: (line: string) => out.push(line), error: (line: string) => err.push(line) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** Runs the CLI logic in `appDir` exactly as given (normal mode: no VITE_PWA_KILL). */
function checkRaw(appDir: string, ...argv: string[]) {
  return checkWithEnv(appDir, {}, ...argv);
}

/** Runs the CLI logic in `appDir`, completing the PWA part of the fixture for the mode first. */
function check(appDir: string, ...argv: string[]) {
  provision(appDir, argv.includes("--desktop"));
  return checkRaw(appDir, ...argv);
}

/** D-09's measurement: each file gzipped alone with node:zlib defaults, summed (bytes). */
const gzipTotal = (...files: Array<string | Buffer>) => files.reduce((sum, file) => sum + gzipSync(file).length, 0);
/** Bytes as kB with two decimals, as a bundle-budget.json value would be written. */
const kB = (bytes: number) => (bytes / 1000).toFixed(2);
/** `text` as a literal inside a RegExp. */
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The smallest `initial` that passes for `bytes`: kB rounded up to two decimals. */
const smallestPassing = (bytes: number) => (Math.ceil(bytes / 10) / 100).toFixed(2);
/** `bytes` plus the approved 2% headroom, as an `initial`: kB rounded up to two decimals. */
const withHeadroom = (bytes: number) => (Math.ceil((bytes * 102) / 1000) / 100).toFixed(2);

// index.js is 200 kB raw but gzips to ~0.2 kB; vendor.js (static import) gzips to ~30 kB; the lazy
// chunk and the CSS are 100 kB each and must not count. Total initial gzip: between 30 and 31 kB.
const BUILD = {
  "dist/.vite/manifest.json": {
    "index.html": {
      file: "assets/index.js",
      isEntry: true,
      imports: ["_vendor.js"],
      dynamicImports: ["src/Lazy.tsx"],
      css: ["assets/index.css"],
    },
    "_vendor.js": { file: "assets/vendor.js" },
    "src/Lazy.tsx": { file: "assets/Lazy.js", isDynamicEntry: true, imports: ["_vendor.js"] },
  },
  "dist/assets/index.js": "a".repeat(200_000),
  "dist/assets/vendor.js": incompressible(30_000),
  "dist/assets/Lazy.js": incompressible(100_000, 7),
  "dist/assets/index.css": incompressible(100_000, 11),
};

describe("initialChunks: the initial JS is the entry chunks plus their static imports", () => {
  const manifest = {
    "index.html": {
      file: "assets/index-1.js",
      isEntry: true,
      imports: ["_router-2.js", "_shared-3.js"],
      dynamicImports: ["src/pages/Lazy.tsx"],
      css: ["assets/index-4.css"],
    },
    "_router-2.js": { file: "assets/router-2.js", imports: ["_deep-5.js", "_shared-3.js"] },
    "_deep-5.js": { file: "assets/deep-5.js", imports: ["_shared-3.js"] },
    "_shared-3.js": { file: "assets/shared-3.js" },
    "src/pages/Lazy.tsx": {
      file: "assets/Lazy-6.js",
      isDynamicEntry: true,
      imports: ["_lazy-only-7.js", "_shared-3.js"],
    },
    "_lazy-only-7.js": { file: "assets/lazy-only-7.js" },
  };

  it("walks static imports transitively, counts a shared chunk once and leaves dynamic imports out", () => {
    expect([...initialChunks(manifest)].sort()).toEqual([
      "assets/deep-5.js",
      "assets/index-1.js",
      "assets/router-2.js",
      "assets/shared-3.js",
    ]);
  });

  it("counts the chunks of an import cycle once and terminates", () => {
    const cyclic = {
      "index.html": { file: "assets/index-1.js", isEntry: true, imports: ["_c.js"] },
      "_c.js": { file: "assets/c.js", imports: ["_d.js"] },
      "_d.js": { file: "assets/d.js", imports: ["_c.js"] },
    };
    expect([...initialChunks(cyclic)].sort()).toEqual(["assets/c.js", "assets/d.js", "assets/index-1.js"]);
  });

  it("includes every entry chunk when the build has more than one", () => {
    const twoEntries = { ...manifest, "worker.html": { file: "assets/worker-8.js", isEntry: true, imports: ["_shared-3.js"] } };
    expect(initialChunks(twoEntries)).toContain("assets/worker-8.js");
    expect(initialChunks(twoEntries).filter((file: string) => file === "assets/shared-3.js")).toHaveLength(1);
  });
});

// ALY-273.1 (AC-05, AC-06, D-05): the initial-chunk logic and the precache plan live in one shared module
// (scripts/lib/initial-chunks.mjs) that check-bundle re-exports and vite.config.ts imports.
const SHELL_MANIFEST = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "vite-manifest-shell.json"), "utf8"),
) as Manifest;

describe("ALY-273.1: check-bundle shares its initial-chunk logic with the precache plan", () => {
  it("re-exports the shared functions under the same names", () => {
    expect(checkBundle.initialChunks).toBe(sharedInitialChunks);
    expect(checkBundle.appShellKey).toBe(appShellKey);
    expect(checkBundle.precacheFiles).toBe(precacheFiles);
    expect(checkBundle.assertPrecacheSidecar).toBe(assertPrecacheSidecar);
    expect(checkBundle.PRECACHE_LIMIT_BYTES).toBe(PRECACHE_LIMIT_BYTES);
  });

  it("keeps initialChunks JS-only on the shell fixture (entries and their static imports, no AppShell)", () => {
    expect([...initialChunks(SHELL_MANIFEST)].sort()).toEqual(["assets/index-1.js", "assets/react-2.js"]);
  });

  it("fixes the precache limit at 2 MiB", () => {
    expect(PRECACHE_LIMIT_BYTES).toBe(2 * 1024 * 1024);
  });
});

describe("AC-05 (ALY-273.1): appShellKey finds the one AppShell chunk of the manifest", () => {
  it("returns the manifest key whose src ends in src/v2/shell/AppShell.tsx", () => {
    expect(appShellKey(SHELL_MANIFEST)).toBe("src/v2/shell/AppShell.tsx");
  });

  it("matches on src, not on the key", () => {
    const renamed = { ...SHELL_MANIFEST };
    renamed["_AppShell-abc.js"] = renamed["src/v2/shell/AppShell.tsx"];
    delete renamed["src/v2/shell/AppShell.tsx"];
    expect(appShellKey(renamed)).toBe("_AppShell-abc.js");
  });

  // Vite 8 gives a chunk that other chunks also import no `src`: only the name of its module is left.
  const withoutSrc = (): Manifest => {
    const manifest: Manifest = {};
    for (const [key, chunk] of Object.entries(SHELL_MANIFEST)) {
      const renamed = (list?: string[]) => list?.map((item) => (item === "src/v2/shell/AppShell.tsx" ? "_AppShell-abc.js" : item));
      manifest[key] = { ...chunk, imports: renamed(chunk.imports), dynamicImports: renamed(chunk.dynamicImports) };
    }
    const { src: _src, isDynamicEntry: _dynamic, ...shell } = manifest["src/v2/shell/AppShell.tsx"];
    delete manifest["src/v2/shell/AppShell.tsx"];
    manifest["_AppShell-abc.js"] = { ...shell, name: "AppShell" };
    return manifest;
  };

  it("finds the chunk named AppShell without a src that another chunk imports dynamically", () => {
    expect(appShellKey(withoutSrc())).toBe("_AppShell-abc.js");
    expect([...precacheFiles(withoutSrc()).js].sort()).toEqual([...precacheFiles(SHELL_MANIFEST).js].sort());
  });

  it("does not take a chunk named AppShell that nothing imports dynamically", () => {
    const manifest = withoutSrc();
    for (const chunk of Object.values(manifest)) delete chunk.dynamicImports;
    expect(() => appShellKey(manifest)).toThrow(/AppShell/);
  });

  it("ignores a chunk named AppShell whose src is another module", () => {
    const manifest = withoutSrc();
    manifest["src/other/AppShell.tsx"] = { file: "assets/AppShell-other.js", name: "AppShell", src: "src/other/AppShell.tsx" };
    manifest["index.html"] = { ...manifest["index.html"], dynamicImports: ["_AppShell-abc.js", "src/other/AppShell.tsx"] };
    expect(appShellKey(manifest)).toBe("_AppShell-abc.js");
  });

  it("throws when two chunks without a src are named AppShell", () => {
    const manifest = withoutSrc();
    manifest["_AppShell-def.js"] = { ...manifest["_AppShell-abc.js"], file: "assets/AppShell-dup.js" };
    manifest["index.html"] = { ...manifest["index.html"], dynamicImports: ["_AppShell-abc.js", "_AppShell-def.js"] };
    expect(() => appShellKey(manifest)).toThrow(/more than one|ambiguous/i);
  });

  it("throws a plain Error when no chunk is the AppShell", () => {
    const without = { ...SHELL_MANIFEST };
    delete without["src/v2/shell/AppShell.tsx"];
    expect(() => appShellKey(without)).toThrow(/AppShell/);
    expect(() => appShellKey(without)).toThrow(Error);
  });

  it("throws when two chunks claim to be the AppShell", () => {
    const twice = { ...SHELL_MANIFEST, "other/src/v2/shell/AppShell.tsx": { ...SHELL_MANIFEST["src/v2/shell/AppShell.tsx"], file: "assets/AppShell-dup.js" } };
    expect(() => appShellKey(twice)).toThrow(/more than one|ambiguous/i);
  });
});

describe("AC-05 (ALY-273.1): precacheFiles is the shell closure and its CSS, nothing lazy", () => {
  it("holds the initial chunks, the AppShell chunk with its static imports and the CSS of all of them", () => {
    const { js, css } = precacheFiles(SHELL_MANIFEST);
    expect([...js].sort()).toEqual(["assets/AppShell-5.js", "assets/index-1.js", "assets/react-2.js", "assets/shell-ui-6.js"]);
    expect([...css].sort()).toEqual(["assets/AppShell-7.css", "assets/index-3.css", "assets/shell-ui-8.css"]);
  });

  it("leaves out lazy screens, the VersionedLayout chunk, dynamic imports of the shell and their CSS", () => {
    const all = Object.values(precacheFiles(SHELL_MANIFEST)).flat();
    for (const lazy of [
      "assets/HomeScreen-11.js",
      "assets/home-only-12.js",
      "assets/CommandPalette-9.js",
      "assets/VersionedLayout-4.js",
      "assets/HomeScreen-13.css",
      "assets/home-only-14.css",
      "assets/CommandPalette-10.css",
    ]) {
      expect(all).not.toContain(lazy);
    }
  });

  it("holds no fonts, no icons and no other assets", () => {
    const all = Object.values(precacheFiles(SHELL_MANIFEST)).flat();
    expect(all.filter((file: string) => /\.(?:woff2?|png|svg|ico)$/.test(file))).toEqual([]);
  });

  it("lists each file once, dist-relative, with no leading slash and no .map", () => {
    const manifest: Manifest = {
      ...SHELL_MANIFEST,
      "index.html": { ...SHELL_MANIFEST["index.html"], imports: ["_react-2.js", "_shell-ui-6.js"], css: ["assets/index-3.css", "assets/shell-ui-8.css"] },
    };
    const { js, css } = precacheFiles(manifest);
    for (const list of [js, css]) {
      expect(new Set(list).size).toBe(list.length);
      for (const file of list) {
        expect(file.startsWith("/")).toBe(false);
        expect(file.endsWith(".map")).toBe(false);
      }
    }
  });

  it("follows static imports of the AppShell transitively and survives a cycle", () => {
    const manifest: Manifest = {
      ...SHELL_MANIFEST,
      "_shell-ui-6.js": { ...SHELL_MANIFEST["_shell-ui-6.js"], imports: ["_deep-15.js"] },
      "_deep-15.js": { file: "assets/deep-15.js", imports: ["_shell-ui-6.js"], css: ["assets/deep-15.css"] },
    };
    const { js, css } = precacheFiles(manifest);
    expect(js).toContain("assets/deep-15.js");
    expect(css).toContain("assets/deep-15.css");
  });

  it("does not repeat a chunk the entries already reach", () => {
    const manifest: Manifest = {
      ...SHELL_MANIFEST,
      "src/v2/shell/AppShell.tsx": { ...SHELL_MANIFEST["src/v2/shell/AppShell.tsx"], imports: ["_react-2.js"] },
    };
    expect(precacheFiles(manifest).js.filter((file: string) => file === "assets/react-2.js")).toHaveLength(1);
  });

  it("throws the AppShell error when the manifest has no AppShell", () => {
    const without = { ...SHELL_MANIFEST };
    delete without["src/v2/shell/AppShell.tsx"];
    expect(() => precacheFiles(without)).toThrow(/AppShell/);
  });
});

describe("AC-06 (ALY-273.1): assertPrecacheSidecar", () => {
  const HASH_A = "a".repeat(64);
  const HASH_B = "b".repeat(64);
  const BODY: Record<string, string> = {
    "index.html": "<!doctype html><html><body>shell</body></html>",
    "theme-boot.js": "(function(){})();",
    "assets/index-1.js": "export const a=1;",
    "assets/react-2.js": "export const r=1;",
    "assets/shell-ui-6.js": "export const s=1;",
    "assets/AppShell-5.js": "export const shell=1;",
    "assets/index-3.css": "body{}",
    "assets/AppShell-7.css": ".shell{}",
    "assets/shell-ui-8.css": ".ui{}",
  };
  const read = (url: string) => {
    if (!(url in BODY)) throw new Error(`no such file ${url}`);
    return BODY[url];
  };
  /** A healthy sidecar for BODY: revisions only on index.html and theme-boot.js. */
  function sidecar(overrides: Partial<PrecacheSidecar> = {}, extra: { url: string; size: number }[] = []): PrecacheSidecar {
    const entries = [
      ...Object.keys(BODY).map((url) => ({
        url,
        revision: url === "index.html" ? HASH_A : url === "theme-boot.js" ? HASH_B : null,
        size: Buffer.byteLength(BODY[url]),
      })),
      ...extra.map((entry) => ({ ...entry, revision: null })),
    ];
    return { version: 1, total: entries.reduce((sum, { size }) => sum + size, 0), entries, ...overrides };
  }

  it("accepts a healthy sidecar, with or without the manifest and the file reader", () => {
    const good = sidecar();
    expect(() => assertPrecacheSidecar(good)).not.toThrow();
    expect(() => assertPrecacheSidecar(good, { manifest: SHELL_MANIFEST })).not.toThrow();
    expect(() => assertPrecacheSidecar(good, { manifest: SHELL_MANIFEST, readFile: read })).not.toThrow();
    expect(assertPrecacheSidecar(good, { manifest: SHELL_MANIFEST, readFile: read })).toEqual({ entries: good.entries.length, total: good.total });
  });

  it("fails on a .map entry", () => {
    const bad = sidecar({}, [{ url: "assets/index-1.js.map", size: 10 }]);
    expect(() => assertPrecacheSidecar(bad)).toThrow(/\.map/);
  });

  it("fails on a lazy-screen dynamic entry", () => {
    const bad = sidecar({}, [{ url: "assets/HomeScreen-11.js", size: 10 }]);
    expect(() => assertPrecacheSidecar(bad, { manifest: SHELL_MANIFEST })).toThrow(/lazy/i);
  });

  it("fails on a dynamic import of the shell, such as the command palette, and on its CSS", () => {
    for (const url of ["assets/CommandPalette-9.js", "assets/CommandPalette-10.css"]) {
      expect(() => assertPrecacheSidecar(sidecar({}, [{ url, size: 10 }]), { manifest: SHELL_MANIFEST })).toThrow(/lazy/i);
    }
  });

  it("fails on a file the shell closure does not hold, such as a font", () => {
    const bad = sidecar({}, [{ url: "assets/inter-latin-wght-normal-a1b2c3.woff2", size: 10 }]);
    expect(() => assertPrecacheSidecar(bad, { manifest: SHELL_MANIFEST })).toThrow(/inter-latin/);
  });

  it("fails on HTML served at an asset URL", () => {
    const html = { ...BODY, "assets/react-2.js": "<!DOCTYPE html><html><body>SPA fallback</body></html>" };
    expect(() => assertPrecacheSidecar(sidecar(), { readFile: (url: string) => html[url] })).toThrow(/HTML/);
    const bare = { ...BODY, "assets/index-3.css": "\n  <html lang=en>" };
    expect(() => assertPrecacheSidecar(sidecar(), { readFile: (url: string) => bare[url] })).toThrow(/HTML/);
  });

  it("lets index.html be HTML", () => {
    expect(() => assertPrecacheSidecar(sidecar(), { readFile: read })).not.toThrow();
  });

  it("fails when the total raw size is above the 2 MiB limit, and passes exactly at it", () => {
    const big = {
      version: 1 as const,
      total: PRECACHE_LIMIT_BYTES + 1,
      entries: [{ url: "assets/index-1.js", revision: null, size: PRECACHE_LIMIT_BYTES + 1 }],
    };
    expect(() => assertPrecacheSidecar(big)).toThrow(/2 MiB|2097152/);
    const exact = { ...big, total: PRECACHE_LIMIT_BYTES, entries: [{ url: "assets/index-1.js", revision: null, size: PRECACHE_LIMIT_BYTES }] };
    expect(() => assertPrecacheSidecar(exact)).not.toThrow();
  });

  it("fails when the declared total is not the sum of the entry sizes", () => {
    expect(() => assertPrecacheSidecar(sidecar({ total: 1 }))).toThrow(/total/);
    // A forged small total cannot hide an over-limit sum.
    const forged = { version: 1 as const, total: 10, entries: [{ url: "assets/index-1.js", revision: null, size: PRECACHE_LIMIT_BYTES + 1 }] };
    expect(() => assertPrecacheSidecar(forged)).toThrow();
  });

  it("fails when an entry size differs from the file on disk", () => {
    const wrong = sidecar();
    wrong.entries[2] = { ...wrong.entries[2], size: wrong.entries[2].size + 1 };
    wrong.total += 1;
    expect(() => assertPrecacheSidecar(wrong, { readFile: read })).toThrow(/size/);
  });

  it("fails on a duplicate url and on a path that is not dist-relative", () => {
    const dup = sidecar({}, [{ url: "assets/index-1.js", size: 1 }]);
    expect(() => assertPrecacheSidecar(dup)).toThrow(/duplicate/i);
    for (const url of ["/assets/index-1.js", "../assets/x.js", "assets\\x.js", "assets/x.js?v=1", "https://cdn.example.com/x.js"]) {
      expect(() => assertPrecacheSidecar(sidecar({}, [{ url, size: 1 }]))).toThrow(/dist-relative/);
    }
  });

  it("holds a revision only on index.html and theme-boot.js, as a sha256 hex", () => {
    const hashed = sidecar();
    const i = hashed.entries.findIndex((entry) => entry.url === "assets/index-1.js");
    hashed.entries[i] = { ...hashed.entries[i], revision: HASH_A };
    expect(() => assertPrecacheSidecar(hashed)).toThrow(/revision/);
    const missing = sidecar();
    const j = missing.entries.findIndex((entry) => entry.url === "theme-boot.js");
    missing.entries[j] = { ...missing.entries[j], revision: null };
    expect(() => assertPrecacheSidecar(missing)).toThrow(/revision/);
    const short = sidecar();
    short.entries[0] = { ...short.entries[0], revision: "abc" };
    expect(() => assertPrecacheSidecar(short)).toThrow(/revision/);
  });

  it("fails on a wrong version or a malformed sidecar", () => {
    expect(() => assertPrecacheSidecar({ ...sidecar(), version: 2 } as unknown as PrecacheSidecar)).toThrow(/version/);
    expect(() => assertPrecacheSidecar(null as unknown as PrecacheSidecar)).toThrow(/sidecar/);
    expect(() => assertPrecacheSidecar({ version: 1, total: 0 } as unknown as PrecacheSidecar)).toThrow(/entries/);
    expect(() => assertPrecacheSidecar({ ...sidecar(), entries: [{ url: "a.js" }] } as unknown as PrecacheSidecar)).toThrow(/entr/);
  });

  it("reads files from dist when given a folder instead of a reader", () => {
    const dist = path.join(fixtureApp(Object.fromEntries(Object.entries(BODY).map(([url, text]) => [`dist/${url}`, text]))), "dist");
    expect(() => assertPrecacheSidecar(sidecar(), { dist })).not.toThrow();
    fs.writeFileSync(path.join(dist, "assets/react-2.js"), "<html></html>");
    expect(() => assertPrecacheSidecar(sidecar(), { dist })).toThrow(/HTML|size/);
  });

  it("is called by run() on a web build: it prints the precache count and size (ALY-273.2)", () => {
    const result = check(pwaApp(false));
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/^precache: 6 entries, \d[\d,]*\.\d\d kB raw \(limit 2,097\.15 kB\)$/m);
  });
});

describe("AC-11: check:bundle compares the initial JS gzip with bundle-budget.json { initial } (kB)", () => {
  it("passes under the budget, printing actual vs budget", () => {
    const result = check(fixtureApp({ ...BUILD, "bundle-budget.json": { initial: 31 } }));
    expect(result.out).toMatch(/^initial JS \(gzip\): 30\.\d\d kB vs budget 31\.00 kB$/m);
    expect(result.code).toBe(0);
  });

  it("fails over the budget, printing actual vs budget, the overrun and the ratchet rule", () => {
    const result = check(fixtureApp({ ...BUILD, "bundle-budget.json": { initial: 30 } }));
    expect(result.out).toMatch(/^initial JS \(gzip\): 30\.\d\d kB vs budget 30\.00 kB$/m);
    expect(result.err).toMatch(/over the budget by 0\.\d\d kB/);
    expect(result.err).toContain("lower `initial` when the bundle shrinks; never raise it without a decision");
    expect(result.code).toBe(1);
  });

  it("prints a sub-0.01 kB overrun in bytes and names the smallest passing initial", () => {
    // The ratchet trap: an `initial` copied from the printed (rounded) actual is a few bytes short.
    const total = gzipTotal(BUILD["dist/assets/index.js"], BUILD["dist/assets/vendor.js"]);
    const result = check(fixtureApp({ ...BUILD, "bundle-budget.json": { initial: (total - 3) / 1000 } }));
    expect(result.err).toContain("over the budget by 3 bytes");
    expect(result.err).toContain(`smallest passing "initial": ${smallestPassing(total)}`);
    expect(result.code).toBe(1);
  });

  it("names the smallest passing initial on every over-budget failure", () => {
    const total = gzipTotal(BUILD["dist/assets/index.js"], BUILD["dist/assets/vendor.js"]);
    const result = check(fixtureApp({ ...BUILD, "bundle-budget.json": { initial: 30 } }));
    expect(result.err).toContain(`smallest passing "initial": ${smallestPassing(total)}`);
  });

  it("passes with the smallest passing initial and offers no lower value", () => {
    const total = gzipTotal(BUILD["dist/assets/index.js"], BUILD["dist/assets/vendor.js"]);
    const result = check(fixtureApp({ ...BUILD, "bundle-budget.json": { initial: Number(smallestPassing(total)) } }));
    expect(result.code).toBe(0);
    expect(result.out).not.toMatch(/you may lower/);
  });

  it("offers a lower initial that keeps the approved 2% headroom when the bundle shrank", () => {
    // ~30.25 kB measured against 31: 2% above the measurement (~30.86) is still below 31.
    const total = gzipTotal(BUILD["dist/assets/index.js"], BUILD["dist/assets/vendor.js"]);
    const result = check(fixtureApp({ ...BUILD, "bundle-budget.json": { initial: 31 } }));
    expect(result.out).toContain(`you may lower "initial" in bundle-budget.json to ${withHeadroom(total)}, which keeps the approved 2% headroom`);
    expect(result.out).not.toContain(`to ${smallestPassing(total)},`);
    expect(result.code).toBe(0);
  });

  it("offers no lower initial while 2% above the measurement is not below initial", () => {
    const total = gzipTotal(BUILD["dist/assets/index.js"], BUILD["dist/assets/vendor.js"]);
    const result = check(fixtureApp({ ...BUILD, "bundle-budget.json": { initial: Number(withHeadroom(total)) } }));
    expect(result.out).not.toMatch(/you may lower/);
    expect(result.code).toBe(0);
  });

  it("names a smallest passing initial that passes when fed back (rounded up, never to nearest)", () => {
    // A total 3 bytes past a 10-byte boundary: rounding to the nearest 0.01 kB would be 3 bytes short.
    let size = 16_000;
    while (gzipTotal(incompressible(size)) < 16_063) size++;
    const entry = incompressible(size);
    expect(gzipTotal(entry)).toBe(16_063);
    const files = { "dist/.vite/manifest.json": { "index.html": { file: "assets/index.js", isEntry: true } }, "dist/assets/index.js": entry };
    const over = check(fixtureApp({ ...files, "bundle-budget.json": { initial: 16 } }));
    const printed = /smallest passing "initial": ([\d.]+)/.exec(over.err)?.[1];
    expect(printed).toBe("16.07");
    expect(check(fixtureApp({ ...files, "bundle-budget.json": { initial: Number(printed) } })).code).toBe(0);
  });

  it("prints the recorded baseline next to the budget and enforces only initial", () => {
    // The 29.50 kB baseline is below the ~30.2 kB actual: informational, so the check still passes.
    const result = check(fixtureApp({ ...BUILD, "bundle-budget.json": { initial: 31, baseline: 29.5 } }));
    expect(result.out).toMatch(/^initial JS \(gzip\): 30\.\d\d kB vs budget 31\.00 kB \(baseline 29\.50 kB\)$/m);
    expect(result.code).toBe(0);
  });

  it("lists each initial chunk with its gzip and raw size", () => {
    const { out } = check(fixtureApp({ ...BUILD, "bundle-budget.json": { initial: 31 } }));
    const row = (gzip: string, raw: string, file: string) =>
      new RegExp(`^ +${escape(gzip)} kB gzip +${escape(raw)} kB raw  ${escape(file)}$`, "m");
    expect(out).toMatch(row(kB(gzipTotal(BUILD["dist/assets/index.js"])), "200.00", "assets/index.js"));
    expect(out).toMatch(row(kB(gzipTotal(BUILD["dist/assets/vendor.js"])), "30.00", "assets/vendor.js"));
    expect(out).not.toMatch(/Lazy\.js|index\.css/);
  });

  it("measures each initial file gzipped alone with node:zlib defaults and sums them", () => {
    // Two similar, compressible files: gzipping them concatenated, or at another level, gives
    // another total.
    const a = Array.from({ length: 900 }, (_, i) => `export const v${i} = "${(i * 7919) % 1000}";`).join("\n");
    const b = a.replace(/v/g, "w");
    const app = fixtureApp({
      "bundle-budget.json": { initial: 1000 },
      "dist/.vite/manifest.json": { "index.html": { file: "assets/a.js", isEntry: true, imports: ["_b.js"] }, "_b.js": { file: "assets/b.js" } },
      "dist/assets/a.js": a,
      "dist/assets/b.js": b,
    });
    expect(check(app).out).toContain(`initial JS (gzip): ${kB(gzipTotal(a, b))} kB vs budget`);
  });

  it("passes a budget written as 16.06 for a bundle of exactly 16,060 bytes (16.06 * 1000 is 16059.999…)", () => {
    // Incompressible bytes gzip to their size plus a fixed overhead: find the size that gives 16,060.
    let size = 16_000;
    while (gzipTotal(incompressible(size)) < 16_060) size++;
    const entry = incompressible(size);
    expect(gzipTotal(entry)).toBe(16_060);
    const app = fixtureApp({
      "bundle-budget.json": { initial: 16.06 },
      "dist/.vite/manifest.json": { "index.html": { file: "assets/index.js", isEntry: true } },
      "dist/assets/index.js": entry,
    });
    expect(check(app).code).toBe(0);
  });

  it("passes at exactly the measured bytes and fails one byte below (whole-byte comparison)", () => {
    const total = gzipTotal(BUILD["dist/assets/index.js"], BUILD["dist/assets/vendor.js"]);
    expect(check(fixtureApp({ ...BUILD, "bundle-budget.json": { initial: total / 1000 } })).code).toBe(0);
    const below = check(fixtureApp({ ...BUILD, "bundle-budget.json": { initial: (total - 1) / 1000 } }));
    expect(below.err).toContain("over the budget by 1 byte (");
    expect(below.code).toBe(1);
  });
});

describe("check:bundle fails with a clear message when its inputs are missing or invalid", () => {
  const budget = { "bundle-budget.json": { initial: 31 } };
  const { "dist/.vite/manifest.json": manifest, ...distFiles } = BUILD;

  it.each([
    ["the manifest is missing (no build)", { ...budget }, /Vite manifest not found at .*dist\/\.vite\/manifest\.json.*bun run build/],
    ["the manifest is not JSON", { ...BUILD, ...budget, "dist/.vite/manifest.json": "{ nope" }, /Vite manifest .* is not valid JSON/],
    ["the manifest is not an object", { ...BUILD, ...budget, "dist/.vite/manifest.json": [] }, /Vite manifest .* is invalid/],
    ["a manifest chunk has no file", { ...BUILD, ...budget, "dist/.vite/manifest.json": { "index.html": { isEntry: true } } }, /Vite manifest .* is invalid: "index\.html" has no file/],
    ["the manifest has no entry chunk", { ...BUILD, ...budget, "dist/.vite/manifest.json": { "_vendor.js": { file: "assets/vendor.js" } } }, /Vite manifest .* has no entry chunk/],
    [
      "a static import is not in the manifest",
      { ...BUILD, ...budget, "dist/.vite/manifest.json": { "index.html": { file: "assets/index.js", isEntry: true, imports: ["_gone.js"] } } },
      /Vite manifest .* is invalid: "index\.html" imports "_gone\.js", which is not in it/,
    ],
    ["an initial chunk is missing from dist", { ...budget, "dist/.vite/manifest.json": manifest }, /initial chunk assets\/index\.js .* is missing/],
    ["the budget file is missing", { ...BUILD }, /bundle-budget\.json not found/],
    ["the budget file is not JSON", { ...BUILD, "bundle-budget.json": "initial: 31" }, /bundle-budget\.json .* is not valid JSON/],
    ["the budget has no initial", { ...BUILD, "bundle-budget.json": {} }, /bundle-budget\.json .* must be \{ "initial": <kB gzip> \}/],
    ["the budget initial is a string", { ...BUILD, "bundle-budget.json": { initial: "31" } }, /must be \{ "initial": <kB gzip> \}/],
    ["the budget initial is zero", { ...BUILD, "bundle-budget.json": { initial: 0 } }, /must be \{ "initial": <kB gzip> \}/],
    ["the budget is an array", { ...BUILD, "bundle-budget.json": [31] }, /must be \{ "initial": <kB gzip> \}/],
    ["the budget baseline is a string", { ...BUILD, "bundle-budget.json": { initial: 31, baseline: "30" } }, /bundle-budget\.json .*: "baseline" must be a positive number \(kB gzip\)/],
    ["the budget baseline is zero", { ...BUILD, "bundle-budget.json": { initial: 31, baseline: 0 } }, /"baseline" must be a positive number \(kB gzip\)/],
    ["the budget baseline is null", { ...BUILD, "bundle-budget.json": { initial: 31, baseline: null } }, /"baseline" must be a positive number \(kB gzip\)/],
  ])("exits 1 when %s", (_case, files, message) => {
    const result = check(fixtureApp(files));
    expect(result.err).toMatch(message);
    expect(result.code).toBe(1);
  });

  it("exits 1 on an unknown argument instead of silently skipping a check", () => {
    const result = check(fixtureApp({ ...distFiles, ...budget, "dist/.vite/manifest.json": manifest }), "--destkop");
    expect(result.err).toMatch(/unknown argument "--destkop".*usage: check-bundle\.mjs \[--desktop\]/);
    expect(result.code).toBe(1);
  });
});

describe("AC-12: check:bundle --desktop fails on any absolute or cross-origin chunk or asset URL", () => {
  // A relative-base (vite build --mode desktop) output, shaped like Vite 5's real one.
  const INDEX_HTML = [
    "<!doctype html><html><head>",
    DESKTOP_PWA_HEAD,
    '<link rel="icon" type="image/png" href="./logo.png" />',
    '<link rel="preconnect" href="https://api.example.com" />',
    '<script type="module" crossorigin src="./assets/index-a1.js"></script>',
    '<link rel="modulepreload" crossorigin href="assets/vendor-b2.js">',
    '<link rel="stylesheet" crossorigin href="./assets/index-c3.css">',
    '</head><body><a href="https://allye.app/help">Help</a><div id="root"></div></body></html>',
  ].join("\n");
  const INDEX_JS = [
    'const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["./Lazy-e5.js","./vendor-b2.js","./Lazy-f6.css"])))=>i.map(i=>d[i]);',
    'import{v as x}from"./vendor-b2.js";',
    'const r="modulepreload",u=function(e,t){return new URL(e,t).href},s={};',
    "const lazy=()=>p(()=>import(\"./Lazy-e5.js\"),__vite__mapDeps([0,1,2]),import.meta.url);",
    'const logo=""+new URL("../logo.png",import.meta.url).href;',
    'const api="https://api.example.com/v1/items",docs="https://github.com/allye-app/allye-app",route="/api/v1/specs";',
    'const login="/hq/login",avatar="https://cdn.example.com/u/logo.png";fetch(api);',
  ].join("\n");
  const INDEX_CSS =
    '@font-face{font-family:F;src:url(./font-d4.woff2) format("woff2")}' +
    '.a{background:url("data:image/svg+xml,%3Csvg%3E")}.b{filter:url(#glow)}';
  const DESKTOP: Record<string, string | object> = {
    "bundle-budget.json": { initial: 1000 },
    "dist/.vite/manifest.json": {
      "index.html": {
        file: "assets/index-a1.js",
        isEntry: true,
        imports: ["_vendor-b2.js"],
        dynamicImports: ["src/Lazy.tsx"],
        css: ["assets/index-c3.css"],
        assets: ["assets/font-d4.woff2"],
      },
      "_vendor-b2.js": { file: "assets/vendor-b2.js" },
      "src/Lazy.tsx": { file: "assets/Lazy-e5.js", isDynamicEntry: true, imports: ["_vendor-b2.js"], css: ["assets/Lazy-f6.css"] },
    },
    "dist/index.html": INDEX_HTML,
    "dist/logo.png": "png",
    "dist/assets/index-a1.js": INDEX_JS,
    "dist/assets/vendor-b2.js": "export const v=1;",
    "dist/assets/Lazy-e5.js": 'import{v}from"./vendor-b2.js";export default v;',
    "dist/assets/index-c3.css": INDEX_CSS,
    "dist/assets/Lazy-f6.css": ".l{color:red}",
    "dist/assets/font-d4.woff2": "font",
  };

  /** The desktop fixture with `from` replaced by `to` in `file` (the replacement must apply). */
  function desktopWith(file: string, from: string, to: string) {
    const content = DESKTOP[file] as string;
    expect(content).toContain(from);
    return fixtureApp({ ...DESKTOP, [file]: content.replace(from, to) });
  }

  it("passes ./assets/x.js and assets/x.js refs, data: and #fragment CSS refs, and unrelated https or API literals", () => {
    const result = check(fixtureApp(DESKTOP), "--desktop");
    expect(result.err).toBe("");
    expect(result.out).toMatch(/^desktop: \d+ chunk\/asset URLs checked, none absolute or cross-origin$/m);
    expect(result.code).toBe(0);
  });

  it.each([
    ["an absolute entry script in index.html", "dist/index.html", 'src="./assets/index-a1.js"', 'src="/hq/assets/index-a1.js"', "index.html", "/hq/assets/index-a1.js"],
    ["a protocol-relative modulepreload in index.html", "dist/index.html", 'href="assets/vendor-b2.js"', 'href="//cdn.example.com/assets/vendor-b2.js"', "index.html", "//cdn.example.com/assets/vendor-b2.js"],
    ["a cross-origin stylesheet in index.html", "dist/index.html", 'href="./assets/index-c3.css"', 'href="https://other.example/index.css"', "index.html", "https://other.example/index.css"],
    ["a cross-origin font in a CSS url()", "dist/assets/index-c3.css", "url(./font-d4.woff2)", "url(https://other.example/font.woff2)", "assets/index-c3.css", "https://other.example/font.woff2"],
    ["an absolute asset in a lazily loaded CSS chunk", "dist/assets/Lazy-f6.css", ".l{color:red}", ".l{background:url(/hq/assets/font-d4.woff2)}", "assets/Lazy-f6.css", "/hq/assets/font-d4.woff2"],
    ["an absolute asset in a CSS url()", "dist/assets/index-c3.css", "url(./font-d4.woff2)", 'url("/hq/assets/font-d4.woff2")', "assets/index-c3.css", "/hq/assets/font-d4.woff2"],
    ["a cross-origin CSS @import", "dist/assets/index-c3.css", "@font-face", '@import "https://fonts.example/css2";@font-face', "assets/index-c3.css", "https://fonts.example/css2"],
    ["a cross-origin __vite__mapDeps entry", "dist/assets/index-a1.js", '"./Lazy-e5.js"', '"https://other.example/assets/Lazy-e5.js"', "assets/index-a1.js", "https://other.example/assets/Lazy-e5.js"],
    ["an absolute base in the Vite preload helper", "dist/assets/index-a1.js", "u=function(e,t){return new URL(e,t).href},s={}", 'u=function(e){return"/hq/"+e},s={}', "assets/index-a1.js", "/hq/"],
    ["an absolute emitted-asset URL in JS", "dist/assets/index-a1.js", '""+new URL("../logo.png",import.meta.url).href', '"/hq/assets/font-d4.woff2"', "assets/index-a1.js", "/hq/assets/font-d4.woff2"],
    ["an absolute public-file URL in JS", "dist/assets/index-a1.js", '""+new URL("../logo.png",import.meta.url).href', '"/logo.png"', "assets/index-a1.js", "/logo.png"],
    ["a hand-written web-base public-file URL in JS", "dist/assets/index-a1.js", '""+new URL("../logo.png",import.meta.url).href', '"/hq/logo.png"', "assets/index-a1.js", "/hq/logo.png"],
    ["a cross-origin dynamic import()", "dist/assets/index-a1.js", 'import("./Lazy-e5.js")', 'import("https://other.example/x.js")', "assets/index-a1.js", "https://other.example/x.js"],
    ["a protocol-relative static import", "dist/assets/Lazy-e5.js", 'from"./vendor-b2.js"', 'from"//cdn.example.com/vendor.js"', "assets/Lazy-e5.js", "//cdn.example.com/vendor.js"],
  ])("fails on %s, naming the file and the URL", (_case, file, from, to, where, url) => {
    const result = check(desktopWith(file, from, to), "--desktop");
    expect(result.err).toMatch(/check:bundle --desktop: 1 absolute or cross-origin chunk\/asset URL/);
    expect(result.err).toContain(`${where}: "${url}"`);
    expect(result.code).toBe(1);
  });

  it("accepts the -- separator that `bun run check:bundle -- --desktop` may forward", () => {
    const result = check(desktopWith("dist/index.html", 'src="./assets/index-a1.js"', 'src="/hq/assets/index-a1.js"'), "--", "--desktop");
    expect(result.err).toContain('index.html: "/hq/assets/index-a1.js"');
    expect(result.code).toBe(1);
  });

  it("does not check URLs without --desktop (the web build is served from the absolute /hq/ base)", () => {
    const web = pwaHtml("/hq/", true).replace("assets/index.js", "assets/index-a1.js");
    const result = check(fixtureApp({ ...DESKTOP, "dist/index.html": web }));
    expect(result.out).not.toMatch(/^desktop:/m);
    expect(result.code).toBe(0);
  });

  it.each([
    ["a canonical link", "dist/index.html", "</head>", '<link rel="canonical" href="https://allye.app/hq/">\n</head>'],
    ["an alternate-language link", "dist/index.html", "</head>", '<link rel="alternate" hreflang="pt" href="https://allye.app/pt/">\n</head>'],
    ["a string that quotes `from \"https://…\"` without a module file", "dist/assets/index-a1.js", "fetch(api);", "const m='copied from \"https://allye.app/docs\"';fetch(api);"],
    ["a string that quotes `imported from '/api/…'`", "dist/assets/index-a1.js", "fetch(api);", "const m=\"Module imported from '/api/v1/specs'\";fetch(api);"],
    ["prose that quotes `imported from \"https://…\"` without a file", "dist/assets/index-a1.js", "fetch(api);", "const m='imported from \"https://esm.sh/x\"';fetch(api);"],
    ["a root-relative URL that only ends in a public file name", "dist/assets/index-a1.js", '""+new URL("../logo.png",import.meta.url).href', '"/media/u/7/logo.png"'],
  ])("does not flag %s (not a chunk or asset reference)", (_case, file, from, to) => {
    const result = check(desktopWith(file, from, to), "--desktop");
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
  });

  it.each([
    ["an alternate stylesheet", "dist/index.html", "</head>", '<link rel="alternate stylesheet" href="https://other.example/dark.css">\n</head>', "index.html", "https://other.example/dark.css"],
    ["an extensionless cross-origin dynamic import()", "dist/assets/index-a1.js", 'import("./Lazy-e5.js")', 'import("https://esm.sh/x")', "assets/index-a1.js", "https://esm.sh/x"],
    ["a protocol-relative dynamic import() in single quotes", "dist/assets/index-a1.js", 'import("./Lazy-e5.js")', "import('//cdn.x/y')", "assets/index-a1.js", "//cdn.x/y"],
    ["a cross-origin .mjs import with a query", "dist/assets/index-a1.js", 'import("./Lazy-e5.js")', 'import("https://cdn.example.com/lib.mjs?v=2")', "assets/index-a1.js", "https://cdn.example.com/lib.mjs?v=2"],
    ["an absolute CSS import", "dist/assets/Lazy-e5.js", 'from"./vendor-b2.js"', 'from"/hq/assets/vendor-b2.css"', "assets/Lazy-e5.js", "/hq/assets/vendor-b2.css"],
  ])("still flags %s", (_case, file, from, to, where, url) => {
    const result = check(desktopWith(file, from, to), "--desktop");
    expect(result.err).toContain(`${where}: "${url}"`);
    expect(result.code).toBe(1);
  });
});

describe("AC-10: check:bundle finds the font files emitted locally and no third-party font URL", () => {
  const LOCAL_CSS =
    '@font-face{font-family:"Inter Variable";font-display:swap;src:url(./inter-latin-wght-normal-a1b2c3.woff2) format("woff2-variations")}' +
    '@font-face{font-family:"JetBrains Mono Variable";src:url(./jetbrains-mono-latin-wght-normal-d4e5f6.woff2) format("woff2-variations")}';
  const BASE = { "bundle-budget.json": { initial: 1000 }, ...BUILD };
  const withCss = (css: string) => ({ ...BASE, "dist/assets/index.css": css });

  it("passes with local woff2 for both families, in the web and the --desktop mode", () => {
    const app = fixtureApp(withCss(LOCAL_CSS));
    expect(check(app).code).toBe(0);
    expect(check(app).out).toContain("Inter 1 woff2, JetBrains Mono 1 woff2");
    expect(check(app, "--desktop").code).toBe(0);
  });

  it("lists the emitted woff2 of each family", () => {
    const dist = path.join(fixtureApp(withCss(LOCAL_CSS)), "dist");
    expect(assertFonts(dist).woff2).toEqual({
      Inter: ["assets/inter-latin-wght-normal-a1b2c3.woff2"],
      "JetBrains Mono": ["assets/jetbrains-mono-latin-wght-normal-d4e5f6.woff2"],
    });
  });

  it("fails on a Google Fonts @import, naming the file, in both modes", () => {
    const css = "@import url('https://fonts.googleapis.com/css2?family=Inter');" + LOCAL_CSS;
    const app = fixtureApp(withCss(css));
    for (const argv of [[], ["--desktop"]]) {
      const result = check(app, ...argv);
      expect(result.code).toBe(1);
      expect(result.err).toContain("fonts.googleapis.com");
      expect(result.err).toContain(path.join("dist", "assets", "index.css"));
    }
  });

  it("fails on a Google font host in JS or HTML too", () => {
    const js = fixtureApp({ ...withCss(LOCAL_CSS), "dist/assets/vendor.js": 'x="https://fonts.gstatic.com/s/inter.woff2";' + "a".repeat(10) });
    expect(check(js).err).toContain("fonts.gstatic.com");
    expect(check(js).err).toContain("vendor.js");
    const html = fixtureApp({ ...withCss(LOCAL_CSS), "dist/index.html": '<link href="https://fonts.googleapis.com/css2" rel="stylesheet">' });
    expect(check(html).err).toContain("index.html");
  });

  it("fails on an absolute or protocol-relative @font-face url, naming the file", () => {
    for (const url of ["https://cdn.example.com/f.woff2", "//cdn.example.com/f.woff2"]) {
      const result = check(fixtureApp(withCss(`@font-face{font-family:X;src:url(${url})}` + LOCAL_CSS)));
      expect(result.code).toBe(1);
      expect(result.err).toContain(url);
      expect(result.err).toContain("index.css");
    }
  });

  it("fails on a non-Google font host in an HTML <style> @import or <link href>, in web mode", () => {
    const style = fixtureApp({
      ...withCss(LOCAL_CSS),
      "dist/index.html": "<html><head><style>@import url(https://fonts.bunny.net/css?family=inter);</style></head></html>",
    });
    const styled = check(style);
    expect(styled.code).toBe(1);
    expect(styled.err).toContain("fonts.bunny.net");
    expect(styled.err).toContain("index.html");
    const link = fixtureApp({
      ...withCss(LOCAL_CSS),
      "dist/index.html": '<html><head><link rel="stylesheet" href="https://use.typekit.net/abc.css"></head></html>',
    });
    const linked = check(link);
    expect(linked.code).toBe(1);
    expect(linked.err).toContain("use.typekit.net");
    const bare = fixtureApp({ ...withCss(LOCAL_CSS), "dist/index.html": '<link rel="stylesheet" href="//cdn.example.com/a.css">' });
    expect(check(bare).err).toContain("//cdn.example.com/a.css");
  });

  it("accepts same-origin, root-relative, data: and connection-hint URLs in the HTML", () => {
    const html = [
      '<link rel="preconnect" href="https://api.example.com">',
      '<link rel="stylesheet" href="/hq/assets/index.css">',
      '<script type="module" src="/hq/assets/index.js"></script>',
      "<style>.a{background:url(data:image/png;base64,AAAA)}@font-face{font-family:X;src:url(/hq/assets/f.woff2)}</style>",
      '<a href="https://allye.app/help">Help</a>',
    ].join("");
    expect(check(fixtureApp({ ...withCss(LOCAL_CSS), "dist/index.html": pwaHtml("/hq/", true).replace("</head>", `${html}</head>`) })).code).toBe(0);
  });

  it("fails when a family has no emitted woff2", () => {
    const onlyInter = { "dist/assets/inter-latin-wght-normal-a1b2c3.woff2": "inter" };
    const result = check(fixtureApp(withCss(LOCAL_CSS), { fonts: false }), "--desktop");
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/no Inter \.woff2 emitted/);
    const mono = check(fixtureApp({ ...withCss(LOCAL_CSS), ...onlyInter }, { fonts: false }));
    expect(mono.code).toBe(1);
    expect(mono.err).toMatch(/no JetBrains Mono \.woff2 emitted/);
  });
});

describe("check:bundle measures only under Node (the gzip size depends on the zlib build)", () => {
  const BUN_MESSAGE =
    "check:bundle must run under Node (Bun's zlib gives different gzip sizes); use `node scripts/check-bundle.mjs`";

  function runWith(versions: RunOptions["versions"]) {
    const err: string[] = [];
    const appDir = fixtureApp({ ...BUILD, "bundle-budget.json": { initial: 31 } });
    provision(appDir, false);
    const code = run([], { appDir, versions, log: () => {}, error: (line: string) => err.push(line) });
    return { code, err: err.join("\n") };
  }

  it("exits 1 under Bun before measuring", () => {
    expect(runWith({ ...process.versions, bun: "1.4.2" })).toEqual({ code: 1, err: BUN_MESSAGE });
  });

  it("measures under Node", () => {
    const { bun: _bun, ...node } = process.versions;
    expect(runWith(node)).toEqual({ code: 0, err: "" });
  });
});

describe("check-bundle.mjs as a command", () => {
  it("runs when executed directly, passing its arguments and exit code through", () => {
    const script = path.resolve(import.meta.dirname, "../../../scripts/check-bundle.mjs");
    const result = spawnSync(process.execPath, [script, "--destkop"], { encoding: "utf8" });
    expect(result.stderr).toMatch(/check:bundle: unknown argument "--destkop"/);
    expect(result.status).toBe(1);
  });
});

describe("AC-18 (ALY-215): check:bundle finds no Live demo harness in the build", () => {
  const BASE = { "bundle-budget.json": { initial: 1000 }, ...BUILD };

  it("passes on a build without the harness, in both modes", () => {
    const app = fixtureApp(BASE);
    for (const argv of [[], ["--desktop"]]) {
      const result = check(app, ...argv);
      expect(result.code).toBe(0);
      expect(result.out).toContain("live demo: no Live demo harness in the build");
    }
    expect(() => assertNoLiveDemo(path.join(app, "dist"))).not.toThrow();
  });

  it("keeps the marker equal to the harness source's LIVE_DEMO_MARKER", () => {
    const source = fs.readFileSync(path.resolve(import.meta.dirname, "../../v2/screens/live/dev/main.tsx"), "utf8");
    expect(source).toContain(`export const LIVE_DEMO_MARKER = '${LIVE_DEMO_MARKER}'`);
  });

  it.each([
    ["a live-demo.html file", { "dist/live-demo.html": "<!doctype html>" }, "live-demo.html"],
    ["a file under screens/live/dev", { "dist/assets/screens/live/dev/x.js": "a" }, "screens"],
    ["the marker constant in a chunk", { "dist/assets/vendor.js": `x="${LIVE_DEMO_MARKER}";` + "a".repeat(10) }, LIVE_DEMO_MARKER],
    ["the seek global in a chunk", { "dist/assets/Lazy.js": "window.__liveDemo={seek:s}" }, "__liveDemo"],
    ["a harness source path in a chunk", { "dist/assets/Lazy.js": 'import("./src/v2/screens/live/dev/main.tsx")' }, "screens/live/dev"],
    ["a source map naming the harness source", { "dist/assets/index.js.map": '{"sources":["../src/v2/screens/live/dev/timeline.ts"]}' }, "screens/live/dev"],
    ["a source map holding the seek global", { "dist/assets/Lazy.js.map": '{"sourcesContent":["window.__liveDemo = x"]}' }, "__liveDemo"],
    ["a harness link in HTML", { "dist/index.html": '<a href="/hq/live-demo.html">x</a>' }, "live-demo.html"],
  ])("fails on %s, naming the file, in both modes", (_case, files, needle) => {
    const app = fixtureApp({ ...BASE, ...files });
    for (const argv of [[], ["--desktop"]]) {
      const result = check(app, ...argv);
      expect(result.code).toBe(1);
      expect(result.err).toContain("dev-only Live demo harness must not be part of the build");
      expect(result.err).toContain(needle);
    }
  });

  it("fails when the manifest lists a harness entry or source", () => {
    for (const [key, chunk] of [
      ["live-demo.html", { file: "assets/demo-a1.js", isEntry: true }],
      ["_x.js", { file: "assets/demo-a1.js", src: "src/v2/screens/live/dev/main.tsx" }],
    ] as const) {
      const manifest = { ...BUILD["dist/.vite/manifest.json"], [key]: chunk };
      expect(() => assertNoLiveDemo(path.join(fixtureApp({ ...BASE, "dist/.vite/manifest.json": manifest }), "dist"), manifest)).toThrow(
        /Live demo harness/,
      );
    }
  });

  it("does not mistake other Live sources for the harness", () => {
    const app = fixtureApp({ ...BASE, "dist/assets/Live.js.map": '{"sources":["../src/v2/screens/live/LiveScreen.tsx","../src/v2/screens/live/devices.ts"]}' });
    expect(() => assertNoLiveDemo(path.join(app, "dist"))).not.toThrow();
  });
});

describe("NFR-04 (ALY-254.5): check:bundle keeps the connect dialog out of the initial JS", () => {
  const DIALOG = "src/v2/shell/connect/ConnectAgentDialog.tsx";
  const MARKER = "__ALLYE_V2_CONNECT_DIALOG_CHUNK__";
  const app = (files: Record<string, string> = {}) => fixtureApp({ ...BUILD, "bundle-budget.json": { initial: 1000 }, ...files });

  it("fails when the dialog marker is folded into an initial chunk (a static import of the dialog)", () => {
    const result = check(app({ "dist/assets/index.js": `${"a".repeat(200_000)};const m="${MARKER}";` }));
    expect(result.code).toBe(1);
    expect(result.err).toContain(`${DIALOG} must load on demand only (NFR-01): its marker is in the initial chunk assets/index.js`);
  });

  it("passes when the marker is only in a lazy chunk, in both modes", () => {
    const fixture = app({ "dist/assets/ConnectAgentDialog-a1.js": `g;const m="${MARKER}";` });
    for (const argv of [[], ["--desktop"]]) {
      const result = check(fixture, ...argv);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`lazy: ${DIALOG} -> assets/ConnectAgentDialog-a1.js (on demand only)`);
    }
  });

  it("fails when an initial chunk imports the dialog chunk statically", () => {
    const manifest = {
      ...BUILD["dist/.vite/manifest.json"],
      [DIALOG]: { file: "assets/ConnectAgentDialog-a1.js", src: DIALOG, isDynamicEntry: true },
      "index.html": { ...BUILD["dist/.vite/manifest.json"]["index.html"], imports: ["_vendor.js", DIALOG] },
    };
    const fixture = app({ "dist/.vite/manifest.json": JSON.stringify(manifest), "dist/assets/ConnectAgentDialog-a1.js": `g;const m="${MARKER}";` });
    const result = check(fixture);
    expect(result.code).toBe(1);
    expect(result.err).toContain(`${DIALOG} must load on demand only (NFR-01)`);
  });
});

describe("NFR-01 (ALY-70.2): check:bundle keeps the lazy v2 modules out of the initial JS", () => {
  const EDITOR = "src/v2/patterns/document/editor-module.ts";
  const MARKER = "__ALLYE_V2_DOCUMENT_EDITOR_CHUNK__";
  const MANIFEST = BUILD["dist/.vite/manifest.json"];
  const LAZY_EDITOR = { file: "assets/editor-module-a1.js", src: EDITOR, isDynamicEntry: true, imports: ["_vendor.js"] };
  /** A chunk body holding the editor module's marker constant, as the minified build keeps it. */
  const withMarker = (code = "e") => `${code};const m="${MARKER}";`;
  /** BUILD with the editor chunk in the manifest (holding the marker); `patch` edits the manifest entries. */
  function withEditor(patch: Record<string, object> = {}, files: Record<string, string> = {}) {
    const manifest = {
      ...MANIFEST,
      "index.html": { ...MANIFEST["index.html"], dynamicImports: ["src/Lazy.tsx", EDITOR] },
      [EDITOR]: LAZY_EDITOR,
      ...patch,
    };
    const app = fixtureApp({
      ...BUILD,
      "bundle-budget.json": { initial: 1000 },
      "dist/.vite/manifest.json": manifest,
      "dist/assets/editor-module-a1.js": withMarker(),
      ...files,
    });
    return { manifest, app, dist: path.join(app, "dist") };
  }

  it("lists the Document editor chunk and the two GraphViewport engine chunks with their markers (ALY-70.5)", () => {
    expect(LAZY_V2_MODULES).toEqual([
      { module: EDITOR, marker: MARKER },
      { module: "src/v2/patterns/graph/adapters/xyflow.tsx", marker: "__ALLYE_V2_GRAPH_XYFLOW_CHUNK__" },
      { module: "src/v2/patterns/graph/adapters/force-graph.tsx", marker: "__ALLYE_V2_GRAPH_FORCE_GRAPH_CHUNK__" },
      { module: "src/v2/shell/connect/ConnectAgentDialog.tsx", marker: "__ALLYE_V2_CONNECT_DIALOG_CHUNK__" },
    ]);
  });

  it("matches the marker the listed module exports; modules and markers are unique", () => {
    for (const { module, marker } of LAZY_V2_MODULES) {
      const source = fs.readFileSync(path.resolve(import.meta.dirname, "../../..", module), "utf8");
      expect(source, module).toMatch(new RegExp(`export const [A-Z][A-Z0-9_]* = "${escape(marker)}";`));
    }
    expect(new Set(LAZY_V2_MODULES.map(({ module }) => module)).size).toBe(LAZY_V2_MODULES.length);
    expect(new Set(LAZY_V2_MODULES.map(({ marker }) => marker)).size).toBe(LAZY_V2_MODULES.length);
  });

  it("passes when a listed module is reached only through dynamic imports, in both modes", () => {
    const { manifest, app, dist } = withEditor();
    expect(assertLazyV2Modules(dist, manifest)).toEqual([
      { module: EDITOR, file: "assets/editor-module-a1.js" },
      // The graph engines are not in this fixture build.
      { module: "src/v2/patterns/graph/adapters/xyflow.tsx", file: undefined },
      { module: "src/v2/patterns/graph/adapters/force-graph.tsx", file: undefined },
      // The connect dialog (ALY-254 NFR-04) is not in this fixture build either.
      { module: "src/v2/shell/connect/ConnectAgentDialog.tsx", file: undefined },
    ]);
    for (const argv of [[], ["--desktop"]]) {
      const result = check(app, ...argv);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`lazy: ${EDITOR} -> assets/editor-module-a1.js (on demand only)`);
    }
  });

  it("fails when the marker is in an initial chunk although the manifest has no key for the module (static import folded it in)", () => {
    const app = fixtureApp({
      ...BUILD,
      "bundle-budget.json": { initial: 1000 },
      "dist/assets/index.js": withMarker("a".repeat(200_000)),
    });
    const result = check(app);
    expect(result.code).toBe(1);
    expect(result.err).toContain(`${EDITOR} must load on demand only (NFR-01): its marker is in the initial chunk assets/index.js`);
  });

  it("passes when the marker is only in a lazy chunk, even without a manifest key for the module", () => {
    const app = fixtureApp({ ...BUILD, "bundle-budget.json": { initial: 1000 }, "dist/assets/Lazy.js": withMarker() });
    const result = check(app);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`lazy: ${EDITOR} -> assets/Lazy.js (on demand only)`);
  });

  it("fails when an initial chunk imports a listed module statically, naming the importer", () => {
    const { app } = withEditor({ "index.html": { ...MANIFEST["index.html"], imports: ["_vendor.js", EDITOR] } });
    const result = check(app);
    expect(result.code).toBe(1);
    expect(result.err).toContain(`${EDITOR} must load on demand only (NFR-01)`);
    expect(result.err).toContain("assets/editor-module-a1.js");
  });

  it("fails when any chunk, even a lazy one, imports a listed module statically", () => {
    const lazy = { ...MANIFEST["src/Lazy.tsx"], imports: ["_vendor.js", EDITOR] };
    const { manifest, dist } = withEditor({ "src/Lazy.tsx": lazy });
    expect(() => assertLazyV2Modules(dist, manifest)).toThrow(
      `${EDITOR} must load on demand only (NFR-01): imported statically by src/Lazy.tsx`,
    );
  });

  it("fails when a listed module is itself an entry of the initial JS", () => {
    const { app } = withEditor({ [EDITOR]: { ...LAZY_EDITOR, isEntry: true } });
    const result = check(app);
    expect(result.code).toBe(1);
    expect(result.err).toContain(`${EDITOR} must load on demand only (NFR-01)`);
  });

  it("reports 'not in this build' only when no JS file holds the marker and the manifest has no key", () => {
    const result = check(fixtureApp({ ...BUILD, "bundle-budget.json": { initial: 1000 } }));
    expect(result.code).toBe(0);
    expect(result.out).toContain(`lazy: ${EDITOR} not in this build`);
    const dist = path.join(fixtureApp(BUILD), "dist");
    expect(assertLazyV2Modules(dist, MANIFEST, [{ module: "src/other.ts", marker: "__OTHER__" }])).toEqual([
      { module: "src/other.ts", file: undefined },
    ]);
  });

  it("never reads an inherited key as a manifest entry", () => {
    const dist = path.join(fixtureApp(BUILD), "dist");
    expect(assertLazyV2Modules(dist, MANIFEST, [{ module: "constructor", marker: "__NONE__" }])).toEqual([
      { module: "constructor", file: undefined },
    ]);
  });

  it("fails with a CheckError when the listed module's manifest entry has no file", () => {
    const { manifest, dist } = withEditor();
    const broken = { ...manifest, [EDITOR]: { ...LAZY_EDITOR, file: 42 } } as unknown as typeof manifest;
    expect(() => assertLazyV2Modules(dist, broken)).toThrow(`${EDITOR}: the manifest entry has no file`);
  });
});

describe("NFR-01 (ALY-70.5): check:bundle keeps the GraphViewport engines (xyflow, force-graph) out of the initial JS", () => {
  const ENGINES = [
    { module: "src/v2/patterns/graph/adapters/xyflow.tsx", marker: "__ALLYE_V2_GRAPH_XYFLOW_CHUNK__" },
    { module: "src/v2/patterns/graph/adapters/force-graph.tsx", marker: "__ALLYE_V2_GRAPH_FORCE_GRAPH_CHUNK__" },
  ];
  const app = (files: Record<string, string> = {}) => fixtureApp({ ...BUILD, "bundle-budget.json": { initial: 1000 }, ...files });

  it.each(ENGINES)("fails when the $module marker is folded into an initial chunk with no manifest key", ({ module, marker }) => {
    const result = check(app({ "dist/assets/vendor.js": `${"v".repeat(100)};const m="${marker}";` }));
    expect(result.code).toBe(1);
    expect(result.err).toContain(`${module} must load on demand only (NFR-01): its marker is in the initial chunk assets/vendor.js`);
  });

  it.each(ENGINES)("passes when the $module marker is only in a lazy chunk", ({ module, marker }) => {
    const result = check(app({ "dist/assets/Lazy.js": `g;const m="${marker}";` }));
    expect(result.code).toBe(0);
    expect(result.out).toContain(`lazy: ${module} -> assets/Lazy.js (on demand only)`);
  });

  it("reports each engine 'not in this build' when no JS file holds its marker (today: no v2 screen renders a graph)", () => {
    const result = check(app());
    expect(result.code).toBe(0);
    for (const { module } of ENGINES) expect(result.out).toContain(`lazy: ${module} not in this build`);
  });
});

describe("ALY-272 (AC-01, AC-02): check:bundle asserts the manifest on web and its absence on desktop", () => {
  const web = (overrides: Record<string, string | Buffer | object | null> = {}) => checkRaw(pwaApp(false, overrides));
  const desktop = (overrides: Record<string, string | Buffer | object | null> = {}) => checkRaw(pwaApp(true, overrides), "--desktop");
  const manifestWith = (patch: Record<string, unknown>) => ({ ...WEB_MANIFEST, ...patch });

  it("passes a web build with the manifest and logs that it is present", () => {
    const result = web();
    expect(result.err).toBe("");
    expect(result.out).toMatch(/^pwa: manifest\.webmanifest present \(4 icons\)/m);
    expect(result.code).toBe(0);
  });

  it("passes a desktop build without manifest, link or worker and logs that", () => {
    const result = desktop();
    expect(result.err).toBe("");
    expect(result.out).toMatch(/^pwa: no manifest, no manifest link, no service worker \(desktop\)$/m);
    expect(result.code).toBe(0);
  });

  it("fails on web when the manifest is missing", () => {
    const result = web({ "dist/manifest.webmanifest": null });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/manifest\.webmanifest not found/);
  });

  it("fails on web when the manifest is not JSON", () => {
    const result = web({ "dist/manifest.webmanifest": "{ nope" });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/manifest\.webmanifest .* is not valid JSON/);
  });

  it.each([
    ["id", "/"],
    ["name", "Other"],
    ["short_name", "Al"],
    ["lang", "pt"],
    ["start_url", "/"],
    ["scope", "/"],
    ["display", "browser"],
    ["theme_color", "#000000"],
    ["background_color", "#FFFFFF"],
  ])("fails on web when the manifest %s is not the D-04 value", (field, value) => {
    const result = web({ "dist/manifest.webmanifest": manifestWith({ [field]: value }) });
    expect(result.code).toBe(1);
    expect(result.err).toContain(`"${field}"`);
  });

  it.each([
    ["orientation", { orientation: "portrait" }],
    ["prefer_related_applications", { prefer_related_applications: false }],
  ])("fails on web when the manifest has %s", (field, patch) => {
    const result = web({ "dist/manifest.webmanifest": manifestWith(patch) });
    expect(result.code).toBe(1);
    expect(result.err).toContain(`"${field}"`);
  });

  it.each([
    ["no 512 maskable icon", WEB_MANIFEST.icons.filter((icon) => !(icon.purpose === "maskable" && icon.sizes === "512x512")), /512x512.*maskable|maskable.*512x512/],
    ["no 192 any icon", WEB_MANIFEST.icons.filter((icon) => !(icon.purpose === "any" && icon.sizes === "192x192")), /192x192.*any|any.*192x192/],
    ["an icon file missing from dist", WEB_MANIFEST.icons.map((icon, i) => (i === 0 ? { ...icon, src: "icons/gone.png" } : icon)), /icons\/gone\.png/],
  ])("fails on web with %s", (_case, icons, message) => {
    const result = web({ "dist/manifest.webmanifest": manifestWith({ icons }) });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(message);
  });

  it("resolves an icon src written under the base against dist", () => {
    const icons = WEB_MANIFEST.icons.map((icon) => ({ ...icon, src: `/hq/${icon.src}` }));
    expect(web({ "dist/manifest.webmanifest": manifestWith({ icons }) }).code).toBe(0);
  });

  it("fails on web when index.html does not link the manifest", () => {
    const result = web({ "dist/index.html": pwaHtml("/hq/", false) });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/index\.html .*manifest/);
  });

  it("fails on desktop when a manifest file is present", () => {
    const result = desktop({ "dist/manifest.webmanifest": WEB_MANIFEST });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/desktop build must not hold manifest\.webmanifest/);
  });

  it("fails on desktop when index.html links a manifest", () => {
    const result = desktop({ "dist/index.html": pwaHtml("./", true) });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/desktop .*manifest link/);
  });

  it("fails on desktop when a service worker file is present", () => {
    const result = desktop({ "dist/sw.js": "" });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/desktop build must not hold sw\.js/);
  });

  it("assertPwaManifest reports the icon count and returns present=false on desktop", () => {
    expect(assertPwaManifest(path.join(pwaApp(false), "dist"), false)).toEqual({ present: true, icons: 4 });
    expect(assertPwaManifest(path.join(pwaApp(true), "dist"), true)).toEqual({ present: false, icons: 0 });
  });

  it("does not count sw.js in the initial JS", () => {
    const base = checkRaw(pwaApp(false));
    const big = checkRaw(pwaApp(false, { "dist/sw.js": incompressible(50_000, 5) }));
    const line = (out: string) => /^initial JS \(gzip\): .*$/m.exec(out)?.[0];
    expect(line(big.out)).toBe(line(base.out));
  });
});

describe("ALY-272 (AC-05, AC-06): check:bundle asserts the index.html head and its links", () => {
  const BOTH = [
    ["web", false],
    ["desktop", true],
  ] as const;
  const run1 = (desktop: boolean, html: string) =>
    checkRaw(pwaApp(desktop, { "dist/index.html": html }), ...(desktop ? ["--desktop"] : []));

  it.each(BOTH)("passes the %s head", (_mode, desktop) => {
    expect(run1(desktop, pwaHtml(desktop ? "./" : "/hq/", !desktop)).code).toBe(0);
  });

  describe.each(BOTH)("%s", (_mode, desktop) => {
    const base = desktop ? "./" : "/hq/";
    const html = () => pwaHtml(base, !desktop);
    const mutate = (from: string, to: string) => {
      const source = html();
      expect(source).toContain(from);
      return run1(desktop, source.replace(from, to));
    };

    it("fails when the theme-color meta comes after the theme-boot script", () => {
      const source = html();
      const moved = source.replace(MARK_META + "\n", "").replace(`<script src="${base}theme-boot.js"></script>`, (boot) => `${boot}\n${MARK_META}`);
      const result = run1(desktop, moved);
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/theme-color.* before .*theme-boot/);
    });

    it("fails with two theme-color metas", () => {
      const result = mutate(MARK_META, `${MARK_META}\n${MARK_META}`);
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/exactly one theme-color meta, found 2/);
    });

    it("fails without a theme-color meta", () => {
      const result = mutate(MARK_META + "\n", "");
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/exactly one theme-color meta, found 0/);
    });

    it("fails when the theme-color is not the default theme bg", () => {
      const result = mutate('content="#0A0C0A" />', 'content="#111111" />');
      expect(result.code).toBe(1);
      expect(result.err).toContain(PWA_THEME_COLOR);
    });

    it("fails when the viewport lacks viewport-fit=cover", () => {
      const result = mutate(", viewport-fit=cover", "");
      expect(result.code).toBe(1);
      expect(result.err).toContain("viewport-fit=cover");
    });

    it.each([
      ["capable", '<meta name="apple-mobile-web-app-capable" content="yes" />', '<meta name="apple-mobile-web-app-capable" content="no" />', "apple-mobile-web-app-capable"],
      ["title", '<meta name="apple-mobile-web-app-title" content="Allye" />', '<meta name="apple-mobile-web-app-title" content="App" />', "apple-mobile-web-app-title"],
      ["status bar", '<meta name="apple-mobile-web-app-status-bar-style" content="default" />', '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />', "apple-mobile-web-app-status-bar-style"],
      ["capable missing", '<meta name="apple-mobile-web-app-capable" content="yes" />\n', "", "apple-mobile-web-app-capable"],
    ])("fails on the apple meta %s", (_case, from, to, name) => {
      const result = mutate(from, to);
      expect(result.code).toBe(1);
      expect(result.err).toContain(name);
    });

    it("fails when a link href points to a file that is not in dist", () => {
      const result = mutate(`${base}icons/apple-touch-180.png`, `${base}icons/gone.png`);
      expect(result.code).toBe(1);
      expect(result.err).toContain("icons/gone.png");
    });

    it("fails when the startup image href points to a missing file", () => {
      const result = mutate(`${base}splash/splash-750x1334.png`, `${base}splash/splash-1x1.png`);
      expect(result.code).toBe(1);
      expect(result.err).toContain("splash/splash-1x1.png");
    });

    it("fails when a link href is the SPA fallback instead of an image", () => {
      const result = mutate(`${base}icons/apple-touch-180.png`, base);
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/apple-touch-icon/);
    });

    it("fails when the theme-boot script is missing", () => {
      const result = mutate(`<script src="${base}theme-boot.js"></script>`, "");
      expect(result.code).toBe(1);
      expect(result.err).toContain("theme-boot.js");
    });
  });

  it("fails on web when an apple-touch or startup href is relative (a deep route would resolve it wrong)", () => {
    for (const [from, to] of [
      ["/hq/icons/apple-touch-180.png", "./icons/apple-touch-180.png"],
      ["/hq/icons/apple-touch-180.png", "icons/apple-touch-180.png"],
      ["/hq/splash/splash-750x1334.png", "./splash/splash-750x1334.png"],
      ["/hq/favicon.svg", "./favicon.svg"],
    ]) {
      const result = run1(false, pwaHtml("/hq/", true).replace(from, to));
      expect(result.code, to).toBe(1);
      expect(result.err, to).toContain('must start with "/hq/"');
    }
  });

  it("fails on desktop when an icon href is absolute", () => {
    const result = run1(true, pwaHtml("./", false).replace("./icons/apple-touch-180.png", "/hq/icons/apple-touch-180.png"));
    expect(result.code).toBe(1);
    expect(result.err).toContain("/hq/icons/apple-touch-180.png");
  });

  it("assertHtmlHead returns the number of links it resolved", () => {
    expect(assertHtmlHead(path.join(pwaApp(false), "dist"), false).links).toBe(5);
    expect(assertHtmlHead(path.join(pwaApp(true), "dist"), true).links).toBe(4);
  });

  it("keeps the default theme bg in sync between themes.json, the script, index.html and vite.config.ts (D-04)", () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const themes = JSON.parse(fs.readFileSync(path.join(root, "src/v2/tokens/themes.json"), "utf8"));
    const bg: string = themes.allye.tokens.bg;
    expect(PWA_THEME_COLOR).toBe(bg);
    const viteConfig = fs.readFileSync(path.join(root, "vite.config.ts"), "utf8");
    expect(viteConfig).toContain(`const PWA_THEME_COLOR = "${bg}";`);
    expect(viteConfig).toMatch(/theme_color: PWA_THEME_COLOR/);
    expect(viteConfig).toMatch(/background_color: PWA_THEME_COLOR/);
    expect(fs.readFileSync(path.join(root, "index.html"), "utf8")).toContain(`<meta name="theme-color" content="${bg}"`);
  });
});

describe("ALY-273.2: the shared module builds the sidecar that sw.js precaches", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures/vite-manifest-shell.json"), "utf8")) as Manifest;
  const read = (url: string) => Buffer.from(`body of ${url}`);

  it("sha256Hex is the lowercase hex sha256 (not workbox's md5)", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex(Buffer.from("abc"))).toBe(sha256Hex("abc"));
    expect(sha256Hex("")).toHaveLength(64);
  });

  it("lists index.html and theme-boot.js first with the sha256 of their bytes, then the shell JS and CSS with a null revision", () => {
    const sidecar = buildPrecacheSidecar(manifest, read);
    const { js, css } = precacheFiles(manifest);
    expect(sidecar.version).toBe(1);
    expect(sidecar.entries.map((entry) => entry.url)).toEqual(["index.html", "theme-boot.js", ...js, ...css]);
    expect(sidecar.entries[0]).toEqual({ url: "index.html", revision: sha256Hex(read("index.html")), size: read("index.html").byteLength });
    expect(sidecar.entries[1].revision).toBe(sha256Hex(read("theme-boot.js")));
    for (const entry of sidecar.entries.slice(2)) expect(entry.revision).toBeNull();
  });

  it("holds no font, icon, map or lazy screen and passes the sidecar validator against the manifest", () => {
    const sidecar = buildPrecacheSidecar(manifest, read);
    const urls = sidecar.entries.map((entry) => entry.url);
    expect(urls.filter((url) => /\.(?:woff2?|png|svg|map|webmanifest)$/.test(url))).toEqual([]);
    expect(urls).not.toContain("assets/HomeScreen-11.js");
    expect(assertPrecacheSidecar(sidecar, { manifest, readFile: read })).toEqual({ entries: urls.length, total: sidecar.total });
    expect(sidecar.total).toBe(sidecar.entries.reduce((sum, entry) => sum + entry.size, 0));
  });

  it("throws the shared module's plain Error when the manifest has no AppShell chunk", () => {
    expect(() => buildPrecacheSidecar({ "index.html": { file: "assets/i.js", isEntry: true } }, read)).toThrow(/AppShell/);
  });
});

describe("ALY-273.2 (AC-01, AC-04): check:bundle wants the service worker on web and not on desktop", () => {
  const web = (overrides: Record<string, string | Buffer | object | null> = {}) => checkRaw(pwaApp(false, overrides));
  const dist = (app: string) => path.join(app, "dist");

  it("passes a healthy web build and logs the worker, its size and that it is outside the Vite manifest", () => {
    const result = web();
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/^worker: sw\.js \d[\d,]*\.\d\d kB, not in the Vite manifest$/m);
    expect(result.out).toMatch(/^worker: sw\.js holds no importScripts, eval\(, new Function or CDN host$/m);
    expect(result.out).toMatch(/^worker: sw\.js embeds the sha256 of the final index\.html and theme-boot\.js$/m);
  });

  it("fails on web when sw.js is missing", () => {
    const result = web({ "dist/sw.js": null });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/sw\.js not found at .*dist\/sw\.js/);
  });

  it("fails on web when sw.js is empty", () => {
    const result = web({ "dist/sw.js": "" });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/sw\.js at .* is empty/);
  });

  it("fails on web when the manifest is missing (kept from ALY-272)", () => {
    expect(web({ "dist/manifest.webmanifest": null }).code).toBe(1);
  });

  it("fails on desktop when sw.js is present (kept from ALY-272) and passes without it", () => {
    expect(checkRaw(pwaApp(true, { "dist/sw.js": "x" }), "--desktop").err).toMatch(/desktop build must not hold sw\.js/);
    expect(checkRaw(pwaApp(true), "--desktop").code).toBe(0);
  });

  it("on desktop, reads no sidecar and checks no worker bundle", () => {
    const result = checkRaw(pwaApp(true), "--desktop");
    expect(result.out).not.toMatch(/precache:|worker: sw\.js/);
  });

  it("assertServiceWorker returns the size of the file", () => {
    const app = pwaApp(false);
    const manifest = JSON.parse(fs.readFileSync(path.join(dist(app), ".vite/manifest.json"), "utf8")) as Manifest;
    expect(assertServiceWorker(dist(app), manifest).bytes).toBe(fs.statSync(path.join(dist(app), "sw.js")).size);
  });

  it.each([
    ["a source key of the worker", { "src/sw/sw.ts": { file: "assets/sw-1.js", src: "src/sw/sw.ts", isDynamicEntry: true } }],
    ["a chunk file named sw.js", { "sw.js": { file: "sw.js", isEntry: true } }],
    ["a source under src/sw", { "x.ts": { file: "assets/x.js", src: "src/sw/navigation.ts", isDynamicEntry: true } }],
  ])("AC-01: fails when the Vite manifest lists the worker (%s)", (_name, extra) => {
    const base = JSON.parse(JSON.stringify(BUILD["dist/.vite/manifest.json"]));
    const result = web({ "dist/.vite/manifest.json": { ...base, ...extra }, "dist/sw.js": "// worker\nconst x = 1;" });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/Vite manifest lists the service worker .*AC-01/);
  });

  it("AC-01: sw.js bytes never count in the initial JS", () => {
    const small = web();
    const large = web({ "dist/sw.js": incompressible(50_000, 9) });
    const line = (out: string) => /^initial JS \(gzip\): .*$/m.exec(out)?.[0];
    expect(line(large.out)).toBe(line(small.out));
  });
});

describe("ALY-273.2 (AC-05, AC-06): run() reads the precache sidecar", () => {
  const web = (overrides: Record<string, string | Buffer | object | null> = {}) => checkRaw(pwaApp(false, overrides));
  const sidecarOf = (app: string): PrecacheSidecar => JSON.parse(fs.readFileSync(path.join(app, "dist/.vite/precache-manifest.json"), "utf8"));
  const withSidecar = (change: (sidecar: PrecacheSidecar) => PrecacheSidecar, extraFiles: Record<string, string> = {}) => {
    const app = pwaApp(false, extraFiles);
    fs.writeFileSync(path.join(app, "dist/.vite/precache-manifest.json"), JSON.stringify(change(sidecarOf(app))));
    return checkRaw(app);
  };
  const entry = (url: string, size: number) => ({ url, revision: null, size });
  const withEntry = (sidecar: PrecacheSidecar, extra: { url: string; revision: string | null; size: number }): PrecacheSidecar => ({
    ...sidecar,
    entries: [...sidecar.entries, extra],
    total: sidecar.total + extra.size,
  });

  it("prints the number of entries and the raw size", () => {
    expect(web().out).toMatch(/^precache: 6 entries, \d[\d,]*\.\d\d kB raw \(limit 2,097\.15 kB\)$/m);
  });

  it("fails on web when the sidecar is missing", () => {
    const result = web({ "dist/.vite/precache-manifest.json": null });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/precache sidecar not found at .*precache-manifest\.json/);
  });

  it("fails when the sidecar is not JSON", () => {
    const result = web({ "dist/.vite/precache-manifest.json": "{ nope" });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/precache sidecar .* is not valid JSON/);
  });

  it("fails on a .map entry", () => {
    const result = withSidecar((sidecar) => withEntry(sidecar, entry("assets/index.js.map", 3)), { "dist/assets/index.js.map": "{}\n" });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/precache sidecar: "assets\/index\.js\.map" is a source map/);
  });

  it("fails on a lazy-screen dynamic entry", () => {
    const result = withSidecar((sidecar) => withEntry(sidecar, entry("assets/Lazy.js", 100_000)));
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/precache sidecar: "assets\/Lazy\.js" is a lazy chunk/);
  });

  it("fails on HTML served at an asset URL (the SPA fallback answered a chunk URL)", () => {
    const result = web({ "dist/assets/vendor.js": "<!doctype html><html></html>" });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/precache sidecar: "assets\/vendor\.js" holds HTML/);
  });

  it("fails when the total raw size is above 2 MiB", () => {
    const result = web({ "dist/assets/index.js": "a".repeat(PRECACHE_LIMIT_BYTES + 1), "bundle-budget.json": { initial: 5000 } });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/precache sidecar: \d+ raw bytes is above the 2 MiB limit/);
  });

  it("fails when an entry size differs from its file", () => {
    const result = withSidecar((sidecar) => ({ ...sidecar, entries: sidecar.entries.map((e) => (e.url === "assets/index.js" ? { ...e, size: e.size + 1 } : e)), total: sidecar.total + 1 }));
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/"assets\/index\.js" declares size/);
  });

  it("fails when the sidecar was written before index.html or theme-boot.js were final (revision is not the file's sha256)", () => {
    const app = pwaApp(false);
    fs.writeFileSync(path.join(app, "dist/theme-boot.js"), "/!");
    const result = checkRaw(app);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/precache sidecar: the revision of theme-boot\.js is not the sha256 of the final file/);
    expect(result.err).toMatch(/sw\.js does not embed the sha256 of the final theme-boot\.js/);
  });

  it("fails when index.html is missing from the sidecar", () => {
    const result = withSidecar((sidecar) => {
      const entries = sidecar.entries.filter((e) => e.url !== "index.html");
      return { ...sidecar, entries, total: entries.reduce((sum, e) => sum + e.size, 0) };
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/precache sidecar: index\.html is missing/);
  });

  it("fails when the manifest has no AppShell chunk (the shell cannot be listed)", () => {
    const app = pwaApp(false);
    fs.writeFileSync(path.join(app, "dist/.vite/manifest.json"), JSON.stringify(BUILD["dist/.vite/manifest.json"]));
    const result = checkRaw(app);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/AppShell/);
  });

  it("assertSidecar returns the entry count and the total of a healthy build", () => {
    const app = pwaApp(false);
    const manifest = JSON.parse(fs.readFileSync(path.join(app, "dist/.vite/manifest.json"), "utf8")) as Manifest;
    const sidecar = sidecarOf(app);
    expect(assertSidecar(path.join(app, "dist"), manifest)).toEqual({ entries: sidecar.entries.length, total: sidecar.total });
  });
});

describe("ALY-273.2 (AC-10): sw.js embeds the sha256 of the final index.html and theme-boot.js", () => {
  it("passes when both hashes are in sw.js and returns them", () => {
    const app = pwaApp(false);
    const hashes = assertEmbeddedHashes(path.join(app, "dist")).hashes;
    expect(hashes["index.html"]).toBe(sha256Hex(fs.readFileSync(path.join(app, "dist/index.html"))));
    expect(hashes["theme-boot.js"]).toBe(sha256Hex(fs.readFileSync(path.join(app, "dist/theme-boot.js"))));
  });

  it.each(["index.html", "theme-boot.js"])("fails when the sha256 of %s is not in sw.js", (name) => {
    const app = pwaApp(false);
    const hash = sha256Hex(fs.readFileSync(path.join(app, "dist", name)));
    fs.writeFileSync(path.join(app, "dist/sw.js"), fs.readFileSync(path.join(app, "dist/sw.js"), "utf8").replace(hash, "0".repeat(64)));
    const result = checkRaw(app);
    expect(result.code).toBe(1);
    expect(result.err).toContain(`sw.js does not embed the sha256 of the final ${name}`);
  });

  it("fails when index.html changed after sw.js was built (a stale embedded value)", () => {
    const app = pwaApp(false);
    fs.appendFileSync(path.join(app, "dist/index.html"), "<!-- later -->");
    const result = checkRaw(app);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/sw\.js does not embed the sha256 of the final index\.html/);
  });

  it("fails with a clear message when sw.js or a dist file is missing", () => {
    const app = pwaApp(false);
    fs.rmSync(path.join(app, "dist/theme-boot.js"));
    expect(() => assertEmbeddedHashes(path.join(app, "dist"))).toThrow(checkBundle.CheckError);
    fs.rmSync(path.join(app, "dist/sw.js"));
    expect(() => assertEmbeddedHashes(path.join(app, "dist"))).toThrow(/sw\.js not found/);
  });
});

describe("ALY-273.2 (AC-07): check:bundle scans the worker sources and the emitted sw.js", () => {
  const withSource = (files: Record<string, string>) => {
    const app = pwaApp(false);
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(app, rel)), { recursive: true });
      fs.writeFileSync(path.join(app, rel), content);
    }
    return app;
  };

  it("passes the healthy worker sources and logs the count", () => {
    const result = checkRaw(withSource({ "src/sw/navigation.ts": "export const x = 1;\n" }));
    expect(result.err).toBe("");
    expect(result.out).toMatch(/^worker: 2 source file\(s\) in src\/sw hold no run-time cache write, route or imported script$/m);
  });

  it.each([
    ["caches.open", "const c = await caches.open('x');"],
    ["caches.open across whitespace", "const c = await caches\n  .open('x');"],
    [".put(", "cache.put(request, response);"],
    [".put( with a space", "cache . put (request, response);"],
    [".add(", "cache.add('/x');"],
    [".add( on a set", "seen.add(url);"],
    [".addAll(", "await cache.addAll(urls);"],
    ["registerRoute", "registerRoute(() => true, handler);"],
    ["importScripts", "importScripts('https://x.test/a.js');"],
  ])("fails on %s in a worker source, naming the file", (name, line) => {
    const app = withSource({ "src/sw/extra.ts": `export const f = async () => {\n  ${line}\n};\n` });
    const result = checkRaw(app);
    expect(result.code).toBe(1);
    expect(result.err).toContain("src/sw/extra.ts");
    expect(result.err).toContain(name.replace(/ (across whitespace|with a space|on a set)$/, ""));
  });

  it("also fails inside sw.ts itself and in a nested folder", () => {
    expect(checkRaw(withSource({ "src/sw/sw.ts": "caches.open('x');" })).err).toContain("src/sw/sw.ts");
    expect(checkRaw(withSource({ "src/sw/deep/more.ts": "importScripts('x');" })).err).toContain("src/sw/deep/more.ts");
  });

  it("ignores tests under src/sw and does not flag addEventListener or skipWaiting", () => {
    const app = withSource({
      "src/sw/__tests__/sw.test.ts": "cache.put(a, b); registerRoute(); importScripts('x');",
      "src/sw/classify.test.ts": "seen.add(1);",
      "src/sw/sw.ts": "self.addEventListener('message', () => self.skipWaiting());",
    });
    expect(checkRaw(app).code).toBe(0);
  });

  it("assertWorkerSources fails when src/sw or sw.ts is missing", () => {
    const app = pwaApp(false);
    fs.rmSync(path.join(app, "src/sw/sw.ts"));
    expect(() => assertWorkerSources(app)).toThrow(/sw\.ts not found/);
    fs.rmSync(path.join(app, "src/sw"), { recursive: true });
    expect(() => assertWorkerSources(app)).toThrow(/worker sources were not found/);
  });

  it.each([
    ["importScripts", "importScripts('x.js');"],
    ["eval(", "const r = eval('1+1');"],
    ["eval( with a space", "eval ('1');"],
    ["new Function", "const f = new Function('return 1');"],
    ["a CDN host (unpkg)", "fetch('https://unpkg.com/x/y.js');"],
    ["a CDN host (jsdelivr)", "fetch('https://cdn.jsdelivr.net/npm/x');"],
    ["a CDN host (cdnjs)", "fetch('https://cdnjs.cloudflare.com/ajax/libs/x');"],
    ["a CDN host (googleapis)", "fetch('https://ajax.googleapis.com/x');"],
  ])("fails when the emitted sw.js contains %s", (_name, line) => {
    const app = pwaApp(false);
    fs.writeFileSync(path.join(app, "dist/sw.js"), workerText(path.join(app, "dist"), line));
    const result = checkRaw(app);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/sw\.js contains (?:importScripts|eval\(|new Function|a CDN host)/);
    expect(() => assertWorkerBundle(path.join(app, "dist"))).toThrow(/AC-07/);
  });

  it("scans the emitted sw.js with word boundaries: caches.open, .put( and lookalike names are Workbox's and pass", () => {
    const app = pwaApp(false);
    const clean = "const a = caches.open('workbox-precache'); cache.put(k, r); set.add(1); medieval(1); renewFunction(); myimportScripts(); const newFunction = 1;";
    fs.writeFileSync(path.join(app, "dist/sw.js"), workerText(path.join(app, "dist"), clean));
    expect(checkRaw(app).code).toBe(0);
  });

  describe("workbox packages are exact versions", () => {
    const withPackage = (pkg: object) => {
      const app = pwaApp(false);
      fs.writeFileSync(path.join(app, "package.json"), JSON.stringify(pkg));
      return app;
    };

    it("passes exact versions in devDependencies and dependencies and logs them", () => {
      const app = withPackage({ dependencies: { "workbox-window": "7.4.1" }, devDependencies: { "workbox-build": "7.4.1", react: "^19.0.0", "vite-plugin-pwa": "^2.0.0" } });
      const result = checkRaw(app);
      expect(result.code).toBe(0);
      expect(result.out).toMatch(/^worker: workbox pinned \(workbox-window@7\.4\.1, workbox-build@7\.4\.1\)$/m);
      expect(assertWorkboxPins(app).packages).toEqual(["workbox-window@7.4.1", "workbox-build@7.4.1"]);
    });

    it.each(["^7.4.1", "~7.4.1", ">=7.0.0", "7.x", "7", "latest", "*", "workspace:*", "file:../x", "npm:other@7.4.1", "7.4.1 || 7.4.2", ""])(
      "fails on the range %j",
      (version) => {
        const result = checkRaw(withPackage({ devDependencies: { "workbox-build": "7.4.1", "workbox-precaching": version } }));
        expect(result.code).toBe(1);
        expect(result.err).toMatch(/devDependencies\.workbox-precaching is .*exact version/);
      },
    );

    it("fails on a range in dependencies", () => {
      const result = checkRaw(withPackage({ dependencies: { "workbox-window": "^7.4.1" } }));
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/dependencies\.workbox-window is "\^7\.4\.1"/);
    });

    it("fails with a clear message without a package.json", () => {
      const app = pwaApp(false);
      fs.rmSync(path.join(app, "package.json"));
      expect(checkRaw(app).err).toMatch(/package\.json not found/);
    });

    it("accepts a pre-release pin", () => {
      expect(assertWorkboxPins(withPackage({ devDependencies: { "workbox-build": "7.4.1-rc.1" } })).packages).toEqual(["workbox-build@7.4.1-rc.1"]);
    });
  });

  it("runs the source scan and the pins on desktop too, and nothing about sw.js", () => {
    const app = pwaApp(true);
    fs.writeFileSync(path.join(app, "src/sw/extra.ts"), "importScripts('x');");
    const result = checkRaw(app, "--desktop");
    expect(result.code).toBe(1);
    expect(result.err).toContain("src/sw/extra.ts");
  });
});

describe("ALY-273.3 (AC-03, BR-05): the desktop build holds no service worker registration", () => {
  const call = 'navigator.serviceWorker.register("/hq/sw.js",{scope:"/hq/",updateViaCache:"none"})';
  const desktop = (overrides: Record<string, string | Buffer | object | null> = {}) => checkRaw(pwaApp(true, overrides), "--desktop");

  it("passes a desktop build without one and logs that it looked", () => {
    const result = desktop();
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/^worker: no service worker registration in the desktop build$/m);
  });

  it.each([
    ["an initial chunk", "dist/assets/index.js"],
    ["a lazy chunk the Vite manifest lists", "dist/assets/Lazy.js"],
    ["a file the Vite manifest does not list", "dist/assets/orphan.js"],
    ["a .mjs file", "dist/assets/extra.mjs"],
    ["a .cjs file", "dist/other/extra.cjs"],
  ])("fails on --desktop when %s registers the worker, naming the file", (_name, file) => {
    const result = desktop({ [file]: `export const x = 1;${call};` });
    expect(result.code).toBe(1);
    expect(result.err).toContain(file.replace("dist/", ""));
    expect(result.err).toMatch(/service worker registration.*AC-03/);
  });

  it("finds a call whatever the spacing or optional chaining", () => {
    for (const source of ["navigator.serviceWorker?.register(x)", "navigator . serviceWorker\n  .register (x)", "e.serviceWorker.register(t,{})"]) {
      expect(() => assertNoWorkerRegistration(path.join(pwaApp(true, { "dist/assets/a.js": source }), "dist")), source).toThrow(/a\.js/);
    }
  });

  it("ignores text that is not a call, and files that are not scripts", () => {
    const app = pwaApp(true, {
      "dist/assets/a.js": "navigator.serviceWorker.ready.then(()=>{});navigator.serviceWorker.getRegistrations();",
      "dist/notes.txt": call,
      "dist/assets/a.css": `/* ${call} */`,
      "dist/.vite/manifest.json": BUILD["dist/.vite/manifest.json"],
    });
    expect(() => assertNoWorkerRegistration(path.join(app, "dist"))).not.toThrow();
  });

  it("does not run on web, where the lazy chunk registers the worker", () => {
    const result = checkRaw(pwaApp(false, { "dist/assets/Lazy.js": call }));
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).not.toMatch(/no service worker registration/);
  });
});

// The kill switch (ALY-273.7, AC-24, D-12): with VITE_PWA_KILL exactly "1" the web build emits the vite-plugin-pwa
// `selfDestroying` template at /hq/sw.js, no precache sidecar, and no page registration. This is the template as the plugin
// writes it (node_modules/vite-plugin-pwa/dist/index.js generateServiceWorker); check-bundle asserts its structure.
const KILL_WORKER = `
self.addEventListener('install', (e) => {
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  self.registration.unregister()
    .then(() => self.clients.matchAll())
    .then((clients) => {
      clients.forEach((client) => {
        if (client instanceof WindowClient)
          client.navigate(client.url);
      });
      return Promise.resolve();
    })
    .then(() => {
      self.caches.keys().then((cacheNames) => {
        Promise.all(
          cacheNames.map((cacheName) => {
            return self.caches.delete(cacheName);
          }),
        );
      })
    });
});
    `;

describe("ALY-273.7 (AC-24): check:bundle asserts the kill build when VITE_PWA_KILL is exactly 1", () => {
  const KILL = { VITE_PWA_KILL: "1" };
  /** A kill dist: the template at sw.js and no sidecar; `overrides` as in pwaApp. */
  const killApp = (overrides: Record<string, string | Buffer | object | null> = {}) =>
    pwaApp(false, { "dist/sw.js": KILL_WORKER, "dist/.vite/precache-manifest.json": null, ...overrides });
  const kill = (overrides: Record<string, string | Buffer | object | null> = {}) => checkWithEnv(killApp(overrides), KILL);

  it("passes a kill build and logs the kill worker, the manifest, and the initial JS line", () => {
    const result = kill();
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/^worker: kill worker sw\.js \d[\d,]*\.\d\d kB, no fetch handler, no precache, no sidecar$/m);
    expect(result.out).toMatch(/^worker: no service worker registration in the kill build$/m);
    expect(result.out).toMatch(/^pwa: manifest\.webmanifest present/m);
    expect(result.out).toMatch(/^initial JS \(gzip\): /m);
    expect(result.out).not.toMatch(/^precache:|embeds the sha256/m);
  });

  it("still runs the budget, the manifest, the source scan and the workbox pins in kill mode", () => {
    expect(kill({ "bundle-budget.json": { initial: 0.01 } }).err).toMatch(/over the budget/);
    expect(kill({ "dist/manifest.webmanifest": null }).code).toBe(1);
    expect(kill({ "src/sw/extra.ts": "importScripts('x');" }).err).toContain("src/sw/extra.ts");
    expect(kill({ "package.json": { devDependencies: { "workbox-build": "^7.4.1" } } }).err).toMatch(/workbox-build is "\^7\.4\.1"/);
  });

  it.each([undefined, "", "0", "true", "2", " 1", "1 "])("is a normal build when VITE_PWA_KILL is %j: the kill dist fails on the sidecar and the hashes", (value) => {
    const result = checkWithEnv(killApp(), { VITE_PWA_KILL: value });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/precache sidecar not found/);
    expect(result.err).toMatch(/sw\.js does not embed the sha256 of the final index\.html/);
    expect(result.out).not.toMatch(/kill worker/);
  });

  it("a normal build passes under every non-1 value and prints the precache line", () => {
    for (const value of [undefined, "", "0", "true"]) {
      const result = checkWithEnv(pwaApp(false), { VITE_PWA_KILL: value });
      expect(result.err).toBe("");
      expect(result.out).toMatch(/^precache: /m);
    }
  });

  it("ignores VITE_PWA_KILL with --desktop (the desktop build has no worker whatever the variable says)", () => {
    const result = checkWithEnv(pwaApp(true), KILL, "--desktop");
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/^worker: no service worker registration in the desktop build$/m);
    expect(result.out).not.toMatch(/kill/);
    expect(checkWithEnv(pwaApp(true, { "dist/sw.js": KILL_WORKER }), KILL, "--desktop").err).toMatch(/desktop build must not hold sw\.js/);
  });

  it("defaults to process.env: a variable of 1 in the process makes kill mode", () => {
    const previous = process.env.VITE_PWA_KILL;
    process.env.VITE_PWA_KILL = "1";
    try {
      const out: string[] = [];
      const err: string[] = [];
      const code = run([], { appDir: killApp(), log: (line: string) => out.push(line), error: (line: string) => err.push(line) });
      expect(err.join("\n")).toBe("");
      expect(code).toBe(0);
      expect(out.join("\n")).toMatch(/kill worker/);
    } finally {
      if (previous === undefined) delete process.env.VITE_PWA_KILL;
      else process.env.VITE_PWA_KILL = previous;
    }
  });

  it.each([
    ["addEventListener('fetch'", "self.addEventListener('fetch', (e) => e.respondWith(fetch(e.request)));"],
    ['addEventListener("fetch"', 'self.addEventListener( "fetch" , () => {});'],
    ["addEventListener(`fetch`", "self.addEventListener(`fetch`, () => {});"],
    ["onfetch", "self.onfetch = () => {};"],
  ])("fails when the kill worker has a fetch handler (%s)", (_name, handler) => {
    const result = kill({ "dist/sw.js": `${KILL_WORKER}\n${handler}` });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/kill worker .* fetch handler.*AC-24/);
  });

  it.each([
    ["precache", "const a = 'precacheAndRoute';"],
    ["a capitalised Precache", "const a = 'Precache';"],
    ["__WB_MANIFEST", "const m = self.__WB_MANIFEST;"],
    ["workbox", "const w = 'workbox-core';"],
    ["Workbox", "// Workbox"],
  ])("fails when the kill worker holds %s", (_name, extra) => {
    const result = kill({ "dist/sw.js": `${KILL_WORKER}\n${extra}` });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/kill worker .* precache or Workbox.*AC-24/);
  });

  it.each([
    ["skipWaiting", "skipWaiting"],
    ["unregister", "unregister"],
    ["caches.delete", "caches.delete"],
    ["navigate", "navigate"],
  ])("fails when the kill worker lacks %s", (name, token) => {
    const result = kill({ "dist/sw.js": KILL_WORKER.replaceAll(token, "gone") });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(new RegExp(`kill worker .* never calls ${escape(name)}.*AC-24`));
  });

  it("fails when the kill worker is the normal worker (a fetch handler and a precache)", () => {
    const result = checkWithEnv(pwaApp(false), KILL);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/kill worker/);
    expect(result.err).toMatch(/precache sidecar is present/);
  });

  it("fails when the precache sidecar is present in kill mode", () => {
    const app = killApp();
    fs.mkdirSync(path.join(app, "dist/.vite"), { recursive: true });
    fs.writeFileSync(path.join(app, "dist/.vite/precache-manifest.json"), "{}");
    const result = checkWithEnv(app, KILL);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/precache sidecar is present at .*precache-manifest\.json.*AC-24/);
    expect(() => assertNoPrecacheSidecar(path.join(app, "dist"))).toThrow(checkBundle.CheckError);
  });

  it("fails when sw.js is missing or empty in kill mode", () => {
    expect(kill({ "dist/sw.js": null }).err).toMatch(/sw\.js not found at/);
    expect(kill({ "dist/sw.js": "" }).err).toMatch(/sw\.js at .* is empty/);
  });

  it("fails when any dist script registers the worker in kill mode, naming the file", () => {
    const result = kill({ "dist/assets/Lazy.js": 'navigator.serviceWorker.register("/hq/sw.js",{scope:"/hq/"})' });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/kill build must hold no service worker registration.*Lazy\.js.*AC-24/s);
  });

  it("keeps the AC-03 message for the desktop build", () => {
    expect(() => assertNoWorkerRegistration(path.join(pwaApp(true, { "dist/assets/a.js": "e.serviceWorker.register(t)" }), "dist"))).toThrow(/desktop build.*AC-03/s);
  });

  it("assertKillWorker returns the size and accepts the template", () => {
    const app = killApp();
    expect(assertKillWorker(path.join(app, "dist")).bytes).toBe(fs.statSync(path.join(app, "dist/sw.js")).size);
    expect(() => assertNoPrecacheSidecar(path.join(app, "dist"))).not.toThrow();
  });
});
