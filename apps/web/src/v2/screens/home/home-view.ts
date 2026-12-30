import { useCallback } from "react";
import { useSearchParams } from "react-router-dom";

/** The two Home views (ALY-185 AC-03, BR-02): `?view=me` is Me, anything else or no param is Team. */
export type HomeView = "team" | "me";

export const HOME_VIEW_PARAM = "view";

export function parseHomeView(raw: string | null | undefined): HomeView {
  return raw === "me" ? "me" : "team";
}

/**
 * Home view state lives only in the URL (D-05): nothing is persisted. `setView` rewrites just `view`
 * (Team removes it, Me sets `view=me`), keeps every other param and replaces the history entry.
 */
export function useHomeView(): { view: HomeView; setView: (next: HomeView) => void } {
  const [params, setParams] = useSearchParams();
  const view = parseHomeView(params.get(HOME_VIEW_PARAM));
  const setView = useCallback(
    (next: HomeView) => {
      setParams(
        (prev) => {
          const out = new URLSearchParams(prev);
          if (next === "me") out.set(HOME_VIEW_PARAM, "me");
          else out.delete(HOME_VIEW_PARAM);
          return out;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  return { view, setView };
}

/** "synced 40s ago" from the query timestamp (NFR-02: client time, no polling). */
export function formatSynced(syncedAt: number | undefined, now: number = Date.now()): string | null {
  if (!syncedAt) return null;
  const s = Math.max(0, Math.round((now - syncedAt) / 1000));
  if (s < 60) return `synced ${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `synced ${m}m ago`;
  return `synced ${Math.floor(m / 60)}h ago`;
}
