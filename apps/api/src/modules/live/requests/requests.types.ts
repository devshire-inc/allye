/**
 * The D-02 wire types, defined once (ALY-268.3) for the later slices: the request list item, the `request` event, the wait
 * result, the error bodies and the VAPID key. Schema tests (AC-23) pin them: a missing or extra field fails.
 */
import { LIVE_REQUEST_STATES } from "../infrastructure/live-requests.repository.js";
import type { LiveRequestKind, LiveRequestRisk, LiveRequestState } from "../infrastructure/live-requests.repository.js";

export type { LiveRequestKind, LiveRequestRisk, LiveRequestState };

export interface LiveQuestionOption {
  label: string;
  description?: string;
}

export interface LiveQuestion {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: LiveQuestionOption[];
}

/** POST /requests answer. */
export interface OpenRequestResult {
  id: string;
  expiresAt: string;
  answerable: boolean;
  /** true when this call inserted the row, false when it joined the pending row of the same key and hash (ALY-289 D-03). */
  created: boolean;
}

/** POST /requests/:id/ack and /cancel answer: the state the request is in after the call. */
export interface LiveRequestStateResult {
  id: string;
  state: LiveRequestState;
}

/** One entry of `GET /runs/:id/requests` `audit`. */
export interface LiveRequestAuditItem {
  event: string;
  at: string;
  actor: string;
  /** The client kind stored with the audit row (`plugin`, `interactive`), null when none (ALY-268.15). */
  clientKind: string | null;
  device: string | null;
  latencyMs: number | null;
}

/** One offered option on the owner read. */
export interface LiveRequestOptionItem {
  id: string;
  label: string;
  scope: string;
}

/** One entry of `GET /runs/:id/requests` `requests`. `nonce` and `hash` only while pending (same condition); never inside `audit`. */
export interface LiveRequestListItem {
  id: string;
  kind: LiveRequestKind;
  tool: string;
  phrase: string | null;
  questions: LiveQuestion[] | null;
  risk: LiveRequestRisk;
  state: LiveRequestState;
  answerable: boolean;
  expiresAt: string;
  createdAt: string;
  /** ALY-289 D-03: the offered options, label and scope from the API table; null unless pending, answerable and Detailed Live is on. */
  options: LiveRequestOptionItem[] | null;
  optionsPartial: boolean;
  hash?: string;
  nonce?: string;
  decision: { summary: string | null; option?: { id: string; label: string; scope: string } };
  audit: LiveRequestAuditItem[];
}

/** The owner's stream `request` event. */
export interface LiveRequestEvent {
  id: string;
  runId: string;
  state: LiveRequestState;
  expiresAt: string;
  answerable: boolean;
  kind: LiveRequestKind;
  tool: string;
  risk: LiveRequestRisk;
  phrase?: string;
  questions?: LiveQuestion[];
  hash?: string;
  nonce?: string;
}

export type LiveWaitStatus = "pending" | "answered" | "terminal" | "expired";

/** The decision as the plugin receives it from `wait`. */
export type LiveWaitDecision =
  | { behavior: "allow" | "deny"; option?: string; message?: string }
  | { answers: Array<{ q: number; picks: number[]; other?: string }> };

export interface LiveWaitResult {
  status: LiveWaitStatus;
  reason?: string;
  decision?: LiveWaitDecision;
}

export interface LiveErrorBody {
  code: string;
  message: string;
  retryAfter?: number;
}

/** 409 already_answered. */
export interface LiveAlreadyAnsweredBody extends LiveErrorBody {
  code: "already_answered";
  by: "terminal" | "allye";
}

export interface LiveVapidKey {
  key: string;
}

/** Published (no texts, no hash, no nonce) when a request changes state after the open: the D-02 event without its pending-only fields. */
export type LiveRequestStateChange = Omit<LiveRequestEvent, "phrase" | "questions" | "hash" | "nonce">;

/** The owner read: `GET /runs/:id/requests` answer. */
export interface LiveRequestListResult {
  requests: LiveRequestListItem[];
}

/**
 * The D-02 wire shapes as explicit schema objects (ALY-268.8, AC-23). Each entry lists every field a body may carry, its type tag
 * and whether it is required; `wireShapeViolations` reports a missing required field, an extra field and a wrong type, so a schema
 * test fails on any drift. No library: the schemas are plain data that the api-reference and the tests share.
 */
