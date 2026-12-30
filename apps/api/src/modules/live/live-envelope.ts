/**
 * Strict bus envelope {v, tenantId, userId, event, data} (ALY-202 BR-13, D-12).
 * Pure: parse validates a received notification, serialize builds an outgoing one.
 */

export const LIVE_EVENT_NAMES = [
  "live.run.updated",
  "live.run.ended",
  "live.subagent.updated",
  "live.event",
  "live.spec.progress",
  "live.resync",
  /** ALY-216 D-01: ephemeral tool label of a run or subagent, owner only. */
  "live.tool",
  /** ALY-268 D-02: a live request of the owner (created or changed state); hash, nonce and texts, owner stream only. */
  "request",
] as const;

export type LiveEventName = (typeof LIVE_EVENT_NAMES)[number];

/** Whole envelope, UTF-8 bytes. Postgres NOTIFY payloads are limited to 8,000 bytes. */
export const MAX_ENVELOPE_BYTES = 7500;

export interface LiveEnvelope {
  v: 1;
  tenantId: string;
  userId: string;
  event: LiveEventName;
  data: Record<string, unknown>;
}

export type EnvelopeDropReason =
  | "not_json"
  | "bad_shape"
  | "bad_version"
  | "bad_id"
  | "unknown_event"
  | "bad_data"
  | "oversize";

export type ParsedEnvelope = { ok: true; envelope: LiveEnvelope } | { ok: false; reason: EnvelopeDropReason };

const KEYS = ["data", "event", "tenantId", "userId", "v"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Top-level keys that could poison a prototype if the data is ever merged. */
const FORBIDDEN_DATA_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const EVENTS: ReadonlySet<string> = new Set(LIVE_EVENT_NAMES);

export function parseEnvelope(raw: string): ParsedEnvelope {
  if (Buffer.byteLength(raw, "utf8") > MAX_ENVELOPE_BYTES) return { ok: false, reason: "oversize" };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "not_json" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, reason: "bad_shape" };
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o).sort();
  if (keys.length !== KEYS.length || keys.some((k, i) => k !== KEYS[i])) return { ok: false, reason: "bad_shape" };
  if (o.v !== 1) return { ok: false, reason: "bad_version" };
  if (typeof o.tenantId !== "string" || !UUID.test(o.tenantId) || typeof o.userId !== "string" || !UUID.test(o.userId)) {
    return { ok: false, reason: "bad_id" };
  }
  if (typeof o.event !== "string" || !EVENTS.has(o.event)) return { ok: false, reason: "unknown_event" };
  if (typeof o.data !== "object" || o.data === null || Array.isArray(o.data)) return { ok: false, reason: "bad_data" };
  if (Object.keys(o.data).some((k) => FORBIDDEN_DATA_KEYS.has(k))) return { ok: false, reason: "bad_data" };
  return {
    ok: true,
    envelope: {
      v: 1,
      tenantId: o.tenantId,
      userId: o.userId,
      event: o.event as LiveEventName,
      data: o.data as Record<string, unknown>,
    },
  };
}

/** Serializes; above the byte limit the envelope is replaced by `live.resync` for the same recipient. */
export function serializeEnvelope(envelope: LiveEnvelope): { payload: string; oversize: boolean } {
  const payload = JSON.stringify(envelope);
  if (Buffer.byteLength(payload, "utf8") <= MAX_ENVELOPE_BYTES) return { payload, oversize: false };
  const resync: LiveEnvelope = { v: 1, tenantId: envelope.tenantId, userId: envelope.userId, event: "live.resync", data: {} };
  return { payload: JSON.stringify(resync), oversize: true };
}
