import type { PillTone } from "@v2/ui";

import type { ApiLifecycleStatus } from "@/types/api-catalog.types";

/** Lifecycle status of an API: label and Pill tone (`StatusChip` has no API lifecycle entity). */
export const API_STATUS: Record<ApiLifecycleStatus, { label: string; tone: PillTone }> = {
  draft: { label: "Draft", tone: "warn" },
  published: { label: "Published", tone: "green" },
  deprecated: { label: "Deprecated", tone: "neutral" },
  retired: { label: "Retired", tone: "red" },
};

const METHOD_TONE: Record<string, PillTone> = {
  GET: "blue",
  POST: "green",
  PUT: "warn",
  PATCH: "accent",
  DELETE: "red",
  OPTIONS: "violet",
  HEAD: "neutral",
};

export function methodTone(method: string): PillTone {
  return METHOD_TONE[method.toUpperCase()] ?? "neutral";
}
