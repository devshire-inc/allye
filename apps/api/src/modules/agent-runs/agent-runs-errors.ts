import { HttpException, HttpStatus } from "@nestjs/common";

/**
 * Error codes of the agent runs ingest. Every body is `{ code, message }` (the shape of the hook credential
 * errors); messages are fixed and never carry a token, hash, key or value.
 */
export const AGENT_RUN_ERRORS = {
  AGENT_RUN_LIMIT: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message: "This account has reached the limit of agent sessions it can report.",
  },
  PAYLOAD_TOO_LARGE: {
    status: HttpStatus.PAYLOAD_TOO_LARGE,
    message: "The request body is larger than this route accepts.",
  },
} as const;

export type AgentRunErrorCode = keyof typeof AGENT_RUN_ERRORS;

export class AgentRunError extends HttpException {
  readonly code: AgentRunErrorCode;

  constructor(code: AgentRunErrorCode) {
    super({ code, message: AGENT_RUN_ERRORS[code].message }, AGENT_RUN_ERRORS[code].status);
    this.code = code;
  }
}

export function payloadTooLarge(): AgentRunError {
  return new AgentRunError("PAYLOAD_TOO_LARGE");
}

export function agentRunLimit(): AgentRunError {
  return new AgentRunError("AGENT_RUN_LIMIT");
}
