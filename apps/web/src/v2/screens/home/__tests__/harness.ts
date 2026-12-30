import { AxiosError, type AxiosResponse } from "axios";

import type { TodoItem } from "@/services/todo.service";
import type { RecentTeamActivity } from "@/types/activity-event";

/** A coded API rejection: the envelope the server sends, with a code no Projects copy maps. */
export function codedError(message: string, status = 422): AxiosError {
  const config = { url: "/api/x", method: "get" } as never;
  const response = {
    status,
    data: { requestId: "req-1", error: { statusCode: status, message: { code: "HOME_TEST_CODE", message } } },
    headers: {},
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

export function makeTodo(overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id: "td1",
    user_id: "u1",
    title: "Write docs",
    content: "",
    status: "pending",
    priority: "medium",
    tags: [],
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
    ...overrides,
  };
}

export function makeActivity(overrides: Record<string, unknown> = {}): RecentTeamActivity {
  return {
    id: "ev1",
    event_type: "updated",
    user: { id: "u2", name: "Jane Doe" },
    entity_type: "task",
    entity: { key: "ALY-1.1", title: "Ship login", status: "in_progress", project_key: "ALY" },
    created_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    ...overrides,
  } as unknown as RecentTeamActivity;
}
