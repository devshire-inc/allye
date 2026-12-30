import { vi } from "vitest";

// Test-only helper (ALY-69.8): jsdom has no layout, so a virtualized List/Table sees a zero-size
// viewport. `installViewport` gives every element a fixed size and a no-op ResizeObserver, and
// `installMatchMedia` fakes `(pointer: coarse)` with a working change listener.

// @tanstack/react-virtual debounces the end of a scroll with a real 150 ms timer. A test that scrolls and
// finishes first leaves that timer pending; it then fires after the jsdom environment is torn down and
// throws "window is not defined" as an unhandled error, which fails the whole run (flaky in CI).
// Await this in afterAll so the timer fires while the environment is still alive.
export function drainVirtualizer(ms = 250): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const KEYS = ["offsetHeight", "clientHeight", "offsetWidth", "clientWidth"] as const;

export function installViewport({ height, width = 600 }: { height: number; width?: number }) {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const key of KEYS) {
    originals.set(key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key));
    Object.defineProperty(HTMLElement.prototype, key, {
      configurable: true,
      get() {
        return key.endsWith("Height") ? height : width;
      },
    });
  }
  const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width,
    height,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  return () => {
    for (const [key, desc] of originals) {
      if (desc) Object.defineProperty(HTMLElement.prototype, key, desc);
    }
    rect.mockRestore();
    vi.unstubAllGlobals();
  };
}

/** Fakes window.matchMedia for `(pointer: coarse)`; `setCoarse` flips it and notifies listeners. */
export function installMatchMedia(initial = false) {
  const original = window.matchMedia;
  let coarse = initial;
  const listeners = new Set<() => void>();
  window.matchMedia = ((query: string) => ({
    get matches() {
      return query.includes("coarse") ? coarse : false;
    },
    media: query,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia;
  return {
    setCoarse(value: boolean) {
      coarse = value;
      for (const fn of [...listeners]) fn();
    },
    restore() {
      window.matchMedia = original;
    },
  };
}
