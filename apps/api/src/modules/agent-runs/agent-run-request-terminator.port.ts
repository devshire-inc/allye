/**
 * ALY-268 D-01: the hook point through which the request layer (a later slice) learns that a command is over and its
 * open requests must end. The ingest calls it AFTER the batch commits, once per cause, with ids only. Optional binding:
 * the default is a no-op, so ingest works without a request layer. It must not throw into the ingest (a failure is logged).
 */
export type AgentRunTerminationReason = "cmd_end" | "stop" | "sub_stop" | "left_waiting_input" | "session_end";

export interface AgentRunRequestTerminator {
  /**
   * `tu` and `h` come from a `cmd_end` event only (the hook tool_use_id and the 64-hex request hash). `seq` is the event's
   * seq for `left_waiting_input` (a request ends only when its open came before it) and for `cmd_end` (an `h` match ends a
   * request only when seq is above the open's seq); `at` (the event's ISO time) is given for `cmd_end` only, as a second
   * "after the open" check against the request's creation time. `left_waiting_input` fires when the run was in waiting_input before the event and the
   * event's state is not; it can accompany `stop` / `session_end` for the same event.
   */
  terminate(runId: string, reason: AgentRunTerminationReason, tu?: string, h?: string, seq?: number, at?: string): void | Promise<void>;
}

export const AGENT_RUN_REQUEST_TERMINATOR = Symbol("AGENT_RUN_REQUEST_TERMINATOR");

/** Default binding: does nothing. */
export class NoopAgentRunRequestTerminator implements AgentRunRequestTerminator {
  terminate(): void {
    // intentionally empty
  }
}
