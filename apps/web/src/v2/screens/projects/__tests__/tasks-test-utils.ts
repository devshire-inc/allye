// Shared fixtures of the tasks tab tests (ALY-72.7). Not a test file: the vi.mock calls stay in each test.
import { makeSpec, makeTask } from "@/test/fixtures/projects";
import type { SpecSummary, Task } from "@/types/projects.types";

const SPEC1 = { id: "s1", key: "ALY-1", title: "Login", status: "approved" as const };
const SPEC2 = { id: "s2", key: "ALY-2", title: "Billing", status: "in_progress" as const };
const SPEC3 = { id: "s3", key: "ALY-3", title: "Legacy", status: "cancelled" as const };

export function taskFixtures(): Task[] {
  return [
    makeTask({ id: "t1", key: "ALY-1.1", title: "Create endpoint", status: "todo", priority: "high", spec: SPEC1, refs: ["AC-01", "AC-02", "AC-03", "AC-04"], position: 0 }),
    makeTask({
      id: "t2",
      key: "ALY-1.2",
      title: "Wire the UI",
      status: "todo",
      priority: "low",
      spec: SPEC1,
      refs: [],
      blocked: true,
      blocked_by: [{ key: "ALY-1.1", status: "todo" }],
      position: 1,
    }),
    makeTask({ id: "t3", key: "ALY-1.3", title: "Review copy", status: "in_review", priority: "medium", spec: SPEC1, assignee: { id: "u2", name: "Bento" }, position: 2 }),
    makeTask({ id: "t4", key: "ALY-2.1", title: "Billing task", status: "in_progress", priority: "high", spec: SPEC2, position: 0 }),
    makeTask({ id: "t5", key: "ALY-3.1", title: "Ship it", status: "done", priority: "medium", spec: SPEC3, position: 0 }),
  ];
}

export function taskSpecs(): SpecSummary[] {
  return [
    makeSpec({ id: "s1", key: "ALY-1", title: "Login", status: "approved" }),
    makeSpec({ id: "s2", key: "ALY-2", title: "Billing", status: "in_progress" }),
    makeSpec({ id: "s4", key: "ALY-4", title: "Done spec", status: "done" }),
  ];
}
