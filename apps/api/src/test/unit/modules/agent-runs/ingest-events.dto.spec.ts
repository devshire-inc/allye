import { BadRequestException } from "@nestjs/common";
import { getIngestRejections, IngestEventsDto } from "../../../../modules/agent-runs/dto/ingest-events.dto.js";
import { createIngestValidationPipe } from "../../../../modules/agent-runs/dto/ingest-validation.pipe.js";

const HASH = "a".repeat(64);
const MARK = "HOSTILE_MARKER_9f3c";

function event(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { seq: 1, at: "2026-10-23T12:00:00.000Z", type: "tool", tool: "Bash", ...over };
}
function body(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { client: { kind: "claude-code" }, session: { hash: HASH }, events: [event()], ...over };
}

const pipe = createIngestValidationPipe();

async function run(value: unknown): Promise<unknown> {
  return await pipe.transform(value);
}
async function refusal(value: unknown): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  try {
    await run(value);
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestException);
    const ex = e as BadRequestException;
    const b = ex.getResponse() as Record<string, unknown>;
    return { status: ex.getStatus(), body: b, text: JSON.stringify(b) + ex.message + String((ex as Error).stack) };
  }
  throw new Error("expected refusal");
}
function fields(b: Record<string, unknown>): { field: string; constraints: string[]; messages: string[] }[] {
  return (b.details as { fields: { field: string; constraints: string[]; messages: string[] }[] }).fields;
}

