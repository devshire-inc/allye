import { TaskStatus, WorkPriority } from "@prisma/client";
import { domainError } from "../../projects/shared/projects-errors.js";
import { DependencyEdge } from "../../specs/domain/dependency-graph.js";
import { isBlocked } from "./task-state-machine.js";

export { wouldCreateCycle } from "../../specs/domain/dependency-graph.js";

/** Maximum items of `POST /specs/:id/tasks/bulk`. */
export const MAX_BULK_TASKS = 50;

/** Minimal shape of a bulk item for the pure validations. */
export interface BulkGraphItem {
  temp_id: string;
  title: string;
  depends_on_temp_ids?: string[];
}

/** `BULK_INVALID.details.items[]` (API plan §6.7). */
export interface BulkItemProblem {
  index: number;
  temp_id: string | null;
  reason: string;
}

/**
 * Structural validation of a bulk payload: size (1..50), duplicated temp_id, duplicated title
 * (idempotency key), unknown depends_on_temp_ids and self-dependencies. Returns every problem found.
 */
export function validateBulkReferences(items: readonly BulkGraphItem[]): BulkItemProblem[] {
  const problems: BulkItemProblem[] = [];
  if (items.length === 0) {
    problems.push({ index: -1, temp_id: null, reason: "tasks must contain at least 1 item" });
    return problems;
  }
  if (items.length > MAX_BULK_TASKS) {
    problems.push({ index: -1, temp_id: null, reason: `at most ${MAX_BULK_TASKS} tasks per request (got ${items.length})` });
    return problems;
  }
  const tempIds = new Map<string, number>();
  const titles = new Map<string, number>();
  items.forEach((item, index) => {
    if (tempIds.has(item.temp_id)) {
      problems.push({ index, temp_id: item.temp_id, reason: `duplicate temp_id (also at index ${tempIds.get(item.temp_id)})` });
    } else tempIds.set(item.temp_id, index);
    const title = item.title.trim();
    if (titles.has(title)) {
      problems.push({ index, temp_id: item.temp_id, reason: `duplicate title (also at index ${titles.get(title)})` });
    } else titles.set(title, index);
  });
  items.forEach((item, index) => {
    for (const dep of item.depends_on_temp_ids ?? []) {
      if (dep === item.temp_id) problems.push({ index, temp_id: item.temp_id, reason: "a task cannot depend on itself" });
      else if (!tempIds.has(dep)) problems.push({ index, temp_id: item.temp_id, reason: `unknown depends_on_temp_id ${dep}` });
    }
  });
  return problems;
}

/** Throws 422 BULK_INVALID when `validateBulkReferences` finds problems. */
export function assertValidBulk(items: readonly BulkGraphItem[]): void {
  const problems = validateBulkReferences(items);
  if (problems.length === 0) return;
  const summary = problems
    .slice(0, 5)
    .map((p) => (p.index >= 0 ? `item ${p.index} (${p.temp_id}): ${p.reason}` : p.reason))
    .join("; ");
  throw domainError("BULK_INVALID", `invalid bulk request: ${summary}`, { items: problems });
}

/**
 * Kahn's topological sort over temp ids: dependencies first, input order kept among ready items.
 * A cycle between temp ids → 422 DEPENDENCY_CYCLE with `details.path` (temp ids, closed).
 * Assumes `validateBulkReferences` passed.
 */
export function topoSortBulk<T extends BulkGraphItem>(items: readonly T[]): T[] {
  const indegree = items.map((item) => new Set(item.depends_on_temp_ids ?? []).size);
  const dependents = new Map<string, number[]>();
  items.forEach((item, i) => {
    for (const dep of new Set(item.depends_on_temp_ids ?? [])) {
      const list = dependents.get(dep) ?? [];
      list.push(i);
      dependents.set(dep, list);
    }
  });
  const ready = items.map((_, i) => i).filter((i) => indegree[i] === 0);
  const sorted: T[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => a - b);
    const i = ready.shift()!;
    sorted.push(items[i]);
    for (const j of dependents.get(items[i].temp_id) ?? []) {
      indegree[j] -= 1;
      if (indegree[j] === 0) ready.push(j);
    }
  }
  if (sorted.length === items.length) return sorted;

  const path = findTempIdCycle(items.filter((_, i) => indegree[i] > 0));
  throw domainError("DEPENDENCY_CYCLE", `bulk dependencies form a cycle: ${path.join(" → ")}`, { path });
}

/** Walks depends_on edges among the remaining (cyclic) items until a node repeats. */
function findTempIdCycle(remaining: readonly BulkGraphItem[]): string[] {
  const byId = new Map(remaining.map((item) => [item.temp_id, item]));
  let current = remaining[0].temp_id;
  const seen: string[] = [];
  while (!seen.includes(current)) {
    seen.push(current);
    current = (byId.get(current)!.depends_on_temp_ids ?? []).find((d) => byId.has(d))!;
  }
  return [...seen.slice(seen.indexOf(current)), current];
}

// ==================== Task graph (GET /projects/:id/task-graph) ====================

export interface TaskGraphTask {
  id: string;
  key: string;
  title: string;
  status: TaskStatus;
  priority: WorkPriority;
  spec_id: string;
  spec_key: string;
  assignee_id: string | null;
}

/** API plan §6.4 `TaskGraphNode`. */
export interface TaskGraphNode extends TaskGraphTask {
  blocked: boolean;
}

/** Edge `{ from, to }`: `from` (dependency) must finish before `to` (dependent). */
export interface TaskGraphEdge {
  from: string;
  to: string;
}

export interface TaskGraph {
  nodes: TaskGraphNode[];
  edges: TaskGraphEdge[];
}

/**
 * Builds the graph of `tasks` (the visible nodes). `dependencies` uses the storage direction
 * (`from` = dependent task, `to` = dependency) and may reference tasks outside `tasks`; `statusOf`
 * gives the status of any referenced task so `blocked` also considers hidden dependencies.
 * Only edges between visible nodes are returned, in API direction (dependency → dependent).
 */
export function buildTaskGraph(
  tasks: readonly TaskGraphTask[],
  dependencies: readonly DependencyEdge[],
  statusOf: ReadonlyMap<string, TaskStatus>,
): TaskGraph {
  const visible = new Set(tasks.map((t) => t.id));
  const depStatuses = new Map<string, TaskStatus[]>();
  for (const edge of dependencies) {
    const status = statusOf.get(edge.to);
    if (!status) continue;
    const list = depStatuses.get(edge.from) ?? [];
    list.push(status);
    depStatuses.set(edge.from, list);
  }
  return {
    nodes: tasks.map((t) => ({ ...t, blocked: isBlocked(depStatuses.get(t.id) ?? []) })),
    edges: dependencies
      .filter((e) => visible.has(e.from) && visible.has(e.to))
      .map((e) => ({ from: e.to, to: e.from })),
  };
}
