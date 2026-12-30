export type SettingsTab = "pat" | "devices" | "profile" | "appearance" | "security" | "plan";

/** Tab ids are the URL values of `?tab=`: `pat` and `security` are v1's, `appearance` is new in v2 (S1, S21), `plan` is ALY-343. */
export const SETTINGS_TABS: ReadonlyArray<{ id: SettingsTab; label: string }> = [
  { id: "pat", label: "Tokens" },
  { id: "devices", label: "Devices" },
  { id: "profile", label: "Profile" },
  { id: "appearance", label: "Appearance" },
  { id: "security", label: "Security" },
  { id: "plan", label: "Plan and usage" },
];

export const DEFAULT_SETTINGS_TAB: SettingsTab = "pat";

/** Unknown or missing values fall back to the default tab (v1 ignored them). */
export function parseSettingsTab(value: string | null): SettingsTab {
  return SETTINGS_TABS.find((tab) => tab.id === value)?.id ?? DEFAULT_SETTINGS_TAB;
}
