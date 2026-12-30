import {
  LIVE_EVENT_NAMES,
  MAX_ENVELOPE_BYTES,
  parseEnvelope,
  serializeEnvelope,
  type LiveEnvelope,
} from "../../../../modules/live/live-envelope.js";

const T = "11111111-1111-4111-8111-111111111111";
const U = "22222222-2222-4222-8222-222222222222";
const valid = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, tenantId: T, userId: U, event: "live.run.updated", data: { id: "x" }, ...over });

describe("parseEnvelope", () => {
  it("accepts a strict envelope for every allowed event", () => {
    for (const event of LIVE_EVENT_NAMES) {
      const r = parseEnvelope(valid({ event }));
      expect(r).toEqual({ ok: true, envelope: { v: 1, tenantId: T, userId: U, event, data: { id: "x" } } });
    }
    expect([...LIVE_EVENT_NAMES].sort()).toEqual(
      ["live.event", "live.resync", "live.run.ended", "live.run.updated", "live.spec.progress", "live.subagent.updated", "live.tool", "request"].sort(),
    );
  });

  it.each([
    ["non-JSON", "not json{", "not_json"],
    ["JSON array", "[]", "bad_shape"],
    ["JSON null", "null", "bad_shape"],
    ["extra key", valid({ extra: 1 }), "bad_shape"],
    ["version 2", valid({ v: 2 }), "bad_version"],
    ["version string", valid({ v: "1" }), "bad_version"],
    ["non-UUID tenant", valid({ tenantId: "abc" }), "bad_id"],
    ["non-UUID user", valid({ userId: "../../x" }), "bad_id"],
    ["non-string id", valid({ userId: 5 }), "bad_id"],
    ["unknown event", valid({ event: "task.status_changed" }), "unknown_event"],
    ["array data", valid({ data: [] }), "bad_data"],
    ["null data", valid({ data: null }), "bad_data"],
    ["string data", valid({ data: "x" }), "bad_data"],
  ])("drops %s", (_n, raw, reason) => {
    expect(parseEnvelope(raw)).toEqual({ ok: false, reason });
  });

  it.each(["__proto__", "constructor", "prototype"])("drops data with a top-level %s key", (k) => {
    const raw = `{"v":1,"tenantId":"${T}","userId":"${U}","event":"live.event","data":{"${k}":{"x":1}}}`;
    expect(parseEnvelope(raw)).toEqual({ ok: false, reason: "bad_data" });
  });

  it("drops a missing key", () => {
    const o = JSON.parse(valid());
    delete o.data;
    expect(parseEnvelope(JSON.stringify(o))).toEqual({ ok: false, reason: "bad_shape" });
  });

  it("drops an envelope above the byte limit", () => {
    expect(parseEnvelope(valid({ data: { s: "a".repeat(MAX_ENVELOPE_BYTES) } }))).toEqual({ ok: false, reason: "oversize" });
  });
});

describe("ALY-216 AC-09: live.tool", () => {
  it("is a known event name and a full-size live.tool envelope stays far within the byte limit (NFR-02)", () => {
    const data = {
      runId: "33333333-3333-4333-8333-333333333333",
      subagentId: "44444444-4444-4444-8444-444444444444",
      tool: `allye:${"a".repeat(40)}`,
      activity: null,
      at: "2026-10-23T12:00:00.123456789Z",
    };
    const { payload, oversize } = serializeEnvelope({ v: 1, tenantId: T, userId: U, event: "live.tool", data });
    expect(oversize).toBe(false);
    expect(Buffer.byteLength(payload, "utf8")).toBeLessThan(400);
    expect(parseEnvelope(payload)).toEqual({ ok: true, envelope: { v: 1, tenantId: T, userId: U, event: "live.tool", data } });
  });
});

describe("serializeEnvelope", () => {
  const env: LiveEnvelope = { v: 1, tenantId: T, userId: U, event: "live.event", data: { a: 1 } };

  it("round-trips through parse", () => {
    const { payload, oversize } = serializeEnvelope(env);
    expect(oversize).toBe(false);
    expect(parseEnvelope(payload)).toEqual({ ok: true, envelope: env });
  });

  it("replaces an envelope above 7,500 UTF-8 bytes with live.resync for the same recipient", () => {
    // multi-byte chars: string length is under the limit, byte length is over
    const big = { ...env, data: { s: "é".repeat(4000) } };
    expect(JSON.stringify(big).length).toBeLessThan(MAX_ENVELOPE_BYTES);
    const { payload, oversize } = serializeEnvelope(big);
    expect(oversize).toBe(true);
    expect(JSON.parse(payload)).toEqual({ v: 1, tenantId: T, userId: U, event: "live.resync", data: {} });
  });

  it("keeps an envelope of exactly 7,500 bytes", () => {
    const base = Buffer.byteLength(JSON.stringify({ ...env, data: { s: "" } }));
    const exact = { ...env, data: { s: "a".repeat(MAX_ENVELOPE_BYTES - base) } };
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(MAX_ENVELOPE_BYTES);
    expect(serializeEnvelope(exact).oversize).toBe(false);
  });

  describe("encoded bytes (ALY-257 AC-22, D-31)", () => {
    const FOUR_BYTE = "\u{1D49C}"; // MATHEMATICAL SCRIPT CAPITAL A: 4 UTF-8 bytes, 2 UTF-16 units
    const text = FOUR_BYTE.repeat(140);

    it("keeps a subagent push with 140 four-byte code points in desc and summary within the limit", () => {
      const data = { runId: "r", subagent: { id: "s", desc: text, summary: text, tool: null } };
      const { payload, oversize } = serializeEnvelope({ v: 1, tenantId: T, userId: U, event: "live.subagent.updated", data });
      expect(oversize).toBe(false);
      expect(Buffer.byteLength(payload, "utf8")).toBeGreaterThan(1100);
      expect(Buffer.byteLength(payload, "utf8")).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
      expect(parseEnvelope(payload).ok).toBe(true);
    });

    it("measures bytes, not UTF-16 length: a payload with fewer than 7,500 units but more bytes is a resync", () => {
      const data = { events: Array.from({ length: 14 }, () => ({ desc: text })) };
      const raw = JSON.stringify({ v: 1, tenantId: T, userId: U, event: "live.event", data });
      expect(raw.length).toBeLessThan(MAX_ENVELOPE_BYTES);
      expect(Buffer.byteLength(raw, "utf8")).toBeGreaterThan(MAX_ENVELOPE_BYTES);
      const { payload, oversize } = serializeEnvelope({ v: 1, tenantId: T, userId: U, event: "live.event", data });
      expect(oversize).toBe(true);
      expect(JSON.parse(payload)).toMatchObject({ event: "live.resync", data: {} });
      expect(parseEnvelope(raw)).toEqual({ ok: false, reason: "oversize" });
    });
  });
});
