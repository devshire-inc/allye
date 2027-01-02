import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { componentTagger } from "lovable-tagger";
import { execSync } from "child_process";
import fs from "fs";
import type { Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import type { ResolvedVitePWAOptions } from "vite-plugin-pwa";
import { buildPrecacheSidecar, PRECACHE_SIDECAR_FILE } from "./scripts/lib/initial-chunks.mjs";
import type { Manifest } from "./scripts/lib/initial-chunks.mjs";

/** Build identifier: CI commit (GITHUB_SHA), else the local git HEAD, else "dev". */
function appVersion(): string {
  const fromEnv = process.env.GITHUB_SHA || process.env.VITE_APP_VERSION;
  if (fromEnv) return fromEnv.slice(0, 12);
  try {
    return execSync("git rev-parse --short=12 HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() || "dev";
  } catch {
    return "dev";
  }
}

/** `<meta name="app-version" content="<sha>">` in index.html, to check which build is live. */
function appVersionMeta(version: string): Plugin {
  return {
    name: "app-version-meta",
    transformIndexHtml: () => [{ tag: "meta", attrs: { name: "app-version", content: version }, injectTo: "head" }],
  };
}

const APP_VERSION = appVersion();

/**
 * The precache of the service worker (ALY-273 AC-05, D-05), set just before vite-plugin-pwa injects it into sw.js. It
 * replaces the plugin's own list (its glob, and the `manifest.webmanifest` entry the plugin always appends) with the shell
 * set of scripts/lib/initial-chunks.mjs, built from the finished dist/.vite/manifest.json: index.html and theme-boot.js
 * carry the sha256 of their final bytes (the worker hash-checks its offline fallback against it, AC-10), hashed files carry
 * no revision. The same entries go to dist/.vite/precache-manifest.json, which check:bundle reads (removed with .vite
 * before deploy). A hook rather than `manifestTransforms`: the plugin appends its own entries after the transforms ran.
 */
async function injectShellPrecache(options: ResolvedVitePWAOptions): Promise<void> {
  const dist = path.dirname(options.swDest);
  const manifest = JSON.parse(fs.readFileSync(path.join(dist, ".vite/manifest.json"), "utf8")) as Manifest;
  const sidecar = buildPrecacheSidecar(manifest, (url) => fs.readFileSync(path.join(dist, url)));
  options.injectManifest.globPatterns = [];
  options.injectManifest.additionalManifestEntries = sidecar.entries.map(({ url, revision }) => ({ url, revision }));
  fs.writeFileSync(path.join(dist, PRECACHE_SIDECAR_FILE), JSON.stringify(sidecar));
}

/** The default theme's bg (src/v2/tokens/themes.json, guarded by check-bundle.test.ts): manifest colours and the theme-color meta. */
const PWA_THEME_COLOR = "#0A0C0A";

/**
 * The kill switch (ALY-273 AC-24, D-12): true only when VITE_PWA_KILL is exactly "1" on a web build. Read the way Vite reads
 * the client's import.meta.env.VITE_PWA_KILL (process.env over the .env files), so the emitted sw.js and PwaBridge's skip of
 * the registration always agree. The desktop build ignores it (it has no worker); any other value is a normal build.
 */
function pwaKillEnabled(mode: string): boolean {
  return mode !== "desktop" && loadEnv(mode, import.meta.dirname, "VITE_").VITE_PWA_KILL === "1";
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  // Electron loads index.html via file:// — assets must use relative paths
  base: mode === 'desktop' ? './' : '/hq/',
  build: {
    // Intentionally no `rollupOptions.input`: only index.html is built. live-demo.html is dev-server only;
    // scripts/check-bundle.mjs assertNoLiveDemo() enforces its absence from dist/.
    // dist/.vite/manifest.json: scripts/check-bundle.mjs measures the initial JS from it (D-09)
    manifest: true,
    // The licence and copyright comments of the bundled packages stay in the shipped files; Vite 8 drops them by default.
    rolldownOptions: { output: { comments: { legal: true } } },
  },
  server: {
    // This computer only.
    host: "localhost",
    // Keep in sync with DEV_SERVER_ORIGIN in apps/desktop/src-electron/main.ts (port 3000, strictPort, base '/hq/')
    port: 3000,
    strictPort: true,
    hmr: {
      overlay: false,
    },
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      }
    }
  },
  plugins: [
    react(),
    appVersionMeta(APP_VERSION),
    mode === "development" && componentTagger(),
    // The installable app (ALY-272 D-03): web build only, so the Electron build has no manifest, link or worker.
    // The worker (ALY-273 D-03): src/sw/sw.ts through injectManifest, emitted at /hq/sw.js outside the app's Rollup entries,
    // with the shell precache injected as self.__WB_MANIFEST (injectShellPrecache). Nothing registers it before ALY-273.3.
    mode !== "desktop" &&
      VitePWA({
        strategies: "injectManifest",
        srcDir: "src/sw",
        filename: "sw.ts",
        injectRegister: false,
        // No icons in the precache (ALY-273 AC-05): the shell set is built by injectShellPrecache.
        includeManifestIcons: false,
        injectManifest: { globPatterns: [] },
        // Kill build: the plugin's selfDestroying template replaces the worker at the same URL and builds nothing from
        // src/sw; no shell precache is injected and no sidecar is written (the hook is not set).
        selfDestroying: pwaKillEnabled(mode),
        integration: pwaKillEnabled(mode) ? undefined : { beforeBuildServiceWorker: injectShellPrecache },
        devOptions: { enabled: false },
        manifest: {
          id: "/hq/",
          name: "Allye",
          short_name: "Allye",
          description: "Allye is where specs, tasks and knowledge for your projects live.",
          lang: "en",
          start_url: "/hq/",
          scope: "/hq/",
          display: "standalone",
          theme_color: PWA_THEME_COLOR,
          background_color: PWA_THEME_COLOR,
          // Relative to the manifest URL (/hq/manifest.webmanifest); the files are in public/icons.
          icons: [
            { src: "icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
            { src: "icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
            { src: "icons/maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
            { src: "icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
          ],
        },
      }),
  ].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      "@v2": path.resolve(import.meta.dirname, "./src/v2"),
    },
    dedupe: ["react", "react-dom"],
  },
}));
