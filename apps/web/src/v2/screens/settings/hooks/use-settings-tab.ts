import { useCallback } from "react";
import { useSearchParams } from "react-router-dom";

import { parseSettingsTab, type SettingsTab } from "../settings-tabs";

/** The active Settings tab mirrored in `?tab=` (S1). */
export function useSettingsTab(): [SettingsTab, (tab: SettingsTab) => void] {
  const [params, setParams] = useSearchParams();
  const tab = parseSettingsTab(params.get("tab"));
  const setTab = useCallback((next: SettingsTab) => setParams({ tab: next }), [setParams]);
  return [tab, setTab];
}