describe("ingest events DTO (D-01, BR-01, AC-02)", () => {
  describe("valid shapes", () => {
    it("accepts a minimal body", async () => {
      await expect(run(body())).resolves.toBeInstanceOf(IngestEventsDto);
    });

    it("accepts a full event of every optional field", async () => {
      const full = event({
        type: "bind",
        state: "ended",
        code: "end_live_off",
        sub: { id: "ab_1-2", type: "allye:bridge-pilot", outcome: "pass", task: "ALY-201.2" },
        bind: { source: "skill", spec: "ALY-201", task: "ALY-201.2", role: "bridge", mode: "launch" },
        gates: ["SHIELD_CLEAR", "CI_PENDING"],
      });
      const b = body({ client: { kind: "omp", version: "1.2.3-rc+1", plugin: "allye_2.8" }, events: [full] });
      await expect(run(b)).resolves.toBeInstanceOf(IngestEventsDto);
    });

    it("accepts an empty gates list, allye:<action> tools and 50 events", async () => {
      const events = Array.from({ length: 50 }, (_, i) =>
        event({ seq: i + 1, tool: "allye:spec_context", type: "gates", gates: [] }),
      );
      await expect(run(body({ events }))).resolves.toBeInstanceOf(IngestEventsDto);
    });

    it("accepts state ended with the client end code end_process_gone (ALY-216 BR-06, AC-13)", async () => {
      const ended = event({ type: "state", state: "ended", code: "end_process_gone" });
      delete ended.tool;
      await expect(run(body({ events: [ended] }))).resolves.toBeInstanceOf(IngestEventsDto);
    });

    it.each([1, Number.MAX_SAFE_INTEGER])("accepts seq %s", async (seq) => {
      await expect(run(body({ events: [event({ seq })] }))).resolves.toBeInstanceOf(IngestEventsDto);
    });

    it.each(["2020-01-01T00:00:00Z", "2099-12-31T23:59:59.999Z", "2000-02-29T00:00:00.5Z", "1999-01-01T00:00:00.000Z"])(
      "accepts at %s (time windows are service logic, BR-14)",
      async (at) => {
        await expect(run(body({ events: [event({ at })] }))).resolves.toBeInstanceOf(IngestEventsDto);
      },
    );
  });

  describe("refusals name the contract path", () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["0 events", body({ events: [] }), "events"],
      ["51 events", body({ events: Array.from({ length: 51 }, (_, i) => event({ seq: i + 1 })) }), "events"],
      ["events not an array", body({ events: "x" }), "events"],
      ["event not an object", body({ events: [1] }), "events.0"],
      ["missing client", { session: { hash: HASH }, events: [event()] }, "client"],
      ["missing session", { client: { kind: "codex" }, events: [event()] }, "session"],
      ["client not an object", body({ client: "x" }), "client"],
      ["bad client kind", body({ client: { kind: "vim" } }), "client.kind"],
      ["bad version", body({ client: { kind: "pi", version: "1 2" } }), "client.version"],
      ["long plugin", body({ client: { kind: "pi", plugin: "a".repeat(33) } }), "client.plugin"],
      ["uppercase hash", body({ session: { hash: "A".repeat(64) } }), "session.hash"],
      ["short hash", body({ session: { hash: "a".repeat(63) } }), "session.hash"],
      ["hash with newline", body({ session: { hash: `${"a".repeat(64)}\n` } }), "session.hash"],
      ["seq 0", body({ events: [event({ seq: 0 })] }), "events.0.seq"],
      ["seq 2^53", body({ events: [event({ seq: 2 ** 53 })] }), "events.0.seq"],
      ["seq float", body({ events: [event({ seq: 1.5 })] }), "events.0.seq"],
      ["seq string", body({ events: [event({ seq: "1" })] }), "events.0.seq"],
      ["seq missing", body({ events: [{ at: "2026-10-23T12:00:00Z", type: "tool" }] }), "events.0.seq"],
      ["at with offset", body({ events: [event(), event({ seq: 2, at: "2026-10-23T12:00:00+02:00" })] }), "events.1.at"],
      ["at date only", body({ events: [event({ at: "2026-10-23" })] }), "events.0.at"],
      ["at epoch number", body({ events: [event({ at: 1760000000000 })] }), "events.0.at"],
      ["at month 13", body({ events: [event({ at: "2026-13-01T00:00:00Z" })] }), "events.0.at"],
      ["at feb 30", body({ events: [event({ at: "2026-02-30T00:00:00Z" })] }), "events.0.at"],
      ["at hour 24", body({ events: [event({ at: "2026-02-03T24:00:00Z" })] }), "events.0.at"],
      ["bad type", body({ events: [event({ type: "other" })] }), "events.0.type"],
      ["bad state", body({ events: [event({ state: "sleeping" })] }), "events.0.state"],
      ["tool with args", body({ events: [event({ tool: "Bash npm test" })] }), "events.0.tool"],
      ["tool path", body({ events: [event({ tool: "/etc/passwd" })] }), "events.0.tool"],
      ["tool relative path", body({ events: [event({ tool: "src/a.ts" })] }), "events.0.tool"],
      ["tool too long", body({ events: [event({ tool: "A".repeat(33) })] }), "events.0.tool"],
      ["allye tool too long", body({ events: [event({ tool: `allye:${"a".repeat(41)}` })] }), "events.0.tool"],
      ["tool number", body({ events: [event({ tool: 5 })] }), "events.0.tool"],
      ["bad code", body({ events: [event({ code: "boom" })] }), "events.0.code"],
      // ALY-216 AC-14: server-only end reasons and unknown end codes sent as a code stay refused.
      ...(["expired", "revoked", "superseded", "process_gone", "end_expired", "end_unknown"] as const).map(
        (code): [string, Record<string, unknown>, string] => [
          `end code ${code}`,
          body({ events: [event({ type: "state", state: "ended", code })] }),
          "events.0.code",
        ],
      ),
      ["sub not an object", body({ events: [event({ sub: "x" })] }), "events.0.sub"],
      ["sub id bad", body({ events: [event({ sub: { id: "a b", type: "pilot" } })] }), "events.0.sub.id"],
      ["sub id long", body({ events: [event({ sub: { id: "a".repeat(65), type: "pilot" } })] }), "events.0.sub.id"],
      ["sub type bad", body({ events: [event({ sub: { id: "a", type: "a/b" } })] }), "events.0.sub.type"],
      ["sub missing type", body({ events: [event({ sub: { id: "a" } })] }), "events.0.sub.type"],
      ["sub outcome bad", body({ events: [event({ sub: { id: "a", type: "b", outcome: "ok" } })] }), "events.0.sub.outcome"],
      ["sub task bad", body({ events: [event({ sub: { id: "a", type: "b", task: "aly-1" } })] }), "events.0.sub.task"],
      ["bind source missing", body({ events: [event({ bind: {} })] }), "events.0.bind.source"],
      ["bind source bad", body({ events: [event({ bind: { source: "x" } })] }), "events.0.bind.source"],
      ["bind spec bad", body({ events: [event({ bind: { source: "env", spec: "ALY-" } })] }), "events.0.bind.spec"],
      ["bind spec long", body({ events: [event({ bind: { source: "env", spec: `ALY-${"1".repeat(40)}` } })] }), "events.0.bind.spec"],
      ["bind task bad", body({ events: [event({ bind: { source: "env", task: "ALY-1." } })] }), "events.0.bind.task"],
      ["bind role bad", body({ events: [event({ bind: { source: "env", role: "x" } })] }), "events.0.bind.role"],
      ["bind mode bad", body({ events: [event({ bind: { source: "env", mode: "x" } })] }), "events.0.bind.mode"],
      ["gates bad value", body({ events: [event({ gates: ["NOPE"] })] }), "events.0.gates"],
      ["gates not array", body({ events: [event({ gates: "SHIELD_CLEAR" })] }), "events.0.gates"],
      ["gates duplicated", body({ events: [event({ gates: ["CI_PENDING", "CI_PENDING"] })] }), "events.0.gates"],
    ];

    it.each(cases)("%s -> 400 VALIDATION_FAILED at %s", async (_n, value, path) => {
      const r = await refusal(value);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe("VALIDATION_FAILED");
      expect(fields(r.body).map((f) => f.field)).toContain(path);
    });

    it.each([null, undefined, [], [body()], "x", 7, true])("refuses non-object body %p", async (value) => {
      const r = await refusal(value);
      expect(r.body.code).toBe("VALIDATION_FAILED");
      expect(fields(r.body).map((f) => f.field)).toEqual(["body"]);
    });
  });

  describe("unknown fields and hostile markers (AC-02, LVH-17)", () => {
    const unknownCases: [string, Record<string, unknown>, string][] = [
      ["top level", body({ [MARK]: 1 }), "body"],
      ["client", body({ client: { kind: "pi", [MARK]: 1 } }), "client"],
      ["session", body({ session: { hash: HASH, [MARK]: 1 } }), "session"],
      ["event", body({ events: [event(), event({ seq: 2, [MARK]: "x" })] }), "events.1"],
      ["sub", body({ events: [event({ sub: { id: "a", type: "b", [MARK]: 1 } })] }), "events.0.sub"],
      ["bind", body({ events: [event({ bind: { source: "env", [MARK]: 1 } })] }), "events.0.bind"],
      ["prompt-like field", body({ events: [event({ command: "rm -rf /", path: "/etc" })] }), "events.0"],
    ];

    it.each(unknownCases)("refuses an unknown property at %s, reported as unknown field without its name", async (_n, value, path) => {
      const r = await refusal(value);
      expect(r.body.code).toBe("VALIDATION_FAILED");
      const f = fields(r.body).find((x) => x.field === path);
      expect(f).toBeDefined();
      expect(f?.messages.join(" ")).toContain("unknown field");
      expect(r.text).not.toContain(MARK);
      expect(r.text).not.toContain("command");
      expect(r.text).not.toContain("rm -rf");
    });

    it("never builds the reported path from a request-chosen property name", async () => {
      const marker = "SECRETNAME_9f3a";
      const bodies: unknown[] = [
        { events: [{ [marker]: { constructor: 1 } }] },
        { events: [{ sub: { [marker]: { __proto__x: 1, nested: JSON.parse('{"__proto__": 1}') } } }] },
        { [marker]: { deep: [{ constructor: 1 }] } },
        JSON.parse(`{"client":{"kind":"codex","${marker}":{"a":{"constructor":2}}}}`),
      ];
      for (const body of bodies) {
        const r = await refusal(body);
        expect(r.status).toBe(400);
        expect(r.text).not.toContain(marker);
        expect(r.text).not.toContain("constructor");
        expect(r.text).not.toContain("__proto__");
        expect(r.text).toContain("unknown field");
      }
      const r = await refusal({ events: [{ [marker]: { constructor: 1 } }] });
      expect(JSON.stringify(r.body)).toContain("events.0");
    });

    it("refuses __proto__ and constructor as property names without echoing them", async () => {
      const ev = JSON.parse(`{"seq":1,"at":"2026-10-23T12:00:00Z","type":"tool","__proto__":{"y":1}}`) as Record<string, unknown>;
      const r1 = await refusal(JSON.parse(`{"__proto__":{"x":1},"client":{"kind":"pi"},"session":{"hash":"${HASH}"},"events":[{"seq":1,"at":"2026-10-23T12:00:00Z","type":"tool"}]}`));
      expect(r1.text).not.toContain("constructor");
      expect(r1.text).not.toContain("__proto__");
      const r2 = await refusal(body({ events: [ev] }));
      expect(r2.text).not.toContain("__proto__");
    });

    it("never echoes offending values, in every string position, nested too", async () => {
      const positions: Record<string, unknown>[] = [
        body({ client: { kind: MARK } }),
        body({ client: { kind: "pi", version: `${MARK} x` } }),
        body({ client: { kind: "pi", plugin: `${MARK} x` } }),
        body({ session: { hash: MARK } }),
        body({ events: [event({ at: MARK })] }),
        body({ events: [event({ type: MARK })] }),
        body({ events: [event({ state: MARK })] }),
        body({ events: [event({ tool: `Bash ${MARK}` })] }),
        body({ events: [event({ tool: `/${MARK}` })] }),
        body({ events: [event({ code: MARK })] }),
        body({ events: [event({ sub: { id: MARK + " ", type: "pilot" } })] }),
        body({ events: [event({ sub: { id: "a", type: `${MARK}/` } })] }),
        body({ events: [event({ sub: { id: "a", type: "b", outcome: MARK } })] }),
        body({ events: [event({ sub: { id: "a", type: "b", task: MARK } })] }),
        body({ events: [event({ bind: { source: MARK } })] }),
        body({ events: [event({ bind: { source: "env", spec: MARK, task: MARK, role: MARK, mode: MARK } })] }),
        body({ events: [event({ gates: [MARK] })] }),
        body({ events: [event({ seq: MARK })] }),
        body({ events: [event({ tool: { [MARK]: MARK } })] }),
        body({ events: [event({ gates: { [MARK]: 1 } })] }),
        body({ events: [MARK] }),
        body({ client: MARK }),
      ];
      for (const p of positions) {
        const r = await refusal(p).catch((e: unknown) => {
          throw new Error(`accepted: ${JSON.stringify(p)} ${String(e)}`);
        });
        expect(r.status).toBe(400);
        expect(r.text).not.toContain(MARK);
      }
    });

    it("refuses the whole body when a single event is bad (nothing partially accepted)", async () => {
      const value = body({ events: [event({ seq: 1 }), event({ seq: 2, tool: "Bash npm test" }), event({ seq: 3 })] });
      await expect(run(value)).rejects.toBeInstanceOf(BadRequestException);
    });

    it("accepts a pattern-valid marker as an allowed-shape tool", async () => {
      await expect(run(body({ events: [event({ tool: "HostileMarker_9f3c" })] }))).resolves.toBeInstanceOf(IngestEventsDto);
    });

    it("does not log the offending value or property name", async () => {
      const spies = (["log", "warn", "error", "debug", "verbose"] as const).map((m) =>
        jest.spyOn(console, m === "log" ? "log" : m === "debug" ? "debug" : m === "verbose" ? "info" : m).mockImplementation(() => undefined),
      );
      await refusal(body({ events: [event({ tool: `Bash ${MARK}`, [MARK]: MARK })] }));
      for (const s of spies) {
        expect(JSON.stringify(s.mock.calls)).not.toContain(MARK);
        s.mockRestore();
      }
    });
  });

  describe("correction round 1", () => {
    const paths: [string, (extra: Record<string, unknown>) => Record<string, unknown>, string][] = [
      ["top level", (x) => body(x), "body"],
      ["client", (x) => body({ client: { kind: "pi", ...x } }), "client"],
      ["session", (x) => body({ session: { hash: HASH, ...x } }), "session"],
      ["event", (x) => body({ events: [event(x)] }), "events.0"],
      ["sub", (x) => body({ events: [event({ type: "sub_start", sub: { id: "a", type: "b", ...x } })] }), "events.0.sub"],
      ["bind", (x) => body({ events: [event({ type: "bind", bind: { source: "env", ...x } })] }), "events.0.bind"],
    ];
    const ownKey = (k: string): Record<string, unknown> => JSON.parse(`{"${k}":{"x":1}}`) as Record<string, unknown>;

    it.each(paths.flatMap(([n, f, p]) => ["constructor", "__proto__"].map((k) => [n, k, f, p] as const)))(
      "refuses an own %s -> %s key as unknown field without echoing it",
      async (_n, key, make, path) => {
        const value = JSON.parse(JSON.stringify(make({}))) as Record<string, unknown>;
        const target = path === "body" ? value : (path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], value) as Record<string, unknown>);
        Object.defineProperty(target, key, { value: ownKey(key)[key], enumerable: true, configurable: true, writable: true });
        const r = await refusal(value);
        expect(fields(r.body).find((f) => f.field === path)?.messages.join(" ")).toContain("unknown field");
        expect(r.text).not.toContain(key);
      },
    );

    describe("explicit null on optional fields is refused", () => {
      const nulls: [string, Record<string, unknown>, string][] = [
        ["client.version", body({ client: { kind: "pi", version: null } }), "client.version"],
        ["client.plugin", body({ client: { kind: "pi", plugin: null } }), "client.plugin"],
        ["state", body({ events: [event({ state: null })] }), "events.0.state"],
        ["tool", body({ events: [event({ tool: null })] }), "events.0.tool"],
        ["code", body({ events: [event({ code: null })] }), "events.0.code"],
        ["sub", body({ events: [event({ sub: null })] }), "events.0.sub"],
        ["bind", body({ events: [event({ bind: null })] }), "events.0.bind"],
        ["gates", body({ events: [event({ gates: null })] }), "events.0.gates"],
        ["sub.outcome", body({ events: [event({ sub: { id: "a", type: "b", outcome: null } })] }), "events.0.sub.outcome"],
        ["sub.task", body({ events: [event({ sub: { id: "a", type: "b", task: null } })] }), "events.0.sub.task"],
        ["bind.spec", body({ events: [event({ bind: { source: "env", spec: null } })] }), "events.0.bind.spec"],
        ["bind.task", body({ events: [event({ bind: { source: "env", task: null } })] }), "events.0.bind.task"],
        ["bind.role", body({ events: [event({ bind: { source: "env", role: null } })] }), "events.0.bind.role"],
        ["bind.mode", body({ events: [event({ bind: { source: "env", mode: null } })] }), "events.0.bind.mode"],
        ["events", body({ events: null }), "events"],
      ];
      it.each(nulls)("%s null", async (_n, value, path) => {
        const r = await refusal(value);
        expect(fields(r.body).map((f) => f.field)).toContain(path);
      });
    });

    describe("presence by type", () => {
      const sub = { id: "a", type: "pilot" };
      const bind = { source: "env" };
      const missing: [string, Record<string, unknown>, string][] = [
        ["state without state", { type: "state" }, "state"],
        ["sub_start without sub", { type: "sub_start" }, "sub"],
        ["sub_stop without sub", { type: "sub_stop" }, "sub"],
        ["sub_tool without sub", { type: "sub_tool" }, "sub"],
        ["bind without bind", { type: "bind" }, "bind"],
        ["gates without gates", { type: "gates" }, "gates"],
      ];
      it.each(missing)("%s is refused", async (_n, over, f) => {
        const r = await refusal(body({ events: [{ seq: 1, at: "2026-10-23T12:00:00Z", ...over }] }));
        expect(fields(r.body).map((x) => x.field)).toContain(`events.0.${f}`);
      });

      const ok: [string, Record<string, unknown>][] = [
        ["state", { type: "state", state: "idle" }],
        ["sub_start", { type: "sub_start", sub }],
        ["sub_stop", { type: "sub_stop", sub }],
        ["sub_tool", { type: "sub_tool", sub }],
        ["bind", { type: "bind", bind }],
        ["gates empty", { type: "gates", gates: [] }],
        ["tool without extras", { type: "tool" }],
        ["extra fields on other types", { type: "tool", state: "idle", sub, bind, gates: ["CI_PENDING"] }],
      ];
      it.each(ok)("%s is accepted", async (_n, over) => {
        await expect(run(body({ events: [{ seq: 1, at: "2026-10-23T12:00:00Z", ...over }] }))).resolves.toBeInstanceOf(IngestEventsDto);
      });
    });

    describe("boundaries", () => {
      const a = (v: Record<string, unknown>) => body({ events: [event(v)] });
      const accepted: [string, Record<string, unknown>][] = [
        ["version 32", body({ client: { kind: "pi", version: "v".repeat(32) } })],
        ["plugin 32", body({ client: { kind: "pi", plugin: "p".repeat(32) } })],
        ["tool 32", a({ tool: `A${"b".repeat(31)}` })],
        ["allye tool +40", a({ tool: `allye:${"a".repeat(40)}` })],
        ["sub id/type 64", a({ type: "sub_start", sub: { id: "i".repeat(64), type: "t".repeat(64) } })],
        ["key with task suffix", a({ type: "bind", bind: { source: "env", task: "ALY-201.2" } })],
      ];
      it.each(accepted)("accepts %s", async (_n, v) => {
        await expect(run(v)).resolves.toBeInstanceOf(IngestEventsDto);
      });

      const refused: [string, Record<string, unknown>, string][] = [
        ["version 33", body({ client: { kind: "pi", version: "v".repeat(33) } }), "client.version"],
        ["tool 33", a({ tool: `A${"b".repeat(32)}` }), "events.0.tool"],
        ["allye tool +41", a({ tool: `allye:${"a".repeat(41)}` }), "events.0.tool"],
        ["sub id 65", a({ type: "sub_start", sub: { id: "i".repeat(65), type: "t" } }), "events.0.sub.id"],
        ["sub type 65", a({ type: "sub_start", sub: { id: "i", type: "t".repeat(65) } }), "events.0.sub.type"],
        ["tool newline", a({ tool: "Bash\n" }), "events.0.tool"],
        ["sub id newline", a({ type: "sub_start", sub: { id: "a\n", type: "b" } }), "events.0.sub.id"],
        ["sub type newline", a({ type: "sub_start", sub: { id: "a", type: "b\n" } }), "events.0.sub.type"],
        ["key newline", a({ type: "bind", bind: { source: "env", spec: "ALY-1\n" } }), "events.0.bind.spec"],
        ["at newline", a({ at: "2026-10-23T12:00:00Z\n" }), "events.0.at"],
        ["lowercase z", a({ at: "2026-10-23T12:00:00z" }), "events.0.at"],
        ["2026-02-29", a({ at: "2026-02-29T00:00:00Z" }), "events.0.at"],
        ["second 60", a({ at: "2026-10-23T12:00:60Z" }), "events.0.at"],
        ["negative seq", a({ seq: -1 }), "events.0.seq"],
      ];
      it.each(refused)("refuses %s", async (_n, v, path) => {
        const r = await refusal(v);
        expect(fields(r.body).map((f) => f.field)).toContain(path);
      });
    });
  });
});

