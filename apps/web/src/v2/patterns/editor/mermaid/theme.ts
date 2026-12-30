import { useSyncExternalStore } from "react";

import { isThemeId, modeOf } from "@v2/tokens";

import { MERMAID_TOKEN_NAMES, mermaidPaletteFromTokens, mermaidPaletteSignature, type MermaidPalette } from "./theme-config";

import type { MermaidTheme } from "../types";

// Page tokens -> Mermaid palette (ALY-255.2; D-06, D-10, AC-11). One shared store for every mounted diagram: a
// single MutationObserver on the document element's `data-theme`, `class` and `style` while any diagram is
// subscribed; each mutation re-reads the used `--ay-*` values and notifies only when one of them (or the page
// mode) changed, so an unrelated mutation neither re-initializes Mermaid nor re-renders (patterns cannot import
// @/hooks/use-theme). Unknown or missing `data-theme` = dark (the default theme).

export interface MermaidPageTheme {
  palette: MermaidPalette;
  /** Mode of the page theme (`data-theme`). */
  mode: MermaidTheme;
  signature: string;
}

function readPageMode(): MermaidTheme {
  const id = document.documentElement.getAttribute("data-theme");
  return isThemeId(id) ? modeOf(id) : "dark";
}

function readPageTheme(): MermaidPageTheme {
  const mode = readPageMode();
  const style = window.getComputedStyle(document.documentElement);
  const tokens = Object.fromEntries(MERMAID_TOKEN_NAMES.map((name) => [name, style.getPropertyValue(`--ay-${name}`).trim()]));
  const palette = mermaidPaletteFromTokens(tokens, mode);
  return { palette, mode, signature: mermaidPaletteSignature(palette) };
}

let current: MermaidPageTheme | null = null;
let observer: MutationObserver | null = null;
const listeners = new Set<() => void>();

/** Re-reads the page; true when a used value changed (the snapshot is replaced only then). */
function refresh(): boolean {
  const next = readPageTheme();
  if (current && current.signature === next.signature && current.mode === next.mode) return false;
  current = next;
  return true;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!observer) {
    observer = new MutationObserver(() => {
      if (refresh()) for (const notify of [...listeners]) notify();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
    // A change between the first render and this subscription is not missed.
    if (refresh()) for (const notify of [...listeners]) notify();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      observer?.disconnect();
      observer = null;
    }
  };
}

function getSnapshot(): MermaidPageTheme {
  // Without an observer the cached value may be stale (no diagram was mounted): read again, kept by value.
  if (!current || !observer) refresh();
  return current as MermaidPageTheme;
}

/** Test helper (through `resetMermaidRuntime`): forgets the cached palette. */
export function resetMermaidPageTheme(): void {
  current = null;
}

/** The page palette and mode; an explicit `theme` overrides only the mode (darkMode, D-11). */
export function useMermaidPageTheme(theme: MermaidTheme | undefined): MermaidPageTheme {
  const page = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return theme === undefined || theme === page.mode ? page : { ...page, mode: theme };
}
