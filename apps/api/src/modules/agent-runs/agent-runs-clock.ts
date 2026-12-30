/**
 * Injectable application clock (ALY ingest D-07): receive time, silence and every time window of the ingest path
 * read "now" here, never the client's `at`, so boundaries are testable with a fake clock.
 */
export interface AgentRunsClock {
  now(): Date;
}

export const AGENT_RUNS_CLOCK = Symbol("AGENT_RUNS_CLOCK");

export class SystemAgentRunsClock implements AgentRunsClock {
  now(): Date {
    return new Date();
  }
}
