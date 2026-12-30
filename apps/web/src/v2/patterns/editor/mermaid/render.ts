import {
  MERMAID_RENDER_TIMEOUT_MS,
  sanitizeMermaidSvg,
  stripMermaidOverrides,
} from "@/components/ui/mermaid-block";
import { DIAGRAM_LOADS_MESSAGE, MERMAID_NO_LOAD_CONFIG, diagramMayLoad } from "@/lib/remote-images";

import { resetMermaidPageTheme } from "./theme";
import { buildMermaidThemeConfig, mermaidPaletteSignature, type MermaidPalette } from "./theme-config";

import type { MermaidTheme } from "../types";

// v2 Mermaid render pipeline (ALY-73.13; AC-09, NFR-01, BR-02). A copy of the render step of
// components/ui/mermaid-block.tsx (v1 MermaidBlock is visual and frozen; only its pure sanitizer functions
// are shared, by name). Mermaid is imported on first use and never statically (NFR-03: kb-bundle.test.ts).

type MermaidApi = typeof import("mermaid").default;
let mermaidPromise: Promise<MermaidApi> | null = null;
function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").then((m) => m.default);
    mermaidPromise.catch(() => {
      mermaidPromise = null; // a failed chunk load can be retried
    });
  }
  return mermaidPromise;
}

// Mermaid configuration is global, so it is (re)initialized only when the effective configuration changes,
// and renders are serialized so that an initialize never lands between two renders.
let initializedKey: string | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();

/** Test helper: forgets the module-level initialization state and the cached page palette. */
export function resetMermaidRuntime(): void {
  initializedKey = null;
  renderQueue = Promise.resolve();
  resetMermaidPageTheme();
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Mermaid render timed out")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface MermaidRenderRequest {
  code: string;
  /** Unique id for this render (Mermaid builds DOM ids from it). */
  id: string;
  /** Opaque colours resolved from the page tokens (theme-config.ts). */
  palette: MermaidPalette;
  /** Colour mode (Mermaid `darkMode`). */
  mode: MermaidTheme;
  /** Computed font family of the diagram root (Mermaid measures labels with it, D-12). */
  fontFamily: string;
  /** KB hardening: htmlLabels off, directives stripped, strict SVG sanitizer. */
  hardened: boolean;
  maxTextSize?: number;
  maxEdges?: number;
}

/** Renders the source to a sanitized SVG string; rejects with the Mermaid error (or a timeout). */
export async function renderMermaidSvg({
  code,
  id,
  palette,
  mode,
  fontFamily,
  hardened,
  maxTextSize,
  maxEdges,
}: MermaidRenderRequest): Promise<string> {
  const key = JSON.stringify([mermaidPaletteSignature(palette), mode, fontFamily, hardened, maxTextSize ?? null, maxEdges ?? null]);
  const source = hardened ? stripMermaidOverrides(code.trim()) : code.trim();
  if (diagramMayLoad(source)) throw new Error(DIAGRAM_LOADS_MESSAGE);
  const run = async () => {
    const mermaid = await loadMermaid();
    if (initializedKey !== key) {
      mermaid.initialize({
        // The Allye theme (ALY-255.2) first: nothing in it can override the security options below.
        ...buildMermaidThemeConfig({ palette, mode, fontFamily }),
        ...MERMAID_NO_LOAD_CONFIG,
        startOnLoad: false,
        securityLevel: "strict",
        suppressErrorRendering: true,
        logLevel: "fatal",
        ...(hardened ? { htmlLabels: false, flowchart: { htmlLabels: false } } : {}),
        ...(maxTextSize !== undefined ? { maxTextSize } : {}),
        ...(maxEdges !== undefined ? { maxEdges } : {}),
      });
      initializedKey = key;
    }
    try {
      return (await withTimeout(mermaid.render(id, source), MERMAID_RENDER_TIMEOUT_MS)).svg;
    } finally {
      // AC-06: a failed (or timed out) render leaves `d<id>` / `<id>` elements in the document; drop them.
      document.getElementById(`d${id}`)?.remove();
      document.getElementById(id)?.remove();
    }
  };
  const queued = renderQueue.then(run, run);
  renderQueue = queued.catch(() => undefined);
  // SECURITY: the SVG is sanitized (strict for KB content) before it reaches the DOM.
  return sanitizeMermaidSvg(await queued, { strict: hardened });
}
