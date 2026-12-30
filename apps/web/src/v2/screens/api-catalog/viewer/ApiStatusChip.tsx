import { Pill } from "@v2/ui";

import type { ApiLifecycleStatus } from "@/types/api-catalog.types";

import { API_STATUS } from "./tones";

/** Lifecycle status of an API (v1 `StatusBadge`). */
export function ApiStatusChip({ status }: { status: ApiLifecycleStatus }) {
  const entry = Object.prototype.hasOwnProperty.call(API_STATUS, status) ? API_STATUS[status] : null;
  return (
    <Pill size="sm" tone={entry?.tone ?? "neutral"} data-status={status}>
      {entry?.label ?? String(status)}
    </Pill>
  );
}
