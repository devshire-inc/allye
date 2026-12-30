/**
 * Safe error formatting for logs and rethrown errors (ALY-36 AC-32, NFR-02).
 *
 * Upstream error messages and bodies can quote memory content, prompts, raw
 * model output or tokens. This helper keeps ONLY the error class name and a
 * numeric HTTP status or a short alphanumeric code, and nothing else.
 */

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;
const SAFE_CODE = /^[A-Za-z0-9_]{1,40}$/;

export function describeErrorSafely(err: unknown): string {
  if (err === null || typeof err !== "object") {
    return "NonError";
  }
  const e = err as { name?: unknown; status?: unknown; statusCode?: unknown; code?: unknown };
  const ctor = (err as { constructor?: { name?: unknown } }).constructor?.name;
  const candidates = [ctor, e.name];
  const name =
    candidates.find(
      (n): n is string => typeof n === "string" && n !== "Object" && SAFE_NAME.test(n),
    ) ?? (err instanceof Error ? "Error" : "NonError");
  const parts = [name];
  const status = typeof e.status === "number" ? e.status : e.statusCode;
  if (typeof status === "number" && Number.isInteger(status)) {
    parts.push(`status=${status}`);
  }
  const code = e.code;
  if (
    (typeof code === "string" && SAFE_CODE.test(code)) ||
    (typeof code === "number" && Number.isInteger(code))
  ) {
    parts.push(`code=${code}`);
  }
  return parts.join(" ");
}

/**
 * An error safe to propagate: fixed message, no `cause`, and the numeric
 * status kept so callers can still tell a 429 from other failures.
 */
export class SafeUpstreamError extends Error {
  readonly status?: number;

  constructor(public readonly operation: string, source: unknown) {
    super(`${operation} failed (${describeErrorSafely(source)})`);
    this.name = "SafeUpstreamError";
    const s = (source as { status?: unknown } | null)?.status;
    if (typeof s === "number" && Number.isInteger(s)) {
      this.status = s;
    }
  }
}
