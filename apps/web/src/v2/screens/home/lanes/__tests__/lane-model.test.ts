// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { ProjectOverview } from "@/types/projects.types";

import {
  compareKeys,
  dedupeById,
  discoveryEpics,
  inFlightEpics,
  LANE_STATUS,
  shippedWindow,
  sortQueue,
  SPEC_LANE_STATUS,
  sumSpecsByStatus,
  sumVelocity,
  type LaneSpec,
} from "../lane-model";

const NOW = Date.parse("2026-10-21T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

function spec(id: string, overrides: Partial<LaneSpec> = {}): LaneSpec {
  return { id, key: id.toUpperCase(), status: "done", priority: "medium", updated_at: iso(1), ...overrides } as LaneSpec;
}
const page = (items: LaneSpec[], total = items.length) => ({ items, pagination: { limit: 20, offset: 0, total } });

function overview(epics: ProjectOverview["epics"], extra: Partial<ProjectOverview> = {}): ProjectOverview {
  return { epics, velocity_specs_per_week: 0, ...extra } as ProjectOverview;
}
const epic = (id: string, status: string, total: number) =>
  ({ id, key: id, title: id, status, progress: { done: 0, total, percent: 0 } }) as ProjectOverview["epics"][number];

describe("lane mapping (BR-06)", () => {
  it("maps each pipeline lane to its real status", () => {
    expect(SPEC_LANE_STATUS).toEqual({
      blueprint: "draft",
      review: "in_review",
      queue: "approved",
      building: "in_progress",
      shipped: "done",
    });
    expect(Object.keys(LANE_STATUS)).toEqual(["discovery", "blueprint", "review", "queue", "building", "shipped"]);
  });

  it("discovery keeps non-cancelled epics with no specs; in flight keeps in_progress", () => {
    const ov = overview([epic("e1", "planned", 0), epic("e2", "cancelled", 0), epic("e3", "planned", 4), epic("e4", "in_progress", 2)]);
    expect(discoveryEpics("p1", ov).map((e) => e.id)).toEqual(["e1"]);
    expect(discoveryEpics("p1", ov)[0].project_id).toBe("p1");
    expect(inFlightEpics("p1", ov).map((e) => e.id)).toEqual(["e4"]);
    expect(discoveryEpics("p1", undefined)).toEqual([]);
  });

  it("sums velocity and per-status counts, tolerating missing overviews", () => {
    const a = overview([], { velocity_specs_per_week: 2, specs_by_status: { draft: 1, in_review: 2 } as never });
    const b = overview([], { velocity_specs_per_week: 1.5 });
    expect(sumVelocity([a, b, undefined])).toBe(3.5);
    expect(sumSpecsByStatus([a, b, undefined])).toMatchObject({ draft: 1, in_review: 2, done: 0 });
  });
});

describe("queue order", () => {
  it("sorts by priority then natural key, without mutating", () => {
    const rows = [
      { key: "ALY-10", priority: "high" as const },
      { key: "ALY-9", priority: "high" as const },
      { key: "ALY-2", priority: "low" as const },
      { key: "ALY-5", priority: "critical" as const },
      { key: "ALY-3", priority: "medium" as const },
    ];
    const copy = [...rows];
    expect(sortQueue(rows).map((r) => r.key)).toEqual(["ALY-5", "ALY-9", "ALY-10", "ALY-3", "ALY-2"]);
    expect(rows).toEqual(copy);
  });

  it("compares keys by prefix then number", () => {
    expect(compareKeys("ALY-9", "ALY-10")).toBeLessThan(0);
    expect(compareKeys("B-1", "A-9")).toBeGreaterThan(0);
  });
});

describe("shipped window (7 days)", () => {
  it("falls back to updated_at when done_at is absent", () => {
    const out = shippedWindow(page([spec("a", { updated_at: iso(2) }), spec("b", { updated_at: iso(9) })], 40), NOW);
    expect(out.rows.map((r) => r.id)).toEqual(["a"]);
    expect(out.total).toBe(1);
  });

  it("prefers done_at over updated_at", () => {
    const out = shippedWindow(
      page([spec("a", { updated_at: iso(1), done_at: iso(10) }), spec("b", { updated_at: iso(20), done_at: iso(3) })]),
      NOW,
    );
    expect(out.rows.map((r) => r.id)).toEqual(["b"]);
  });

  it("counts the window rows, never the all-time total, and tolerates absent or null timestamps", () => {
    const all = shippedWindow(page([spec("a"), spec("b", { done_at: null })], 31), NOW);
    expect(all).toMatchObject({ total: 2, approximate: false });
    const bad = shippedWindow(page([spec("c", { updated_at: undefined as never, done_at: undefined })]), NOW);
    expect(bad.rows).toEqual([]);
  });

  it("a full page entirely inside the window is a lower bound, not the all-time total", () => {
    const items = Array.from({ length: 20 }, (_, i) => spec(`s${i}`, { updated_at: iso(1) }));
    const out = shippedWindow(page(items, 400), NOW);
    expect(out).toMatchObject({ total: 20, approximate: true });
    expect(out.rows).toHaveLength(20);
  });

  it("a full page with older rows dropped is exact", () => {
    const items = [...Array.from({ length: 19 }, (_, i) => spec(`s${i}`)), spec("old", { updated_at: iso(30) })];
    expect(shippedWindow(page(items, 400), NOW)).toMatchObject({ total: 19, approximate: false });
  });

  it("dedupes by id", () => {
    expect(shippedWindow(page([spec("a"), spec("a")]), NOW).rows).toHaveLength(1);
    expect(dedupeById([{ id: "x" }, { id: "x" }, { id: "y" }])).toHaveLength(2);
  });
});
