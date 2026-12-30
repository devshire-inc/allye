/**
 * Pure Live rules (ALY-202.1): attention [BR-03], stale [BR-04], window [BR-05].
 * Gates and subagent outcomes are self-reported and are never read here [BR-14].
 */

export const STALE_AFTER_MS = 5 * 60_000;
export const WINDOW_AFTER_END_MS = 15 * 60_000;
export const MAX_ENDED_SUBAGENTS = 3;

export type Attention = "needs_you" | "error" | "blocked";

export interface AttentionInput {
  role: "bridge" | "session";
  state: string;
  /** The run is bound to a spec the caller may read. */
  specBound: boolean;
  hasBlockedTask: boolean;
  hasRunningSubagent: boolean;
}

export interface AttentionResult {
  attention: Attention | null;
  noteCode: "frontier_blocked" | null;
}

export function computeAttention(input: AttentionInput): AttentionResult {
  if (input.state === "waiting_input") return { attention: "needs_you", noteCode: null };
  if (input.state === "error") return { attention: "error", noteCode: null };
  if (
    input.role === "bridge" &&
    input.state === "idle" &&
    input.specBound &&
    input.hasBlockedTask &&
    !input.hasRunningSubagent
  ) {
    return { attention: "blocked", noteCode: "frontier_blocked" };
  }
  return { attention: null, noteCode: null };
}

export function computeStale(run: { state: string; lastEventAt: Date }, now: Date): boolean {
  if (run.state !== "working" && run.state !== "started") return false;
  return now.getTime() - run.lastEventAt.getTime() >= STALE_AFTER_MS;
}

export interface WindowRun {
  id: string;
  endedAt: Date | null;
}

/** Open runs plus runs ended within the last 15 minutes (inclusive). */
export function selectWindow<T extends { endedAt: Date | null }>(runs: T[], now: Date): T[] {
  return runs.filter(
    (run) => run.endedAt === null || now.getTime() - run.endedAt.getTime() <= WINDOW_AFTER_END_MS,
  );
}

export interface WindowSubagent {
  id: string;
  state: "running" | "ended" | "lost";
  endedAt: Date | null;
}

/**
 * Running subagents plus the last 3 finished ones (ended or lost), in input order.
 * `returnedCount` counts every finished subagent, uncapped.
 */
export function selectSubagents<T extends { state: string; endedAt: Date | null }>(
  subagents: T[],
): { subagents: T[]; returnedCount: number } {
  const finished = subagents.filter((s) => s.state !== "running");
  const keep = new Set(
    [...finished]
      .sort((a, b) => (b.endedAt?.getTime() ?? 0) - (a.endedAt?.getTime() ?? 0))
      .slice(0, MAX_ENDED_SUBAGENTS),
  );
  return {
    subagents: subagents.filter((s) => s.state === "running" || keep.has(s)),
    returnedCount: finished.length,
  };
}
