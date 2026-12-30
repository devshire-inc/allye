import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

// Board layout for tests (jsdom has no layout and its default matchMedia matches nothing, i.e. mobile):
// answers the md breakpoint query explicitly; every other query (reduced motion, coarse pointer) is false.
// installWindowFocus answers document.hasFocus() as a browser does for the active tab.

/** Installs the md answer for `layout`; returns the restore function (call it in afterEach). */
export function installLayout(layout: "desktop" | "mobile"): () => void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? layout === "desktop" : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

/** Like installLayout, but the md answer can change: `set` flips it and notifies the subscribed listeners. */
export function installSwitchableLayout(initial: "desktop" | "mobile") {
  const original = window.matchMedia;
  let layout = initial;
  const listeners = new Set<(event: { matches: boolean }) => void>();
  window.matchMedia = ((query: string) => ({
    get matches() {
      return query === MD_MEDIA_QUERY ? layout === "desktop" : false;
    },
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => {
      if (query === MD_MEDIA_QUERY) listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => {
      listeners.delete(listener);
    },
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  return {
    set(next: "desktop" | "mobile") {
      layout = next;
      for (const listener of [...listeners]) listener({ matches: next === "desktop" });
    },
    restore() {
      window.matchMedia = original;
    },
  };
}

/**
 * A focused window: jsdom's document.hasFocus() tells whether an element still holds the focus (false once
 * the focused card's list item is removed), not whether the window has the system focus as a browser does.
 * Returns the restore function.
 */
export function installWindowFocus(focused = true): () => void {
  const original = Object.getOwnPropertyDescriptor(document, "hasFocus");
  Object.defineProperty(document, "hasFocus", { configurable: true, value: () => focused });
  return () => {
    if (original) Object.defineProperty(document, "hasFocus", original);
    else delete (document as { hasFocus?: unknown }).hasFocus;
  };
}