describe("ALY-216 D-13, AC-18: activity is accepted with any value and never answers 400", () => {
  const values: [string, unknown][] = [
    ["a valid phrase", "Reading the service"],
    ["49 code points", "a".repeat(49)],
    ["an empty string", ""],
    ["a space-only string", "   "],
    ["a line break", "a\nb"],
    ["a control character", "a\u0000b"],
    ["a bidi control", "a\u202Eb"],
    ["a zero-width character", "a\u200Bb"],
    ["a number", 42],
    ["null", null],
    ["an object", { text: "x" }],
    ["an array", ["x"]],
  ];

  it.each(values)("accepts %s on a tool and a sub_tool event (strings and null kept, any other value as the placeholder)", async (_n, activity) => {
    const tool = event({ seq: 1, activity });
    const subTool = event({ seq: 2, type: "sub_tool", sub: { id: "a1", type: "allye:bridge-pilot" }, activity });
    const out = (await run(body({ events: [tool, subTool] }))) as IngestEventsDto;
    expect(out).toBeInstanceOf(IngestEventsDto);
    const expected = typeof activity === "string" || activity === null ? activity : false;
    expect((out.events[0] as unknown as Record<string, unknown>).activity).toEqual(expected);
    expect((out.events[1] as unknown as Record<string, unknown>).activity).toEqual(expected);
  });

  it.each([
    ["an own __proto__ key", '{"__proto__":1}'],
    ["an own constructor key", '{"constructor":1}'],
    ["an array", '[{"__proto__":1}]'],
  ])("activity with %s is accepted and replaced by a non-string placeholder; the caller's body is untouched", async (_n, json) => {
    const value = JSON.parse(`{"client":{"kind":"pi"},"session":{"hash":"${HASH}"},"events":[{"seq":1,"at":"2026-10-23T12:00:00Z","type":"tool","activity":${json}}]}`) as {
      events: Record<string, unknown>[];
    };
    const before = value.events[0].activity;
    const out = (await run(value)) as IngestEventsDto;
    expect((out.events[0] as unknown as Record<string, unknown>).activity).toBe(false);
    expect(value.events[0].activity).toBe(before);
  });

  it("a 200-deep activity object is accepted as the placeholder", async () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 200; i++) deep = { next: deep };
    const out = (await run(body({ events: [event({ activity: deep })] }))) as IngestEventsDto;
    expect((out.events[0] as unknown as Record<string, unknown>).activity).toBe(false);
  });

  it("__proto__ elsewhere in an event with an object activity still answers 400 on that event", async () => {
    const value = JSON.parse(
      `{"client":{"kind":"pi"},"session":{"hash":"${HASH}"},"events":[{"seq":1,"at":"2026-10-23T12:00:00Z","type":"tool","activity":{"a":1},"__proto__":{"y":1}}]}`,
    ) as Record<string, unknown>;
    const r = await refusal(value);
    expect(r.status).toBe(400);
    expect(fields(r.body).map((f) => f.field)).toEqual(["events.0"]);
    expect(r.text).not.toContain("__proto__");
  });

  it("an envelope malformed elsewhere still answers 400: an unknown field next to activity", async () => {
    const r = await refusal(body({ events: [event({ activity: "ok", extra: 1 })] }));
    expect(r.status).toBe(400);
    expect(fields(r.body).map((f) => f.field)).toEqual(["events.0"]);
  });

  it("an envelope malformed elsewhere still answers 400: a bad tool label next to an invalid activity", async () => {
    const r = await refusal(body({ events: [event({ activity: "a\nb", tool: "Bash npm test" })] }));
    expect(r.status).toBe(400);
    expect(fields(r.body).map((f) => f.field)).toEqual(["events.0.tool"]);
  });
});

