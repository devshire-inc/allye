import { useState, useCallback, useEffect, useRef } from "react";

/** Same-tab sync channel: the native `storage` event only fires in OTHER tabs,
 * so instances of the same key in THIS tab must be synced explicitly. */
const SYNC_EVENT = "allye:persisted-state";

/**
 * Drop-in replacement for useState that persists the value in localStorage.
 * Reads the stored value on mount; writes on every update. All hook instances
 * sharing the same `key` stay in sync — both across tabs (native `storage`
 * event) and within the same tab (custom `SYNC_EVENT`).
 *
 * @param key - Unique localStorage key (prefix with "allye:" by convention)
 * @param defaultValue - Fallback when nothing is stored or JSON parsing fails
 */
export function usePersistedState<T>(
  key: string,
  defaultValue: T,
): [T, (value: T | ((prev: T) => T)) => void] {
  const [state, setStateRaw] = useState<T>(() => {
    try {
      const stored = localStorage.getItem(key);
      if (stored !== null) return JSON.parse(stored) as T;
    } catch {
      // corrupt or missing — fall through
    }
    return defaultValue;
  });

  const stateRef = useRef(state);
  stateRef.current = state;

  const setState = useCallback(
    (value: T | ((prev: T) => T)) => {
      const next =
        typeof value === "function"
          ? (value as (prev: T) => T)(stateRef.current)
          : value;
      stateRef.current = next;
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // quota exceeded — state still updates in memory
      }
      setStateRaw(next);
      // Notify other instances of this key in the SAME tab.
      window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: { key, value: next } }));
    },
    [key],
  );

  useEffect(() => {
    // Cross-tab sync.
    const onStorage = (e: StorageEvent) => {
      if (e.key !== key) return;
      try {
        const parsed = e.newValue !== null ? (JSON.parse(e.newValue) as T) : defaultValue;
        setStateRaw(parsed);
      } catch {
        // ignore
      }
    };
    // Same-tab sync between instances of the same key.
    const onSync = (e: Event) => {
      const detail = (e as CustomEvent).detail as { key: string; value: T } | undefined;
      if (!detail || detail.key !== key) return;
      setStateRaw(detail.value);
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(SYNC_EVENT, onSync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SYNC_EVENT, onSync);
    };
  }, [key, defaultValue]);

  return [state, setState];
}
