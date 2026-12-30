import { SpecAnchorKind, TaskStatus } from "@prisma/client";

/** API plan §6.3 `SpecCoverage`. */
export interface SpecCoverage {
  covered: { anchor: string; text: string; task_keys: string[] }[];
  uncovered: { anchor: string; text: string }[];
  tasks_without_refs: { id: string; key: string; title: string }[];
  deprecated_refs: { task_key: string; anchor: string }[];
}

export interface CoverageAnchor {
  anchor: string;
  kind: SpecAnchorKind;
  text: string;
  deprecated: boolean;
}

export interface CoverageTask {
  id: string;
  key: string;
  title: string;
  status: TaskStatus;
  refs: string[];
}

const byAnchor = (a: { anchor: string }, b: { anchor: string }) => a.anchor.localeCompare(b.anchor, "en", { numeric: true });
const byKey = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/**
 * Coverage of a spec's acceptance criteria (design §6 rule 3). Only non-cancelled tasks count.
 * Every non-deprecated AC must be referenced by ≥ 1 of them; coverage only warns (D-29).
 */
export function computeCoverage(anchors: readonly CoverageAnchor[], tasks: readonly CoverageTask[]): SpecCoverage {
  const active = tasks.filter((t) => t.status !== TaskStatus.cancelled);
  const deprecated = new Set(anchors.filter((a) => a.deprecated).map((a) => a.anchor));
  const refsByAnchor = new Map<string, string[]>();
  for (const task of active) {
    for (const ref of new Set(task.refs)) {
      const keys = refsByAnchor.get(ref) ?? [];
      keys.push(task.key);
      refsByAnchor.set(ref, keys);
    }
  }

  const acs = anchors.filter((a) => a.kind === SpecAnchorKind.AC && !a.deprecated).sort(byAnchor);
  const covered: SpecCoverage["covered"] = [];
  const uncovered: SpecCoverage["uncovered"] = [];
  for (const ac of acs) {
    const keys = refsByAnchor.get(ac.anchor);
    if (keys?.length) covered.push({ anchor: ac.anchor, text: ac.text, task_keys: [...keys].sort(byKey) });
    else uncovered.push({ anchor: ac.anchor, text: ac.text });
  }

  return {
    covered,
    uncovered,
    tasks_without_refs: active
      .filter((t) => t.refs.length === 0)
      .map((t) => ({ id: t.id, key: t.key, title: t.title }))
      .sort((a, b) => byKey(a.key, b.key)),
    deprecated_refs: active
      .flatMap((t) => [...new Set(t.refs)].filter((r) => deprecated.has(r)).map((anchor) => ({ task_key: t.key, anchor })))
      .sort((a, b) => byKey(a.task_key, b.task_key) || byAnchor(a, b)),
  };
}

/** `warnings.uncovered_acs` (D-29). */
export function uncoveredAcKeysOf(coverage: SpecCoverage): string[] {
  return coverage.uncovered.map((u) => u.anchor);
}
