import { kbAbsoluteUrl } from "@/lib/kb-url";

// Cmd/Ctrl+Enter on a result (AC-09, D-02). `kbAbsoluteUrl` builds `<web origin>/hq<path>` from
// VITE_KB_WEB_ORIGIN (or the current origin + /hq on web). Desktop runs under HashRouter at file/app
// origin, where that origin is meaningless: the build requires VITE_KB_WEB_ORIGIN, and the Electron main
// window open handler hands http(s) URLs to the system browser (a window; never an in-app one).
// `noopener,noreferrer` always (no opener). Returns false when no http(s) URL can be built, so the
// caller falls back to in-app navigation instead of doing nothing.
export const NEW_TAB_FEATURES = "noopener,noreferrer";

export function openInNewTab(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  let url: string;
  try {
    url = kbAbsoluteUrl(path);
    const { protocol } = new URL(url);
    if (protocol !== "https:" && protocol !== "http:") return false;
  } catch {
    return false;
  }
  window.open(url, "_blank", NEW_TAB_FEATURES);
  return true;
}
