// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { SpecDetail, Task } from "@/types/projects.types";
import {
  DEFAULT_SPEC_PANEL,
  SPEC_PANEL_IDS,
  SPEC_PANEL_LABEL,
  specPanelCounts,
  specPanelMeta,
  specPanelTitle,
  withoutTitleHeading,
} from "../spec/spec-model";

const task = (status: Task["status"]) => ({ status }) as Task;
const ref = (key: string) => ({ key }) as never;
const spec = (over: Record<string, unknown> = {}) =>
  ({
    current_version: 3,
    approvals_on_current: 2,
    approvals: [],
    dependencies: { depends_on: [ref("A"), ref("B")], consumers: [ref("C")] },
    ...over,
  }) as unknown as SpecDetail;

const input = (over: Record<string, unknown> = {}) => ({
  tasks: [task("todo"), task("done"), task("cancelled")],
  spec: spec(),
  events: [{}, {}, {}, {}] as never[],
  openComments: 5,
  ...over,
});

describe("spec panels", () => {
  it("lists the six panels in dock order with Tasks as default", () => {
    expect(SPEC_PANEL_IDS).toEqual(["tasks", "deps", "approvals", "activity", "comments", "history"]);
    expect(DEFAULT_SPEC_PANEL).toBe("tasks");
    expect(SPEC_PANEL_IDS.map((id) => SPEC_PANEL_LABEL[id])).toEqual([
      "Tasks",
      "Deps",
      "Approvals",
      "Activity",
      "Comments",
      "History",
    ]);
  });
});

describe("specPanelCounts", () => {
  it("excludes cancelled tasks and counts done ones", () => {
    expect(specPanelCounts(input()).tasks).toBe(2);
  });

  it("adds depends_on and consumers for deps", () => {
    expect(specPanelCounts(input()).deps).toBe(3);
  });

  it("tolerates missing dependencies", () => {
    expect(specPanelCounts(input({ spec: spec({ dependencies: undefined }) })).deps).toBe(0);
  });

  it("uses approvals_on_current for approvals", () => {
    expect(specPanelCounts(input()).approvals).toBe(2);
  });

  it("falls back to approvals on the current version", () => {
    const approvals = [{ is_current_version: true }, { is_current_version: false }, { is_current_version: true }];
    const s = spec({ approvals_on_current: undefined, approvals });
    expect(specPanelCounts(input({ spec: s })).approvals).toBe(2);
    expect(specPanelCounts(input({ spec: spec({ approvals_on_current: undefined, approvals: undefined }) })).approvals).toBe(0);
  });

  it("counts events, passes open comments and prefixes the version", () => {
    const counts = specPanelCounts(input());
    expect(counts.activity).toBe(4);
    expect(counts.comments).toBe(5);
    expect(counts.history).toBe("v3");
  });

  it("returns zeros for empty data", () => {
    const counts = specPanelCounts(input({ tasks: [], events: [], openComments: 0, spec: spec({ approvals_on_current: 0, dependencies: { depends_on: [], consumers: [] } }) }));
    expect([counts.tasks, counts.deps, counts.approvals, counts.activity, counts.comments]).toEqual([0, 0, 0, 0, 0]);
  });
});

describe("specPanelTitle", () => {
  const counts = specPanelCounts(input());
  it("builds the card header titles", () => {
    expect(SPEC_PANEL_IDS.map((id) => specPanelTitle(id, counts))).toEqual([
      "TASKS · 2",
      "DEPENDENCIES",
      "APPROVALS · 2",
      "ACTIVITY · 4",
      "COMMENTS · 5",
      "HISTORY",
    ]);
  });
});

describe("specPanelMeta", () => {
  const tasks = [task("todo"), task("done"), task("done"), task("cancelled")];
  it("shows done over non-cancelled total for tasks", () => {
    expect(specPanelMeta("tasks", { tasks, spec: spec(), coverage: null })).toBe("2/3 done");
  });

  it("shows coverage for deps only when it exists", () => {
    const base = { tasks, spec: spec() };
    expect(specPanelMeta("deps", { ...base, coverage: { covered: 3, total: 4, uncovered: [] } })).toBe("coverage 3/4");
    expect(specPanelMeta("deps", { ...base, coverage: { covered: 0, total: 0, uncovered: [] } })).toBeUndefined();
    expect(specPanelMeta("deps", { ...base, coverage: null })).toBeUndefined();
  });

  it("shows the version for history and nothing for the rest", () => {
    const base = { tasks, spec: spec(), coverage: null };
    expect(specPanelMeta("history", base)).toBe("v3");
    for (const id of ["approvals", "activity", "comments"] as const) expect(specPanelMeta(id, base)).toBeUndefined();
  });
});

describe("withoutTitleHeading (ALY-175 BR-05)", () => {
  it("drops a first-line H1 equal to the title, case-insensitively, with the blank lines after it", () => {
    expect(withoutTitleHeading("# Make the spec usable\n\n## Functional\ntext", "make the spec usable")).toBe("## Functional\ntext");
  });

  it("keeps a different H1, an H1 that is not the first line and a body without one", () => {
    expect(withoutTitleHeading("# Other\nbody", "Title")).toBe("# Other\nbody");
    expect(withoutTitleHeading("intro\n# Title\nbody", "Title")).toBe("intro\n# Title\nbody");
    expect(withoutTitleHeading("body", "Title")).toBe("body");
  });

  it("returns an empty body when the heading is the whole content", () => {
    expect(withoutTitleHeading("# Title", "Title")).toBe("");
  });
});