describe("ALY-257 D-02 crew-step fields (AC-05, BR-03, D-25)", () => {
  const stopEv = (sub: Record<string, unknown>, over: Record<string, unknown> = {}): Record<string, unknown> => {
    const e = event({ type: "sub_stop", sub: { id: "a1", type: "allye:bridge-pilot", ...sub }, ...over });
    delete e.tool;
    return e;
  };
  const startEv = (sub: Record<string, unknown>): Record<string, unknown> => {
    const e = event({ type: "sub_start", sub: { id: "a1", type: "allye:bridge-pilot", ...sub } });
    delete e.tool;
    return e;
  };
  async function parse(events: Record<string, unknown>[]): Promise<IngestEventsDto> {
    return (await run(body({ events }))) as IngestEventsDto;
  }
  const subOf = (dto: IngestEventsDto, i = 0): Record<string, unknown> => dto.events[i].sub as unknown as Record<string, unknown>;

  it("accepts every new field and reports no rejection", async () => {
    const full = {
      task: "ALY-257.2",
      summary: "Added the scrubber",
      attempt: 1,
      next: "reviewers",
      checks: { ok: 3, run: 4 },
      findings: { critical: 0, high: 1, medium: 2, low: 3, info: 99 },
    };
    const dto = await parse([startEv({ desc: "Implement slice 2", task: "ALY-257.2" }), stopEv(full)]);
    expect(subOf(dto, 0)).toMatchObject({ desc: "Implement slice 2", task: "ALY-257.2" });
    expect(subOf(dto, 1)).toMatchObject(full);
    expect(getIngestRejections(dto)).toEqual([]);
  });

  it("AC-05: the previous plugin payload is accepted unchanged, with no rejection", async () => {
    const dto = await parse([startEv({ task: "ALY-201.2" }), stopEv({ outcome: "pass", task: "ALY-201.2" }), event({ type: "sub_tool", tool: "Edit", sub: { id: "a1", type: "x", task: "ALY-1.1" } })]);
    expect(dto.events).toHaveLength(3);
    expect(getIngestRejections(dto)).toEqual([]);
  });

  it("accepts sub.task on sub_tool and a 140 code point activity on tool and sub_tool", async () => {
    const dto = await parse([
      event({ activity: "a".repeat(140) }),
      event({ type: "sub_tool", sub: { id: "a1", type: "x", task: "ALY-1.1" }, activity: "b".repeat(140) }),
    ]);
    expect(getIngestRejections(dto)).toEqual([]);
  });

  it("accepts a gate only from its own role, with or without the crew prefix", async () => {
    const dto = await parse([
      stopEv({ type: "allye:bridge-shield", gate: "SHIELD_CLEAR" }),
      stopEv({ type: "watcher", gate: "WATCHER_APPROVED" }),
    ]);
    expect(subOf(dto, 0).gate).toBe("SHIELD_CLEAR");
    expect(subOf(dto, 1).gate).toBe("WATCHER_APPROVED");
    expect(getIngestRejections(dto)).toEqual([]);
  });

  it("ALY-349: keeps WATCHER_APPROVED from allye:bridge-inspector, drops it from the bare word and from another new id", async () => {
    const dto = await parse([
      stopEv({ type: "allye:bridge-inspector", gate: "WATCHER_APPROVED" }),
      stopEv({ type: "inspector", gate: "WATCHER_APPROVED" }),
      stopEv({ type: "allye:bridge-engineer", gate: "WATCHER_APPROVED" }),
    ]);
    expect([0, 1, 2].map((i) => subOf(dto, i).gate)).toEqual(["WATCHER_APPROVED", undefined, undefined]);
    expect(getIngestRejections(dto)).toEqual([
      { eventIndex: 1, field: "gate", reason: "gate" },
      { eventIndex: 2, field: "gate", reason: "gate" },
    ]);
  });

  const bad: [string, Record<string, unknown>, string, string][] = [
    ["desc not a string", { desc: 5 }, "desc", "text"],
    ["desc null", { desc: null }, "desc", "text"],
    ["desc over 2048 bytes", { desc: "x".repeat(2049) }, "desc", "text"],
    ["desc over 2048 bytes by multibyte", { desc: "\u00e9".repeat(1025) }, "desc", "text"],
    ["desc an object", { desc: { a: 1 } }, "desc", "text"],
  ];
  it.each(bad)("start: %s is dropped with reason", async (_n, sub, field, reason) => {
    const dto = await parse([startEv({ ...sub, task: "ALY-257.2" })]);
    expect(subOf(dto)[field]).toBeUndefined();
    expect(subOf(dto).task).toBe("ALY-257.2");
    expect(getIngestRejections(dto)).toEqual([{ eventIndex: 0, field, reason }]);
  });

  const badStop: [string, Record<string, unknown>, string, string][] = [
    ["summary not a string", { summary: 1 }, "summary", "text"],
    ["summary over the byte cap", { summary: "y".repeat(2049) }, "summary", "text"],
    ["attempt 3", { attempt: 3 }, "attempt", "int"],
    ["attempt -1", { attempt: -1 }, "attempt", "int"],
    ["attempt 1.5", { attempt: 1.5 }, "attempt", "int"],
    ["attempt a numeric string", { attempt: "1" }, "attempt", "int"],
    ["next unknown", { next: "later" }, "next", "enum"],
    ["next not a string", { next: 7 }, "next", "enum"],
    ["checks missing run", { checks: { ok: 1 } }, "checks", "int"],
    ["checks run over 99", { checks: { ok: 1, run: 100 } }, "checks", "int"],
    ["checks with an extra key", { checks: { ok: 1, run: 2, extra: 1 } }, "checks", "int"],
    ["checks not an object", { checks: [1, 2] }, "checks", "int"],
    ["findings missing info", { findings: { critical: 0, high: 0, medium: 0, low: 0 } }, "findings", "int"],
    ["findings negative", { findings: { critical: -1, high: 0, medium: 0, low: 0, info: 0 } }, "findings", "int"],
    ["gate not allowed for the role", { gate: "WATCHER_APPROVED" }, "gate", "gate"],
    ["gate unknown", { gate: "CI_PENDING" }, "gate", "gate"],
    ["gate not a string", { gate: true }, "gate", "gate"],
  ];
  it.each(badStop)("stop: %s is dropped with reason, the rest kept", async (_n, sub, field, reason) => {
    const dto = await parse([stopEv({ ...sub, outcome: "pass", task: "ALY-257.2" })]);
    expect(subOf(dto)[field]).toBeUndefined();
    expect(subOf(dto)).toMatchObject({ outcome: "pass", task: "ALY-257.2" });
    expect(getIngestRejections(dto)).toEqual([{ eventIndex: 0, field, reason }]);
  });

  it("gate SHIELD_CLEAR from a pilot and WATCHER_APPROVED from a shield are dropped", async () => {
    const dto = await parse([
      stopEv({ gate: "SHIELD_CLEAR" }),
      stopEv({ type: "allye:bridge-shield", gate: "WATCHER_APPROVED" }),
    ]);
    expect(getIngestRejections(dto)).toEqual([
      { eventIndex: 0, field: "gate", reason: "gate" },
      { eventIndex: 1, field: "gate", reason: "gate" },
    ]);
  });

  it("accepts texts of exactly 2048 bytes and drops 2049 (DTO byte cap before scrubbing)", async () => {
    const ok = await parse([startEv({ desc: "x".repeat(2048) }), startEv({ desc: "\u00e9".repeat(1024) })]);
    expect(getIngestRejections(ok)).toEqual([]);
    const over = await parse([startEv({ desc: "x".repeat(2049) })]);
    expect(getIngestRejections(over)).toEqual([{ eventIndex: 0, field: "desc", reason: "text" }]);
  });

  it("a field on the wrong event type is dropped with its reason, not a 400", async () => {
    // ALY-262.3 D-03: desc is now allowed on sub_stop too (still refused on sub_tool, covered in the contract block below).
    const dto = await parse([stopEv({ desc: "late" }), startEv({ summary: "early", attempt: 1, gate: "SHIELD_CLEAR" })]);
    expect(getIngestRejections(dto)).toEqual([
      { eventIndex: 1, field: "summary", reason: "text" },
      { eventIndex: 1, field: "attempt", reason: "int" },
      { eventIndex: 1, field: "gate", reason: "gate" },
    ]);
  });

  it("BR-03: an own __proto__ key inside checks drops the field instead of answering 400", async () => {
    const value = JSON.parse(
      `{"client":{"kind":"pi"},"session":{"hash":"${HASH}"},"events":[{"seq":1,"at":"2026-10-23T12:00:00Z","type":"sub_stop","sub":{"id":"a1","type":"pilot","checks":{"ok":1,"run":2,"__proto__":{"y":1}}}}]}`,
    ) as Record<string, unknown>;
    const dto = (await run(value)) as IngestEventsDto;
    expect(subOf(dto).checks).toBeUndefined();
    expect(getIngestRejections(dto)).toEqual([{ eventIndex: 0, field: "checks", reason: "int" }]);
  });

  it("an unknown field in sub, in the event or in the body is still a 400", async () => {
    for (const b of [
      body({ events: [stopEv({ extra: 1 })] }),
      body({ events: [stopEv({}, { extra: 1 })] }),
      body({ extra: 1 }),
    ]) {
      expect((await refusal(b)).status).toBe(400);
    }
  });

  it("a rejection never carries the dropped value", async () => {
    const dto = await parse([startEv({ desc: `${MARK}${"x".repeat(3000)}` })]);
    expect(JSON.stringify(getIngestRejections(dto))).not.toContain(MARK);
  });

  it("an invalid task key on a sub is still a 400 (existing contract)", async () => {
    expect((await refusal(body({ events: [stopEv({ task: "bad key" })] }))).status).toBe(400);
  });

  it("a body without rejections yields an empty list for any dto", async () => {
    expect(getIngestRejections(await parse([event()]))).toEqual([]);
    expect(getIngestRejections({} as IngestEventsDto)).toEqual([]);
  });
});

