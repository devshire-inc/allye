/*
 * Answers of the API that differ from the one the authorization matrix expects, without a weakness behind them
 * (ALY-95 D-03, AC-01): the caller still learns and changes nothing, only the status or the text is another one.
 * A case calls `expectKnownGap(gap, response)`, which fails in both directions: when the answer is not the pinned
 * one, and when it is the expected one (delete the entry, the case then runs the normal check).
 * A real weakness is never listed here: fix it.
 */

export type KnownGapSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';

export interface KnownGap {
  /** Stable id, referenced by the case table and the fix spec. */
  id: string;
  /** Finding class (catalog id of the security research, e.g. C01 BOLA). */
  class: string;
  severity: KnownGapSeverity;
  /** `METHOD /api/path` of the route as the matrix calls it. */
  route: string;
  /** Secure behavior the spec requires (what a non-existent id answers). */
  expectedStatus: number;
  expectedErrorKey: string;
  /** What the code answers today for the offending request. */
  observedStatus: number;
  observedErrorKey: string;
  /**
   * True when the foreign-object response equals the response for a random non-existent id (only the status
   * differs from the spec), false (default) when the two differ, i.e. an existence oracle.
   */
  indistinguishable?: boolean;
  /** Provenance of the pin and where the behavior comes from. */
  derivedFrom: string;
  note?: string;
}

/** Minimal response shape (supertest `Response` satisfies it). */
export interface GapResponse {
  status: number;
  body: unknown;
}

/**
 * The error key of an error response, `<unknown>` when the body is not an error envelope. The global filter puts
 * the exception response under `error.message`: domain errors are `{ code, message }` (key = code), Nest
 * built-ins thrown with a string are `{ message, error, statusCode }` (key = message), and a bare string is its
 * own key.
 */
export function errorKeyOf(body: unknown): string {
  const error = (body as { error?: { message?: unknown } } | null | undefined)?.error;
  const message = error?.message;
  if (typeof message === 'string') return message;
  if (message && typeof message === 'object') {
    const { code, message: text } = message as { code?: unknown; message?: unknown };
    if (typeof code === 'string') return code;
    if (typeof text === 'string') return text;
  }
  return '<unknown>';
}

/**
 * Fails when the response deviates from the pin or when it equals the secure expectation (the gap is gone).
 * Throws a plain Error so it reads the same inside and outside a jest `expect`.
 */
export function expectKnownGap(gap: KnownGap, response: GapResponse): void {
  const status = response.status;
  const key = errorKeyOf(response.body);
  if (status === gap.expectedStatus && key === gap.expectedErrorKey) {
    throw new Error(
      `known gap ${gap.id} (${gap.route}) no longer reproduces: got the secure ${status} "${key}". ` +
        `Remove the entry from KNOWN_GAPS so the case runs the normal parity check.`,
    );
  }
  if (status !== gap.observedStatus || key !== gap.observedErrorKey) {
    throw new Error(
      `known gap ${gap.id} (${gap.route}) deviates from its pin: expected ${gap.observedStatus} "${gap.observedErrorKey}" ` +
        `(secure would be ${gap.expectedStatus} "${gap.expectedErrorKey}"), got ${status} "${key}".`,
    );
  }
}

export const KNOWN_GAPS: KnownGap[] = [
  {
    id: 'GAP-ACCESS-GROUPS-PATCH-400',
    class: 'C01',
    severity: 'INFO',
    route: 'PATCH /api/access-groups/:id',
    expectedStatus: 404,
    expectedErrorKey: 'Access group not found',
    observedStatus: 400,
    observedErrorKey: 'Error updating access group',
    indistinguishable: true,
    derivedFrom:
      'derived-from-code, confirm in CI: access-groups.repository.ts update() throws a plain Error when the group is ' +
      'not in the tenant and access-groups.service.ts update() maps EVERY error to BadRequestException' +
      '(i18n "access_groups.update_error"): a foreign group and a missing group both answer 400, so there is no ' +
      'oracle, only a status that is not the 404 the spec asks for.',
    note: 'The message of a translated error is its en-US text (ALY-306), so the pin holds the sentence.',
  },
];

export function knownGapFor(route: string): KnownGap | undefined {
  return KNOWN_GAPS.find((gap) => gap.route === route);
}
