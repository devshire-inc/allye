import { Injectable } from "@nestjs/common";

/**
 * D-05: what a committed ingest batch tells the live layer. Ids only; never content, token or session hash.
 * `ended` when the run transitioned to ended in the batch (including a run superseded by the open-run cap);
 * `run` for any other change of the run. Besides it, the ingest publishes one `subagent` change (with `subagentId`)
 * per subagent the batch created or changed and one `event` change (with `eventId`) per history row it wrote (ALY-212).
 * ALY-216 D-01: last, one `tool` change per (run, subagent) carrying the label and client `at` of the latest accepted
 * labelled tool / sub_tool event of the batch (`subagentId` is the server subagent UUID, omitted for the main session)
 * and, when valid, that event's activity phrase; never for a run that ended in the batch. Ephemeral: never stored, never an `eventId`.
 */
export type LiveChangeKind = "run" | "subagent" | "event" | "ended" | "tool";

export interface LiveChange {
  kind: LiveChangeKind;
  tenantId: string;
  userId: string;
  runId: string;
  subagentId?: string;
  /**
   * `tool` changes of a subagent only (ALY-262.7): the agent id (`client_agent_id`) and the step segment of the row named by
   * `subagentId`, so a client can join the push to the snapshot item and find the agent's previous segment.
   */
  agentKey?: string;
  segment?: number;
  eventId?: string;
  /** `tool` changes only: the label (AGENT_PATTERNS.tool) and the ISO-8601 UTC client time of its event. */
  tool?: string;
  at?: string;
  /**
   * `tool` changes only (ALY-216 D-04, D-13): the activity phrase of that same event, valid per
   * `isAgentActivity`, or absent / null when it carried none or an invalid one. Ephemeral: never stored or logged.
   */
  activity?: string | null;
  /**
   * `tool` changes only (ALY-262 AC-05, D-02): every activity phrase the batch accepted for that subagent, in order
   * (at most 50, already scrubbed by the service). Ephemeral: never stored or logged. Absent for the main session.
   */
  phrases?: Array<{ at: string; text: string; tu?: string }>;
}

/** The change port. The next spec rebinds LIVE_CHANGE_SINK to a real sink; ingest has no other live channel (BR-10). */
export interface LiveChangeSink {
  publish(change: LiveChange): void | Promise<void>;
}

export const LIVE_CHANGE_SINK = Symbol("LIVE_CHANGE_SINK");

/** Default binding: drops every change. */
@Injectable()
export class NoopLiveChangeSink implements LiveChangeSink {
  publish(_change: LiveChange): void {
    // intentionally empty
  }
}
