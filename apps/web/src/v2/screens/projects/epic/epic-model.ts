import type { EpicDetail } from "@/types/projects.types";

// Panels of the epic's floating sidebar card and its dock (ALY-164.2; D-02): Progress, Details and Activity
// (the combined comments and activity panel). The specs list and attachments stay in the document.

export const EPIC_PANEL_IDS = ["progress", "details", "activity"] as const;

export type EpicPanelId = (typeof EPIC_PANEL_IDS)[number];

export const DEFAULT_EPIC_PANEL: EpicPanelId = "progress";

export const EPIC_PANEL_LABEL: Record<EpicPanelId, string> = {
  progress: "Progress",
  details: "Details",
  activity: "Activity",
};

/** Card header title of a panel. */
export function epicPanelTitle(id: EpicPanelId): string {
  return EPIC_PANEL_LABEL[id].toUpperCase();
}

/** Card header meta of a panel; undefined when the panel has none. */
export function epicPanelMeta(id: EpicPanelId, epic: Pick<EpicDetail, "progress">): string | undefined {
  return id === "progress" ? `${epic.progress?.done ?? 0}/${epic.progress?.total ?? 0} done` : undefined;
}
