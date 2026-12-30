import type { LiveQuestion } from "./requests.types.js";
import { cleanAnswerText } from "./answer-text.js";
import { optionBehavior, optionWire } from "./options.js";
import { LiveRequestError } from "./requests.errors.js";

/** AC-08 caps. */
export const LIVE_DECISION_LIMITS = { message: 200, other: 500 } as const;

export interface ParsedDecision {
  /** What is stored as `live_requests.decision` (minus the fingerprint) and read by `wait`. */
  stored: Record<string, unknown>;
  /** Text-free summary for the audit row. */
  summary: string;
  /** Permission only: the chosen option and its scope, from the table (audit columns); absent for a question. */
  optionId?: string;
  optionScope?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/** Deterministic JSON (sorted keys) for the idempotency fingerprint. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Validates the decision against the stored request (BR-05, AC-08). Unknown keys (an "always", "remember", "updatedInput" or any
 * input edit) are refused: invalid_request for the decision object, invalid_answer for an answer object.
 */
export function parseDecision(
  kind: "permission" | "question",
  questions: unknown,
  raw: unknown,
  offered: readonly { id: string }[] = [],
): ParsedDecision {
  if (!isPlainObject(raw)) throw new LiveRequestError("invalid_request");
  return kind === "permission" ? parsePermission(raw, offered) : parseQuestion(questions, raw);
}

/**
 * ALY-289 D-03/D-23. The body is exactly one of `{option, message?}` or the legacy `{behavior, message?}`. Order: shape first
 * (400 invalid_request), then the offered check (403 option_not_offered). A legacy allow reads as `allow_once`, a legacy deny as `deny`.
 * The stored behavior always comes from the table (D-22: the audit summary stays allow|deny).
 */
function parsePermission(raw: Record<string, unknown>, offered: readonly { id: string }[]): ParsedDecision {
  for (const key of Object.keys(raw)) if (key !== "option" && key !== "behavior" && key !== "message") throw new LiveRequestError("invalid_request");
  const hasOption = raw.option !== undefined;
  const hasBehavior = raw.behavior !== undefined;
  if (hasOption === hasBehavior) throw new LiveRequestError("invalid_request");
  let id: string;
  if (hasOption) {
    if (typeof raw.option !== "string") throw new LiveRequestError("invalid_request");
    id = raw.option;
    if (raw.message !== undefined && id !== "deny") throw new LiveRequestError("invalid_request");
  } else {
    if (raw.behavior !== "allow" && raw.behavior !== "deny") throw new LiveRequestError("invalid_request");
    if (raw.behavior === "allow" && raw.message !== undefined) throw new LiveRequestError("invalid_request");
    id = raw.behavior === "allow" ? "allow_once" : "deny";
  }
  let message: string | undefined;
  if (raw.message !== undefined) {
    if (typeof raw.message !== "string") throw new LiveRequestError("invalid_request");
    const cleaned = cleanAnswerText(raw.message, LIVE_DECISION_LIMITS.message);
    if (cleaned === null) throw new LiveRequestError("invalid_request");
    if (cleaned !== "") message = cleaned;
  }
  const wire = optionWire(id);
  const behavior = optionBehavior(id);
  if (wire === null || behavior === null || !offered.some((o) => o.id === id)) throw new LiveRequestError("option_not_offered");
  const stored: Record<string, unknown> = { behavior, option: id };
  if (message !== undefined) stored.message = message;
  return { stored, summary: behavior, optionId: wire.id, optionScope: wire.scope };
}

function parseQuestion(questions: unknown, raw: Record<string, unknown>): ParsedDecision {
  for (const key of Object.keys(raw)) if (key !== "answers") throw new LiveRequestError("invalid_request");
  const asked = Array.isArray(questions) ? (questions as LiveQuestion[]) : [];
  if (asked.length === 0 || !Array.isArray(raw.answers) || raw.answers.length !== asked.length) throw new LiveRequestError("invalid_answer");
  const seen = new Set<number>();
  const answers: Array<{ q: number; picks: number[]; other?: string }> = [];
  for (const item of raw.answers as unknown[]) {
    if (!isPlainObject(item)) throw new LiveRequestError("invalid_answer");
    for (const key of Object.keys(item)) if (key !== "q" && key !== "picks" && key !== "other") throw new LiveRequestError("invalid_answer");
    const q = item.q;
    if (typeof q !== "number" || !Number.isInteger(q) || q < 0 || q >= asked.length || seen.has(q)) throw new LiveRequestError("invalid_answer");
    seen.add(q);
    const options = asked[q].options?.length ?? 0;
    if (!Array.isArray(item.picks) || item.picks.length > options) throw new LiveRequestError("invalid_answer");
    const picks: number[] = [];
    for (const pick of item.picks as unknown[]) {
      if (typeof pick !== "number" || !Number.isInteger(pick) || pick < 0 || pick >= options || picks.includes(pick)) throw new LiveRequestError("invalid_answer");
      picks.push(pick);
    }
    if (picks.length > 1 && asked[q].multiSelect !== true) throw new LiveRequestError("invalid_answer");
    const answer: { q: number; picks: number[]; other?: string } = { q, picks };
    if (item.other !== undefined) {
      if (typeof item.other !== "string") throw new LiveRequestError("invalid_answer");
      const other = cleanAnswerText(item.other, LIVE_DECISION_LIMITS.other);
      if (other === null) throw new LiveRequestError("invalid_answer");
      if (other !== "") answer.other = other;
    }
    // Every question is answered: a pick or a typed answer.
    if (picks.length === 0 && answer.other === undefined) throw new LiveRequestError("invalid_answer");
    answers.push(answer);
  }
  answers.sort((a, b) => a.q - b.q);
  return { stored: { answers }, summary: `answered ${answers.length} question${answers.length === 1 ? "" : "s"}` };
}
