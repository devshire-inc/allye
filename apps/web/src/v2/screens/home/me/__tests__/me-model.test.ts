// @vitest-environment node
import { describe, expect, it } from "vitest";

import { myEpics, type LaneEpic } from "../../lanes/lane-model";
import { blockedLine } from "../../team/format";
import { currentTasks, unblocksIndex } from "../me-model";
import { dueChip, pendingTodos } from "../todos-model";
import { myTask } from "./me-world";

import type { Task } from "@/types/projects.types";
import type { TodoItem } from "@/services/todo.service";

const blockedTask = (key: string, by: { key: string; status: Task["status"] }[]) => ({ key, blocked_by: by });
const epic = (id: string, status: LaneEpic["status"] = "in_progress") => ({ id, key: id, title: id, status, progress: { done: 0, total: 1, percent: 0 }, project_id: "p1" }) as LaneEpic;

describe("unblocksIndex (BR-03)", () => {
  it("maps my task keys to the blocked tasks that wait on them, never a blocker that is not mine", () => {
    const index = unblocksIndex(
      [{ key: "A-1.1" }, { key: "A-1.2" }],
      [
        blockedTask("A-2.1", [{ key: "A-1.1", status: "todo" }, { key: "X-9.9", status: "todo" }]),
        blockedTask("A-2.2", [{ key: "A-1.1", status: "todo" }]),
        blockedTask("A-2.2", [{ key: "A-1.1", status: "todo" }]),
      ],
    );
    expect(index.get("A-1.1")).toEqual(["A-2.1", "A-2.2"]);
    expect(index.has("A-1.2")).toBe(false);
    expect(index.has("X-9.9")).toBe(false);
  });

  it("is empty without blocked tasks or blockers", () => {
    expect(unblocksIndex([{ key: "A-1.1" }], []).size).toBe(0);
    expect(unblocksIndex([{ key: "A-1.1" }], [{ key: "A-2.1", blocked_by: undefined as never }]).size).toBe(0);
  });
});

describe("currentTasks (AC-03)", () => {
  it("takes at most three: in progress, then the ones that unblock, then todo, then in review", () => {
    const tasks = [myTask("A-1", "in_review"), myTask("A-2", "todo"), myTask("A-3", "todo"), myTask("A-4", "in_progress"), myTask("A-5", "in_progress")];
    const unblocks = new Map([["A-3", ["B-1"]]]);
    expect(currentTasks(tasks, unblocks).map((t) => t.key)).toEqual(["A-4", "A-5", "A-3"]);
    expect(currentTasks(tasks, new Map(), 5).map((t) => t.key)).toEqual(["A-4", "A-5", "A-2", "A-3", "A-1"]);
  });

  it("never lists done or cancelled tasks and does not mutate its input", () => {
    const tasks = [myTask("A-1", "done"), myTask("A-2", "cancelled"), myTask("A-3", "todo")];
    const copy = [...tasks];
    expect(currentTasks(tasks, new Map()).map((t) => t.key)).toEqual(["A-3"]);
    expect(tasks).toEqual(copy);
  });
});

describe("myEpics (AC-02, D-02)", () => {
  it("keeps the epics that hold a spec of mine, in overview order, never a cancelled one", () => {
    const epics = [epic("e1"), epic("e2"), epic("e3", "cancelled"), epic("e4")];
    const specs = [{ epic: { id: "e4", key: "e4", title: "" } }, { epic: { id: "e1", key: "e1", title: "" } }, { epic: { id: "e3", key: "e3", title: "" } }, { epic: null }];
    expect(myEpics(epics, specs).map((e) => e.id)).toEqual(["e1", "e4"]);
    expect(myEpics(epics, [])).toEqual([]);
  });
});

describe("blockedLine in the Me view (audit: derivable only there)", () => {
  const task = { key: "A-2.2", blocked_by: [{ key: "A-1.1", status: "todo" as const }, { key: "X-9", status: "todo" as const }] };
  it("names a blocker of mine with its title and '· you', and any other blocker by key and status only", () => {
    expect(blockedLine(task, [{ key: "A-1.1", title: "Create the project" }])).toBe("A-2.2 waits on A-1.1 Create the project (todo) · you, X-9 (todo)");
    expect(blockedLine(task)).toBe("A-2.2 waits on A-1.1 (todo), X-9 (todo)");
  });
});

describe("todos strip model (BR-04)", () => {
  const todo = (id: string, priority: string, status = "pending") => ({ id, title: id, priority, status }) as TodoItem;
  it("lists pending and in-progress todos, urgent first, six at most, and counts them all", () => {
    const todos = [todo("a", "low"), todo("b", "urgent"), todo("c", "completed", "completed"), todo("d", "high"), todo("e", "medium", "in_progress"), todo("f", "low"), todo("g", "low"), todo("h", "low")];
    const { rows, total } = pendingTodos(todos);
    expect(rows.map((t) => t.id)).toEqual(["b", "d", "e", "a", "f", "g"]);
    expect(total).toBe(7);
  });

  it("labels a due date as Today, Overdue or a short date, and nothing for none or garbage", () => {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    expect(dueChip(today)).toEqual({ label: "Today", overdue: false, today: true });
    expect(dueChip("2020-01-02")).toEqual({ label: "Overdue", overdue: true, today: false });
    expect(dueChip("2999-03-04")).toEqual({ label: "Mar 4", overdue: false, today: false });
    expect(dueChip(null)).toBeNull();
    expect(dueChip("not a date")).toBeNull();
  });
});