// ALY-262.3 D-12: the API ships first, so an OLD plugin payload and a NEW one must both pass the strict DTO and pipe.
describe("ingest contract: old and new plugin payloads (ALY-262.3 D-12, AC-06, AC-07)", () => {
  const sub = (extra: Record<string, unknown> = {}) => ({ id: "a1", type: "allye:bridge-pilot", ...extra });
  const parse = async (events: Record<string, unknown>[]) => (await run(body({ events }))) as IngestEventsDto;

  it("an OLD plugin payload (state, tool, sub_start with desc, sub_stop without desc, bind, gates) is accepted unchanged", async () => {
    const dto = await parse([
      event({ seq: 1, type: "state", state: "started", tool: undefined }),
      event({ seq: 2, type: "sub_start", tool: undefined, sub: sub({ desc: "Implement the slice" }) }),
      event({ seq: 3, type: "sub_tool", sub: sub() }),
      event({ seq: 4, type: "sub_stop", tool: undefined, sub: sub({ outcome: "pass", summary: "Done and checked" }) }),
      event({ seq: 5, type: "bind", tool: undefined, bind: { source: "mcp", spec: "ALY-262" } }),
      event({ seq: 6, type: "gates", tool: undefined, gates: ["CI_PENDING"] }),
    ]);
    expect(dto.events).toHaveLength(6);
    expect(getIngestRejections(dto)).toEqual([]);
  });

  it("a NEW payload (desc on sub_stop and the label event) is accepted, with no rejection", async () => {
    const dto = await parse([
      event({ seq: 1, type: "sub_stop", tool: undefined, sub: sub({ outcome: "pass", desc: "Implement the slice" }) }),
      event({ seq: 2, type: "label", tool: undefined, label: { text: "Fix the login flow", source: "explicit", cwd: "allye-api" } }),
      event({ seq: 3, type: "label", tool: undefined, label: { text: "Auto title", source: "ai" } }),
    ]);
    expect(dto.events[0].sub?.desc).toBe("Implement the slice");
    expect(dto.events[1].label).toMatchObject({ text: "Fix the login flow", source: "explicit", cwd: "allye-api" });
    expect(getIngestRejections(dto)).toEqual([]);
  });

  it("desc stays refused on every other event type (dropped and reported, never a 400)", async () => {
    const dto = await parse([event({ seq: 1, type: "sub_tool", sub: sub({ desc: "Late description text" }) })]);
    expect(dto.events[0].sub?.desc).toBeUndefined();
    expect(getIngestRejections(dto)).toEqual([{ eventIndex: 0, field: "desc", reason: "text" }]);
  });

  it("an oversize desc on sub_stop is dropped like on sub_start, the event stays", async () => {
    const dto = await parse([event({ seq: 1, type: "sub_stop", tool: undefined, sub: sub({ desc: "x".repeat(3000) }) })]);
    expect(dto.events[0].sub?.desc).toBeUndefined();
    expect(getIngestRejections(dto)).toEqual([{ eventIndex: 0, field: "desc", reason: "text" }]);
  });

  it("a label event requires its object, a closed source and string text; unknown keys are still refused", async () => {
    for (const bad of [
      event({ type: "label", tool: undefined }),
      event({ type: "label", tool: undefined, label: null }),
      event({ type: "label", tool: undefined, label: { text: "Fix the login flow", source: "human" } }),
      event({ type: "label", tool: undefined, label: { source: "ai" } }),
      event({ type: "label", tool: undefined, label: { text: 5, source: "ai" } }),
      event({ type: "label", tool: undefined, label: { text: "Fix the login flow", source: "ai", cwd: 5 } }),
      event({ type: "label", tool: undefined, label: { text: "Fix the login flow", source: "ai", extra: 1 } }),
      event({ type: "label", tool: undefined, label: { text: "Fix the login flow", source: "ai" }, other: 1 }),
    ]) {
      expect((await refusal(body({ events: [bad] }))).status).toBe(400);
    }
  });

  it("a hostile key inside the label object is refused without echoing its name", async () => {
    const hostile = JSON.parse(`{"text":"Fix the login flow","source":"ai","__proto__":{"${MARK}":1}}`);
    const r = await refusal(body({ events: [event({ type: "label", tool: undefined, label: hostile })] }));
    expect(r.text).not.toContain(MARK);
  });
});


