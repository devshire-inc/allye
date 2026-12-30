import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  LIVE_CHANGE_SINK,
  NoopLiveChangeSink,
  type LiveChange,
  type LiveChangeSink,
} from "../../../../modules/agent-runs/live-change-sink.js";
import { AgentRunsModule } from "../../../../modules/agent-runs/agent-runs.module.js";
import { LiveModule } from "../../../../modules/live/live.module.js";
import { LiveSink } from "../../../../modules/live/live-sink.js";

const MODULE_DIR = join(__dirname, "../../../../modules/agent-runs");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith(".ts") ? [full] : [];
  });
}

describe("LiveChangeSink port (D-05)", () => {
  it("the default provider is a no-op that accepts a change and returns nothing", async () => {
    const sink: LiveChangeSink = new NoopLiveChangeSink();
    const change: LiveChange = { kind: "run", tenantId: "t", userId: "u", runId: "r" };
    await expect(Promise.resolve(sink.publish(change))).resolves.toBeUndefined();
  });

  it("the token is bound to the LiveSink (ALY-202.6) without a circular module import", () => {
    const providers = Reflect.getMetadata("providers", AgentRunsModule) as unknown[];
    expect(providers).toContainEqual({ provide: LIVE_CHANGE_SINK, useExisting: LiveSink });
    expect(providers).not.toContainEqual({ provide: LIVE_CHANGE_SINK, useClass: NoopLiveChangeSink });
    expect(Reflect.getMetadata("exports", AgentRunsModule)).toContain(LIVE_CHANGE_SINK);
    expect(Reflect.getMetadata("imports", AgentRunsModule)).toContain(LiveModule);
    expect(Reflect.getMetadata("imports", LiveModule)).not.toContain(AgentRunsModule);
    expect(Reflect.getMetadata("exports", LiveModule)).toContain(LiveSink);
  });

  it("a LiveChange literal carries only ids (type-level shape, runtime keys)", () => {
    const change: LiveChange = { kind: "ended", tenantId: "t", userId: "u", runId: "r", subagentId: "s", eventId: "e" };
    expect(Object.keys(change).sort()).toEqual(["eventId", "kind", "runId", "subagentId", "tenantId", "userId"]);
  });
});

describe("ALY-216 D-01: tool change shape (cross-slice contract C1)", () => {
  it("a tool change carries the run, the optional server subagent id, the label and the client at, and no eventId", () => {
    const main: LiveChange = { kind: "tool", tenantId: "t", userId: "u", runId: "r", tool: "Edit", at: "2026-10-23T12:00:00.000Z" };
    const sub: LiveChange = { ...main, subagentId: "s" };
    expect(Object.keys(main).sort()).toEqual(["at", "kind", "runId", "tenantId", "tool", "userId"]);
    expect(Object.keys(sub).sort()).toEqual(["at", "kind", "runId", "subagentId", "tenantId", "tool", "userId"]);
  });
});

describe("BR-10 / AC-14: agent-runs is decoupled from the SSE event stream", () => {
  it("no file under src/modules/agent-runs imports the events module or mentions emitEvent / sse_events", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(MODULE_DIR)) {
      const text = readFileSync(file, "utf8");
      const importsEvents = /from\s+["'][^"']*\/events\/[^"']*["']/.test(text) || /EventsService|EventsModule/.test(text);
      if (importsEvents || /emitEvent|sse_events|sseEvent/i.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
