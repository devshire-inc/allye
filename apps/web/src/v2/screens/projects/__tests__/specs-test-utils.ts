// Shared fixtures of the specs tab tests (ALY-72.4). Not a test file: the vi.mock calls stay in each test.
import { makeEpic, makeSpec } from "@/test/fixtures/projects";
import type { SpecSummary } from "@/types/projects.types";

import { makeApp } from "./project-test-utils";

export const EPIC = makeEpic({ id: "e1", key: "ALY-E1", title: "Shell", status: "in_progress" });
export const EPIC_REF = { id: "e1", key: "ALY-E1", title: "Shell" };

const STATS = { ac_total: 4, ac_covered: 2, open_items: 0, comments_open: 1, tasks_total: 3, tasks_done: 1, has_content: true };

export function specFixtures(): SpecSummary[] {
  return [
    makeSpec({ id: "s1", key: "ALY-1", title: "Login with magic link", status: "draft", priority: "high", epic: EPIC_REF, tags: ["api", "auth", "web"], stats: STATS }),
    makeSpec({ id: "s2", key: "ALY-2", title: "Reset password flow", status: "in_review", priority: "low", type: "bugfix", stats: { ...STATS, ac_covered: 4 } }),
    makeSpec({ id: "s3", key: "ALY-3", title: "Billing portal", status: "in_progress", priority: "critical", type: "technical", approvals_on_current: 2, epic: EPIC_REF, stats: STATS }),
    makeSpec({ id: "s4", key: "ALY-4", title: "Audit log export", status: "done", priority: "medium", stats: STATS }),
  ];
}

export const APPS = [makeApp({ id: "a1", name: "allye-app" }), makeApp({ id: "a2", name: "legacy-app", archived_at: "2026-01-01" })];