// ALY-262.7 D-05, D-12: `sub.resumed` rides on sub_tool and sub_stop; an OLD payload (no flag) and a NEW one both pass.
describe("ingest contract: sub.resumed (ALY-262.7 AC-09, D-05, D-12)", () => {
  const sub = (extra: Record<string, unknown> = {}) => ({ id: "a1", type: "allye:bridge-pilot", ...extra });
  const parse = async (events: Record<string, unknown>[]) => (await run(body({ events }))) as IngestEventsDto;

  it("an OLD payload (sub_tool and sub_stop without the flag) is accepted with resumed undefined", async () => {
    const dto = await parse([
      event({ seq: 1, type: "sub_tool", sub: sub() }),
      event({ seq: 2, type: "sub_stop", tool: undefined, sub: sub({ outcome: "pass" }) }),
    ]);
    expect(dto.events[0].sub?.resumed).toBeUndefined();
    expect(dto.events[1].sub?.resumed).toBeUndefined();
    expect(getIngestRejections(dto)).toEqual([]);
  });

  it("a NEW payload (resumed true on sub_tool and sub_stop, false too) is accepted and kept", async () => {
    const dto = await parse([
      event({ seq: 1, type: "sub_tool", sub: sub({ resumed: true }) }),
      event({ seq: 2, type: "sub_stop", tool: undefined, sub: sub({ resumed: true, outcome: "pass" }) }),
      event({ seq: 3, type: "sub_tool", sub: sub({ resumed: false }) }),
    ]);
    expect(dto.events.map((e) => e.sub?.resumed)).toEqual([true, true, false]);
    expect(getIngestRejections(dto)).toEqual([]);
  });

  it.each([["a string", "yes"], ["a number", 1], ["null", null], ["an object", { a: 1 }]])("resumed as %s is refused (strict)", async (_n, value) => {
    const r = await refusal(body({ events: [event({ seq: 1, type: "sub_tool", sub: sub({ resumed: value }) })] }));
    expect(r.status).toBe(400);
    expect(fields(r.body).map((f) => f.field)).toContain("events.0.sub.resumed");
  });
});

