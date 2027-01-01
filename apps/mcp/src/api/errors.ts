/**
 * A sign-in, grant, permission or availability failure. It leaves the server as this HTTP status,
 * never as a tool result.
 */
export class McpHttpError extends Error {
  override readonly name = 'McpHttpError';
  readonly status: 401 | 403 | 503;
  readonly code: string;
  readonly requiredScope: string | undefined;
  readonly requestId: string | undefined;
  /** `false` only when the request certainly did not reach the API. Otherwise nobody may say that nothing was saved. */
  readonly reachedApi: false | undefined;
  /** The code that the API sent, when this error hides an unknown one. */
  readonly apiCode: string | undefined;

  constructor(
    status: 401 | 403 | 503,
    code: string,
    message: string,
    details: { requiredScope?: string; requestId?: string; reachedApi?: false | undefined; apiCode?: string | undefined } = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.requiredScope = details.requiredScope;
    this.requestId = details.requestId;
    this.reachedApi = details.reachedApi;
    this.apiCode = details.apiCode;
  }

  get retryable(): boolean {
    return this.status === 503;
  }
}

/** An error that the API explained: a tool answers with it. */
export class AllyeApiError extends Error {
  override readonly name = 'AllyeApiError';
  readonly status: number;
  readonly code: string | undefined;
  readonly apiMessage: string | undefined;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    message: string,
    status: number,
    answer: { code?: string | undefined; apiMessage?: string | undefined; details?: Readonly<Record<string, unknown>> } = {},
  ) {
    super(message);
    this.status = status;
    this.code = answer.code;
    this.apiMessage = answer.apiMessage;
    this.details = answer.details ?? {};
  }
}

export const PLAN_LIMIT_CODE = 'PLAN_LIMIT_REACHED';

/** The one explanation of a plan limit, for every tool: the sentence of the API, then what to do. */
export function explainPlanLimit(apiMessage: string | undefined): string {
  const sentence = apiMessage?.trim() || 'A plan limit was reached.';
  return (
    `Error (${PLAN_LIMIT_CODE}): ${sentence} Nothing was saved. Do not retry: tell the person that a plan limit was ` +
    'reached. Existing items can still be read and updated.'
  );
}
