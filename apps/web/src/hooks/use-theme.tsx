import { createContext, useContext, useEffect, useRef, useState } from "react";
import { settingsService } from "@/services/settings.service";
import { DEFAULT_DARK, DEFAULT_LIGHT, isThemeId, modeOf, resolveTheme } from "@v2/switch";
import type { ThemeId } from "@v2/switch";

type Theme = "dark" | "light" | "system";
type Mode = "light" | "dark";
// What `allye-ui-theme` holds: a validated theme id or the legacy literal "system".
type StoredTheme = ThemeId | "system";

type ThemeProviderProps = {
  children: React.ReactNode;
  defaultTheme?: Theme;
  storageKey?: string;
};

type ThemeProviderState = {
  theme: Theme;
  resolvedTheme: Mode;
  setTheme: (theme: Theme) => void;
  themeId: ThemeId;
  setThemeId: (id: ThemeId) => void;
};

const initialState: ThemeProviderState = {
  theme: "system",
  resolvedTheme: "light",
  setTheme: () => null,
  themeId: DEFAULT_DARK,
  setThemeId: () => null,
};

const ThemeProviderContext = createContext<ThemeProviderState>(initialState);

const DARK_QUERY = "(prefers-color-scheme: dark)";
const hasMatchMedia = () => typeof window.matchMedia === "function";
const osPrefersDark = () => (hasMatchMedia() ? window.matchMedia(DARK_QUERY).matches : false);

function toStored(raw: string | null | undefined): StoredTheme {
  return raw === "system" ? "system" : resolveTheme(raw, false).id;
}

export function ThemeProvider({
  children,
  defaultTheme = "system",
  storageKey = "allye-ui-theme",
  ...props
}: ThemeProviderProps) {
  const [stored, setStored] = useState<StoredTheme>(() =>
    toStored(localStorage.getItem(storageKey) || defaultTheme)
  );
  const [osDark, setOsDark] = useState<boolean>(osPrefersDark);

  const themeId: ThemeId =
    stored === "system" ? (osDark ? DEFAULT_DARK : DEFAULT_LIGHT) : stored;
  const mode = modeOf(themeId);
  const theme: Theme = stored === "system" ? "system" : mode;

  // `<html>` carries exactly one validated data-theme and exactly one mode class.
  useEffect(() => {
    const root = window.document.documentElement;
    root.setAttribute("data-theme", themeId);
    root.classList.remove("light", "dark");
    root.classList.add(mode);
  }, [themeId, mode]);

  // The system bar follows the theme (ALY-272 AC-09, D-08): copy the computed `--ay-bg` into the existing
  // theme-color meta. No meta, a failed read or an empty value keeps the previous colour. No colour map here.
  useEffect(() => {
    try {
      const meta = window.document.querySelector('meta[name="theme-color"]');
      if (!meta) return;
      const bg = window
        .getComputedStyle(window.document.documentElement)
        .getPropertyValue("--ay-bg")
        .trim();
      if (bg) meta.setAttribute("content", bg);
    } catch {
      // keep the previous colour
    }
  }, [themeId, mode]);

  // Legacy "system" follows the OS live.
  useEffect(() => {
    if (stored !== "system" || !hasMatchMedia()) return;

    const mediaQuery = window.matchMedia(DARK_QUERY);
    setOsDark(mediaQuery.matches);
    const handler = () => setOsDark(mediaQuery.matches);

    mediaQuery.addEventListener("change", handler);
    return () => mediaQuery.removeEventListener("change", handler);
  }, [stored]);

  const storedRef = useRef(stored);
  storedRef.current = stored;

  // Sync theme from backend on mount (ALY-90): the server holds a theme id, `system` or a legacy mode
  const hasSynced = useRef(false);
  const userPicked = useRef(false);
  useEffect(() => {
    if (hasSynced.current) return;
    hasSynced.current = true;

    const token = localStorage.getItem("access_token");
    if (!token) return;

    const apply = (id: ThemeId) => {
      try {
        localStorage.setItem(storageKey, id);
      } catch {
        // keep the in-memory theme
      }
      setStored(id);
    };

    settingsService
      .get()
      .then((data: { theme?: string }) => {
        // A pick made before the reply wins over the server
        if (userPicked.current) return;
        const server = data?.theme;
        if (typeof server !== "string" || server === "") return;
        const current = storedRef.current;
        const dark = osPrefersDark();

        if (isThemeId(server)) {
          if (server !== current) apply(server);
          return;
        }
        if (server !== "light" && server !== "dark" && server !== "system") {
          // Unknown id (a newer build wrote it): show `allye` here and never write it back
          if (current !== DEFAULT_DARK) apply(DEFAULT_DARK);
          return;
        }

        const resolved = resolveTheme(server, dark);
        const localMode: Mode = current === "system" ? (dark ? "dark" : "light") : modeOf(current);
        if (resolved.mode !== localMode) apply(resolved.id);
        // Legacy light/dark: write the resulting id back once so other devices restore it by id
        if (server !== "system") {
          const sent = resolved.mode === localMode && current !== "system" ? current : resolved.id;
          settingsService.update({ theme: sent }).catch(() => {});
        }
      })
      .catch(() => {});
  }, [storageKey]);

  const persist = (next: StoredTheme) => {
    userPicked.current = true;
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      // storage unavailable (quota, privacy mode): the theme still applies for this session
    }
    setStored(next);
    // Fire-and-forget save to backend: the stored value, a theme id or `system`
    if (localStorage.getItem("access_token")) {
      settingsService.update({ theme: next }).catch(() => {});
    }
  };

  const value: ThemeProviderState = {
    theme,
    resolvedTheme: mode,
    themeId,
    setTheme: (newTheme: Theme) => {
      if (newTheme === "system") persist("system");
      else if (newTheme === "light") persist(DEFAULT_LIGHT);
      else if (newTheme === "dark") persist(DEFAULT_DARK);
    },
    setThemeId: (id: ThemeId) => {
      if (isThemeId(id)) persist(id);
    },
  };

  return (
    <ThemeProviderContext.Provider {...props} value={value}>
      {children}
    </ThemeProviderContext.Provider>
  );
}

export const useTheme = () => {
  const context = useContext(ThemeProviderContext);

  if (context === undefined)
    throw new Error("useTheme must be used within a ThemeProvider");

  return context;
};