// ALY-262.9 D-12: `sub.phase` rides on sub_stop only; ready/approved are sub_stop outcome codes only.
describe("ingest contract: phase and ready/approved codes (ALY-262.9 AC-12, D-12)", () => {
  const sub = (extra: Record<string, unknown> = {}) => ({ id: "a1", type: "allye:bridge-pilot", ...extra });
  const parse = async (events: Record<string, unknown>[]) => (await run(body({ events }))) as IngestEventsDto;
  const stop = (s: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    event({ seq: 1, type: "sub_stop", tool: undefined, sub: sub(s), ...over });

  it("an OLD sub_stop (no phase, old code) and a NEW one (phase, ready, approved) are both accepted", async () => {
    const dto = await parse([
      stop({ outcome: "pass" }, { code: "returned" }),
      stop({ outcome: "pass", phase: "stage" }, { seq: 2, code: "ready" }),
      stop({ outcome: "pass", phase: "publish" }, { seq: 3, code: "approved" }),
    ]);
    expect(dto.events.map((e) => [e.sub?.phase, e.code])).toEqual([[undefined, "returned"], ["stage", "ready"], ["publish", "approved"]]);
    expect(getIngestRejections(dto)).toEqual([]);
  });

  it.each([["unknown value", "deploy"], ["a number", 3], ["null", null], ["an object", { a: 1 }]])("phase as %s is dropped with the enum reason, the event stays", async (_n, value) => {
    const dto = await parse([stop({ outcome: "pass", phase: value })]);
    expect(dto.events[0].sub?.phase).toBeUndefined();
    expect(getIngestRejections(dto)).toEqual([{ eventIndex: 0, field: "phase", reason: "enum" }]);
  });

  it("phase on sub_start or sub_tool is dropped and reported, never a 400", async () => {
    const dto = await parse([
      event({ seq: 1, type: "sub_start", tool: undefined, sub: sub({ phase: "stage" }) }),
      event({ seq: 2, type: "sub_tool", sub: sub({ phase: "stage" }) }),
    ]);
    expect(dto.events.map((e) => e.sub?.phase)).toEqual([undefined, undefined]);
    expect(getIngestRejections(dto)).toEqual([
      { eventIndex: 0, field: "phase", reason: "enum" },
      { eventIndex: 1, field: "phase", reason: "enum" },
    ]);
  });

  it("ready and approved stay refused (400) as the code of any run-level event", async () => {
    for (const code of ["ready", "approved"]) {
      for (const e of [
        event({ seq: 1, type: "state", state: "idle", tool: undefined, code }),
        event({ seq: 1, type: "tool", code }),
        event({ seq: 1, type: "sub_tool", sub: sub(), code }),
      ]) {
        const r = await refusal(body({ events: [e] }));
        expect(r.status).toBe(400);
        expect(fields(r.body).map((f) => f.field)).toContain("events.0.code");
      }
    }
  });

  it("an unknown code is still refused on sub_stop", async () => {
    const r = await refusal(body({ events: [stop({ outcome: "pass" }, { code: "shipped" })] }));
    expect(fields(r.body).map((f) => f.field)).toContain("events.0.code");
  });
});

// ALY-262.11 AC-16, D-12, D-19: `pr` rides on the gates event only; an invalid one is dropped, never a 400.
describe("ingest contract: gates pr (ALY-262.11 AC-16, D-12)", () => {
  const parse = async (events: Record<string, unknown>[]) => (await run(body({ events }))) as IngestEventsDto;
  const gates = (extra: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
    event({ seq: 1, type: "gates", tool: undefined, gates: ["CI_PENDING"], ...extra, ...over });

  it("an OLD gates payload (no pr) and a NEW one (pr) both pass", async () => {
    const dto = await parse([gates(), gates({ pr: 123 }, { seq: 2 }), gates({ pr: 1 }, { seq: 3 }), gates({ pr: 9999999 }, { seq: 4 })]);
    expect(dto.events.map((e) => e.pr)).toEqual([undefined, 123, 1, 9999999]);
    expect(getIngestRejections(dto)).toEqual([]);
  });

  it.each([[0], [10000000], [1.5], ["3"], [-4], [true], [{ a: 1 }], [null], [[1]]])("pr %p is dropped with the int reason, gates stay, no 400", async (bad) => {
    const dto = await parse([gates({ pr: bad })]);
    expect(dto.events[0].pr).toBeUndefined();
    expect(dto.events[0].gates).toEqual(["CI_PENDING"]);
    expect(getIngestRejections(dto)).toEqual([{ eventIndex: 0, field: "pr", reason: "int" }]);
  });

  it("a hostile object in pr is dropped without being walked", async () => {
    const hostile = JSON.parse('{"__proto__":{"x":1},"constructor":1}');
    const dto = await parse([gates({ pr: hostile })]);
    expect(dto.events[0].pr).toBeUndefined();
    expect(getIngestRejections(dto)).toEqual([{ eventIndex: 0, field: "pr", reason: "int" }]);
  });

  it("pr on any other event type is dropped and reported, never a 400", async () => {
    const dto = await parse([event({ seq: 1, pr: 5 }), event({ seq: 2, type: "state", state: "idle", tool: undefined, pr: 5 })]);
    expect(dto.events.map((e) => e.pr)).toEqual([undefined, undefined]);
    expect(getIngestRejections(dto)).toEqual([
      { eventIndex: 0, field: "pr", reason: "int" },
      { eventIndex: 1, field: "pr", reason: "int" },
    ]);
  });
});
