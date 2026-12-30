// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  parseProjectSearch,
  resolveSpecsGroup,
  resolveSpecsView,
  resolveTasksGroup,
  serializeProjectSearch,
} from "../search-params";

const parse = (query: string) => parseProjectSearch(new URLSearchParams(query));

describe("Projects URL params (ALY-72.1)", () => {
  it("parses the specs tab params with the v1 defaults", () => {
    const empty = parse("");
    // ALY-179 BR-02: done items are not requested unless `done=1`.
    expect(empty).toEqual({ view: "board", showDone: false, showCancelled: false, mine: false, edit: false });
    expect(resolveSpecsView(empty)).toBe("board");
    expect(resolveSpecsGroup(empty)).toBe("none");

    const list = parse("view=list&epic=ALY-3&type=technical&owner=me&app=app-1&q=login&status=approved&priority=high&sort=-priority&done=1&cancelled=1");
    expect(list).toMatchObject({
      view: "list",
      epic: "ALY-3",
      type: "technical",
      owner: "me",
      app: "app-1",
      q: "login",
      status: "approved",
      priority: "high",
      sort: "-priority",
      showDone: true,
      showCancelled: true,
    });
    // The legacy `done=0` link is the new default.
    expect(parse("done=0").showDone).toBe(false);
    // v1: a list defaults to grouping by epic, a board to no grouping, and a board never groups by status.
    expect(resolveSpecsGroup(parse("view=list"))).toBe("epic");
    expect(resolveSpecsGroup(parse("view=list&group=status"))).toBe("status");
    expect(resolveSpecsGroup(parse("view=board&group=status"))).toBe("none");
    expect(resolveSpecsGroup(parse("view=board&group=epic"))).toBe("epic");
    // The specs tab has no graph view.
    expect(resolveSpecsView(parse("view=graph"))).toBe("board");
  });

  it("parses the tasks tab params with the v1 defaults", () => {
    const tasks = parse("view=graph&spec=ALY-7&epic=ALY-3&assignee=u1&priority=low&group=assignee&q=fix&mine=1");
    expect(tasks).toMatchObject({ view: "graph", spec: "ALY-7", epic: "ALY-3", assignee: "u1", priority: "low", group: "assignee", q: "fix", mine: true });
    expect(resolveTasksGroup(tasks)).toBe("assignee");
    expect(resolveTasksGroup(parse("group=spec"))).toBe("spec");
    // Specs-only groupings do not apply to tasks.
    expect(resolveTasksGroup(parse("group=epic"))).toBe("none");
    expect(resolveTasksGroup(parse(""))).toBe("none");
  });

  it("ignores values v1 ignores", () => {
    const state = parse("view=kanban&status=bogus&priority=urgent&sort=bogus&mine=0&edit=0&group=nope");
    expect(state).toEqual({ view: "board", showDone: false, showCancelled: false, mine: false, edit: false });
  });

  it("parses the task and edit params", () => {
    expect(parse("task=ALY-7.3")).toMatchObject({ task: "ALY-7.3", edit: false });
    expect(parse("edit=1")).toMatchObject({ edit: true });
  });

  it("serializes omitting defaults and keeping other params", () => {
    const base = new URLSearchParams("keep=1&view=list&q=old&done=0&mine=1&task=ALY-7.3");
    const next = serializeProjectSearch(
      { view: "board", q: undefined, showDone: true, mine: false, status: "draft", showCancelled: true, group: "none", edit: true },
      base,
    );
    expect(Object.fromEntries(next.entries())).toEqual({ keep: "1", task: "ALY-7.3", group: "none", status: "draft", done: "1", cancelled: "1", edit: "1" });
    // The base is never mutated.
    expect(base.get("view")).toBe("list");
  });

  it("keeps group=none so a specs list does not fall back to epic grouping", () => {
    const next = serializeProjectSearch({ view: "list", group: "none" });
    expect(next.get("group")).toBe("none");
    expect(resolveSpecsGroup(parseProjectSearch(next))).toBe("none");
    expect(serializeProjectSearch({ group: undefined }, next).has("group")).toBe(false);
  });

  it("round-trips a full state", () => {
    const state = parse("view=list&group=epic&epic=ALY-3&owner=me&q=a&status=draft&priority=medium&sort=key&done=1&cancelled=1&mine=1&spec=ALY-7&assignee=u1&task=ALY-7.1&edit=1");
    const again = parseProjectSearch(serializeProjectSearch(state));
    expect(again).toEqual(state);
  });

  it("writes only the patched keys", () => {
    const next = serializeProjectSearch({ q: "login" }, new URLSearchParams("view=graph"));
    expect(next.toString()).toBe("view=graph&q=login");
  });
});
