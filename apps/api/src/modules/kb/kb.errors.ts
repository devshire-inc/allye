import { HttpException, ServiceUnavailableException } from "@nestjs/common";
import { KB_CONTENT_RULES } from "./content-guard/index.js";
import { KB_ERROR_CODES } from "./kb.contract.js";
import type { KbErrorCode } from "./kb.contract.js";

/**
 * Knowledge base domain errors (ALY-42 D-04, AC-35). The global filter already returns the response
 * object of any HttpException below 500 untouched under `error.message`, so the client receives
 * `{ code, message, details? }` as for the other domain modules.
 *
 * Messages are English, actionable and fixed per code or rule (D-04: the kb layer follows the
 * projects module, which also ships English domain messages instead of i18n keys). They NEVER
 * contain page content, titles, heading paths, filenames, ids or any value taken from the request
 * (AC-35, NFR-03): `details` carries only rule names, limit names, counters and, for the two 409
 * errors, the page's current content (which the caller is already allowed to read).
 */
export { KB_ERROR_CODES };
export type { KbErrorCode };

export const KB_ERROR_STATUS: Readonly<Record<KbErrorCode, number>> = {
  KB_FORBIDDEN: 403,
  KB_NOT_FOUND: 404,
  KB_BLOCK_CONFLICT: 409,
  KB_STALE_REVISION: 409,
  KB_LIMIT_EXCEEDED: 422,
  KB_INVALID_CONTENT: 422,
};

export interface KbErrorBody {
  code: KbErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface KbDomainErrorOptions {
  details?: Record<string, unknown>;
  /** Only `KB_LIMIT_EXCEEDED` may answer 429 (rate limits) instead of its default 422. */
  status?: 422 | 429;
  /** Allowlisted by the global filter: only a numeric-seconds `Retry-After` on a 429/503. */
  headers?: Record<string, string>;
}

export class KbDomainError extends HttpException {
  readonly code: KbErrorCode;
  readonly headers?: Record<string, string>;

  constructor(code: KbErrorCode, message: string, options: KbDomainErrorOptions = {}) {
    const status = options.status ?? KB_ERROR_STATUS[code];
    if (options.status !== undefined && !(code === "KB_LIMIT_EXCEEDED" && (status === 422 || status === 429))) {
      throw new Error(`status ${status} is not allowed for ${code}`);
    }
    const body: KbErrorBody = options.details === undefined ? { code, message } : { code, message, details: options.details };
    super(body, status);
    this.code = code;
    if (options.headers) this.headers = options.headers;
  }
}

/** One body for every cause (unknown, malformed, unreadable, other tenant, other user's personal page): no id echoed. */
export function kbNotFound(): KbDomainError {
  return new KbDomainError("KB_NOT_FOUND", "The requested knowledge base resource was not found.");
}

export function kbForbidden(message = "You can read this resource but you do not have the right to change it."): KbDomainError {
  return new KbDomainError("KB_FORBIDDEN", message);
}

/** `limit` names the cap (the registry KB_LIMIT_NAME_LIST of kb.contract.ts: content_size, title_length, depth, children_per_parent, pages_per_space, saves_per_minute, ...). */
export function kbLimitExceeded(
  limit: string,
  options: { hint?: string; status?: 422 | 429; details?: Record<string, unknown>; headers?: Record<string, string> } = {},
): KbDomainError {
  const hint = options.hint ? ` ${options.hint}` : "";
  return new KbDomainError("KB_LIMIT_EXCEEDED", `The limit "${limit}" was exceeded.${hint}`, {
    status: options.status,
    headers: options.headers,
    details: { ...(options.details ?? {}), limit },
  });
}

export function kbInvalidContent(rule: string, hint?: string): KbDomainError {
  return new KbDomainError(
    "KB_INVALID_CONTENT",
    `The content was rejected by the rule "${rule}".${hint ? ` ${hint}` : ""}`,
    { details: { rule } },
  );
}

export interface KbStaleDetails {
  revision: number;
  content_md: string;
  content_sha256?: string;
}

/** 409: the base is stale and could not be merged; the current content and revision become the new base. */
export function kbStaleRevision(details: KbStaleDetails): KbDomainError {
  return new KbDomainError(
    "KB_STALE_REVISION",
    "The page changed since you loaded it. Reload the current content and apply your change to it.",
    { details: { ...details } },
  );
}

export interface KbBlockConflictDetails {
  revision: number;
  content_md: string;
  content_sha256?: string;
  conflicts: Array<{ base_index: number; mine: string | null; theirs: string | null; kind: string }>;
}

export function kbBlockConflict(details: KbBlockConflictDetails): KbDomainError {
  return new KbDomainError(
    "KB_BLOCK_CONFLICT",
    "The same block was changed on both sides. Resolve the listed conflicts against the current content and save again.",
    { details: { ...details } },
  );
}

/** Rules of the content guard that are capacity limits, not content violations. */
const COMPLEXITY_RULES = new Set(["limit.content_complexity", "limit.content_size"]);
const KNOWN_RULES = new Set<string>(KB_CONTENT_RULES);

const RULE_HINTS: ReadonlyArray<[RegExp, string]> = [
  [/^secret\./, "Remove the credential and save again."],
  [/(invisible_character|variation_selector|zero_width|bidi_control|joiner_run)$/, "Remove the hidden character and save again."],
  [/tag_character$/, "Remove the hidden tag characters and save again."],
  [/^content\.(html_|image_target|link_target)/, "Use plain Markdown, kb-attachment: images and allowed link targets only."],
  [/^content\.(unused|duplicate)_reference$/, "Remove the unused or duplicated link reference definition."],
];

function hintFor(rule: string): string | undefined {
  return RULE_HINTS.find(([pattern]) => pattern.test(rule))?.[1];
}

/**
 * Maps a content-guard rule to its HTTP answer (consumer contract of content-guard/markdown.ts).
 * Never echoes the content; an unknown rule name is not echoed either.
 *  - limit.content_busy        -> 429 KB_LIMIT_EXCEEDED naming the validation-pool limit, with Retry-After
 *  - limit.content_unavailable -> 503 (not a content limit, no kb code), with Retry-After
 *  - limit.content_complexity / limit.content_size -> 422 KB_LIMIT_EXCEEDED
 *  - every other rule          -> 422 KB_INVALID_CONTENT naming the rule
 */
export function fromContentViolation(rule: string): HttpException {
  if (rule === "limit.content_busy") {
    return kbLimitExceeded("content_validation_concurrency", {
      status: 429,
      hint: "Too many documents are being validated right now. Retry shortly.",
      headers: { "Retry-After": "2" },
      details: { rule },
    });
  }
  if (rule === "limit.content_unavailable") {
    const err = new ServiceUnavailableException("Content validation is temporarily unavailable. Retry shortly.");
    (err as ServiceUnavailableException & { headers?: Record<string, string> }).headers = { "Retry-After": "5" };
    return err;
  }
  if (COMPLEXITY_RULES.has(rule)) {
    return kbLimitExceeded(rule === "limit.content_size" ? "content_size" : "content_complexity", {
      hint: "Split or shorten the content and save again.",
      details: { rule },
    });
  }
  if (!KNOWN_RULES.has(rule)) {
    return new KbDomainError("KB_INVALID_CONTENT", "The content was rejected by the content rules.", {
      details: { rule: "content.invalid_input" },
    });
  }
  return kbInvalidContent(rule, hintFor(rule));
}
