import type { EpicStatus, ProjectStatus, SpecStatus, TaskStatus } from "@/types/projects.types";

import type { PillTone } from "./Pill";

// BR-03: the single status -> tone map. Labels come from lib/projects/constants (StatusChip).
export type EntityType = "spec" | "task" | "epic" | "project";
export type ToneToken = PillTone;

export const statusTone = {
  spec: {
    draft: "warn",
    in_review: "cyan",
    approved: "violet",
    in_progress: "blue",
    done: "green",
    cancelled: "neutral",
  } satisfies Record<SpecStatus, ToneToken>,
  task: {
    todo: "neutral",
    in_progress: "blue",
    in_review: "cyan",
    done: "green",
    cancelled: "neutral",
  } satisfies Record<TaskStatus, ToneToken>,
  epic: {
    planned: "neutral",
    in_progress: "blue",
    done: "green",
    cancelled: "neutral",
  } satisfies Record<EpicStatus, ToneToken>,
  project: {
    active: "green",
    archived: "neutral",
  } satisfies Record<ProjectStatus, ToneToken>,
} satisfies Record<EntityType, Record<string, ToneToken>>;
