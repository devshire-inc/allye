// Visibility observer of the lazy attachment images (ALY-73.18): v2-owned copy of `createKbVisibilityObserver` of
// lib/kb-attachments (a pattern cannot import it, BR-01). Calls back once when an element comes near the viewport;
// without IntersectionObserver every element counts as visible (the resolver still batches).

/** An image is resolved when it comes within this distance (CSS pixels) of the viewport: a geometry value, not a style. */
const PRELOAD_DISTANCE = 200;

export interface VisibilityObserver {
  observe: (element: Element, onVisible: () => void) => () => void;
  disconnect: () => void;
}

export function createVisibilityObserver(): VisibilityObserver {
  const callbacks = new Map<Element, () => void>();
  const supported = typeof window !== "undefined" && typeof window.IntersectionObserver === "function";
  const observer = supported
    ? new window.IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const callback = callbacks.get(entry.target);
            if (!callback) continue;
            callbacks.delete(entry.target);
            observer?.unobserve(entry.target);
            callback();
          }
        },
        { rootMargin: `${PRELOAD_DISTANCE}px` },
      )
    : null;
  return {
    observe(element, onVisible) {
      if (!observer) {
        let cancelled = false;
        queueMicrotask(() => {
          if (!cancelled) onVisible();
        });
        return () => {
          cancelled = true;
        };
      }
      callbacks.set(element, onVisible);
      observer.observe(element);
      return () => {
        callbacks.delete(element);
        observer.unobserve(element);
      };
    },
    disconnect() {
      callbacks.clear();
      observer?.disconnect();
    },
  };
}
