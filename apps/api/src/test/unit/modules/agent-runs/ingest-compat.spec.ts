import { BadRequestException } from "@nestjs/common";
import { IngestEventsDto } from "../../../../modules/agent-runs/dto/ingest-events.dto.js";
import { createIngestValidationPipe } from "../../../../modules/agent-runs/dto/ingest-validation.pipe.js";

/** ALY-268 AC-01, D-01: an old plugin payload (no `tu`, no `cmd_end`) and a new one both pass the strict DTO. */
const HASH = "a".repeat(64);
const AT = "2026-10-23T12:00:00.000Z";
const pipe = createIngestValidationPipe();
const batch = (events: Array<Record<string, unknown>>): Record<string, unknown> => ({
  client: { kind: "claude-code", version: "2.8.0" },
  session: { hash: HASH },
  events,
});

describe("ingest compatibility (ALY-268 AC-01)", () => {
  const OLD = [
    { seq: 1, at: AT, type: "state", state: "working" },
    { seq: 2, at: AT, type: "tool", tool: "Bash", activity: "Run the tests" },
    { seq: 3, at: AT, type: "sub_start", sub: { id: "a1", type: "allye:bridge-pilot" } },
    { seq: 4, at: AT, type: "sub_tool", tool: "Read", activity: "Read the service", sub: { id: "a1", type: "allye:bridge-pilot" } },
    { seq: 5, at: AT, type: "sub_stop", sub: { id: "a1", type: "allye:bridge-pilot", outcome: "pass" } },
  ];

  it("an old payload passes unchanged: no field is added and no event gains a tu", async () => {
    const snapshot = JSON.parse(JSON.stringify(batch(OLD)));
    const out = (await pipe.transform(batch(OLD))) as IngestEventsDto;
    expect(out).toBeInstanceOf(IngestEventsDto);
    expect(out.events).toHaveLength(5);
    for (const e of out.events) {
      expect(e.tu).toBeUndefined();
      expect(e.h).toBeUndefined();
      expect(e.ok).toBeUndefined();
    }
    expect(JSON.parse(JSON.stringify(out))).toEqual(snapshot);
  });

  it("a new payload with tu on tool / sub_tool and a cmd_end passes", async () => {
    const out = (await pipe.transform(
      batch([
        { seq: 1, at: AT, type: "tool", tool: "Bash", activity: "Run the tests", tu: "toolu_01AbC-9" },
        { seq: 2, at: AT, type: "sub_tool", tool: "Read", tu: "toolu_02", sub: { id: "a1", type: "allye:bridge-pilot" } },
        { seq: 3, at: AT, type: "cmd_end", tu: "toolu_01AbC-9", h: "b".repeat(64), ok: true },
        { seq: 4, at: AT, type: "cmd_end", ok: null, sub: { id: "a1", type: "allye:bridge-pilot" } },
        { seq: 5, at: AT, type: "cmd_end", tu: "toolu_03", ok: false },
      ]),
    )) as IngestEventsDto;
    expect(out.events.map((e) => e.type)).toEqual(["tool", "sub_tool", "cmd_end", "cmd_end", "cmd_end"]);
    expect(out.events[0].tu).toBe("toolu_01AbC-9");
    expect(out.events[3].ok).toBeNull();
  });

  it.each([
    ["a tu with a space", { type: "tool", tool: "Bash", tu: "bad id" }],
    ["a tu over 64 characters", { type: "tool", tool: "Bash", tu: "x".repeat(65) }],
    ["an h that is not 64 hex", { type: "cmd_end", h: "zz", ok: true }],
    ["a non-boolean ok", { type: "cmd_end", ok: "yes" }],
  ])("refuses %s with a 400", async (_n, extra) => {
    await expect((async () => pipe.transform(batch([{ seq: 1, at: AT, ...extra }])))()).rejects.toBeInstanceOf(BadRequestException);
  });

  it("an unknown field is still refused (the strict contract did not widen)", async () => {
    await expect((async () => pipe.transform(batch([{ seq: 1, at: AT, type: "tool", tool: "Bash", zzz: 1 }])))()).rejects.toBeInstanceOf(BadRequestException);
  });
});
