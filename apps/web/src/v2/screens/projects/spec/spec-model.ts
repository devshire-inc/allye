import { PROJECTS_LABELS } from "@/lib/projects/labels";
import type { CoverageSummary } from "@/lib/projects/anchors";
import type { SpecDetail, SpecStatus, Task } from "@/types/projects.types";

// Pure helpers of the v2 spec screen (ALY-72.5). No hooks, no React.

export type SpecTabId = "content" | "approvals" | "events" | "participants" | "history";

export interface SaveNotice {
  tone: "info" | "warning";
  text: string;
}

/** What saving does in each status (D-27 amendment, approval invalidation); v1 SpecContentEditor.saveWarning. */
export function saveNotice(status: SpecStatus, approvalsOnCurrent = 0): SaveNotice | null {
  switch (status) {
    case "in_review":
      return {
        tone: "warning",
        text: `Publishing creates a new version${
          approvalsOnCurrent > 0 ? ` and invalidates ${approvalsOnCurrent} approval${approvalsOnCurrent === 1 ? "" : "s"}` : ""
        }.`,
      };
    case "approved":
      return { tone: "warning", text: "Publishing invalidates the approvals and moves the spec back to In review." };
    case "in_progress":
      return { tone: "info", text: PROJECTS_LABELS.amendmentNotice };
    default:
      return null;
  }
}

/** Revert copy per status (v1 SpecHistoryTab alert dialog). */
export function revertNotice(status: SpecStatus): string {
  if (status === "in_review" || status === "approved") return "Current approvals are invalidated.";
  if (status === "in_progress") return "This is an amendment: a change note is required.";
  return "";
}

/** Same copy as v1 DISCARD_CHANGES_CONFIRM, for `useConfirm`. */
export const DISCARD_CONFIRM = {
  title: "Discard changes?",
  description: "You have unsaved changes. If you leave now they will be lost.",
  confirmLabel: "Discard changes",
  cancelLabel: "Keep editing",
  tone: "danger",
} as const;

export const CHANGE_NOTE_MAX = 500;

/** `MMM d, yyyy HH:mm`; the raw value when it is not a date. */
export function formatStamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${months[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export const SPEC_PANEL_IDS = ["tasks", "deps", "approvals", "activity", "comments", "history"] as const;

export type SpecPanelId = (typeof SPEC_PANEL_IDS)[number];

export const DEFAULT_SPEC_PANEL: SpecPanelId = "tasks";

export const SPEC_PANEL_LABEL: Record<SpecPanelId, string> = {
  tasks: "Tasks",
  deps: "Deps",
  approvals: "Approvals",
  activity: "Activity",
  comments: "Comments",
  history: "History",
};

export interface SpecPanelCounts {
  tasks: number;
  deps: number;
  approvals: number;
  activity: number;
  comments: number;
  history: string;
}

/** Non-cancelled tasks: a done task counts, a cancelled one does not (AC-02). */
function liveTasks(tasks: readonly Task[]): Task[] {
  return tasks.filter((t) => t.status !== "cancelled");
}

/** Dock counts from data the screen already has (AC-02). `openComments` is the open threads count. */
export function specPanelCounts(input: {
  tasks: readonly Task[];
  spec: SpecDetail;
  events: readonly unknown[];
  openComments: number;
}): SpecPanelCounts {
  const { tasks, spec, events, openComments } = input;
  return {
    tasks: liveTasks(tasks).length,
    deps: (spec.dependencies?.depends_on?.length ?? 0) + (spec.dependencies?.consumers?.length ?? 0),
    approvals: spec.approvals_on_current ?? (spec.approvals ?? []).filter((a) => a.is_current_version).length,
    activity: events.length,
    comments: openComments,
    history: `v${spec.current_version}`,
  };
}

/** Card header title of a panel. */
export function specPanelTitle(id: SpecPanelId, counts: SpecPanelCounts): string {
  switch (id) {
    case "tasks":
      return `TASKS · ${counts.tasks}`;
    case "deps":
      return "DEPENDENCIES";
    case "approvals":
      return `APPROVALS · ${counts.approvals}`;
    case "activity":
      return `ACTIVITY · ${counts.activity}`;
    case "comments":
      return `COMMENTS · ${counts.comments}`;
    case "history":
      return "HISTORY";
  }
}

/** Card header meta of a panel; undefined when the panel has none. */
export function specPanelMeta(
  id: SpecPanelId,
  input: { tasks: readonly Task[]; spec: SpecDetail; coverage: CoverageSummary | null },
): string | undefined {
  switch (id) {
    case "tasks": {
      const live = liveTasks(input.tasks);
      return `${live.filter((t) => t.status === "done").length}/${live.length} done`;
    }
    case "deps":
      return input.coverage && input.coverage.total > 0
        ? `coverage ${input.coverage.covered}/${input.coverage.total}`
        : undefined;
    case "history":
      return `v${input.spec.current_version}`;
    default:
      return undefined;
  }
}

/**
 * Phone display only (ALY-175 BR-05): the body's first line `# <title>` repeats the header title, so the read-only
 * viewer drops it. The stored markdown is never changed (the editor always gets the full text).
 */
export function withoutTitleHeading(content: string, title: string): string {
  // Plain string work, no backtracking regex: the first line is stored text that any editor controls.
  const end = content.indexOf("\n");
  const first = end === -1 ? content : content.slice(0, end);
  if (first.length > MAX_TITLE_LINE || !/^#[ \t]/.test(first)) return content;
  if (first.slice(1).trim().toLowerCase() !== title.trim().toLowerCase()) return content;
  let rest = end === -1 ? "" : content.slice(end + 1);
  while (rest.length > 0) {
    const next = rest.indexOf("\n");
    const line = next === -1 ? rest : rest.slice(0, next);
    if (line.trim() !== "") break;
    rest = next === -1 ? "" : rest.slice(next + 1);
  }
  return rest;
}

/** A title line longer than this is never a duplicate of the (bounded) title. */
const MAX_TITLE_LINE = 400;