export type WireTypeTag = "string" | "number" | "boolean" | "string|null" | "number|null" | "array" | "array|null" | "object";
export interface WireField {
  type: WireTypeTag;
  required: boolean;
  /** When set, the value must be one of these (a wrong enum value fails like a wrong type). */
  values?: readonly string[];
  /** When set, every element of an array value must be exactly this shape (nested; a missing or extra field fails). */
  items?: WireShape;
}
export type WireShape = Readonly<Record<string, WireField>>;

const req = (type: WireTypeTag): WireField => ({ type, required: true });
const opt = (type: WireTypeTag): WireField => ({ type, required: false });
const arrayOf = (items: WireShape, nullable = false): WireField => ({ type: nullable ? "array|null" : "array", required: true, items });
const oneOf = (values: readonly string[]): WireField => ({ type: "string", required: true, values });

const KINDS = ["question", "permission"] as const satisfies readonly LiveRequestKind[];
const RISKS = ["normal", "high"] as const satisfies readonly LiveRequestRisk[];
const STATES: readonly LiveRequestState[] = LIVE_REQUEST_STATES;
const WAIT_STATUSES = ["pending", "answered", "terminal", "expired"] as const satisfies readonly LiveWaitStatus[];

export const LIVE_WIRE_SHAPES = {
  openResult: { id: req("string"), expiresAt: req("string"), answerable: req("boolean"), created: req("boolean") },
  stateResult: { id: req("string"), state: oneOf(STATES) },
  requestListItem: {
    id: req("string"),
    kind: oneOf(KINDS),
    tool: req("string"),
    phrase: req("string|null"),
    questions: req("array|null"),
    risk: oneOf(RISKS),
    state: oneOf(STATES),
    answerable: req("boolean"),
    expiresAt: req("string"),
    createdAt: req("string"),
    options: arrayOf({ id: req("string"), label: req("string"), scope: req("string") }, true),
    optionsPartial: req("boolean"),
    hash: opt("string"),
    nonce: opt("string"),
    decision: req("object"),
    audit: req("array"),
  },
  decisionSummary: { summary: req("string|null"), option: opt("object") },
  decisionOption: { id: req("string"), label: req("string"), scope: req("string") },
  waitPermissionDecision: { behavior: oneOf(["allow", "deny"]), option: opt("string"), message: opt("string") },
  auditItem: { event: req("string"), at: req("string"), actor: req("string"), clientKind: req("string|null"), device: req("string|null"), latencyMs: req("number|null") },
  requestEvent: {
    id: req("string"),
    runId: req("string"),
    state: oneOf(STATES),
    expiresAt: req("string"),
    answerable: req("boolean"),
    kind: oneOf(KINDS),
    tool: req("string"),
    risk: oneOf(RISKS),
    phrase: opt("string"),
    questions: opt("array"),
    hash: opt("string"),
    nonce: opt("string"),
  },
  waitResult: { status: oneOf(WAIT_STATUSES), reason: opt("string"), decision: opt("object") },
  errorBody: { code: req("string"), message: req("string"), retryAfter: opt("number") },
  alreadyAnsweredBody: { code: req("string"), message: req("string"), by: req("string") },
  vapidKey: { key: req("string") },
  /** ALY-274 D-01 (AC-12): the decrypted push message, exactly these two fields. */
  pushPayload: { url: req("string"), tag: req("string") },
} as const satisfies Record<string, WireShape>;

export type LiveWireShapeName = keyof typeof LIVE_WIRE_SHAPES;

function matchesTag(value: unknown, tag: WireTypeTag): boolean {
  return tag.split("|").some((part) => {
    if (part === "null") return value === null;
    if (part === "array") return Array.isArray(value);
    if (part === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
    return typeof value === part;
  });
}

/** Empty when `value` is exactly the shape: no missing required field, no field outside the shape, every present field typed. */
export function wireShapeViolations(value: unknown, shape: WireShape): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return ["not an object"];
  const out: string[] = [];
  const body = value as Record<string, unknown>;
  for (const key of Object.keys(body)) if (!Object.hasOwn(shape, key)) out.push(`extra field: ${key}`);
  for (const [key, field] of Object.entries(shape)) {
    if (!Object.hasOwn(body, key) || body[key] === undefined) {
      if (field.required) out.push(`missing field: ${key}`);
    } else if (!matchesTag(body[key], field.type)) out.push(`wrong type: ${key}`);
    else if (field.values && !field.values.includes(body[key] as string)) out.push(`wrong value: ${key}`);
    else if (field.items && Array.isArray(body[key])) {
      (body[key] as unknown[]).forEach((entry, i) => {
        for (const v of wireShapeViolations(entry, field.items as WireShape)) out.push(`${key}[${i}]: ${v}`);
      });
    }
  }
  return out;
}
