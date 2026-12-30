import type { ThemeId } from "@v2/tokens";

import { useTheme } from "@/hooks/use-theme";

export interface AppearanceState {
  themeId: ThemeId;
  /** Applies the theme immediately (D-02); the provider persists it locally and syncs the account. */
  selectTheme: (id: ThemeId) => void;
}

/** Appearance tab state (ALY-76.8, S21/S22): the theme provider. */
export function useAppearance(): AppearanceState {
  const { themeId, setThemeId } = useTheme();
  return { themeId, selectTheme: setThemeId };
}
