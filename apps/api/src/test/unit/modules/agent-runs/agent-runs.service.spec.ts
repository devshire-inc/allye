import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BadRequestException } from "@nestjs/common";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { createIngestValidationPipe } from "../../../../modules/agent-runs/dto/ingest-validation.pipe.js";
import * as machine from "../../../../modules/agent-runs/agent-run-state-machine.js";
import { AGENT_TEXT_RATE_CAP_PER_RUN } from "../../../../modules/agent-runs/agent-run-vocabulary.js";
import type { LiveChange } from "../../../../modules/agent-runs/live-change-sink.js";
import {
  AgentRunsService,
  MAX_BINDING_KEY_SETS_PER_BATCH,
  MAX_LIVE_EVENT_CHANGES_PER_BATCH,
  MAX_LIVE_SUBAGENT_CHANGES_PER_BATCH,
  pickShortId,
  scrubActivityPhrase,
} from "../../../../modules/agent-runs/agent-runs.service.js";
import type { IngestEventDto, IngestEventsDto } from "../../../../modules/agent-runs/dto/ingest-events.dto.js";
import {
  AgentRunsRepository,
  toSafeNumber,
  type AgentRunRecord,
} from "../../../../modules/agent-runs/infrastructure/agent-runs.repository.js";

const NOW = new Date("2026-10-23T12:00:00.000Z");
const NOW_MS = NOW.getTime();
const DAY = 86_400_000;
const HASH = "ab12cd34".repeat(8);
const TX = { tx: true };
const principal = { userId: "user-1", tenantId: "tenant-1", hookCredentialId: "cred-1" };

const ev = (seq: number, over: Partial<IngestEventDto> = {}): IngestEventDto =>
  ({ seq, at: NOW.toISOString(), type: "tool", tool: "Edit", ...over }) as IngestEventDto;
const body = (events: IngestEventDto[]): IngestEventsDto =>
  ({ client: { kind: "claude-code" }, session: { hash: HASH }, events }) as IngestEventsDto;

const record = (over: Partial<AgentRunRecord> = {}): AgentRunRecord => ({
  id: "run-1",
  hookCredentialId: "cred-1",
  shortId: "ab12",
  state: "working",
  stateSince: NOW,
  lastSeq: 0,
  lastEventAt: NOW,
  receivedAt: NOW,
  currentTool: null,
  noteCode: null,
  projectId: null,
  specId: null,
  taskId: null,
  teamId: null,
  bindingSource: null,
  role: null,
  bridgeMode: null,
  endedAt: null,
  endReason: null,
  gates: [],
  eventWindowStartedAt: NOW,
  eventWindowCount: 0,
  ...over,
});

function setup(existing: AgentRunRecord | null, open: string[] = []) {
  const repo = {
    withTransaction: jest.fn((_t: string, _u: string, fn: (tx: unknown) => Promise<unknown>) => fn(TX)),
    lockRun: jest.fn(),
    findOpenShortIds: jest.fn().mockResolvedValue(open),
    insertRunIfAbsent: jest.fn().mockResolvedValue(true),
    updateProgress: jest.fn().mockResolvedValue(undefined),
    lockUserRunCreation: jest.fn().mockResolvedValue(undefined),
    supersedeOldestEligible: jest.fn().mockResolvedValue(null),
    listSubagents: jest.fn().mockResolvedValue([]),
    insertSubagents: jest.fn().mockResolvedValue(undefined),
    updateSubagent: jest.fn().mockResolvedValue(undefined),
    insertHistory: jest.fn().mockResolvedValue(undefined),
    trimHistory: jest.fn().mockResolvedValue(undefined),
    lockDetailedLive: jest.fn().mockResolvedValue(true),
    touchRunSpecs: jest.fn().mockResolvedValue(undefined),
    bumpSupersededRunSpecs: jest.fn().mockResolvedValue(undefined),
    appendSubagentActivity: jest.fn().mockResolvedValue(undefined),
    appendRunActivity: jest.fn().mockResolvedValue(undefined),
    endRunActivityItem: jest.fn().mockResolvedValue(undefined),
    endSubagentActivityItem: jest.fn().mockResolvedValue(undefined),
    closeRunOpenActivity: jest.fn().mockResolvedValue(undefined),
    closeSubagentOpenActivity: jest.fn().mockResolvedValue(undefined),
    fillSubagentDescription: jest.fn().mockResolvedValue(undefined),
    fillSubagentTask: jest.fn().mockResolvedValue(undefined),
    setRunLabel: jest.fn().mockResolvedValue(undefined),
  };
  repo.lockRun.mockResolvedValue(existing);
  const binding = { resolve: jest.fn().mockResolvedValue({ bound: false }) };
  const clock = { now: jest.fn(() => NOW) };
  const order: string[] = [];
  const sink = {
    publish: jest.fn((_c: LiveChange): void | Promise<void> => {
      order.push("publish");
    }),
  };
  const baseTx = repo.withTransaction;
  repo.withTransaction = jest.fn(async (t: string, u: string, fn: (tx: unknown) => Promise<unknown>) => {
    const out = await baseTx(t, u, fn);
    order.push("committed");
    return out;
  });
  const service = new AgentRunsService(repo as never, clock, binding, sink);
  return { service, repo, binding, sink, order, clock };
}

describe("AgentRunsService.ingest", () => {
  let info: jest.SpyInstance;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("AC-01: creates the run for the credential user and tenant and answers the 202 shape", async () => {
    const { service, repo } = setup(null);
    const res = await service.ingest(principal, body([ev(2), ev(1)]));
    expect(res).toEqual({ accepted: 2, ignored: 0, dropped: 0, shortId: "ab12", bound: false });
    expect(repo.withTransaction).toHaveBeenCalledWith("tenant-1", "user-1", expect.any(Function));
    expect(repo.lockRun).toHaveBeenNthCalledWith(1, TX, "tenant-1", "user-1", "claude-code", HASH);
    expect(repo.findOpenShortIds).toHaveBeenCalledWith(TX, "tenant-1", "user-1");
    expect(repo.insertRunIfAbsent).toHaveBeenCalledWith(
      TX,
      "tenant-1",
      "user-1",
      expect.objectContaining({
        hookCredentialId: "cred-1",
        agentKind: "claude-code",
        clientSessionHash: HASH,
        shortId: "ab12",
        now: NOW,
      }),
    );
    expect(repo.insertRunIfAbsent.mock.calls[0][3].id).toBe(repo.updateProgress.mock.calls[0][3]);
    expect(repo.lockRun).toHaveBeenCalledTimes(1);
    expect(repo.updateProgress).toHaveBeenCalledWith(TX, "tenant-1", "user-1", expect.any(String), {
      currentTool: "Edit",
      eventWindowCount: 2,
      lastSeq: 2,
      lastEventAt: NOW,
      receivedAt: NOW,
    });
  });

  it("BR-09: a run reopened under a NEW credential carries the new hook_credential_id in the batch-end patch", async () => {
    const dead = record({ hookCredentialId: "cred-dead", state: "ended", endedAt: NOW, endReason: "revoked", lastSeq: 3 });
    const { service, repo } = setup(dead);
    await service.ingest(principal, body([ev(4, { type: "state", state: "started", tool: undefined } as Partial<IngestEventDto>)]));
    expect(repo.updateProgress).toHaveBeenCalledTimes(1);
    expect(repo.updateProgress.mock.calls[0][4]).toMatchObject({ hookCredentialId: "cred-1" });
  });

  it("the credential id is untouched when the credential is the same, or when the batch accepts no event", async () => {
    const same = setup(record({ hookCredentialId: "cred-1", lastSeq: 0 }));
    await same.service.ingest(principal, body([ev(1)]));
    expect(same.repo.updateProgress.mock.calls[0][4]).not.toHaveProperty("hookCredentialId");

    const other = setup(record({ hookCredentialId: "cred-old", lastSeq: 5 }));
    const res = await other.service.ingest(principal, body([ev(4), ev(5)]));
    expect(res).toMatchObject({ accepted: 0, ignored: 2 });
    expect(other.repo.updateProgress).not.toHaveBeenCalled();
  });

  it("D-03: short id is extended by 2 up to 8 while it collides with an open run, fixed at creation", async () => {
    const { service, repo } = setup(null, ["ab12", "ab12cd"]);
    const res = await service.ingest(principal, body([ev(1)]));
    expect(repo.insertRunIfAbsent.mock.calls[0][3].shortId).toBe("ab12cd34");
    expect(res.shortId).toBe("ab12cd34");
    expect(pickShortId(HASH, new Set())).toBe("ab12");
    expect(pickShortId(HASH, new Set(["ab12", "ab12cd", "ab12cd34"]))).toBe("ab12cd34");
  });

  it("an existing run is not re-created and keeps its short id", async () => {
    const { service, repo } = setup(record({ shortId: "ffff", lastSeq: 5 }));
    const res = await service.ingest(principal, body([ev(6)]));
    expect(res.shortId).toBe("ffff");
    expect(repo.insertRunIfAbsent).not.toHaveBeenCalled();
    expect(repo.findOpenShortIds).not.toHaveBeenCalled();
  });

  it("AC-04: events at or below last_seq are ignored and the run is left unchanged", async () => {
    const { service, repo } = setup(record({ lastSeq: 5 }));
    const res = await service.ingest(principal, body([ev(4), ev(5)]));
    expect(res).toMatchObject({ accepted: 0, ignored: 2, dropped: 0 });
    expect(repo.updateProgress).not.toHaveBeenCalled();
  });

  it("AC-04: replaying the same batch is idempotent", async () => {
    const run = record({ lastSeq: 0 });
    const { service, repo } = setup(run);
    const first = await service.ingest(principal, body([ev(1), ev(2)]));
    expect(first.accepted).toBe(2);
    repo.lockRun.mockResolvedValue({ ...run, lastSeq: 2 });
    const second = await service.ingest(principal, body([ev(1), ev(2)]));
    expect(second).toMatchObject({ accepted: 0, ignored: 2, dropped: 0 });
    expect(repo.updateProgress).toHaveBeenCalledTimes(1);
  });

  it("AC-04: out-of-order events of one batch are applied sorted by seq; a repeated seq counts once", async () => {
    const { service, repo } = setup(record({ lastSeq: 0 }));
    const order: number[] = [];
    jest.spyOn(service as never, "applyEvent" as never).mockImplementation((async (_c: unknown, e: IngestEventDto) => {
      order.push(e.seq);
      return "accepted";
    }) as never);
    const res = await service.ingest(principal, body([ev(9), ev(3), ev(3), ev(7)]));
    expect(order).toEqual([3, 7, 9]);
    expect(res).toMatchObject({ accepted: 3, ignored: 1 });
    expect(repo.updateProgress.mock.calls[0][4].lastSeq).toBe(9);
  });

  it("BR-03: the seq bound is exactly max(last_seq, now_ms) + 86,400,000", async () => {
    const { service, repo } = setup(record({ lastSeq: 10 }));
    const res = await service.ingest(principal, body([ev(NOW_MS + DAY), ev(NOW_MS + DAY + 1)]));
    expect(res).toMatchObject({ accepted: 1, dropped: 1, ignored: 0 });
    expect(repo.updateProgress.mock.calls[0][4].lastSeq).toBe(NOW_MS + DAY);
  });

  it("BR-03: a last_seq above now moves the bound with it (large counters stay plain numbers)", async () => {
    const big = Number.MAX_SAFE_INTEGER - DAY - 10;
    const { service, repo } = setup(record({ lastSeq: big }));
    const res = await service.ingest(principal, body([ev(big + DAY), ev(big + DAY + 1)]));
    expect(res).toMatchObject({ accepted: 1, dropped: 1 });
    const patch = repo.updateProgress.mock.calls[0][4];
    expect(patch.lastSeq).toBe(big + DAY);
    expect(typeof patch.lastSeq).toBe("number");
  });

  it("BR-14 / AC-19: stale, future and out-of-bound events are dropped individually and counted separately", async () => {
    const at = (ms: number) => new Date(NOW_MS + ms).toISOString();
    const { service, repo } = setup(record({ lastSeq: 1 }));
    const res = await service.ingest(
      principal,
      body([
        ev(2, { at: at(-DAY) }), // exactly 24 h old: kept
        ev(3, { at: at(-DAY - 1000) }), // older than 24 h: dropped
        ev(4, { at: at(600_000) }), // exactly 10 min ahead: kept
        ev(5, { at: at(601_000) }), // more than 10 min ahead: dropped
        ev(NOW_MS + DAY + 1), // seq above the bound: dropped
        ev(1), // at last_seq: ignored
        ev(6),
      ]),
    );
    expect(res).toMatchObject({ accepted: 3, ignored: 1, dropped: 3 });
    expect(repo.updateProgress.mock.calls[0][4].lastSeq).toBe(6);
  });

  it("BR-14: a batch of only dropped events is not refused and changes nothing", async () => {
    const { service, repo } = setup(record({ lastSeq: 0 }));
    const res = await service.ingest(principal, body([ev(1, { at: new Date(NOW_MS - 2 * DAY).toISOString() })]));
    expect(res).toMatchObject({ accepted: 0, dropped: 1 });
    expect(repo.updateProgress).not.toHaveBeenCalled();
  });

  it("D-07: receive and event times come from the injected clock, not from the client's at", async () => {
    const { service, repo } = setup(record({ lastSeq: 0 }));
    await service.ingest(principal, body([ev(1, { at: new Date(NOW_MS - 1000).toISOString() })]));
    expect(repo.updateProgress.mock.calls[0][4]).toEqual({
      currentTool: "Edit",
      eventWindowCount: 1,
      lastSeq: 1,
      lastEventAt: NOW,
      receivedAt: NOW,
    });
  });

  it("bound is false by default and the port is only asked for bind events", async () => {
    const { service, binding } = setup(record({ lastSeq: 0 }));
    expect((await service.ingest(principal, body([ev(1)]))).bound).toBe(false);
    expect(binding.resolve).not.toHaveBeenCalled();
  });

  describe("ALY-201.5 binding (BR-05, AC-06, AC-22)", () => {
    const RESOLVED = { bound: true, specId: "s1", taskId: "t1", projectId: "p1", teamId: "team-1" };
    const bindEv = (seq: number, source: "skill" | "mcp" | "env" | "branch", keys: { spec?: string; task?: string } = { spec: "ALY-7" }) =>
      ev(seq, { type: "bind", bind: { source, ...keys } });

    it("AC-06: stores the resolved ids, team and source on the run and answers bound: true", async () => {
      const { service, repo, binding } = setup(record({ lastSeq: 0 }));
      binding.resolve.mockResolvedValue(RESOLVED);
      const res = await service.ingest(principal, body([bindEv(1, "mcp", { spec: "ALY-7", task: "ALY-7.3" })]));
      expect(res.bound).toBe(true);
      expect(binding.resolve).toHaveBeenCalledWith({ tenantId: "tenant-1", userId: "user-1" }, { spec: "ALY-7", task: "ALY-7.3" });
      expect(repo.updateProgress.mock.calls[0][4]).toMatchObject({
        specId: "s1",
        taskId: "t1",
        projectId: "p1",
        teamId: "team-1",
        bindingSource: "mcp",
      });
    });

    it("writes one allowlisted bind history row without keys", async () => {
      const { service, repo, binding } = setup(record({ lastSeq: 0 }));
      binding.resolve.mockResolvedValue(RESOLVED);
      await service.ingest(principal, body([ev(1, { type: "bind", bind: { source: "skill", spec: "ALY-7", role: "bridge", mode: "mission" as never } })]));
      const rows = repo.insertHistory.mock.calls[0][5];
      expect(rows).toHaveLength(1);
      expect(rows[0].kind).toBe("bind");
      expect(rows[0].payload).toEqual({ source: "skill", role: "bridge", mode: "mission" });
      expect(repo.trimHistory).toHaveBeenCalled();
    });

    it("BR-05: a weaker source never replaces the stored binding, an equal or stronger one does", async () => {
      const stored = { specId: "old", taskId: null, projectId: "pold", teamId: "told", bindingSource: "mcp" };
      for (const [source, replaces] of [
        ["branch", false],
        ["env", false],
        ["mcp", true],
        ["skill", true],
      ] as const) {
        const { service, repo, binding } = setup(record({ lastSeq: 0, ...stored }));
        binding.resolve.mockResolvedValue(RESOLVED);
        const res = await service.ingest(principal, body([bindEv(1, source)]));
        expect(res.bound).toBe(true);
        const progress = repo.updateProgress.mock.calls[0]?.[4] ?? {};
        if (replaces) expect(progress).toMatchObject({ specId: "s1", bindingSource: source });
        else {
          expect(progress).not.toHaveProperty("specId");
          expect(progress).not.toHaveProperty("bindingSource");
          expect(repo.insertHistory).not.toHaveBeenCalled();
        }
      }
    });

    it("within a batch the strongest source wins whatever the order", async () => {
      const { service, repo, binding } = setup(record({ lastSeq: 0 }));
      binding.resolve.mockResolvedValueOnce(RESOLVED).mockResolvedValueOnce({ ...RESOLVED, specId: "s2" });
      await service.ingest(principal, body([bindEv(1, "skill", { spec: "ALY-1" }), bindEv(2, "branch", { spec: "ALY-2" })]));
      expect(repo.updateProgress.mock.calls[0][4]).toMatchObject({ specId: "s1", bindingSource: "skill" });
    });

    describe("ALY-202.10 role and mode", () => {
      const roleEv = (seq: number, bind: Record<string, unknown>) => ev(seq, { type: "bind", bind: bind as never });

      it("persists role and mode from an accepted bind", async () => {
        const { service, repo, binding } = setup(record({ lastSeq: 0 }));
        binding.resolve.mockResolvedValue(RESOLVED);
        await service.ingest(principal, body([roleEv(1, { source: "skill", spec: "ALY-7", role: "bridge", mode: "mission" })]));
        expect(repo.updateProgress.mock.calls[0][4]).toMatchObject({ role: "bridge", bridgeMode: "mission" });
      });

      it("a later bind overrides and a bind lacking them keeps the held values", async () => {
        const { service, repo, binding } = setup(record({ lastSeq: 0, role: "session", bridgeMode: "launch" }));
        binding.resolve.mockResolvedValue(RESOLVED);
        await service.ingest(principal, body([roleEv(1, { source: "skill", spec: "ALY-7", role: "bridge", mode: "mission" }), roleEv(2, { source: "skill", spec: "ALY-7", mode: "repair" })]));
        expect(repo.updateProgress.mock.calls[0][4]).toMatchObject({ role: "bridge", bridgeMode: "repair" });

        const kept = setup(record({ lastSeq: 0, role: "bridge", bridgeMode: "launch" }));
        kept.binding.resolve.mockResolvedValue(RESOLVED);
        await kept.service.ingest(principal, body([roleEv(1, { source: "skill", spec: "ALY-7" })]));
        const progress = kept.repo.updateProgress.mock.calls[0][4];
        expect(progress).not.toHaveProperty("role");
        expect(progress).not.toHaveProperty("bridgeMode");
      });

      it("an unresolved key persists role and mode only: no binding, no history row", async () => {
        const { service, repo } = setup(record({ lastSeq: 0 }));
        await service.ingest(principal, body([roleEv(1, { source: "skill", spec: "NOPE-1", role: "bridge", mode: "mission" })]));
        const progress = repo.updateProgress.mock.calls[0][4];
        expect(progress).toMatchObject({ role: "bridge", bridgeMode: "mission" });
        expect(progress).not.toHaveProperty("specId");
        expect(progress).not.toHaveProperty("bindingSource");
        expect(repo.insertHistory).not.toHaveBeenCalled();
      });

      it("incoming values equal to the stored ones are a no-op", async () => {
        const { service, repo, binding } = setup(record({ lastSeq: 0, role: "bridge", bridgeMode: "mission" }));
        binding.resolve.mockResolvedValue(RESOLVED);
        await service.ingest(principal, body([roleEv(1, { source: "skill", spec: "ALY-7", role: "bridge", mode: "mission" })]));
        const progress = repo.updateProgress.mock.calls[0][4];
        expect(progress).not.toHaveProperty("role");
        expect(progress).not.toHaveProperty("bridgeMode");
      });

      it("a bind with only a role, or only a mode, and no spec/task persists it", async () => {
        const onlyRole = setup(record({ lastSeq: 0 }));
        await onlyRole.service.ingest(principal, body([roleEv(1, { source: "env", role: "session" })]));
        const a = onlyRole.repo.updateProgress.mock.calls[0][4];
        expect(a).toMatchObject({ role: "session" });
        expect(a).not.toHaveProperty("bridgeMode");
        expect(a).not.toHaveProperty("specId");

        const onlyMode = setup(record({ lastSeq: 0 }));
        await onlyMode.service.ingest(principal, body([roleEv(1, { source: "env", mode: "repair" })]));
        const b = onlyMode.repo.updateProgress.mock.calls[0][4];
        expect(b).toMatchObject({ bridgeMode: "repair" });
        expect(b).not.toHaveProperty("role");
        expect(onlyMode.repo.insertHistory).not.toHaveBeenCalled();
      });

      it("a weaker-source bind rejected by BR-05 still persists role/mode but no binding and no history row", async () => {
        const { service, repo, binding } = setup(record({ lastSeq: 0, specId: "old", bindingSource: "skill" }));
        binding.resolve.mockResolvedValue(RESOLVED);
        await service.ingest(principal, body([roleEv(1, { source: "branch", spec: "ALY-7", role: "bridge", mode: "mission" })]));
        const progress = repo.updateProgress.mock.calls[0][4];
        expect(progress).toMatchObject({ role: "bridge", bridgeMode: "mission" });
        expect(progress).not.toHaveProperty("specId");
        expect(progress).not.toHaveProperty("bindingSource");
        expect(repo.insertHistory).not.toHaveBeenCalled();
      });

      it("ALY-278 AC-01: a held bridge is never downgraded by a session bind, also with binding_source null", async () => {
        for (const source of ["env", "branch", "mcp", "skill"] as const) {
          const { service, repo } = setup(record({ lastSeq: 0, role: "bridge", bridgeMode: "launch", bindingSource: null }));
          await service.ingest(principal, body([roleEv(1, { source, role: "session" })]));
          expect(repo.updateProgress.mock.calls[0][4]).not.toHaveProperty("role");
        }
      });

      it("ALY-278 AC-02: a bridge bind applies from any source and sets a null mode", async () => {
        const { service, repo } = setup(record({ lastSeq: 0, role: "session", bridgeMode: null, specId: "old", bindingSource: "skill" }));
        await service.ingest(principal, body([roleEv(1, { source: "env", role: "bridge", mode: "mission" })]));
        expect(repo.updateProgress.mock.calls[0][4]).toMatchObject({ role: "bridge", bridgeMode: "mission" });
      });

      it("ALY-278 AC-03: a held mode is kept against a non-skill bind, also with binding_source null", async () => {
        for (const source of ["env", "branch", "mcp"] as const) {
          const { service, repo } = setup(record({ lastSeq: 0, role: "bridge", bridgeMode: "launch", bindingSource: null }));
          await service.ingest(principal, body([roleEv(1, { source, mode: "repair" })]));
          expect(repo.updateProgress.mock.calls[0][4]).not.toHaveProperty("bridgeMode");
        }
      });

      it("ALY-278 AC-04: a skill bind replaces a held mode", async () => {
        const { service, repo } = setup(record({ lastSeq: 0, role: "bridge", bridgeMode: "mission", bindingSource: null }));
        await service.ingest(principal, body([roleEv(1, { source: "skill", mode: "launch" })]));
        expect(repo.updateProgress.mock.calls[0][4]).toMatchObject({ bridgeMode: "launch" });
      });

      it("ALY-278 AC-05: a refused role or mode still lets the spec binding rule run", async () => {
        const { service, repo, binding } = setup(record({ lastSeq: 0, role: "bridge", bridgeMode: "launch" }));
        binding.resolve.mockResolvedValue(RESOLVED);
        await service.ingest(principal, body([roleEv(1, { source: "env", spec: "ALY-7", role: "session", mode: "repair" })]));
        const progress = repo.updateProgress.mock.calls[0][4];
        expect(progress).toMatchObject({ specId: "s1", bindingSource: "env" });
        expect(progress).not.toHaveProperty("role");
        expect(progress).not.toHaveProperty("bridgeMode");
      });

      it("ALY-278 AC-06: the history row carries the applied role and mode, and omits what the bind did not carry", async () => {
        const refused = setup(record({ lastSeq: 0, role: "bridge", bridgeMode: "launch" }));
        refused.binding.resolve.mockResolvedValue(RESOLVED);
        await refused.service.ingest(principal, body([roleEv(1, { source: "env", spec: "ALY-7", role: "session", mode: "repair" })]));
        expect(refused.repo.insertHistory.mock.calls[0][5][0].payload).toEqual({ source: "env", role: "bridge", mode: "launch" });

        const none = setup(record({ lastSeq: 0, role: "bridge", bridgeMode: "launch" }));
        none.binding.resolve.mockResolvedValue(RESOLVED);
        await none.service.ingest(principal, body([roleEv(1, { source: "env", spec: "ALY-7" })]));
        expect(none.repo.insertHistory.mock.calls[0][5][0].payload).toEqual({ source: "env" });
      });

      it("a bind that is not accepted (at or below last_seq) persists no role/mode", async () => {
        const { service, repo, binding } = setup(record({ lastSeq: 5 }));
        binding.resolve.mockResolvedValue(RESOLVED);
        const res = await service.ingest(principal, body([roleEv(5, { source: "skill", spec: "ALY-7", role: "bridge", mode: "mission" })]));
        expect(res).toMatchObject({ accepted: 0, ignored: 1 });
        for (const call of repo.updateProgress.mock.calls) {
          expect(call[4]).not.toHaveProperty("role");
          expect(call[4]).not.toHaveProperty("bridgeMode");
        }
      });
    });

    it("AC-06: an unresolvable key stores nothing, keeps an existing binding and answers the same bound", async () => {
      const unbound = setup(record({ lastSeq: 0 }));
      expect((await unbound.service.ingest(principal, body([bindEv(1, "skill")]))).bound).toBe(false);
      expect(unbound.repo.updateProgress.mock.calls[0][4]).not.toHaveProperty("specId");
      expect(unbound.repo.insertHistory).not.toHaveBeenCalled();

      const held = setup(record({ lastSeq: 0, specId: "old", bindingSource: "env" }));
      expect((await held.service.ingest(principal, body([bindEv(1, "skill")]))).bound).toBe(true);
      expect(held.repo.updateProgress.mock.calls[0][4]).not.toHaveProperty("specId");
    });

    it("resolves once per distinct key set in a batch", async () => {
      const { service, binding } = setup(record({ lastSeq: 0 }));
      binding.resolve.mockResolvedValue(RESOLVED);
      await service.ingest(principal, body([bindEv(1, "env"), bindEv(2, "mcp"), bindEv(3, "skill", { spec: "ALY-8" })]));
      expect(binding.resolve).toHaveBeenCalledTimes(2);
    });

    it("sub_start stores the readable sub.task id only; unreadable stores null (AC-22)", async () => {
      const start = ev(1, { type: "sub_start", sub: { id: "a1", type: "Explore", task: "ALY-7.3" } as never });
      const ok = setup(record({ lastSeq: 0 }));
      ok.binding.resolve.mockResolvedValue(RESOLVED);
      await ok.service.ingest(principal, body([start]));
      expect(ok.binding.resolve).toHaveBeenCalledWith({ tenantId: "tenant-1", userId: "user-1" }, { task: "ALY-7.3" });
      expect(ok.repo.insertSubagents.mock.calls[0][4][0].taskId).toBe("t1");
      expect(JSON.stringify(ok.repo.insertSubagents.mock.calls[0][4])).not.toContain("ALY-7.3");

      const no = setup(record({ lastSeq: 0 }));
      await no.service.ingest(principal, body([start]));
      expect(no.repo.insertSubagents.mock.calls[0][4][0].taskId).toBeNull();
    });

    it("resolution happens before the transaction is entered", async () => {
      const { service, repo, binding } = setup(record({ lastSeq: 0 }));
      binding.resolve.mockResolvedValue(RESOLVED);
      await service.ingest(principal, body([bindEv(1, "skill")]));
      expect(binding.resolve.mock.invocationCallOrder[0]).toBeLessThan(repo.withTransaction.mock.invocationCallOrder[0]);
    });

    it("a batch without bind or sub.task keys makes zero binding calls", async () => {
      const { service, binding } = setup(record({ lastSeq: 0 }));
      await service.ingest(principal, body([ev(1), ev(2, { type: "sub_start", sub: { id: "a", type: "x" } as never }), bindEv(3, "env", {})]));
      expect(binding.resolve).not.toHaveBeenCalled();
    });

    it("distinct key sets are capped; the excess is unresolved with no lookup", async () => {
      const { service, repo, binding } = setup(record({ lastSeq: 0 }));
      binding.resolve.mockResolvedValue(RESOLVED);
      const total = MAX_BINDING_KEY_SETS_PER_BATCH + 40;
      const events = Array.from({ length: total }, (_, i) => bindEv(i + 1, "env", { spec: `ALY-${i + 1}` }));
      const res = await service.ingest(principal, body(events));
      expect(binding.resolve).toHaveBeenCalledTimes(MAX_BINDING_KEY_SETS_PER_BATCH);
      expect(res.bound).toBe(true);
      expect(repo.updateProgress.mock.calls[0][4]).toMatchObject({ bindingSource: "env" });
    });

    it("sets beyond the cap bind nothing", async () => {
      const { service, binding } = setup(record({ lastSeq: 0 }));
      binding.resolve.mockImplementation(async (_c: unknown, keys: { spec?: string }) =>
        keys.spec === "ALY-last" ? RESOLVED : { bound: false },
      );
      const events = Array.from({ length: MAX_BINDING_KEY_SETS_PER_BATCH }, (_, i) => bindEv(i + 1, "env", { spec: `ALY-${i + 1}` }));
      events.push(bindEv(MAX_BINDING_KEY_SETS_PER_BATCH + 1, "env", { spec: "ALY-last" }));
      expect((await service.ingest(principal, body(events))).bound).toBe(false);
      expect(binding.resolve).not.toHaveBeenCalledWith(expect.anything(), { spec: "ALY-last" });
    });

    it("work depends on the keys sent, not on the outcome (found, missing, unreadable)", async () => {
      const counts: number[] = [];
      for (const outcome of [RESOLVED, { bound: false }, { bound: false }]) {
        const { service, binding } = setup(record({ lastSeq: 0 }));
        binding.resolve.mockResolvedValue(outcome);
        await service.ingest(principal, body([bindEv(1, "env", { spec: "ALY-1", task: "ALY-1.1" })]));
        counts.push(binding.resolve.mock.calls.length);
      }
      expect(counts).toEqual([1, 1, 1]);
    });

    it("a resolved binding equal to the held one persists nothing and writes no history row", async () => {
      const { service, repo, binding } = setup(record({ lastSeq: 0, specId: "s1", taskId: "t1", projectId: "p1", teamId: "team-1", bindingSource: "mcp" }));
      binding.resolve.mockResolvedValue(RESOLVED);
      const res = await service.ingest(principal, body([bindEv(1, "mcp", { spec: "ALY-7", task: "ALY-7.3" })]));
      expect(res.bound).toBe(true);
      expect(repo.updateProgress.mock.calls[0][4]).not.toHaveProperty("specId");
      expect(repo.updateProgress.mock.calls[0][4]).not.toHaveProperty("bindingSource");
      expect(repo.insertHistory).not.toHaveBeenCalled();
    });

    it("a sub_start without sub.task does not ask the port", async () => {
      const { service, binding, repo } = setup(record({ lastSeq: 0 }));
      await service.ingest(principal, body([ev(1, { type: "sub_start", sub: { id: "a1", type: "Explore" } as never })]));
      expect(binding.resolve).not.toHaveBeenCalled();
      expect(repo.insertSubagents.mock.calls[0][4][0].taskId).toBeNull();
    });
  });

  it("AC-16: logs only counts, ids and codes", async () => {
    const { service } = setup(record({ lastSeq: 0 }));
    await service.ingest(principal, body([ev(1, { tool: "SecretTool" }), ev(2, { at: new Date(NOW_MS - 2 * DAY).toISOString() })]));
    const logged = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
    expect(info).toHaveBeenCalled();
    expect(logged).not.toContain(HASH);
    expect(logged).not.toContain("SecretTool");
    expect(logged).not.toContain("alyh_");
    expect(logged).toContain('"accepted":1');
    expect(logged).toContain('"dropped":1');
  });

  it("a new session whose events are all dropped creates no run and answers a stable 202", async () => {
    const { service, repo } = setup(null);
    repo.lockRun.mockReset().mockResolvedValue(null);
    const res = await service.ingest(principal, body([ev(1, { at: new Date(NOW_MS - 2 * DAY).toISOString() }), ev(NOW_MS + DAY + 1)]));
    expect(res).toEqual({ accepted: 0, ignored: 0, dropped: 2, shortId: null, bound: false });
    expect(repo.insertRunIfAbsent).not.toHaveBeenCalled();
    expect(repo.findOpenShortIds).not.toHaveBeenCalled();
    expect(repo.updateProgress).not.toHaveBeenCalled();
  });

  it("a new session with a mixed batch creates the run and counts each reason", async () => {
    const { service, repo } = setup(null);
    const res = await service.ingest(principal, body([ev(1), ev(2, { at: new Date(NOW_MS - 2 * DAY).toISOString() })]));
    expect(res).toEqual({ accepted: 1, ignored: 0, dropped: 1, shortId: "ab12", bound: false });
    expect(repo.insertRunIfAbsent).toHaveBeenCalledTimes(1);
  });

  it("an existing run receiving only dropped events is left unchanged", async () => {
    const { service, repo } = setup(record({ lastSeq: 3, shortId: "ffff" }));
    const res = await service.ingest(principal, body([ev(4, { at: new Date(NOW_MS - 2 * DAY).toISOString() })]));
    expect(res).toEqual({ accepted: 0, ignored: 0, dropped: 1, shortId: "ffff", bound: false });
    expect(repo.updateProgress).not.toHaveBeenCalled();
    expect(repo.insertRunIfAbsent).not.toHaveBeenCalled();
  });
});

describe("toSafeNumber", () => {
  it("passes values up to MAX_SAFE_INTEGER through and clamps above it", () => {
    expect(toSafeNumber(BigInt(0))).toBe(0);
    expect(toSafeNumber(BigInt(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    expect(toSafeNumber(BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1))).toBe(Number.MAX_SAFE_INTEGER);
    expect(toSafeNumber(BigInt("9223372036854775807"))).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("AgentRunsService.ingest: state machine, subagents, history and caps (ALY-201.4)", () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const stateEv = (seq: number, state: IngestEventDto["state"], code?: IngestEventDto["code"]): IngestEventDto =>
    ({ seq, at: NOW.toISOString(), type: "state", state, code }) as IngestEventDto;
  const sub = (seq: number, type: "sub_start" | "sub_tool" | "sub_stop", id = "a1", extra: Record<string, unknown> = {}): IngestEventDto =>
    ({
      seq,
      at: NOW.toISOString(),
      type,
      sub: { id, type: "allye:bridge-pilot", ...(extra.outcome ? { outcome: extra.outcome } : {}) },
      ...(extra.tool ? { tool: extra.tool } : {}),
    }) as IngestEventDto;
  const progress = (repo: ReturnType<typeof setup>["repo"]) => repo.updateProgress.mock.calls[0][4];

  it("AC-17: a batch of tool and sub_tool events that change no state writes no history and trims nothing", async () => {
    const { service, repo } = setup(record());
    repo.listSubagents.mockResolvedValue([
      { id: "s1", clientAgentId: "a1", agentType: "x", role: null, state: "running", outcome: null, endedAt: null, lastTool: null, lastEventAt: NOW },
    ]);
    const res = await service.ingest(principal, body([ev(1, { tool: "Bash" }), sub(2, "sub_tool", "a1", { tool: "Read" })]));
    expect(res.accepted).toBe(2);
    expect(repo.insertHistory).not.toHaveBeenCalled();
    expect(repo.trimHistory).not.toHaveBeenCalled();
    expect(progress(repo)).toMatchObject({ currentTool: "Bash" });
    expect(repo.updateSubagent).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", "s1", {
      state: "running",
      outcome: null,
      endedAt: null,
      lastTool: "Read",
      lastEventAt: NOW,
    });
  });

  it("BR-04 / BR-10 / AC-05: a tool-only batch on a waiting_input run moves it to working and records one state history row (the state change wins over AC-17)", async () => {
    const { service, repo } = setup(record({ state: "waiting_input", stateSince: new Date(NOW_MS - 5000) }));
    await service.ingest(principal, body([ev(1, { tool: "Edit" })]));
    expect(progress(repo)).toMatchObject({ state: "working", stateSince: NOW, currentTool: "Edit" });
    const rows = repo.insertHistory.mock.calls[0][5];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "state", payload: { state: "working", from: "waiting_input" }, occurredAt: NOW });
  });

  it("a same-state event only refreshes last_event_at (no state fields, no history)", async () => {
    const { service, repo } = setup(record({ state: "idle" }));
    const res = await service.ingest(principal, body([stateEv(1, "idle", "turn_ended")]));
    expect(res.accepted).toBe(1);
    expect(progress(repo)).toEqual({ eventWindowCount: 1, lastSeq: 1, lastEventAt: NOW, receivedAt: NOW });
    expect(repo.insertHistory).not.toHaveBeenCalled();
  });

  it("AC-24: state ended stores ended_at, end_reason and the history row", async () => {
    const { service, repo } = setup(record({ stateSince: new Date(NOW_MS - 1000) }));
    await service.ingest(principal, body([stateEv(1, "ended", "end_logout")]));
    expect(progress(repo)).toMatchObject({ state: "ended", endedAt: NOW, endReason: "logout", stateSince: NOW });
    expect(repo.insertHistory.mock.calls[0][5][0].payload).toEqual({ state: "ended", from: "working", code: "logout" });
  });

  it("BR-04: events on a session-ended run are ignored, counted in ignored, and do not refresh the run", async () => {
    const { service, repo } = setup(record({ state: "ended", endedAt: NOW, endReason: "clear", lastSeq: 0 }));
    const res = await service.ingest(principal, body([ev(1), sub(2, "sub_start"), stateEv(3, "ended", "end_other")]));
    expect(res).toMatchObject({ accepted: 0, ignored: 3, dropped: 0 });
    expect(progress(repo)).toEqual({ eventWindowCount: 3, lastSeq: 3 });
    expect(repo.listSubagents).toHaveBeenCalledTimes(0);
    expect(repo.insertHistory).not.toHaveBeenCalled();
  });

  it("BR-04: state started reopens a session-ended run, later events of the same batch then apply", async () => {
    const { service, repo } = setup(record({ state: "ended", endedAt: new Date(NOW_MS - 1000), endReason: "resume", lastSeq: 0 }));
    const res = await service.ingest(principal, body([ev(1), stateEv(2, "started"), ev(3, { tool: "Bash" })]));
    expect(res).toMatchObject({ accepted: 2, ignored: 1 });
    expect(progress(repo)).toMatchObject({ state: "started", endedAt: null, endReason: null, currentTool: "Bash" });
    expect(repo.insertHistory.mock.calls[0][5][0].payload).toEqual({ state: "started", from: "ended", reopened: true });
  });

  it("BR-04: any event reopens an expired run", async () => {
    const { service, repo } = setup(record({ state: "ended", endedAt: new Date(NOW_MS - 1000), endReason: "expired" }));
    const res = await service.ingest(principal, body([ev(1, { tool: "Bash" })]));
    expect(res.accepted).toBe(1);
    expect(progress(repo)).toMatchObject({ state: "working", endedAt: null, endReason: null });
  });

  describe("ALY-216 end_process_gone (BR-06, D-02, AC-13)", () => {
    const bound = { projectId: "p1", specId: "s1", taskId: "t1", teamId: "team-1", bindingSource: "mcp" };

    it("accepts the end, stores end_reason expired, writes history code process_gone and publishes the ended change", async () => {
      const { service, repo, sink } = setup(record({ state: "idle", stateSince: new Date(NOW_MS - 1000), ...bound }));
      const res = await service.ingest(principal, body([stateEv(1, "ended", "end_process_gone")]));
      expect(res).toMatchObject({ accepted: 1, ignored: 0, dropped: 0, bound: true });
      expect(progress(repo)).toMatchObject({ state: "ended", endedAt: NOW, endReason: "expired", stateSince: NOW });
      expect(progress(repo)).not.toHaveProperty("specId");
      expect(progress(repo)).not.toHaveProperty("bindingSource");
      expect(repo.insertHistory.mock.calls[0][5][0].payload).toEqual({ state: "ended", from: "idle", code: "process_gone" });
      expect(sink.publish.mock.calls[0][0]).toEqual({ kind: "ended", tenantId: "tenant-1", userId: "user-1", runId: "run-1" });
    });

    it("the run reopens on the next event of any type and keeps its binding", async () => {
      const gone = record({ state: "ended", endedAt: new Date(NOW_MS - 1000), endReason: "expired", lastSeq: 1, ...bound });
      for (const event of [ev(2, { tool: "Bash" }), sub(2, "sub_tool"), stateEv(2, "idle", "turn_ended")]) {
        const { service, repo } = setup({ ...gone });
        const res = await service.ingest(principal, body([event]));
        expect(res).toMatchObject({ accepted: 1, ignored: 0, bound: true });
        expect(progress(repo)).toMatchObject({ endedAt: null, endReason: null });
        expect(progress(repo).state).not.toBe("ended");
        for (const key of Object.keys(bound)) expect(progress(repo)).not.toHaveProperty(key);
        expect(repo.insertHistory.mock.calls[0][5][0].payload).toMatchObject({ from: "ended", reopened: true });
      }
    });
  });

  it("AC-21: a second gates event replaces the first, an empty one clears; state is untouched", async () => {
    const gates = (seq: number, g: IngestEventDto["gates"]) => ({ seq, at: NOW.toISOString(), type: "gates", gates: g }) as IngestEventDto;
    const first = setup(record({ state: "waiting_input", gates: ["SHIELD_CLEAR"] }));
    await first.service.ingest(principal, body([gates(1, ["CI_PENDING"]), gates(2, ["WATCHER_APPROVED"])]));
    expect(progress(first.repo)).toEqual({
      gates: ["WATCHER_APPROVED"],
      eventWindowCount: 2,
      lastSeq: 2,
      lastEventAt: NOW,
      receivedAt: NOW,
    });
    expect(first.repo.insertHistory.mock.calls[0][5].map((r: NewRow) => r.kind)).toEqual(["gates", "gates"]);
    const cleared = setup(record({ gates: ["CI_PENDING"] }));
    await cleared.service.ingest(principal, body([gates(1, [])]));
    expect(progress(cleared.repo).gates).toEqual([]);
    expect(progress(cleared.repo).state).toBeUndefined();
  });

  it("AC-23: history rows are written then trimmed to 1000 in the same transaction", async () => {
    const { service, repo } = setup(record());
    await service.ingest(principal, body([stateEv(1, "idle"), stateEv(2, "working")]));
    expect(repo.insertHistory).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", NOW, expect.any(Array));
    expect(repo.trimHistory).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", 1000);
    expect(repo.insertHistory.mock.invocationCallOrder[0]).toBeLessThan(repo.trimHistory.mock.invocationCallOrder[0]);
  });

  it("BR-10: history payloads carry only allowlisted scalar keys (no tool, path or text)", async () => {
    const { service, repo } = setup(record());
    await service.ingest(principal, body([stateEv(1, "idle", "turn_ended"), sub(2, "sub_start"), sub(3, "sub_stop", "a1", { outcome: "pass" })]));
    const rows: NewRow[] = repo.insertHistory.mock.calls[0][5];
    expect(rows.map((r) => r.kind)).toEqual(["state", "state", "sub_start", "sub_stop"]);
    for (const r of rows) expect(JSON.stringify(r.payload)).not.toMatch(/Edit|Bash/);
    expect(rows[2].payload).toEqual({ sub: "a1", type: "allye:bridge-pilot", role: "pilot" });
    expect(rows[3].payload).toEqual({ sub: "a1", type: "allye:bridge-pilot", outcome: "pass" });
  });

  describe("subagents (BR-11)", () => {
    it("sub_start creates a running subagent with the derived role, keyed by client id, task null", async () => {
      const { service, repo } = setup(record());
      await service.ingest(principal, body([sub(1, "sub_start")]));
      expect(repo.listSubagents).toHaveBeenCalledTimes(1);
      const [, , , runId, created] = repo.insertSubagents.mock.calls[0];
      expect(runId).toBe("run-1");
      expect(created).toEqual([
        expect.objectContaining({ clientAgentId: "a1", agentType: "allye:bridge-pilot", role: "pilot", state: "running", startedAt: NOW }),
      ]);
      expect(created[0]).toHaveProperty("taskId", null);
    });

    it("sub_start then sub_stop in one batch inserts the subagent already ended (outcome unknown)", async () => {
      const { service, repo } = setup(record());
      await service.ingest(principal, body([sub(1, "sub_start", "a1"), sub(2, "sub_stop", "a1")]));
      expect(repo.insertSubagents.mock.calls[0][4]).toEqual([
        expect.objectContaining({ state: "ended", outcome: "unknown", endedAt: NOW }),
      ]);
      expect(repo.updateSubagent).not.toHaveBeenCalled();
    });

    it("sub_stop of a stored running subagent ends it, outcome unknown when absent, kept when given", async () => {
      const stored = (id: string) => ({ id: `s-${id}`, clientAgentId: id, agentType: "x", role: null, state: "running", outcome: null, endedAt: null, lastTool: null, lastEventAt: NOW });
      const { service, repo } = setup(record());
      repo.listSubagents.mockResolvedValue([stored("a1"), stored("a2")]);
      await service.ingest(principal, body([sub(1, "sub_stop", "a1"), sub(2, "sub_stop", "a2", { outcome: "fail" })]));
      const patches = repo.updateSubagent.mock.calls.map((c: unknown[]) => [c[4], c[5]]);
      expect(patches).toEqual([
        ["s-a1", expect.objectContaining({ state: "ended", outcome: "unknown", endedAt: NOW })],
        ["s-a2", expect.objectContaining({ state: "ended", outcome: "fail", endedAt: NOW })],
      ]);
    });

    // ALY-216 BR-11, D-14: a sub id first seen through sub_tool / sub_stop is recorded, not ignored.
    const EARLIER = new Date(NOW_MS - 30_000);
    const atEarlier = (e: IngestEventDto): IngestEventDto => ({ ...e, at: EARLIER.toISOString() }) as IngestEventDto;

    it("AC-21: a sub_tool for an unknown id records the subagent running, started at the event's at, and still forces working", async () => {
      const { service, repo, sink } = setup(record({ state: "idle" }));
      const res = await service.ingest(principal, body([atEarlier(sub(1, "sub_tool", "ghost", { tool: "Read" }))]));
      expect(res).toMatchObject({ accepted: 1, dropped: 0 });
      expect(repo.updateSubagent).not.toHaveBeenCalled();
      const created = repo.insertSubagents.mock.calls[0][4];
      expect(created).toEqual([
        expect.objectContaining({
          clientAgentId: "ghost",
          agentType: "allye:bridge-pilot",
          role: "pilot",
          state: "running",
          outcome: null,
          endedAt: null,
          lastTool: "Read",
          startedAt: EARLIER,
          lastEventAt: NOW,
          taskId: null,
        }),
      ]);
      expect(progress(repo)).toMatchObject({ state: "working" });
      const rows: NewRow[] = repo.insertHistory.mock.calls[0][5];
      expect(rows.filter((r) => r.kind !== "state").map((r) => [r.kind, r.payload])).toEqual([
        ["sub_start", { sub: "ghost", type: "allye:bridge-pilot", role: "pilot" }],
      ]);
      expect(sink.publish.mock.calls.map((c) => c[0])).toContainEqual(
        expect.objectContaining({ kind: "subagent", runId: "run-1", subagentId: created[0].id }),
      );
    });

    it("AC-22: a sub_stop for an unknown id records the subagent ended with its outcome, sub_start then sub_stop rows", async () => {
      const { service, repo, sink } = setup(record());
      await service.ingest(principal, body([atEarlier(sub(1, "sub_stop", "late", { outcome: "pass" })), sub(2, "sub_stop", "other")]));
      const created = repo.insertSubagents.mock.calls[0][4];
      expect(created).toEqual([
        expect.objectContaining({ clientAgentId: "late", role: "pilot", state: "ended", outcome: "pass", startedAt: EARLIER, endedAt: NOW }),
        expect.objectContaining({ clientAgentId: "other", state: "ended", outcome: "unknown", startedAt: NOW, endedAt: NOW }),
      ]);
      const rows: NewRow[] = repo.insertHistory.mock.calls[0][5];
      expect(rows.filter((r) => r.kind !== "state").map((r) => [r.kind, r.payload])).toEqual([
        ["sub_start", { sub: "late", type: "allye:bridge-pilot", role: "pilot" }],
        ["sub_stop", { sub: "late", type: "allye:bridge-pilot", outcome: "pass" }],
        ["sub_start", { sub: "other", type: "allye:bridge-pilot", role: "pilot" }],
        ["sub_stop", { sub: "other", type: "allye:bridge-pilot", outcome: "unknown" }],
      ]);
      const subChanges = sink.publish.mock.calls.map((c) => c[0]).filter((c) => c.kind === "subagent");
      expect(subChanges.map((c) => c.subagentId)).toEqual([created[0].id, created[1].id]);
    });

    it("AC-23, ALY-262.7: at 128 step rows a sub_tool or sub_stop of a new id records nothing and is dropped", async () => {
      const full = Array.from({ length: 128 }, (_, i) => ({
        id: `s${i}`, clientAgentId: `old${i}`, agentType: "x", role: null, state: "ended", outcome: "pass", endedAt: NOW, lastTool: null, lastEventAt: NOW,
      }));
      const { service, repo, sink } = setup(record({ state: "idle" }));
      repo.listSubagents.mockResolvedValue(full);
      const res = await service.ingest(principal, body([sub(1, "sub_tool", "n1", { tool: "Read" }), sub(2, "sub_stop", "n2")]));
      expect(res).toMatchObject({ accepted: 0, dropped: 2 });
      expect(repo.insertSubagents).not.toHaveBeenCalled();
      expect(repo.insertHistory).not.toHaveBeenCalled();
      expect(progress(repo)).not.toHaveProperty("state");
      expect(sink.publish.mock.calls.map((c) => c[0].kind)).not.toContain("subagent");
      expect(warn).toHaveBeenCalledWith("agent_runs.cap_hit", expect.objectContaining({ data: expect.objectContaining({ droppedBySubagentCap: 2 }) }));
    });

    it("AC-23: a later sub_start for an id first seen through sub_tool or sub_stop inserts nothing new and keeps it", async () => {
      const { service, repo } = setup(record());
      await service.ingest(
        principal,
        body([
          atEarlier(sub(1, "sub_tool", "t1")),
          atEarlier(sub(2, "sub_stop", "s1", { outcome: "fail" })),
          sub(3, "sub_start", "t1"),
          sub(4, "sub_start", "s1"),
        ]),
      );
      expect(repo.insertSubagents).toHaveBeenCalledTimes(1);
      expect(repo.insertSubagents.mock.calls[0][4]).toEqual([
        expect.objectContaining({ clientAgentId: "t1", state: "running", outcome: null, startedAt: EARLIER }),
        expect.objectContaining({ clientAgentId: "s1", state: "ended", outcome: "fail", startedAt: EARLIER, endedAt: NOW }),
      ]);
      const rows: NewRow[] = repo.insertHistory.mock.calls[0][5];
      expect(rows.filter((r) => r.kind === "sub_start").map((r) => r.payload.sub)).toEqual(["t1", "s1"]);
    });

    it("AC-23: a sub_start in a later batch for a stored first-seen id inserts nothing and writes no history", async () => {
      const { service, repo } = setup(record());
      repo.listSubagents.mockResolvedValue([
        { id: "s-t1", clientAgentId: "t1", agentType: "allye:bridge-pilot", role: "pilot", state: "ended", outcome: "pass", endedAt: NOW, lastTool: null, lastEventAt: NOW },
      ]);
      await service.ingest(principal, body([sub(1, "sub_start", "t1")]));
      expect(repo.insertSubagents).not.toHaveBeenCalled();
      expect(repo.insertHistory).not.toHaveBeenCalled();
      expect(repo.updateSubagent).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", "s-t1", expect.objectContaining({ state: "ended", outcome: "pass", endedAt: NOW }));
    });

    it("BR-07, ALY-262.7: the 129th step row of a new id is dropped and counted, the first 128 are kept", async () => {
      const existing = Array.from({ length: 127 }, (_, i) => ({
        id: `s${i}`, clientAgentId: `old${i}`, agentType: "x", role: null, state: "ended", outcome: "pass", endedAt: NOW, lastTool: null, lastEventAt: NOW,
      }));
      const { service, repo } = setup(record({ state: "waiting_input" }));
      repo.listSubagents.mockResolvedValue(existing);
      const res = await service.ingest(principal, body([sub(1, "sub_start", "n1"), sub(2, "sub_start", "n2"), sub(3, "sub_start", "n1")]));
      expect(res).toMatchObject({ accepted: 2, dropped: 1 });
      expect(repo.insertSubagents.mock.calls[0][4].map((s: { clientAgentId: string }) => s.clientAgentId)).toEqual(["n1"]);
      expect(warn).toHaveBeenCalledWith("agent_runs.cap_hit", expect.objectContaining({ data: expect.objectContaining({ droppedBySubagentCap: 1 }) }));
    });

    it("a repeated sub_start of a known id creates nothing", async () => {
      const { service, repo } = setup(record());
      repo.listSubagents.mockResolvedValue([
        { id: "s1", clientAgentId: "a1", agentType: "x", role: null, state: "running", outcome: null, endedAt: null, lastTool: null, lastEventAt: NOW },
      ]);
      const res = await service.ingest(principal, body([sub(1, "sub_start", "a1")]));
      expect(res.accepted).toBe(1);
      expect(repo.insertSubagents).not.toHaveBeenCalled();
      expect(repo.insertHistory).not.toHaveBeenCalled();
    });
  });

  describe("event cap (BR-07, AC-09): durable window under the run lock", () => {
    const HOUR = 3_600_000;
    const two = () => body([ev(1), ev(2)]);

    it("the 2,000th event of the window is accepted and the 2,001st is dropped and counted", async () => {
      const { service, repo } = setup(record({ eventWindowCount: 1999 }));
      const res = await service.ingest(principal, two());
      expect(res).toMatchObject({ accepted: 1, dropped: 1, ignored: 0 });
      expect(progress(repo)).toMatchObject({ eventWindowCount: 2000, lastSeq: 2 });
      expect(progress(repo)).not.toHaveProperty("eventWindowStartedAt");
      expect(warn).toHaveBeenCalledWith("agent_runs.cap_hit", expect.objectContaining({ data: expect.objectContaining({ droppedByEventCap: 1 }) }));
    });

    it("a full window drops the whole batch, advances last_seq and leaves the count at 2,000", async () => {
      const { service, repo } = setup(record({ eventWindowCount: 2000 }));
      const res = await service.ingest(principal, two());
      expect(res).toMatchObject({ accepted: 0, dropped: 2 });
      expect(progress(repo)).toEqual({ lastSeq: 2 });
    });

    it("the window resets at exactly +1 h (start = now, count restarts) and not a millisecond before", async () => {
      const early = setup(record({ eventWindowStartedAt: new Date(NOW_MS - HOUR + 1), eventWindowCount: 2000 }));
      expect((await early.service.ingest(principal, two())).dropped).toBe(2);
      const exact = setup(record({ eventWindowStartedAt: new Date(NOW_MS - HOUR), eventWindowCount: 2000 }));
      const res = await exact.service.ingest(principal, two());
      expect(res).toMatchObject({ accepted: 2, dropped: 0 });
      expect(progress(exact.repo)).toMatchObject({ eventWindowStartedAt: NOW, eventWindowCount: 2 });
    });

    it("keeps no per-run state in process memory: the stored window decides, whichever replica serves", async () => {
      const a = setup(record({ eventWindowCount: 2000 }));
      expect((await a.service.ingest(principal, two())).dropped).toBe(2);
      const b = setup(record({ eventWindowCount: 0 }));
      expect((await b.service.ingest(principal, two())).accepted).toBe(2);
      expect(Object.keys(b.service)).not.toContain("rate");
    });

    it("a new run starts a window at now with count 0 and persists the batch count", async () => {
      const { service, repo } = setup(null);
      await service.ingest(principal, body([ev(1), ev(2), ev(3)]));
      expect(progress(repo)).toMatchObject({ eventWindowCount: 3 });
      expect(progress(repo)).not.toHaveProperty("eventWindowStartedAt");
    });

    it("the window is persisted with the batch-end updateProgress (no extra statement)", async () => {
      const { service, repo } = setup(record({ eventWindowCount: 5 }));
      await service.ingest(principal, two());
      expect(repo.updateProgress).toHaveBeenCalledTimes(1);
      expect(progress(repo)).toMatchObject({ eventWindowCount: 7 });
    });
  });

  describe("reopening an ended run honors the open-run cap (BR-07)", () => {
    const open = (n: number) => Array.from({ length: n }, (_, i) => `e${String(i).padStart(3, "0")}`);
    const endedRun = (reason: string) => record({ state: "ended", endedAt: new Date(NOW_MS - 1000), endReason: reason, stateSince: new Date(NOW_MS - 1000) });

    it.each(["expired", "live_off"])("reopen of a %s run at 20 open runs supersedes the oldest eligible, with a trimmed history row", async (reason) => {
      const { service, repo } = setup(endedRun(reason), open(20));
      repo.supersedeOldestEligible.mockResolvedValue({ id: "victim", shortId: "e003", fromState: "waiting_input" });
      const res = await service.ingest(principal, body([ev(1, { tool: "Bash" })]));
      expect(res).toMatchObject({ accepted: 1, dropped: 0 });
      expect(repo.lockUserRunCreation).toHaveBeenCalledWith(TX, "tenant-1", "user-1");
      expect(repo.supersedeOldestEligible).toHaveBeenCalledWith(TX, "tenant-1", "user-1", NOW, "run-1");
      const victimCall = repo.insertHistory.mock.calls.find((c: unknown[]) => c[3] === "victim");
      expect(victimCall?.[5][0]).toMatchObject({ kind: "state", payload: { state: "ended", from: "waiting_input", code: "superseded" } });
      expect(repo.trimHistory).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "victim", 1000);
      expect(progress(repo)).toMatchObject({ state: "working", endedAt: null, endReason: null });
    });

    it("state started reopens a session-ended run through the same cap", async () => {
      const { service, repo } = setup(endedRun("clear"), open(20));
      repo.supersedeOldestEligible.mockResolvedValue({ id: "victim", shortId: "e001", fromState: "idle" });
      const res = await service.ingest(principal, body([stateEv(1, "started")]));
      expect(res.accepted).toBe(1);
      expect(repo.supersedeOldestEligible).toHaveBeenCalledTimes(1);
    });

    it("none eligible: the reopening event is dropped, the run stays ended, no 422, a warn with counts only", async () => {
      const { service, repo } = setup(endedRun("expired"), open(20));
      const res = await service.ingest(principal, body([ev(1, { tool: "Bash" }), ev(2, { tool: "Read" })]));
      expect(res).toMatchObject({ accepted: 0, dropped: 2, ignored: 0 });
      expect(progress(repo)).not.toHaveProperty("state");
      expect(progress(repo)).not.toHaveProperty("endedAt");
      expect(progress(repo)).not.toHaveProperty("currentTool");
      expect(repo.insertHistory).not.toHaveBeenCalled();
      const logged = JSON.stringify(warn.mock.calls);
      expect(warn).toHaveBeenCalledWith("agent_runs.open_run_limit", expect.objectContaining({ data: expect.objectContaining({ openRuns: 20 }) }));
      expect(logged).not.toContain("Bash");
      expect(logged).not.toContain(HASH);
    });

    it("below the cap: lock and count, no eviction", async () => {
      const { service, repo } = setup(endedRun("expired"), open(19));
      const res = await service.ingest(principal, body([ev(1)]));
      expect(res.accepted).toBe(1);
      expect(repo.lockUserRunCreation).toHaveBeenCalledTimes(1);
      expect(repo.findOpenShortIds).toHaveBeenCalledTimes(1);
      expect(repo.supersedeOldestEligible).not.toHaveBeenCalled();
    });

    it("an ignored event on a session-ended run does not touch the cap; neither does a non-ended run", async () => {
      const ignoredRun = setup(endedRun("clear"), open(20));
      await ignoredRun.service.ingest(principal, body([ev(1)]));
      expect(ignoredRun.repo.lockUserRunCreation).not.toHaveBeenCalled();
      const live = setup(record(), open(20));
      await live.service.ingest(principal, body([ev(1)]));
      expect(live.repo.lockUserRunCreation).not.toHaveBeenCalled();
    });

    it("only the first reopening event of a batch pays the cap", async () => {
      const { service, repo } = setup(endedRun("expired"), open(19));
      await service.ingest(principal, body([ev(1), ev(2), ev(3)]));
      expect(repo.lockUserRunCreation).toHaveBeenCalledTimes(1);
    });
  });

  describe("reopen admission only for runs ended in the database", () => {
    const open20 = Array.from({ length: 20 }, (_, i) => `e${String(i).padStart(3, "0")}`);

    it("[state ended, state started] on a run still open in the DB takes no admission and no eviction", async () => {
      const { service, repo } = setup(record({ state: "working" }), open20);
      const res = await service.ingest(principal, body([stateEv(1, "ended", "end_clear"), stateEv(2, "started")]));
      expect(res).toMatchObject({ accepted: 2, ignored: 0, dropped: 0 });
      expect(repo.lockUserRunCreation).not.toHaveBeenCalled();
      expect(repo.findOpenShortIds).not.toHaveBeenCalled();
      expect(repo.supersedeOldestEligible).not.toHaveBeenCalled();
      expect(progress(repo)).toMatchObject({ state: "started" });
      expect(progress(repo)).not.toHaveProperty("endedAt");
    });

    it("the same batch on a run ended in the DB pays exactly one admission, excluding its own run id", async () => {
      const ended = record({ state: "ended", endedAt: new Date(NOW_MS - 1000), endReason: "clear" });
      const { service, repo } = setup(ended, open20.slice(0, 5));
      const res = await service.ingest(principal, body([stateEv(1, "ended", "end_other"), stateEv(2, "started")]));
      expect(res).toMatchObject({ accepted: 1, ignored: 1 });
      expect(repo.lockUserRunCreation).toHaveBeenCalledTimes(1);
      expect(repo.findOpenShortIds).toHaveBeenCalledTimes(1);
      expect(repo.findOpenShortIds).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1");
    });

    it("the victim query excludes the batch's own run id", async () => {
      const ended = record({ state: "ended", endedAt: new Date(NOW_MS - 1000), endReason: "expired" });
      const { service, repo } = setup(ended, open20);
      repo.supersedeOldestEligible.mockResolvedValue({ id: "victim", shortId: "e001", fromState: "idle" });
      await service.ingest(principal, body([ev(1)]));
      expect(repo.supersedeOldestEligible).toHaveBeenCalledWith(TX, "tenant-1", "user-1", NOW, "run-1");
    });

    it("a sub_start dropped by the 128 row cap on an ended run evicts nobody and takes no lock", async () => {
      const full = Array.from({ length: 128 }, (_, i) => ({
        id: `s${i}`, clientAgentId: `old${i}`, agentType: "x", role: null, state: "ended", outcome: "pass", endedAt: NOW, lastTool: null, lastEventAt: NOW,
      }));
      const ended = record({ state: "ended", endedAt: new Date(NOW_MS - 1000), endReason: "expired" });
      const { service, repo } = setup(ended, open20);
      repo.listSubagents.mockResolvedValue(full);
      const res = await service.ingest(principal, body([sub(1, "sub_start", "extra")]));
      expect(res).toMatchObject({ accepted: 0, dropped: 1 });
      expect(repo.lockUserRunCreation).not.toHaveBeenCalled();
      expect(repo.supersedeOldestEligible).not.toHaveBeenCalled();
      expect(repo.insertHistory).not.toHaveBeenCalled();
    });
  });

  describe("history on state-changing tool events and dropped subagents", () => {
    it("a tool-only batch on a working run writes no history row", async () => {
      const { service, repo } = setup(record({ state: "working" }));
      await service.ingest(principal, body([ev(1, { tool: "Bash" }), ev(2, { tool: "Read" })]));
      expect(repo.insertHistory).not.toHaveBeenCalled();
      expect(repo.trimHistory).not.toHaveBeenCalled();
    });

    it("a sub_start dropped by the 128 row cap on an idle run: dropped 1, no state change, no history row", async () => {
      const full = Array.from({ length: 128 }, (_, i) => ({
        id: `s${i}`, clientAgentId: `old${i}`, agentType: "x", role: null, state: "ended", outcome: "pass", endedAt: NOW, lastTool: null, lastEventAt: NOW,
      }));
      const { service, repo } = setup(record({ state: "idle" }));
      repo.listSubagents.mockResolvedValue(full);
      const res = await service.ingest(principal, body([sub(1, "sub_start", "extra")]));
      expect(res).toMatchObject({ accepted: 0, dropped: 1 });
      expect(progress(repo)).not.toHaveProperty("state");
      expect(repo.insertHistory).not.toHaveBeenCalled();
      expect(repo.insertSubagents).not.toHaveBeenCalled();
    });
  });

  describe("open run cap (BR-07, AC-09)", () => {
    const open20 = Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(3, "0")}`);

    it("takes the per-user lock before counting, only on the create path", async () => {
      const create = setup(null);
      await create.service.ingest(principal, body([ev(1)]));
      expect(create.repo.lockUserRunCreation).toHaveBeenCalledWith(TX, "tenant-1", "user-1");
      expect(create.repo.lockUserRunCreation.mock.invocationCallOrder[0]).toBeLessThan(create.repo.findOpenShortIds.mock.invocationCallOrder[0]);
      const existing = setup(record());
      await existing.service.ingest(principal, body([ev(1)]));
      expect(existing.repo.lockUserRunCreation).not.toHaveBeenCalled();
    });

    it("19 open runs: creates without superseding", async () => {
      const { service, repo } = setup(null, open20.slice(0, 19));
      await service.ingest(principal, body([ev(1)]));
      expect(repo.supersedeOldestEligible).not.toHaveBeenCalled();
      expect(repo.insertRunIfAbsent).toHaveBeenCalledTimes(1);
    });

    it("20 open runs: supersedes the oldest eligible (with a history row), then creates the new one", async () => {
      const { service, repo } = setup(null, open20);
      repo.supersedeOldestEligible.mockResolvedValue({ id: "old-run", shortId: "f003", fromState: "idle" });
      const res = await service.ingest(principal, body([ev(1)]));
      expect(repo.supersedeOldestEligible).toHaveBeenCalledWith(TX, "tenant-1", "user-1", NOW);
      const victimRows = repo.insertHistory.mock.calls.find((c: unknown[]) => c[3] === "old-run");
      expect(victimRows?.[5][0]).toMatchObject({ kind: "state", payload: { state: "ended", from: "idle", code: "superseded" } });
      expect(repo.trimHistory).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "old-run", 1000);
      expect(repo.supersedeOldestEligible.mock.invocationCallOrder[0]).toBeLessThan(repo.insertRunIfAbsent.mock.invocationCallOrder[0]);
      expect(res.accepted).toBe(1);
    });

    it("20 open runs and none eligible: 422 AGENT_RUN_LIMIT, nothing is created", async () => {
      const { service, repo } = setup(null, open20);
      await expect(service.ingest(principal, body([ev(1)]))).rejects.toMatchObject({ code: "AGENT_RUN_LIMIT", status: 422 });
      expect(repo.insertRunIfAbsent).not.toHaveBeenCalled();
      expect(repo.updateProgress).not.toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain(HASH);
    });

    it("20 open runs: events for an existing session are still accepted", async () => {
      const { service, repo } = setup(record());
      const res = await service.ingest(principal, body([ev(1)]));
      expect(res.accepted).toBe(1);
      expect(repo.findOpenShortIds).not.toHaveBeenCalled();
      expect(repo.supersedeOldestEligible).not.toHaveBeenCalled();
    });

    it("a lost unique-key race converges on the winner's row", async () => {
      const { service, repo } = setup(null);
      repo.insertRunIfAbsent.mockResolvedValue(false);
      repo.lockRun.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce(record({ id: "winner", shortId: "cafe" }));
      const res = await service.ingest(principal, body([ev(1)]));
      expect(res.shortId).toBe("cafe");
      expect(repo.updateProgress.mock.calls[0][3]).toBe("winner");
    });
  });

  describe("queries per batch (NFR-01)", () => {
    const total = (repo: ReturnType<typeof setup>["repo"]) =>
      Object.values(repo)
        .filter((f) => typeof f === "function" && "mock" in f)
        .reduce((n, f) => n + (f as jest.Mock).mock.calls.length, 0) - repo.withTransaction.mock.calls.length;

    it("existing run, tool only: 2 repository calls = 3 statements (lockRun is 2)", async () => {
      const { service, repo } = setup(record());
      await service.ingest(principal, body([ev(1)]));
      expect(total(repo)).toBe(2);
    });

    it("existing run with a state change: 5 calls = 6 statements (+ history insert and trim; ALY-268 AC-02: + one close of the open items on a Stop)", async () => {
      const { service, repo } = setup(record());
      await service.ingest(principal, body([stateEv(1, "idle")]));
      expect(total(repo)).toBe(5);
    });

    it("new run with a state change: 8 calls = 8 statements (lockRun miss, advisory lock, open count, insert, history, trim, progress; ALY-268 AC-02: + the close of a Stop)", async () => {
      const { service, repo } = setup(null);
      await service.ingest(principal, body([stateEv(1, "idle")]));
      expect(total(repo)).toBe(8);
    });

    it("existing run with a subagent start and a state change: 6 calls = 7 statements", async () => {
      const { service, repo } = setup(record({ state: "idle" }));
      await service.ingest(principal, body([sub(1, "sub_start")]));
      expect(total(repo)).toBe(6);
    });
  });
});

interface NewRow {
  kind: string;
  payload: Record<string, unknown>;
  occurredAt: Date;
}


describe("AgentRunsRepository against a fake transaction", () => {
  const T = "tenant-1";
  const U = "user-1";
  const fakeTx = (owned: number) => ({
    agentRun: { findFirst: jest.fn(), count: jest.fn().mockResolvedValue(owned) },
    agentSubagent: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    agentRunEvent: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    $executeRaw: jest.fn().mockResolvedValue(0),
  });
  const repo = new AgentRunsRepository({} as never);
  const newSub = { id: "s1", clientAgentId: "a1", segment: 0, agentType: "x", role: null, state: "running", startedAt: NOW, outcome: null, endedAt: null, lastTool: null, lastEventAt: NOW, taskId: null };

  it("insertSubagents verifies the run under (tenant, user) before inserting, and refuses a foreign run", async () => {
    const tx = fakeTx(1);
    await repo.insertSubagents(tx as never, T, U, "run-1", [newSub]);
    expect(tx.agentRun.count).toHaveBeenCalledWith({ where: { id: "run-1", tenant_id: T, user_id: U } });
    expect(tx.agentRun.count.mock.invocationCallOrder[0]).toBeLessThan(tx.agentSubagent.createMany.mock.invocationCallOrder[0]);
    const foreign = fakeTx(0);
    await expect(repo.insertSubagents(foreign as never, T, U, "run-x", [newSub])).rejects.toThrow("agent run not owned");
    expect(foreign.agentSubagent.createMany).not.toHaveBeenCalled();
  });

  it("ALY-262.7: insertSubagents writes the segment and skips a duplicate (run, client id, segment) with ON CONFLICT DO NOTHING", async () => {
    const tx = fakeTx(1);
    await repo.insertSubagents(tx as never, T, U, "run-1", [{ ...newSub, segment: 3 }]);
    const arg = tx.agentSubagent.createMany.mock.calls[0][0];
    expect(arg.skipDuplicates).toBe(true);
    expect(arg.data[0]).toMatchObject({ client_agent_id: "a1", segment: 3, run_id: "run-1", tenant_id: T });
  });

  it("ALY-262.7: listSubagents returns every segment row with its segment, scoped by tenant and user, agent then segment ascending", async () => {
    const tx = fakeTx(1) as unknown as { agentSubagent: { findMany: jest.Mock } };
    tx.agentSubagent.findMany = jest.fn().mockResolvedValue([
      { id: "s-0", client_agent_id: "a1", segment: 0, agent_type: "x", role: null, state: "ended", outcome: "pass", ended_at: NOW, last_tool: null, last_event_at: NOW, task_id: null, outcome_code: null, description: null },
      { id: "s-1", client_agent_id: "a1", segment: 1, agent_type: "x", role: null, state: "running", outcome: null, ended_at: null, last_tool: null, last_event_at: NOW, task_id: null, outcome_code: null, description: null },
    ]);
    const rows = await repo.listSubagents(tx as never, T, U, "run-1");
    expect(rows.map((r) => [r.id, r.clientAgentId, r.segment])).toEqual([["s-0", "a1", 0], ["s-1", "a1", 1]]);
    const arg = tx.agentSubagent.findMany.mock.calls[0][0];
    expect(arg.where).toMatchObject({ run_id: "run-1", tenant_id: T, run: { user_id: U } });
    expect(arg.orderBy).toEqual([{ client_agent_id: "asc" }, { segment: "asc" }]);
  });

  it("insertHistory has the same guard", async () => {
    const foreign = fakeTx(0);
    await expect(repo.insertHistory(foreign as never, T, U, "run-x", NOW, [{ id: "h", kind: "state", payload: {}, occurredAt: NOW }])).rejects.toThrow("agent run not owned");
    expect(foreign.agentRunEvent.createMany).not.toHaveBeenCalled();
  });

  it("the open-run listing and the victim query exclude the given run id", async () => {
    const tx = fakeTx(1) as ReturnType<typeof fakeTx> & { agentRun: { findMany: jest.Mock; updateMany: jest.Mock } };
    tx.agentRun.findMany = jest.fn().mockResolvedValue([]);
    tx.agentRun.updateMany = jest.fn();
    await repo.findOpenShortIds(tx as never, T, U, "run-1");
    expect(tx.agentRun.findMany.mock.calls[0][0].where).toMatchObject({ tenant_id: T, user_id: U, ended_at: null, id: { not: "run-1" } });
    tx.agentRun.findFirst.mockResolvedValue(null);
    await repo.supersedeOldestEligible(tx as never, T, U, NOW, "run-1");
    expect(tx.agentRun.findFirst.mock.calls[0][0].where.id).toEqual({ notIn: ["run-1"] });
    await repo.findOpenShortIds(tx as never, T, U);
    expect(tx.agentRun.findMany.mock.calls[1][0].where).not.toHaveProperty("id");
  });

  it("a run locked or created in the same transaction is already proven: no extra statement", async () => {
    const tx = fakeTx(1);
    tx.agentRun.findFirst.mockResolvedValue({
      id: "run-1", short_id: "ab12", state: "working", state_since: NOW, last_seq: BigInt(0), last_event_at: NOW, received_at: NOW,
      current_tool: null, note_code: null, project_id: null, spec_id: null, task_id: null, team_id: null, ended_at: null, end_reason: null,
      gates: [], event_window_started_at: NOW, event_window_count: 0,
    });
    (tx as unknown as { $queryRaw: jest.Mock }).$queryRaw = jest.fn().mockResolvedValue([{ id: "run-1" }]);
    await repo.lockRun(tx as never, T, U, "claude-code", HASH);
    await repo.insertSubagents(tx as never, T, U, "run-1", [newSub]);
    await repo.insertHistory(tx as never, T, U, "run-1", NOW, [{ id: "h", kind: "state", payload: {}, occurredAt: NOW }]);
    expect(tx.agentRun.count).not.toHaveBeenCalled();
  });

  it("rows of one batch get a server-assigned increasing received_at (base + index ms), whatever occurred_at says", async () => {
    const tx = fakeTx(1);
    const far = new Date(NOW_MS - DAY);
    await repo.insertHistory(tx as never, T, U, "run-1", NOW, [
      { id: "h0", kind: "state", payload: {}, occurredAt: far },
      { id: "h1", kind: "state", payload: {}, occurredAt: NOW },
      { id: "h2", kind: "gates", payload: {}, occurredAt: far },
    ]);
    const data = tx.agentRunEvent.createMany.mock.calls[0][0].data;
    expect(data.map((r: { received_at: Date }) => r.received_at.getTime())).toEqual([NOW_MS, NOW_MS + 1, NOW_MS + 2]);
  });

  it("the trim orders by the server-assigned received_at and never by occurred_at", async () => {
    const tx = fakeTx(1);
    await repo.trimHistory(tx as never, T, U, "run-1", 200);
    const sql = (tx.$executeRaw.mock.calls[0][0] as { sql: string }).sql;
    expect(sql).toMatch(/ORDER BY received_at DESC, id DESC/);
    expect(sql).not.toMatch(/ORDER BY[^)]*occurred_at/);
  });
});

describe("AgentRunsService.ingest: change port (ALY-201.6, AC-14, BR-10, D-05)", () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const D05_KEYS = ["eventId", "kind", "runId", "subagentId", "tenantId", "userId"];
  const stateEv = (seq: number, state: IngestEventDto["state"]): IngestEventDto =>
    ({ seq, at: NOW.toISOString(), type: "state", state }) as IngestEventDto;
  const open20 = Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(3, "0")}`);

  it("AC-14: a 50-event batch publishes once for its run, after the transaction committed, with ids only", async () => {
    const { service, repo, sink, order } = setup(record());
    const emitEvent = jest.fn();
    const events = Array.from({ length: 50 }, (_, i) => ev(i + 1, { tool: `T${i}` }));
    const res = await service.ingest(principal, body(events));
    expect(res.accepted).toBe(50);
    // ALY-216: one run change, then the single tool change of the latest labelled event (seq 50).
    expect(sink.publish).toHaveBeenCalledTimes(2);
    expect(sink.publish).toHaveBeenNthCalledWith(1, { kind: "run", tenantId: "tenant-1", userId: "user-1", runId: "run-1" });
    expect(sink.publish).toHaveBeenNthCalledWith(2, { kind: "tool", tenantId: "tenant-1", userId: "user-1", runId: "run-1", tool: "T49", at: NOW.toISOString() });
    expect(order).toEqual(["committed", "publish", "publish"]);
    expect(Object.keys(sink.publish.mock.calls[0][0]).every((k) => D05_KEYS.includes(k))).toBe(true);
    expect(emitEvent).not.toHaveBeenCalled();
    expect(JSON.stringify(Object.keys(repo))).not.toMatch(/sse/i);
  });

  it("a new run publishes its created run, then one event change per history row written", async () => {
    const { service, repo, sink } = setup(null);
    await service.ingest(principal, body([stateEv(1, "working")]));
    const rows = repo.insertHistory.mock.calls[0][5] as { id: string }[];
    const runId = repo.updateProgress.mock.calls[0][3];
    expect(sink.publish.mock.calls.map((c) => c[0])).toEqual([
      { kind: "run", tenantId: "tenant-1", userId: "user-1", runId },
      ...rows.map((r) => ({ kind: "event", tenantId: "tenant-1", userId: "user-1", runId, eventId: r.id })),
    ]);
  });

  it("kind is ended when the run transitioned to ended in the batch", async () => {
    const { service, sink } = setup(record());
    await service.ingest(principal, body([stateEv(1, "ended")]));
    expect(sink.publish.mock.calls[0][0]).toEqual({ kind: "ended", tenantId: "tenant-1", userId: "user-1", runId: "run-1" });
    expect(sink.publish.mock.calls.slice(1).map((c) => c[0].kind)).toEqual(["event"]);
  });

  describe("ALY-212: one subagent and one event change per batch item (BR-01, BR-03)", () => {
    const subEv = (seq: number, type: "sub_start" | "sub_tool" | "sub_stop", id: string): IngestEventDto =>
      ({ seq, at: NOW.toISOString(), type, sub: { id, type: "allye:bridge-pilot" }, ...(type === "sub_tool" && { tool: "Edit" }) }) as IngestEventDto;
    const stored = (id: string) => ({ id: `s-${id}`, clientAgentId: id, agentType: "x", role: null, state: "running", outcome: null, endedAt: null, lastTool: null, lastEventAt: NOW });

    it("AC-01: 3 sub_starts + a stop + a state publish run, 3 distinct subagents, then every history row in order", async () => {
      const { service, repo, sink, order } = setup(record({ state: "idle" }));
      await service.ingest(
        principal,
        body([subEv(1, "sub_start", "a1"), subEv(2, "sub_start", "a2"), subEv(3, "sub_start", "a3"), subEv(4, "sub_stop", "a2"), stateEv(5, "waiting_input")]),
      );
      const inserted = (repo.insertSubagents.mock.calls[0][4] as { id: string; clientAgentId: string }[]).map((r) => r.id);
      const rows = repo.insertHistory.mock.calls[0][5] as { id: string; kind: string }[];
      expect(rows.map((r) => r.kind)).toEqual(expect.arrayContaining(["sub_start", "sub_stop", "state"]));
      const changes = sink.publish.mock.calls.map((c) => c[0]);
      const base = { tenantId: "tenant-1", userId: "user-1", runId: "run-1" };
      expect(changes).toEqual([
        { kind: "run", ...base },
        ...inserted.map((subagentId) => ({ kind: "subagent", ...base, subagentId })),
        ...rows.map((r) => ({ kind: "event", ...base, eventId: r.id })),
      ]);
      expect(inserted).toHaveLength(3);
      expect(new Set(inserted).size).toBe(3);
      expect(order.indexOf("committed")).toBeLessThan(order.indexOf("publish"));
    });

    it("AC-02: sub_tool only publishes run and one subagent change, no event", async () => {
      const { service, repo, sink } = setup(record());
      repo.listSubagents.mockResolvedValue([stored("a1")]);
      await service.ingest(principal, body([subEv(1, "sub_tool", "a1"), subEv(2, "sub_tool", "a1")]));
      expect(sink.publish.mock.calls.map((c) => c[0])).toEqual([
        { kind: "run", tenantId: "tenant-1", userId: "user-1", runId: "run-1" },
        { kind: "subagent", tenantId: "tenant-1", userId: "user-1", runId: "run-1", subagentId: "s-a1" },
        // ALY-216: the latest labelled sub_tool of the batch, after the run's own changes.
        { kind: "tool", tenantId: "tenant-1", userId: "user-1", runId: "run-1", subagentId: "s-a1", agentKey: "a1", segment: 0, tool: "Edit", at: NOW.toISOString() },
      ]);
    });

    it("AC-03: a failing transaction publishes nothing", async () => {
      const { service, repo, sink } = setup(record());
      repo.insertHistory.mockRejectedValue(new Error("db down"));
      await expect(service.ingest(principal, body([subEv(1, "sub_start", "a1")]))).rejects.toThrow("db down");
      expect(sink.publish).not.toHaveBeenCalled();
    });

    it("AC-06: subagent and event changes are capped per batch, keeping the most recent", async () => {
      const { service, repo, sink } = setup(record());
      const subs = Array.from({ length: MAX_LIVE_SUBAGENT_CHANGES_PER_BATCH + 6 }, (_, i) => stored(`a${i}`));
      repo.listSubagents.mockResolvedValue(subs);
      // 70 stops: 70 touched subagents and 70 sub_stop rows, plus later state flips adding rows past the event cap.
      const events = [
        ...subs.map((s, i) => subEv(i + 1, "sub_stop", s.clientAgentId)),
        ...Array.from({ length: 40 }, (_, i) => stateEv(subs.length + i + 1, i % 2 === 0 ? "waiting_input" : "working")),
      ];
      // The DTO caps a batch at 50 events; the service caps are checked on a direct call.
      await service.ingest(principal, body(events));
      const rows = repo.insertHistory.mock.calls[0][5] as { id: string }[];
      expect(rows.length).toBeGreaterThan(MAX_LIVE_EVENT_CHANGES_PER_BATCH);
      const changes = sink.publish.mock.calls.map((c) => c[0]);
      const subagentIds = changes.filter((c) => c.kind === "subagent").map((c) => c.subagentId);
      const eventIds = changes.filter((c) => c.kind === "event").map((c) => c.eventId);
      expect(subagentIds).toEqual(subs.slice(-MAX_LIVE_SUBAGENT_CHANGES_PER_BATCH).map((s) => s.id));
      expect(eventIds).toEqual(rows.slice(-MAX_LIVE_EVENT_CHANGES_PER_BATCH).map((r) => r.id));
    });
  });

  it("a replay (all ignored) publishes nothing", async () => {
    const { service, sink } = setup(record({ lastSeq: 5 }));
    await service.ingest(principal, body([ev(4), ev(5)]));
    expect(sink.publish).not.toHaveBeenCalled();
  });

  it("a new session with nothing applicable creates no run and publishes nothing", async () => {
    const { service, sink } = setup(null);
    await service.ingest(principal, body([ev(1, { at: new Date(NOW_MS - 2 * DAY).toISOString() })]));
    expect(sink.publish).not.toHaveBeenCalled();
  });

  it("a run superseded by the 20-run cap also publishes, as ended, after commit", async () => {
    const { service, repo, sink, order } = setup(null, open20);
    repo.supersedeOldestEligible.mockResolvedValue({ id: "old-run", shortId: "f003", fromState: "idle" });
    await service.ingest(principal, body([ev(1)]));
    const changes = sink.publish.mock.calls.map((c) => c[0]);
    expect(changes).toContainEqual(expect.objectContaining({ kind: "ended", runId: "old-run", tenantId: "tenant-1", userId: "user-1" }));
    expect(changes).toContainEqual(expect.objectContaining({ kind: "run" }));
    expect(order[0]).toBe("committed");
    const victimRows = repo.insertHistory.mock.calls.find((c: unknown[]) => c[3] === "old-run");
    expect(changes.filter((c) => c.runId === "old-run")).toEqual([
      { kind: "ended", tenantId: "tenant-1", userId: "user-1", runId: "old-run" },
      { kind: "event", tenantId: "tenant-1", userId: "user-1", runId: "old-run", eventId: victimRows?.[5][0].id },
    ]);
  });

  it("a refused creation (422) publishes nothing", async () => {
    const { service, sink } = setup(null, open20);
    await expect(service.ingest(principal, body([ev(1)]))).rejects.toMatchObject({ code: "AGENT_RUN_LIMIT" });
    expect(sink.publish).not.toHaveBeenCalled();
  });

  it("a throwing or rejecting sink never fails the ingest nor changes the response; the log has ids and codes only", async () => {
    const reference = await setup(record()).service.ingest(principal, body([ev(1)]));
    for (const failure of [
      () => {
        throw new Error(`boom ${HASH} secret-token`);
      },
      () => Promise.reject(new Error(`boom ${HASH} secret-token`)),
    ]) {
      warn.mockClear();
      const { service, sink } = setup(record());
      sink.publish.mockImplementation(failure);
      await expect(service.ingest(principal, body([ev(1)]))).resolves.toEqual(reference);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain("agent_runs.live_change_failed");
      expect(logged).toContain("run-1");
      expect(logged).not.toContain(HASH);
      expect(logged).not.toContain("secret-token");
      expect(logged).not.toContain("boom");
    }
  });

  it("a failing publish does not stop the next changed run from being published", async () => {
    const { service, repo, sink } = setup(null, open20);
    repo.supersedeOldestEligible.mockResolvedValue({ id: "old-run", shortId: "f003", fromState: "idle" });
    sink.publish.mockImplementationOnce(() => {
      throw new Error("x");
    });
    await service.ingest(principal, body([ev(1)]));
    expect(sink.publish.mock.calls[0][0]).toMatchObject({ kind: "ended", runId: "old-run" });
    expect(sink.publish.mock.calls.map((c) => c[0])).toContainEqual(expect.objectContaining({ kind: "run", runId: expect.not.stringMatching(/^old-run$/) }));
  });
});

describe("AgentRunsService.ingest: tool changes (ALY-216 BR-01, AC-01, AC-02, AC-03, D-01)", () => {
  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const base = { tenantId: "tenant-1", userId: "user-1", runId: "run-1" };
  const at = (offsetMs: number): string => new Date(NOW_MS - offsetMs).toISOString();
  const subEv = (seq: number, type: "sub_start" | "sub_tool" | "sub_stop", id: string, over: Partial<IngestEventDto> = {}): IngestEventDto =>
    ({ seq, at: NOW.toISOString(), type, sub: { id, type: "allye:bridge-pilot" }, ...over }) as IngestEventDto;
  const stored = (id: string, over: Record<string, unknown> = {}) => ({
    id: `s-${id}`,
    clientAgentId: id,
    agentType: "x",
    role: null,
    state: "running",
    outcome: null,
    endedAt: null,
    lastTool: null,
    lastEventAt: NOW,
    ...over,
  });
  const changesOf = (sink: { publish: jest.Mock }): LiveChange[] => sink.publish.mock.calls.map((c) => c[0] as LiveChange);
  const toolsOf = (sink: { publish: jest.Mock }): LiveChange[] => changesOf(sink).filter((c) => c.kind === "tool");

  it("AC-01: a labelled main tool event publishes exactly one tool change without subagentId, after the run change", async () => {
    const { service, sink, order } = setup(record());
    await service.ingest(principal, body([ev(1, { tool: "Bash", at: at(5_000) })]));
    expect(changesOf(sink)).toEqual([
      { kind: "run", ...base },
      { kind: "tool", ...base, tool: "Bash", at: at(5_000) },
    ]);
    expect(order).toEqual(["committed", "publish", "publish"]);
  });

  it("AC-02: a labelled sub_tool for a known running subagent carries that subagent's server id", async () => {
    const { service, repo, sink } = setup(record());
    repo.listSubagents.mockResolvedValue([stored("a1")]);
    await service.ingest(principal, body([subEv(1, "sub_tool", "a1", { tool: "Grep" })]));
    expect(changesOf(sink)).toEqual([
      { kind: "run", ...base },
      { kind: "subagent", ...base, subagentId: "s-a1" },
      { kind: "tool", ...base, subagentId: "s-a1", agentKey: "a1", segment: 0, tool: "Grep", at: NOW.toISOString() },
    ]);
  });

  it("AC-02: a subagent started in the batch then using a tool gets its new server id", async () => {
    const { service, repo, sink } = setup(record());
    await service.ingest(principal, body([subEv(1, "sub_start", "a1"), subEv(2, "sub_tool", "a1", { tool: "Read" })]));
    const newId = (repo.insertSubagents.mock.calls[0][4] as { id: string }[])[0].id;
    expect(toolsOf(sink)).toEqual([{ kind: "tool", ...base, subagentId: newId, agentKey: "a1", segment: 0, tool: "Read", at: NOW.toISOString() }]);
  });

  it("AC-21: a labelled sub_tool first seen for an unknown id records it and publishes live.tool with its new server id", async () => {
    const { service, repo, sink } = setup(record());
    await service.ingest(principal, body([subEv(1, "sub_tool", "zz", { tool: "Edit" })]));
    const newId = (repo.insertSubagents.mock.calls[0][4] as { id: string }[])[0].id;
    const changes = changesOf(sink);
    expect(changes.filter((c) => c.kind === "subagent")).toEqual([{ kind: "subagent", ...base, subagentId: newId }]);
    expect(toolsOf(sink)).toEqual([{ kind: "tool", ...base, subagentId: newId, agentKey: "zz", segment: 0, tool: "Edit", at: NOW.toISOString() }]);
    expect(changes[changes.length - 1].kind).toBe("tool");
  });

  it("AC-02: no tool change for a subagent stopped in the batch or one already ended", async () => {
    const { service, repo, sink } = setup(record());
    repo.listSubagents.mockResolvedValue([stored("a1"), stored("a2", { state: "ended", outcome: "unknown", endedAt: NOW })]);
    await service.ingest(
      principal,
      body([
        subEv(2, "sub_tool", "a1", { tool: "Edit" }),
        subEv(3, "sub_stop", "a1"),
        subEv(4, "sub_tool", "a2", { tool: "Edit" }),
      ]),
    );
    expect(toolsOf(sink)).toEqual([]);
  });

  it("AC-03: only the last accepted labelled event in seq order per (run, subagent), never by at", async () => {
    const { service, repo, sink } = setup(record());
    repo.listSubagents.mockResolvedValue([stored("a1")]);
    await service.ingest(
      principal,
      body([
        // Sent out of order; seq 3 is the latest even though its `at` is the oldest.
        ev(3, { tool: "Third", at: at(60_000) }),
        ev(1, { tool: "First", at: at(1_000) }),
        subEv(2, "sub_tool", "a1", { tool: "SubA", at: at(2_000) }),
        subEv(4, "sub_tool", "a1", { tool: "SubB", at: at(90_000) }),
        ev(5, { tool: undefined, at: at(0) }),
        subEv(6, "sub_tool", "a1", { at: at(0) }),
      ]),
    );
    const tools = toolsOf(sink);
    expect(tools).toHaveLength(2);
    expect(tools).toEqual(
      expect.arrayContaining([
        { kind: "tool", ...base, tool: "Third", at: at(60_000) },
        { kind: "tool", ...base, subagentId: "s-a1", agentKey: "a1", segment: 0, tool: "SubB", at: at(90_000) },
      ]),
    );
  });

  it("AC-03: tool changes come after the run's run, subagent and event changes", async () => {
    const { service, repo, sink } = setup(record({ state: "waiting_input" }));
    repo.listSubagents.mockResolvedValue([stored("a1")]);
    await service.ingest(principal, body([ev(1, { tool: "Edit" }), subEv(2, "sub_tool", "a1", { tool: "Grep" })]));
    const kinds = changesOf(sink).map((c) => c.kind);
    expect(kinds).toEqual(["run", "subagent", "event", "tool", "tool"]);
  });

  it("AC-03: nothing for a run ended in the same batch", async () => {
    const { service, sink } = setup(record());
    await service.ingest(principal, body([ev(1, { tool: "Edit" }), { seq: 2, at: NOW.toISOString(), type: "state", state: "ended" } as IngestEventDto]));
    expect(changesOf(sink)[0].kind).toBe("ended");
    expect(toolsOf(sink)).toEqual([]);
  });

  it("AC-03: a tool label from before an end in the batch is not published after a reopen in the same batch", async () => {
    const { service, sink } = setup(record());
    const state = (seq: number, s: IngestEventDto["state"]): IngestEventDto => ({ seq, at: NOW.toISOString(), type: "state", state: s }) as IngestEventDto;
    await service.ingest(principal, body([ev(1, { tool: "BeforeEnd" }), state(2, "ended"), state(3, "started")]));
    expect(changesOf(sink)[0].kind).toBe("run");
    expect(toolsOf(sink)).toEqual([]);
  });

  it("AC-03: nothing for ignored events (session-ended run) nor dropped ones (seq, time window, event cap)", async () => {
    const ended = setup(record({ state: "ended", endedAt: NOW, endReason: "session_end" }));
    await ended.service.ingest(principal, body([ev(1, { tool: "Edit" })]));
    expect(toolsOf(ended.sink)).toEqual([]);

    const window = setup(record({ lastSeq: 5 }));
    await window.service.ingest(
      principal,
      body([ev(5, { tool: "Replayed" }), ev(6, { tool: "Stale", at: new Date(NOW_MS - 2 * DAY).toISOString() }), ev(NOW_MS + 2 * DAY, { tool: "FarSeq" })]),
    );
    expect(toolsOf(window.sink)).toEqual([]);

    const capped = setup(record({ eventWindowCount: 2000 }));
    await capped.service.ingest(principal, body([ev(1, { tool: "Edit" })]));
    expect(toolsOf(capped.sink)).toEqual([]);
  });

  it("AC-03: an event dropped by the event cap does not replace the last accepted one", async () => {
    const { service, sink } = setup(record({ eventWindowCount: 1999 }));
    await service.ingest(principal, body([ev(1, { tool: "Kept" }), ev(2, { tool: "Capped" })]));
    expect(toolsOf(sink)).toEqual([{ kind: "tool", ...base, tool: "Kept", at: NOW.toISOString() }]);
  });

  it("AC-03: a sub_tool on a subagent dropped by the 128 row cap publishes no tool change", async () => {
    const { service, repo, sink } = setup(record());
    repo.listSubagents.mockResolvedValue(Array.from({ length: 128 }, (_, i) => stored(`k${i}`)));
    await service.ingest(principal, body([subEv(1, "sub_start", "new"), subEv(2, "sub_tool", "new", { tool: "Edit" })]));
    expect(toolsOf(sink)).toEqual([]);
    const direct = setup(record());
    direct.repo.listSubagents.mockResolvedValue(Array.from({ length: 128 }, (_, i) => stored(`k${i}`)));
    await direct.service.ingest(principal, body([subEv(1, "sub_tool", "first", { tool: "Edit" })]));
    expect(toolsOf(direct.sink)).toEqual([]);
    expect(direct.repo.insertSubagents).not.toHaveBeenCalled();
  });

  it("AC-03: on a retry of a partially new batch only the new events publish", async () => {
    const { service, sink } = setup(record({ lastSeq: 2 }));
    await service.ingest(principal, body([ev(1, { tool: "Old1" }), ev(2, { tool: "Old2" }), ev(3, { tool: "New" })]));
    expect(toolsOf(sink)).toEqual([{ kind: "tool", ...base, tool: "New", at: NOW.toISOString() }]);

    const replay = setup(record({ lastSeq: 3 }));
    await replay.service.ingest(principal, body([ev(2, { tool: "Old2" }), ev(3, { tool: "New" })]));
    expect(replay.sink.publish).not.toHaveBeenCalled();
  });

  it("a superseded victim run gets no tool change; the new run's tool change follows its own changes", async () => {
    const open20 = Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(3, "0")}`);
    const { service, repo, sink } = setup(null, open20);
    repo.supersedeOldestEligible.mockResolvedValue({ id: "old-run", shortId: "f003", fromState: "idle" });
    await service.ingest(principal, body([ev(1, { tool: "Edit" })]));
    const changes = changesOf(sink);
    const runId = repo.updateProgress.mock.calls[0][3];
    expect(changes.filter((c) => c.runId === "old-run").map((c) => c.kind)).toEqual(["ended", "event"]);
    expect(changes.filter((c) => c.runId === runId)).toEqual([
      { kind: "run", tenantId: "tenant-1", userId: "user-1", runId },
      { kind: "tool", tenantId: "tenant-1", userId: "user-1", runId, tool: "Edit", at: NOW.toISOString() },
    ]);
    expect(changes[changes.length - 1].kind).toBe("tool");
  });
});

describe("AgentRunsService.ingest: activity phrase (ALY-216 BR-09, BR-10, AC-16..AC-19, D-04, D-13)", () => {
  let info: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let debug: jest.SpyInstance;
  let error: jest.SpyInstance;
  beforeEach(() => {
    info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
    debug = jest.spyOn(LoggerService, "logDebug").mockImplementation(() => undefined);
    error = jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const base = { tenantId: "tenant-1", userId: "user-1", runId: "run-1" };
  const PHRASE = "Reading the ingest service";
  const subEv = (seq: number, type: "sub_start" | "sub_tool" | "sub_stop", id: string, over: Record<string, unknown> = {}): IngestEventDto =>
    ({ seq, at: NOW.toISOString(), type, sub: { id, type: "allye:bridge-pilot" }, ...over }) as IngestEventDto;
  const act = (seq: number, activity: unknown, over: Record<string, unknown> = {}): IngestEventDto =>
    ({ ...ev(seq), activity, ...over }) as unknown as IngestEventDto;
  const stored = (id: string) => ({
    id: `s-${id}`,
    clientAgentId: id,
    agentType: "x",
    role: null,
    state: "running",
    outcome: null,
    endedAt: null,
    lastTool: null,
    lastEventAt: NOW,
  });
  const toolsOf = (sink: { publish: jest.Mock }): LiveChange[] =>
    sink.publish.mock.calls.map((c) => c[0] as LiveChange).filter((c) => c.kind === "tool");
  const rejectedLogs = () => [...warn.mock.calls, ...info.mock.calls].filter((c) => c[0] === "live.activity.rejected");
  const allLogText = () => JSON.stringify([info, warn, debug, error].flatMap((s) => s.mock.calls));

  it("AC-16: a labelled tool event with a valid phrase publishes it with the tool change", async () => {
    const { service, sink } = setup(record());
    await service.ingest(principal, body([act(1, PHRASE, { tool: "Read" })]));
    expect(toolsOf(sink)).toEqual([{ kind: "tool", ...base, tool: "Read", activity: PHRASE, at: NOW.toISOString() }]);
    expect(rejectedLogs()).toEqual([]);
  });

  it("AC-16: a labelled sub_tool for a known subagent carries that subagent's id and its phrase", async () => {
    const { service, repo, sink } = setup(record());
    repo.listSubagents.mockResolvedValue([stored("a1")]);
    await service.ingest(principal, body([subEv(1, "sub_tool", "a1", { tool: "Grep", activity: "Looking for callers" })]));
    expect(toolsOf(sink)).toEqual([{ kind: "tool", ...base, subagentId: "s-a1", agentKey: "a1", segment: 0, tool: "Grep", activity: "Looking for callers", phrases: [{ at: NOW.toISOString(), text: "Looking for callers" }], at: NOW.toISOString() }]);
  });

  it("AC-16: a labelled event without a phrase carries no activity (read as null by the sink)", async () => {
    const { service, sink } = setup(record());
    await service.ingest(principal, body([ev(1, { tool: "Bash" })]));
    expect(toolsOf(sink)).toHaveLength(1);
    expect(toolsOf(sink)[0].activity ?? null).toBeNull();
  });

  it("AC-17: a later labelled event without a phrase, or with an invalid one, wins as a whole (activity null)", async () => {
    const without = setup(record());
    await without.service.ingest(principal, body([act(1, PHRASE, { tool: "Read" }), ev(2, { tool: "Edit" })]));
    expect(toolsOf(without.sink)).toHaveLength(1);
    expect(toolsOf(without.sink)[0]).toMatchObject({ tool: "Edit" });
    expect(toolsOf(without.sink)[0].activity ?? null).toBeNull();

    const invalid = setup(record());
    await invalid.service.ingest(principal, body([act(1, PHRASE, { tool: "Read" }), act(2, "a\nb", { tool: "Edit" })]));
    expect(toolsOf(invalid.sink)).toHaveLength(1);
    expect(toolsOf(invalid.sink)[0]).toMatchObject({ tool: "Edit" });
    expect(toolsOf(invalid.sink)[0].activity ?? null).toBeNull();
  });

  it("AC-17: a later unlabelled event keeps the earlier labelled event and its phrase", async () => {
    const { service, sink } = setup(record());
    await service.ingest(principal, body([act(1, PHRASE, { tool: "Read" }), act(2, "Other phrase", { tool: undefined })]));
    expect(toolsOf(sink)).toEqual([{ kind: "tool", ...base, tool: "Read", activity: PHRASE, at: NOW.toISOString() }]);
  });

  const invalidValues: [string, unknown][] = [
    ["141 code points", "a".repeat(141)],
    ["141 four-byte code points", "\u{1F600}".repeat(141)],
    ["an empty string", ""],
    ["a space-only string", "   "],
    ["a line feed", "line\nbreak"],
    ["a carriage return", "line\rbreak"],
    ["a tab (C0)", "a\tb"],
    ["NUL (C0)", "a\u0000b"],
    ["U+001F (C0)", "a\u001Fb"],
    ["DEL", "a\u007Fb"],
    ["U+0085 (C1)", "a\u0085b"],
    ["U+009F (C1)", "a\u009Fb"],
    ["bidi U+061C", "a\u061Cb"],
    ["bidi U+200E", "a\u200Eb"],
    ["bidi U+200F", "a\u200Fb"],
    ["bidi U+202A", "a\u202Ab"],
    ["bidi U+202E", "a\u202Eb"],
    ["bidi U+2066", "a\u2066b"],
    ["bidi U+2069", "a\u2069b"],
    ["zero-width U+200B", "a\u200Bb"],
    ["zero-width U+200C", "a\u200Cb"],
    ["zero-width U+200D", "a\u200Db"],
    ["zero-width U+2060", "a\u2060b"],
    ["zero-width U+FEFF", "a\uFEFFb"],
    ["a number", 42],
    ["a boolean", true],
    ["an object", { text: "x" }],
    ["an array", ["x"]],
    // Every format and control class, U+034F, variation selectors and lone surrogates.
    ["soft hyphen U+00AD (Cf)", "a\u00ADb"],
    ["Mongolian vowel separator U+180E (Cf)", "a\u180Eb"],
    ["invisible operator U+2061 (Cf)", "a\u2061b"],
    ["invisible operator U+2064 (Cf)", "a\u2064b"],
    ["tag U+E0001 (Cf)", "a\u{E0001}b"],
    ["tag U+E007F (Cf)", "a\u{E007F}b"],
    ["combining grapheme joiner U+034F", "a\u034Fb"],
    ["variation selector U+FE00", "a\uFE00b"],
    ["variation selector U+FE0F", "a\uFE0Fb"],
    ["variation selector U+E0100", "a\u{E0100}b"],
    ["variation selector U+E01EF", "a\u{E01EF}b"],
    ["a lone high surrogate", "a\uD800b"],
    ["a lone low surrogate", "a\uDC00b"],
    ["a trailing lone surrogate", "abc\uD83D"],
  ];

  it.each(invalidValues)("AC-18: %s is dropped: batch accepted, event applied, activity null, one count-only log", async (_n, value) => {
    const { service, repo, sink } = setup(record());
    const res = await service.ingest(principal, body([act(1, value, { tool: "Read" }), ev(2, { tool: "Edit", type: "tool" })]));
    expect(res).toMatchObject({ accepted: 2, ignored: 0, dropped: 0 });
    expect(repo.updateProgress.mock.calls[0][4]).toMatchObject({ currentTool: "Edit", lastSeq: 2 });
    expect(toolsOf(sink)).toHaveLength(1);
    expect(toolsOf(sink)[0].activity ?? null).toBeNull();
    expect(rejectedLogs()).toEqual([["live.activity.rejected", { data: { count: 1 } }]]);
  });

  it("AC-18: an invalid phrase on the latest labelled event publishes that event with activity null", async () => {
    const { service, sink } = setup(record());
    await service.ingest(principal, body([act(1, "a".repeat(141), { tool: "Read" })]));
    expect(toolsOf(sink)).toEqual([{ kind: "tool", ...base, tool: "Read", at: NOW.toISOString() }]);
  });

  it("AC-18: one log line per batch carrying only the count; the value never appears in any log", async () => {
    const SECRET = "SECRET_PHRASE_\u200B_7f2a";
    const { service, repo, sink } = setup(record());
    repo.listSubagents.mockResolvedValue([stored("a1")]);
    const res = await service.ingest(
      principal,
      body([
        act(1, SECRET, { tool: "Read" }),
        act(2, "x".repeat(141), { tool: undefined }),
        subEv(3, "sub_tool", "a1", { tool: "Grep", activity: 7 }),
        act(4, "Valid phrase", { tool: "Edit" }),
      ]),
    );
    expect(res).toMatchObject({ accepted: 4, ignored: 0, dropped: 0 });
    expect(rejectedLogs()).toEqual([["live.activity.rejected", { data: { count: 3 } }]]);
    expect(allLogText()).not.toContain("SECRET_PHRASE");
    expect(allLogText()).not.toContain("Valid phrase");
    expect(toolsOf(sink)).toEqual(
      expect.arrayContaining([
        { kind: "tool", ...base, tool: "Edit", activity: "Valid phrase", at: NOW.toISOString() },
        { kind: "tool", ...base, subagentId: "s-a1", agentKey: "a1", segment: 0, tool: "Grep", at: NOW.toISOString() },
      ]),
    );
  });

  it("AC-18: a batch with no reject logs no live.activity.rejected line; activity on other event types is ignored", async () => {
    const { service } = setup(record());
    await service.ingest(
      principal,
      body([act(1, PHRASE), { seq: 2, at: NOW.toISOString(), type: "state", state: "idle", activity: "\u0000" } as unknown as IngestEventDto]),
    );
    expect(rejectedLogs()).toEqual([]);
  });

  it("an explicit null is no phrase, like an absent one: activity null and nothing counted", async () => {
    const { service, sink } = setup(record());
    const res = await service.ingest(principal, body([act(1, null, { tool: "Read" })]));
    expect(res).toMatchObject({ accepted: 1, ignored: 0, dropped: 0 });
    expect(toolsOf(sink)).toEqual([{ kind: "tool", ...base, tool: "Read", at: NOW.toISOString() }]);
    expect(rejectedLogs()).toEqual([]);
  });

  describe("through the real ingest pipe: a hostile activity object never answers 400", () => {
    const pipe = createIngestValidationPipe();
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 200; i++) deep = { next: deep };
    const raw = (activityJson: string, extra = ""): unknown =>
      JSON.parse(
        `{"client":{"kind":"claude-code"},"session":{"hash":"${HASH}"},"events":[` +
          `{"seq":1,"at":"${NOW.toISOString()}","type":"tool","tool":"Read","activity":${activityJson}${extra}},` +
          `{"seq":2,"at":"${NOW.toISOString()}","type":"tool","tool":"Edit","activity":"Editing"}]}`,
      );
    it.each([
      ["an own __proto__ key", '{"__proto__":1}'],
      ["an own constructor key", '{"constructor":1}'],
      ["a nested __proto__ key", '{"a":{"__proto__":{"x":1}}}'],
      ["an array holding __proto__", '[{"__proto__":1}]'],
      ["a 200-deep object", JSON.stringify(deep)],
    ])("activity with %s: batch accepted, event applied, one reject counted", async (_n, json) => {
      const dto = pipe.transform(raw(json));
      const { service, repo, sink } = setup(record());
      const res = await service.ingest(principal, dto);
      expect(res).toMatchObject({ accepted: 2, ignored: 0, dropped: 0 });
      expect(repo.updateProgress.mock.calls[0][4]).toMatchObject({ currentTool: "Edit", lastSeq: 2 });
      expect(toolsOf(sink)).toEqual([{ kind: "tool", ...base, tool: "Edit", activity: "Editing", at: NOW.toISOString() }]);
      expect(rejectedLogs()).toEqual([["live.activity.rejected", { data: { count: 1 } }]]);
    });

    it("a __proto__ key elsewhere in the same event still answers 400", () => {
      expect(() => pipe.transform(raw('{"__proto__":1}', ',"__proto__":{"y":1}'))).toThrow(BadRequestException);
      expect(() => pipe.transform(raw('"ok"', ',"x":{"constructor":1}'))).toThrow(BadRequestException);
    });
  });

  it("AC-18: an invalid phrase on an ignored event is not counted", async () => {
    const { service } = setup(record({ lastSeq: 5 }));
    await service.ingest(principal, body([act(5, "")]));
    expect(rejectedLogs()).toEqual([]);
  });

  it.each([
    ["48 ASCII code points", "a".repeat(48)],
    ["48 four-byte code points", "\u{1F600}".repeat(48)],
    ["multi-byte text with inner spaces", "Écrire le résumé 日本語 ✓"],
  ])("AC-18: %s is published unchanged", async (_n, phrase) => {
    const { service, sink } = setup(record());
    await service.ingest(principal, body([act(1, phrase, { tool: "Read" })]));
    expect(toolsOf(sink)).toEqual([{ kind: "tool", ...base, tool: "Read", activity: phrase, at: NOW.toISOString() }]);
    expect(rejectedLogs()).toEqual([]);
  });

  it("AC-19: the phrase never reaches the state machine, applyEvent's event, a repository write, a history row or a log", async () => {
    const step = jest.spyOn(machine, "stepRun");
    const MARKER = "MARKER_PHRASE_51c9";
    const { service, repo, sink } = setup(record({ state: "waiting_input" }));
    repo.listSubagents.mockResolvedValue([stored("a1")]);
    const apply = jest.spyOn(service as never, "applyEvent" as never);
    await service.ingest(
      principal,
      body([
        act(1, `${MARKER} main`, { tool: "Read" }),
        subEv(2, "sub_start", "b2", { activity: `${MARKER} start` }),
        subEv(3, "sub_tool", "a1", { tool: "Grep", activity: `${MARKER} sub phrase` }),
        { seq: 4, at: NOW.toISOString(), type: "state", state: "idle", code: "turn_ended", activity: `${MARKER} state` } as unknown as IngestEventDto,
        act(5, `${MARKER} last`, { tool: "Edit" }),
      ]),
    );
    expect(step).toHaveBeenCalled();
    for (const call of step.mock.calls) {
      expect(call[1]).not.toHaveProperty("activity");
      expect(JSON.stringify(call)).not.toContain(MARKER);
    }
    for (const call of apply.mock.calls as unknown[][]) expect(call[1]).not.toHaveProperty("activity");
    // ALY-262 AC-03: the only write that carries a phrase is the subagent activity append, and only the subagent's own.
    for (const [name, fn] of Object.entries(repo)) {
      if (name === "appendSubagentActivity" || name === "appendRunActivity") continue;
      expect(JSON.stringify((fn as jest.Mock).mock.calls)).not.toContain(MARKER);
    }
    expect(repo.appendSubagentActivity).toHaveBeenCalledTimes(1);
    expect(repo.appendSubagentActivity.mock.calls[0].slice(4)).toEqual([
      "s-a1",
      [{ at: NOW.toISOString(), text: `${MARKER} sub phrase`, verb: "Other" }],
    ]);
    expect(repo.insertHistory).toHaveBeenCalled();
    expect(allLogText()).not.toContain(MARKER);
    // Only the tool changes carry it; run, subagent and event changes never do.
    const nonTool = sink.publish.mock.calls.map((c) => c[0] as LiveChange).filter((c) => c.kind !== "tool");
    expect(nonTool.length).toBeGreaterThan(0);
    expect(JSON.stringify(nonTool)).not.toContain(MARKER);
    expect(toolsOf(sink).map((c) => c.activity)).toEqual(expect.arrayContaining([`${MARKER} last`, `${MARKER} sub phrase`]));
  });

  it("AC-19: the history model of prisma/schema.prisma has no activity field (ALY-262: the run and subagent rows hold the trail, D-11)", () => {
    const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
    const history = new RegExp("^model AgentRunEvent \\{([\\s\\S]*?)^\\}", "m").exec(schema);
    expect(history).not.toBeNull();
    expect(history?.[1]).not.toMatch(/^\s*activity\b/im);
    for (const model of ["AgentRun", "AgentSubagent"]) {
      const block = new RegExp(`^model ${model} \\{([\\s\\S]*?)^\\}`, "m").exec(schema);
      expect(block?.[1]).toMatch(/^\s*activity\s+Json\?/im);
    }
  });
});

// ALY-257.3: crew-step texts, chips, task key and outcome_code persisted once on the subagent.
describe("AgentRunsService.ingest crew-step fields (ALY-257.3)", () => {
  let info: jest.SpyInstance;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const DESC = "Review the migration plan carefully";
  const SUMMARY = "All checks passed and nothing else to report";
  const CHECKS = { ok: 3, run: 4 };
  const FINDINGS = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  const stored = (id: string, over: Record<string, unknown> = {}) => ({
    id: `s-${id}`, clientAgentId: id, agentType: "allye:bridge-pilot", role: "pilot", state: "running", outcome: null,
    endedAt: null, lastTool: null, lastEventAt: NOW, taskId: null, outcomeCode: null, description: null, ...over,
  });
  const csub = (seq: number, type: "sub_start" | "sub_tool" | "sub_stop", id: string, subExtra: Record<string, unknown> = {}, top: Record<string, unknown> = {}, subType = "allye:bridge-pilot"): IngestEventDto =>
    ({ seq, at: NOW.toISOString(), type, sub: { id, type: subType, ...subExtra }, ...top }) as unknown as IngestEventDto;
  const inserted = (repo: ReturnType<typeof setup>["repo"]) => repo.insertSubagents.mock.calls.flatMap((c: unknown[]) => c[4] as Record<string, unknown>[]);
  const patches = (repo: ReturnType<typeof setup>["repo"]) => repo.updateSubagent.mock.calls.map((c: unknown[]) => c[5] as Record<string, unknown>);
  const rejected = () => warn.mock.calls.filter((c) => c[0] === "live.activity.rejected" && (c[1] as { data: { reason?: string } }).data.reason !== undefined).map((c) => (c[1] as { data: unknown }).data);

  it("AC-01: sub_start desc is scrubbed and stored on the subagent, and never reaches a history payload", async () => {
    const { service, repo } = setup(record());
    await service.ingest(principal, body([csub(1, "sub_start", "a1", { desc: `${DESC} /home/bob/secret.txt` })]));
    expect(inserted(repo)[0]).toMatchObject({ description: DESC });
    expect(JSON.stringify(repo.insertHistory.mock.calls)).not.toContain("Review the migration");
  });

  it("AC-01: desc is dropped and counted when the owner's texts are not allowed", async () => {
    const { repo, binding, clock, sink } = setup(record());
    const service = new AgentRunsService(repo as never, clock, binding, sink, { textsAllowed: jest.fn().mockResolvedValue(false) });
    await service.ingest(principal, body([csub(1, "sub_start", "a1", { desc: DESC }), csub(2, "sub_stop", "a1", { summary: SUMMARY, attempt: 1 })]));
    const row = inserted(repo)[0];
    expect(row.description ?? null).toBeNull();
    expect(row.summary ?? null).toBeNull();
    expect(row.attempt).toBe(1);
    expect(rejected()).toEqual([{ reason: "setting_off", count: 2 }]);
  });

  it("AC-02: a sub_stop stores summary, attempt, next, checks, findings and gate once on the subagent; history carries none of them", async () => {
    const { service, repo } = setup(record());
    await service.ingest(
      principal,
      body([csub(1, "sub_start", "a1", {}, {}, "allye:bridge-shield"), csub(2, "sub_stop", "a1", { outcome: "pass", summary: SUMMARY, attempt: 2, next: "watcher", checks: CHECKS, findings: FINDINGS, gate: "SHIELD_CLEAR" }, {}, "allye:bridge-shield")]),
    );
    expect(inserted(repo)[0]).toMatchObject({
      state: "ended", summary: SUMMARY, attempt: 2, nextStep: "watcher", checks: CHECKS, findings: FINDINGS, gate: "SHIELD_CLEAR",
    });
    const hist = JSON.stringify(repo.insertHistory.mock.calls.map((c: unknown[]) => c[5]));
    for (const leak of ["checks", "findings", "summary", "attempt", "watcher", "SHIELD_CLEAR", "All checks"]) expect(hist).not.toContain(leak);
  });

  it("ALY-349: a step of allye:bridge-inspector is stored with role watcher, its own type and its gate", async () => {
    const { service, repo } = setup(record());
    const type = "allye:bridge-inspector";
    await service.ingest(
      principal,
      body([csub(1, "sub_start", "a1", {}, {}, type), csub(2, "sub_stop", "a1", { outcome: "pass", gate: "WATCHER_APPROVED" }, {}, type)]),
    );
    expect(inserted(repo)).toEqual([
      expect.objectContaining({ agentType: "allye:bridge-inspector", role: "watcher", state: "ended", gate: "WATCHER_APPROVED" }),
    ]);
  });

  it("AC-02: a stored running subagent gets the stop fields in one guarded patch", async () => {
    const { service, repo } = setup(record());
    repo.listSubagents.mockResolvedValue([stored("a1")]);
    await service.ingest(principal, body([csub(1, "sub_stop", "a1", { summary: SUMMARY, attempt: 0, checks: CHECKS })]));
    expect(patches(repo)).toEqual([
      expect.objectContaining({ state: "ended", summary: SUMMARY, attempt: 0, checks: CHECKS, onlyIfRunning: true }),
    ]);
    expect(patches(repo)[0]).not.toHaveProperty("description");
  });

  it("BR-03: attempt out of 0-2, a gate of another role and an out-of-range chip are dropped and counted, the stop still ends the step", async () => {
    const { service, repo } = setup(record());
    await service.ingest(
      principal,
      body([csub(1, "sub_stop", "a1", { attempt: 3, gate: "WATCHER_APPROVED", checks: { ok: 1, run: 100 } })]),
    );
    const row = inserted(repo)[0];
    expect(row).toMatchObject({ state: "ended" });
    expect(row.attempt ?? null).toBeNull();
    expect(row.gate ?? null).toBeNull();
    expect(row.checks ?? null).toBeNull();
    expect(rejected()).toEqual(expect.arrayContaining([{ reason: "int", count: 2 }, { reason: "gate", count: 1 }]));
  });

  it("BR-01: a text longer than 140 code points never overflows the column", async () => {
    const { service, repo } = setup(record());
    await service.ingest(principal, body([csub(1, "sub_stop", "a1", { summary: "word ".repeat(120) })]));
    expect([...(inserted(repo)[0].summary as string)].length).toBeLessThanOrEqual(140);
  });

  it("AC-03: sub.task is resolved on sub_start, sub_tool and sub_stop (readable keys only)", async () => {
    const { service, repo, binding } = setup(record());
    binding.resolve.mockImplementation(async (_c: unknown, keys: { task?: string }) =>
      keys.task === "ALY-1.1" ? { bound: true, specId: "sp", taskId: "t-1" } : keys.task === "ALY-1.2" ? { bound: true, specId: "sp", taskId: "t-2" } : { bound: false },
    );
    repo.listSubagents.mockResolvedValue([stored("b1"), stored("c1")]);
    await service.ingest(
      principal,
      body([
        csub(1, "sub_start", "a1", { task: "ALY-1.1" }),
        csub(2, "sub_tool", "b1", { task: "ALY-1.1" }, { tool: "Read" }),
        csub(3, "sub_stop", "c1", { task: "ALY-1.2" }),
        csub(4, "sub_start", "d1", { task: "ZZZ-9.9" }),
      ]),
    );
    expect(binding.resolve).toHaveBeenCalledTimes(3);
    expect(inserted(repo).map((r) => [r.clientAgentId, r.taskId])).toEqual([["a1", "t-1"], ["d1", null]]);
    expect(patches(repo).map((p) => p.taskId)).toEqual([undefined, undefined]);
    expect(repo.fillSubagentTask.mock.calls.map((c: unknown[]) => [c[4], c[5]])).toEqual([["s-b1", "t-1"], ["s-c1", "t-2"]]);
  });

  it("ALY-262.9 AC-14: a step that already has a task keeps it: a later sub_tool or sub_stop key writes nothing", async () => {
    const { service, repo, binding } = setup(record());
    binding.resolve.mockImplementation(async (_c: unknown, keys: { task?: string }) =>
      ({ bound: true, specId: "sp", taskId: keys.task === "ALY-1.1" ? "t-1" : keys.task === "ALY-1.2" ? "t-2" : "t-3" }),
    );
    repo.listSubagents.mockResolvedValue([stored("a1", { taskId: "t-0" })]);
    await service.ingest(principal, body([csub(1, "sub_tool", "a1", { task: "ALY-1.1" }, { tool: "Read" }), csub(2, "sub_stop", "a1", { task: "ALY-1.2" })]));
    expect(patches(repo)).toEqual([expect.objectContaining({ state: "ended" })]);
    expect(patches(repo)[0]).not.toHaveProperty("taskId");
    expect(repo.fillSubagentTask).not.toHaveBeenCalled();
  });

  it("ALY-262.9 AC-14: within one batch the first accepted key wins (start then stop with another key) and the insert carries it", async () => {
    const { service, repo, binding } = setup(record());
    binding.resolve.mockImplementation(async (_c: unknown, keys: { task?: string }) =>
      ({ bound: true, specId: "sp", taskId: keys.task === "ALY-1.1" ? "t-1" : "t-2" }),
    );
    await service.ingest(principal, body([csub(1, "sub_start", "a1", { task: "ALY-1.1" }), csub(2, "sub_stop", "a1", { task: "ALY-1.2" })]));
    expect(inserted(repo)[0]).toMatchObject({ taskId: "t-1", state: "ended" });
  });

  it("ALY-262.9 AC-14: a sub_stop task fills a stored step that has none, through the conditional fill; an unreadable key never does", async () => {
    const { service, repo, binding } = setup(record());
    repo.listSubagents.mockResolvedValue([stored("a1"), stored("b1")]);
    binding.resolve.mockImplementation(async (_c: unknown, keys: { task?: string }) =>
      keys.task === "ALY-1.1" ? { bound: true, specId: "sp", taskId: "t-1" } : { bound: false },
    );
    await service.ingest(principal, body([csub(1, "sub_stop", "a1", { task: "ALY-1.1" }), csub(2, "sub_stop", "b1", { task: "FOREIGN-9.9" })]));
    expect(repo.fillSubagentTask.mock.calls.map((c: unknown[]) => [c[4], c[5]])).toEqual([["s-a1", "t-1"]]);
    expect(patches(repo).every((p) => !("taskId" in p))).toBe(true);
    expect(JSON.stringify([...repo.updateSubagent.mock.calls, ...repo.insertHistory.mock.calls, ...repo.fillSubagentTask.mock.calls])).not.toContain("FOREIGN");
  });

  it("AC-03: an unresolved sub_stop task never clears the start task", async () => {
    const { service, repo } = setup(record());
    repo.listSubagents.mockResolvedValue([stored("a1", { taskId: "t-0" })]);
    await service.ingest(principal, body([csub(1, "sub_stop", "a1", { task: "ZZZ-9.9" })]));
    expect(patches(repo)[0]).not.toHaveProperty("taskId");
  });

  it("AC-03: the sub_stop code becomes outcome_code when in the vocabulary, else it is dropped and counted as enum", async () => {
    const { service, repo } = setup(record());
    repo.listSubagents.mockResolvedValue([stored("a1"), stored("a2")]);
    await service.ingest(principal, body([csub(1, "sub_stop", "a1", {}, { code: "cli_error_rate_limit" }), csub(2, "sub_stop", "a2", {}, { code: "not_a_code" })]));
    expect(patches(repo)[0]).toMatchObject({ outcomeCode: "cli_error_rate_limit" });
    expect(patches(repo)[1]).not.toHaveProperty("outcomeCode");
    expect(rejected()).toEqual([{ reason: "enum", count: 1 }]);
  });

  it("AC-18 / D-30: an orphan sub_stop creates a stopped step; a later sub_start never reopens it nor changes its result", async () => {
    const { service, repo } = setup(record());
    await service.ingest(principal, body([csub(1, "sub_stop", "a1", { outcome: "fail", summary: SUMMARY, attempt: 1 }, { code: "returned" })]));
    expect(inserted(repo)).toHaveLength(1);
    expect(inserted(repo)[0]).toMatchObject({ state: "ended", outcome: "fail", outcomeCode: "returned", summary: SUMMARY, attempt: 1 });
    const kinds = repo.insertHistory.mock.calls[0][5].map((r: { kind: string }) => r.kind);
    expect(kinds).toEqual(["sub_start", "sub_stop"]);

    const second = setup(record());
    second.repo.listSubagents.mockResolvedValue([stored("a1", { state: "ended", outcome: "fail", endedAt: NOW })]);
    await second.service.ingest(principal, body([csub(1, "sub_start", "a1", { desc: DESC })]));
    expect(second.repo.insertSubagents).not.toHaveBeenCalled();
    expect(second.repo.insertHistory).not.toHaveBeenCalled();
    for (const p of patches(second.repo)) {
      expect(p).toMatchObject({ state: "ended", outcome: "fail" });
      for (const k of ["description", "outcomeCode", "summary", "onlyIfRunning"]) expect(p).not.toHaveProperty(k);
    }
  });

  it("AC-18: a second sub_stop, in the same batch or later, writes nothing new (first wins; history rows are not repeated)", async () => {
    const same = setup(record());
    await same.service.ingest(principal, body([csub(1, "sub_stop", "a1", { outcome: "pass", summary: SUMMARY, attempt: 1, task: "ALY-1.1" }), csub(2, "sub_stop", "a1", { outcome: "fail", summary: "A different later summary line", attempt: 2 })]));
    expect(inserted(same.repo)).toHaveLength(1);
    expect(inserted(same.repo)[0]).toMatchObject({ outcome: "pass", summary: SUMMARY, attempt: 1 });
    expect(same.repo.insertHistory.mock.calls[0][5].filter((r: { kind: string }) => r.kind === "sub_stop")).toHaveLength(1);

    const later = setup(record());
    later.repo.listSubagents.mockResolvedValue([stored("a1", { state: "ended", outcome: "pass", endedAt: NOW, taskId: "t-1" })]);
    later.binding.resolve.mockResolvedValue({ bound: true, specId: "sp", taskId: "t-9" });
    await later.service.ingest(principal, body([csub(1, "sub_stop", "a1", { outcome: "fail", summary: "A different later summary line", attempt: 2, task: "ALY-1.2" }, { code: "returned" })]));
    expect(later.repo.insertHistory).not.toHaveBeenCalled();
    for (const p of patches(later.repo)) {
      expect(p).toMatchObject({ state: "ended", outcome: "pass" });
      for (const k of ["outcomeCode", "summary", "attempt", "taskId", "onlyIfRunning"]) expect(p).not.toHaveProperty(k);
    }
  });

  it("AC-18: a replayed batch (seq already seen) changes no row", async () => {
    const { service, repo } = setup(record({ lastSeq: 5 }));
    repo.listSubagents.mockResolvedValue([stored("a1", { state: "ended", outcome: "pass", endedAt: NOW })]);
    const res = await service.ingest(principal, body([csub(5, "sub_stop", "a1", { summary: SUMMARY })]));
    expect(res).toMatchObject({ accepted: 0, ignored: 1 });
    expect(repo.insertSubagents).not.toHaveBeenCalled();
    expect(repo.updateSubagent).not.toHaveBeenCalled();
    expect(repo.insertHistory).not.toHaveBeenCalled();
  });

  it("AC-19: texts beyond the per-run window cap are dropped and counted as rate_cap; the window rolls on the injected clock", async () => {
    const { service, repo, clock } = setup(record());
    const events: IngestEventDto[] = [];
    for (let i = 0; i < 64; i++) events.push(csub(i + 1, "sub_start", `a${i}`, { desc: DESC }));
    for (let i = 0; i < 64; i++) events.push(csub(65 + i, "sub_stop", `a${i}`, { summary: SUMMARY }));
    await service.ingest(principal, body(events));
    const rows = inserted(repo);
    const texts = rows.filter((r) => r.description).length + rows.filter((r) => r.summary).length;
    expect(texts).toBe(120);
    expect(rejected()).toEqual([{ reason: "rate_cap", count: 8 }]);

    // an hour later the window is new for the same run
    clock.now.mockReturnValue(new Date(NOW_MS + 3_600_001));
    repo.insertSubagents.mockClear();
    warn.mockClear();
    await service.ingest(principal, body([{ ...csub(1000, "sub_start", "z1", { desc: DESC }), at: new Date(NOW_MS + 3_600_001).toISOString() } as IngestEventDto]));
    expect(inserted(repo)[0]).toMatchObject({ description: DESC });
    expect(rejected()).toEqual([]);
  });

  it("D-25: rejections reported by the validation pipe are counted per reason, never with the text", async () => {
    const pipe = createIngestValidationPipe();
    const dto = pipe.transform({
      client: { kind: "claude-code" },
      session: { hash: HASH },
      events: [{ seq: 1, at: NOW.toISOString(), type: "sub_stop", sub: { id: "a1", type: "allye:bridge-pilot", attempt: 9, next: "nowhere" } }],
    }) as IngestEventsDto;
    const { service } = setup(record());
    await service.ingest(principal, dto);
    expect(rejected()).toEqual(expect.arrayContaining([{ reason: "int", count: 1 }, { reason: "enum", count: 1 }]));
  });

  it("NFR-01: no log line of an ingest with texts, task keys and a bad summary contains the marker text", async () => {
    const MARK = "zebra-marker-quokka";
    const debug = jest.spyOn(LoggerService, "logDebug").mockImplementation(() => undefined);
    const error = jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
    const { service, repo, binding } = setup(record());
    binding.resolve.mockResolvedValue({ bound: true, specId: "sp", taskId: "t-1" });
    await service.ingest(
      principal,
      body([
        csub(1, "sub_start", "a1", { desc: `${MARK} describes the dispatch`, task: "ALY-1.1" }),
        csub(2, "sub_stop", "a1", { summary: `${MARK} summary of the result`, attempt: 1 }, { code: "not_a_code" }),
      ]),
    );
    expect(inserted(repo)[0].description).toContain(MARK);
    const all = JSON.stringify([info, warn, debug, error].flatMap((s) => s.mock.calls));
    expect(all).not.toContain(MARK);
    expect(all).not.toContain("ALY-1.1");
  });
});

describe("AgentRunsService.ingest Detailed Live enforcement (ALY-257.4 AC-06, AC-17, D-23)", () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const withTexts = (port: { textsAllowed: jest.Mock }, lock?: boolean) => {
    const ctx = setup(record());
    if (lock !== undefined) ctx.repo.lockDetailedLive.mockResolvedValue(lock);
    const service = new AgentRunsService(ctx.repo as never, ctx.clock, ctx.binding, ctx.sink, port);
    return { ...ctx, service };
  };
  const startWithDesc = () =>
    body([{ seq: 1, at: NOW.toISOString(), type: "sub_start", sub: { id: "a1", type: "allye:bridge-pilot", desc: "Review the plan" } } as unknown as IngestEventDto]);
  const inserted = (repo: ReturnType<typeof setup>["repo"]) => repo.insertSubagents.mock.calls.flatMap((c: unknown[]) => c[4] as Record<string, unknown>[]);
  const reasons = () => warn.mock.calls.filter((c) => c[0] === "live.activity.rejected").map((c) => (c[1] as { data: unknown }).data);

  it("takes the settings lock in the ingest transaction before any text is written, and stores the text when still on", async () => {
    const { service, repo } = withTexts({ textsAllowed: jest.fn().mockResolvedValue(true) });
    await service.ingest(principal, startWithDesc());
    expect(repo.lockDetailedLive).toHaveBeenCalledTimes(1);
    expect(repo.lockDetailedLive).toHaveBeenCalledWith(TX, "tenant-1", "user-1");
    expect(repo.lockDetailedLive.mock.invocationCallOrder[0]).toBeLessThan(repo.insertSubagents.mock.invocationCallOrder[0]);
    expect(inserted(repo)[0]).toMatchObject({ description: "Review the plan" });
  });

  it("AC-17: a PATCH that turned it off before the in-transaction read wins: text dropped, counted setting_off, step still recorded", async () => {
    const { service, repo } = withTexts({ textsAllowed: jest.fn().mockResolvedValue(true) }, false);
    await service.ingest(principal, startWithDesc());
    expect(inserted(repo)).toHaveLength(1);
    expect(inserted(repo)[0].description ?? null).toBeNull();
    expect(reasons()).toEqual([{ reason: "setting_off", count: 1 }]);
  });

  it("the port says off: no lock taken, text dropped as setting_off", async () => {
    const { service, repo } = withTexts({ textsAllowed: jest.fn().mockResolvedValue(false) });
    await service.ingest(principal, startWithDesc());
    expect(repo.lockDetailedLive).not.toHaveBeenCalled();
    expect(inserted(repo)[0].description ?? null).toBeNull();
    expect(reasons()).toEqual([{ reason: "setting_off", count: 1 }]);
  });

  it("the port throws: fails closed as setting_off and ingest does not throw", async () => {
    const { service, repo } = withTexts({ textsAllowed: jest.fn().mockRejectedValue(new Error("db down")) });
    await expect(service.ingest(principal, startWithDesc())).resolves.toBeDefined();
    expect(repo.lockDetailedLive).not.toHaveBeenCalled();
    expect(inserted(repo)[0].description ?? null).toBeNull();
    expect(reasons()).toEqual([{ reason: "setting_off", count: 1 }]);
  });

  it("a batch without texts neither asks the port nor locks the settings row", async () => {
    const port = { textsAllowed: jest.fn().mockResolvedValue(true) };
    const { service, repo } = withTexts(port);
    await service.ingest(principal, body([ev(1)]));
    expect(port.textsAllowed).not.toHaveBeenCalled();
    expect(repo.lockDetailedLive).not.toHaveBeenCalled();
  });
});

describe("AgentRunsService ALY-257.5: the run's spec set (D-12, D-24)", () => {
  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());
  const RESOLVED = { bound: true, specId: "spec-9", taskId: "t9", projectId: "p1", teamId: "team-1" };
  const bind = (seq: number) => ev(seq, { type: "bind", bind: { source: "skill", spec: "ALY-9" } });
  const start = (seq: number, task: string) => ev(seq, { type: "sub_start", sub: { id: `a${seq}`, type: "Explore", task } as never });

  it("records the spec of a resolved bind, with the injected clock and the run id", async () => {
    const { service, repo, binding } = setup(record({ lastSeq: 0 }));
    binding.resolve.mockResolvedValue(RESOLVED);
    await service.ingest(principal, body([bind(1)]));
    expect(repo.touchRunSpecs).toHaveBeenCalledTimes(1);
    expect(repo.touchRunSpecs).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", ["spec-9"], NOW);
  });

  it("records the spec of a resolved sub.task key on sub_start, and each spec once per batch", async () => {
    const { service, repo, binding } = setup(record({ lastSeq: 0 }));
    binding.resolve.mockResolvedValue(RESOLVED);
    await service.ingest(principal, body([bind(1), start(2, "ALY-9.1"), start(3, "ALY-9.2")]));
    expect(repo.touchRunSpecs).toHaveBeenCalledTimes(1);
    expect(repo.touchRunSpecs.mock.calls[0][4]).toEqual(["spec-9"]);
  });

  it("leaves no row for an unresolved or foreign key, and for a batch with no spec", async () => {
    const { service, repo } = setup(record({ lastSeq: 0 }));
    await service.ingest(principal, body([bind(1), start(2, "OTH-1.1"), ev(3)]));
    expect(repo.touchRunSpecs).not.toHaveBeenCalled();
  });

  it("ALY-262 AC-02, D-10: a weaker bind keeps the held binding but still touches the spec and applies the not-newest bypass", async () => {
    const { service, repo, binding } = setup(record({ lastSeq: 0, specId: "old", bindingSource: "skill" }));
    binding.resolve.mockResolvedValue(RESOLVED);
    await service.ingest(principal, body([ev(1, { type: "bind", bind: { source: "mcp", spec: "ALY-9" } })]));
    expect(repo.touchRunSpecs).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", ["spec-9"], NOW);
    expect(repo.bumpSupersededRunSpecs).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", ["spec-9"], NOW);
    expect(repo.updateProgress.mock.calls[0][4]).not.toHaveProperty("bindingSource");
  });

  it("ALY-262 AC-02, BR-02: an unreadable or unknown key writes no row and no bypass", async () => {
    const { service, repo } = setup(record({ lastSeq: 0, specId: "old", bindingSource: "mcp" }));
    await service.ingest(principal, body([bind(1)]));
    expect(repo.touchRunSpecs).not.toHaveBeenCalled();
    expect(repo.bumpSupersededRunSpecs).not.toHaveBeenCalled();
  });

  it("writes the spec set inside the batch transaction, before the progress update", async () => {
    const { service, repo, binding } = setup(record({ lastSeq: 0 }));
    binding.resolve.mockResolvedValue(RESOLVED);
    await service.ingest(principal, body([bind(1)]));
    expect(repo.touchRunSpecs.mock.invocationCallOrder[0]).toBeLessThan(repo.updateProgress.mock.invocationCallOrder[0]);
  });
});

// ALY-262.2: per-subagent activity history, gated by Detailed Live, appended in one write per step and batch.
describe("AgentRunsService.ingest: activity history (ALY-262.2 AC-03, AC-04, AC-10, BR-03, D-06, D-11)", () => {
  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const at = (n: number): string => new Date(NOW_MS + n * 1000).toISOString();
  const stool = (seq: number, id: string, activity: unknown, over: Record<string, unknown> = {}): IngestEventDto =>
    ({ seq, at: at(seq), type: "sub_tool", tool: "Read", sub: { id, type: "allye:bridge-pilot" }, activity, ...over }) as unknown as IngestEventDto;
  const runningRow = (id: string) => ({
    id: `s-${id}`, clientAgentId: id, agentType: "allye:bridge-pilot", role: "pilot", state: "running", outcome: null,
    endedAt: null, lastTool: null, lastEventAt: NOW, taskId: null, outcomeCode: null, description: null,
  });
  const withPort = (allowed: boolean) => {
    const ctx = setup(record());
    ctx.repo.listSubagents.mockResolvedValue([runningRow("a1")]);
    const service = new AgentRunsService(ctx.repo as never, ctx.clock, ctx.binding, ctx.sink, { textsAllowed: jest.fn().mockResolvedValue(allowed) });
    return { ...ctx, service };
  };
  const appended = (repo: ReturnType<typeof setup>["repo"]) => repo.appendSubagentActivity.mock.calls.map((c: unknown[]) => c.slice(4));

  it("AC-03: every phrase of the batch is appended in order, once per step, in one repository write", async () => {
    const { service, repo } = withPort(true);
    await service.ingest(
      principal,
      body([stool(3, "a1", "Edit the ingest service"), stool(1, "a1", "Read the ingest service"), stool(2, "a1", "Search the code base")]),
    );
    expect(repo.appendSubagentActivity).toHaveBeenCalledTimes(1);
    expect(repo.appendSubagentActivity.mock.calls[0].slice(0, 4)).toEqual([TX, "tenant-1", "user-1", "run-1"]);
    expect(appended(repo)).toEqual([
      [
        "s-a1",
        [
          { at: at(1), text: "Read the ingest service", verb: "Read" },
          { at: at(2), text: "Search the code base", verb: "Search" },
          { at: at(3), text: "Edit the ingest service", verb: "Edit" },
        ],
      ],
    ]);
  });

  it("AC-03: a batch of more than 50 phrases is handed over whole (the write keeps the newest 50)", async () => {
    const { service, repo } = withPort(true);
    const events = Array.from({ length: 60 }, (_, i) => stool(i + 1, "a1", `Read file number ${i + 1}`));
    await service.ingest(principal, body(events));
    const phrases = appended(repo)[0][1] as Array<{ text: string }>;
    expect(phrases).toHaveLength(60);
    expect(phrases[59].text).toBe("Read file number 60");
  });

  it("A1: phrases do not consume the per-run text budget (more phrases than AGENT_TEXT_RATE_CAP_PER_RUN are all handed over)", async () => {
    const { service, repo } = withPort(true);
    const n = AGENT_TEXT_RATE_CAP_PER_RUN + 10;
    await service.ingest(principal, body(Array.from({ length: n }, (_, i) => stool(i + 1, "a1", `Read file number ${i + 1}`))));
    expect(appended(repo)[0][1]).toHaveLength(n);
  });

  it("AC-10: the verb is the first word of the scrubbed stored phrase when it is in the vocabulary, else Other", async () => {
    const { service, repo } = withPort(true);
    await service.ingest(
      principal,
      body([
        stool(1, "a1", "Typecheck the whole api"),
        stool(2, "a1", "Reading the diff again"),
        stool(3, "a1", "\uFF32ead the ingest service"),
        stool(4, "a1", "Find files"),
      ]),
    );
    expect((appended(repo)[0][1] as Array<{ text: string; verb: string }>).map((p) => [p.text, p.verb])).toEqual([
      ["Typecheck the whole api", "Typecheck"],
      ["Reading the diff again", "Other"],
      ["Read the ingest service", "Read"],
      ["Find files", "Find"],
    ]);
  });

  it("BR-03: an invalid phrase, or one the scrub empties, is not stored", async () => {
    const { service, repo } = withPort(true);
    await service.ingest(principal, body([stool(1, "a1", "bad\nphrase here"), stool(2, "a1", 7), stool(3, "a1", "ok"), stool(4, "a1", null)]));
    expect(repo.appendSubagentActivity).not.toHaveBeenCalled();
  });

  it("AC-04: with Detailed Live off the phrases are accepted (batch ok, event applied) but nothing is stored, counted as setting_off", async () => {
    const { service, repo } = withPort(false);
    const res = await service.ingest(principal, body([stool(1, "a1", "Read the ingest service")]));
    expect(res.accepted).toBe(1);
    expect(repo.appendSubagentActivity).not.toHaveBeenCalled();
    expect(repo.updateSubagent).toHaveBeenCalled();
    expect(LoggerService.logWarn).toHaveBeenCalledWith("live.activity.rejected", { data: { reason: "setting_off", count: 1 } });
  });

  it("AC-04 (A2): a batch whose only text is an activity phrase takes the Detailed Live row lock, a batch without any does not", async () => {
    const withPhrase = withPort(true);
    await withPhrase.service.ingest(principal, body([stool(1, "a1", "Read the ingest service")]));
    expect(withPhrase.repo.lockDetailedLive).toHaveBeenCalledTimes(1);
    const mainPhrase = withPort(true);
    await mainPhrase.service.ingest(principal, body([{ ...ev(1), activity: "Reading the ingest service" } as unknown as IngestEventDto]));
    expect(mainPhrase.repo.lockDetailedLive).toHaveBeenCalledTimes(1);
    const none = withPort(true);
    await none.service.ingest(principal, body([stool(1, "a1", undefined)]));
    expect(none.repo.lockDetailedLive).not.toHaveBeenCalled();
  });

  it("AC-04 (A2): the lock result decides: a port that says yes but a lock that says off stores nothing", async () => {
    const { service, repo } = withPort(true);
    repo.lockDetailedLive.mockResolvedValue(false);
    await service.ingest(principal, body([stool(1, "a1", "Read the ingest service")]));
    expect(repo.appendSubagentActivity).not.toHaveBeenCalled();
  });

  it("AC-03: a sub_tool for an agent id first seen through it inserts the row, then appends (insert before append)", async () => {
    const { service, repo } = setup(record());
    const calls: string[] = [];
    repo.insertSubagents.mockImplementation(async () => void calls.push("insert"));
    repo.appendSubagentActivity.mockImplementation(async () => void calls.push("append"));
    await service.ingest(principal, body([stool(1, "z9", "Run the unit tests")]));
    expect(calls).toEqual(["insert", "append"]);
    expect(appended(repo)[0][0]).toEqual(expect.any(String));
  });

  it("AC-03: a main-session tool phrase is never appended to a step", async () => {
    const { service, repo } = withPort(true);
    await service.ingest(principal, body([{ ...ev(1), activity: "Reading the ingest service" } as unknown as IngestEventDto]));
    expect(repo.appendSubagentActivity).not.toHaveBeenCalled();
  });

  it("C-ACT: ctx.tools keeps the ordered accepted phrases {at,text} per subagent, while the live push still carries the latest", async () => {
    const { service, sink } = withPort(true);
    const publish = jest.spyOn(service as never, "publishChanges" as never);
    await service.ingest(principal, body([stool(1, "a1", "Read the ingest service"), stool(2, "a1", "Edit the ingest service")]));
    const changed = publish.mock.calls[0][1] as Map<string, { tools: Array<{ subagentId: string; phrases: unknown[]; activity: string }> }>;
    const tool = changed.get("run-1")?.tools[0];
    expect(tool?.subagentId).toBe("s-a1");
    expect(tool?.phrases).toEqual([
      { at: at(1), text: "Read the ingest service" },
      { at: at(2), text: "Edit the ingest service" },
    ]);
    const pushed = sink.publish.mock.calls.map((c) => c[0] as LiveChange).filter((c) => c.kind === "tool");
    expect(pushed).toHaveLength(1);
    expect(pushed[0].activity).toBe("Edit the ingest service");
  });

  it("AC-05: the one tool change per subagent carries every accepted phrase of the batch in order, and the latest as activity", async () => {
    const { service, sink } = withPort(true);
    await service.ingest(principal, body([stool(1, "a1", "Read the ingest service"), stool(2, "a1", "Edit the ingest service"), stool(3, "a1", "Search the code base")]));
    const pushed = sink.publish.mock.calls.map((c) => c[0] as LiveChange).filter((c) => c.kind === "tool");
    expect(pushed).toHaveLength(1);
    expect(pushed[0].activity).toBe("Search the code base");
    expect(pushed[0].phrases).toEqual([
      { at: at(1), text: "Read the ingest service" },
      { at: at(2), text: "Edit the ingest service" },
      { at: at(3), text: "Search the code base" },
    ]);
  });

  it("AC-05: a batch of more than 50 pushes the newest 50 phrases, in order", async () => {
    const { service, sink } = withPort(true);
    await service.ingest(principal, body(Array.from({ length: 60 }, (_, i) => stool(i + 1, "a1", `Read file number ${i + 1}`))));
    const pushed = sink.publish.mock.calls.map((c) => c[0] as LiveChange).filter((c) => c.kind === "tool");
    expect(pushed).toHaveLength(1);
    expect(pushed[0].phrases).toHaveLength(50);
    expect(pushed[0].phrases?.[0].text).toBe("Read file number 11");
    expect(pushed[0].phrases?.[49].text).toBe("Read file number 60");
  });

  it("AC-05: with Detailed Live off no phrases are pushed, and the main session never carries any", async () => {
    const off = withPort(false);
    await off.service.ingest(principal, body([stool(1, "a1", "Read the ingest service")]));
    const pushedOff = off.sink.publish.mock.calls.map((c) => c[0] as LiveChange).filter((c) => c.kind === "tool");
    expect(pushedOff.every((c) => c.phrases === undefined)).toBe(true);
    const on = withPort(true);
    await on.service.ingest(principal, body([{ ...ev(1), activity: "Reading the ingest service" } as unknown as IngestEventDto]));
    const pushedMain = on.sink.publish.mock.calls.map((c) => c[0] as LiveChange).filter((c) => c.kind === "tool");
    expect(pushedMain.every((c) => c.phrases === undefined)).toBe(true);
  });
});

describe("scrubActivityPhrase short templates (ALY-262.2)", () => {
  it.each([
    "Run AKIAIOSFODNN7EXAMPLE",
    `Fetch ghp_${"a1B2".repeat(9)}`,
    "Run sk-ant-api03-xxxx",
    "Fetch eyJhbGci.eyJzdWI.sig",
    "Run 4111111111111111",
    "Run 12345678901",
    "Read .env",
    "Read id_rsa",
    "Read server.pem",
    "Fetch internal.corp.example.com",
    "Reading files",
  ])("rejects %s", (phrase) => {
    expect(scrubActivityPhrase(phrase)).toBeNull();
  });

  it.each(["Read agent-runs.service.ts", "Edit foo.ts", "Find files", "Run vitest", "Lint", "Read", "Read a file", "Search the code"])(
    "keeps %s",
    (phrase) => {
      expect(scrubActivityPhrase(phrase)).toBe(phrase);
    },
  );

  it("rejects a short phrase that hides a secret behind invisible characters", () => {
    expect(scrubActivityPhrase("Run AKIA\u200BIOSFODNN7EXAMPLE")).toBeNull();
  });
});

// ALY-262.3: desc on sub_stop (AC-06, D-03) and the label event (AC-07, D-04, D-15).
describe("AgentRunsService.ingest: desc on sub_stop and the label event (ALY-262.3)", () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const DESC = "Review the migration plan carefully";
  const stored = (id: string, over: Record<string, unknown> = {}) => ({
    id: `s-${id}`, clientAgentId: id, agentType: "allye:bridge-pilot", role: "pilot", state: "running", outcome: null,
    endedAt: null, lastTool: null, lastEventAt: NOW, taskId: null, outcomeCode: null, description: null, ...over,
  });
  const csub = (seq: number, type: "sub_start" | "sub_tool" | "sub_stop", id: string, subExtra: Record<string, unknown> = {}): IngestEventDto =>
    ({ seq, at: NOW.toISOString(), type, sub: { id, type: "allye:bridge-pilot", ...subExtra } }) as unknown as IngestEventDto;
  const label = (seq: number, text: unknown, source: string, cwd?: unknown): IngestEventDto =>
    ({ seq, at: NOW.toISOString(), type: "label", label: { text, source, ...(cwd !== undefined && { cwd }) } }) as unknown as IngestEventDto;
  const inserted = (repo: ReturnType<typeof setup>["repo"]) => repo.insertSubagents.mock.calls.flatMap((c: unknown[]) => c[4] as Record<string, unknown>[]);
  const off = (ctx = setup(record())) => ({
    ...ctx,
    service: new AgentRunsService(ctx.repo as never, ctx.clock, ctx.binding, ctx.sink, { textsAllowed: jest.fn().mockResolvedValue(false) }),
  });
  const gated = (allowed: boolean, ctx = setup(record())) => {
    const textsAllowed = jest.fn().mockResolvedValue(allowed);
    return { ...ctx, textsAllowed, service: new AgentRunsService(ctx.repo as never, ctx.clock, ctx.binding, ctx.sink, { textsAllowed }) };
  };
  const reasons = () => warn.mock.calls.filter((c) => c[0] === "live.activity.rejected").map((c) => (c[1] as { data: unknown }).data);

  describe("desc on sub_stop (AC-06, D-03)", () => {
    it("a stop-only step (never started) gets the scrubbed desc on its insert, and history stays text-free", async () => {
      const { service, repo } = setup(record());
      await service.ingest(principal, body([csub(1, "sub_stop", "a1", { desc: `${DESC} /home/bob/secret.txt` })]));
      expect(inserted(repo)[0]).toMatchObject({ description: DESC });
      expect(JSON.stringify(repo.insertHistory.mock.calls)).not.toContain("Review the migration");
    });

    it("a stored running step without a description gets it through ONE conditional fill (never the generic patch)", async () => {
      const { service, repo } = setup(record());
      repo.listSubagents.mockResolvedValue([stored("a1")]);
      await service.ingest(principal, body([csub(1, "sub_stop", "a1", { desc: DESC })]));
      expect(repo.fillSubagentDescription).toHaveBeenCalledTimes(1);
      expect(repo.fillSubagentDescription).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", "s-a1", DESC);
      for (const c of repo.updateSubagent.mock.calls) expect(c[5]).not.toHaveProperty("description");
    });

    it("a description set by sub_start is never overwritten (no fill, no text budget used)", async () => {
      const { service, repo } = setup(record());
      repo.listSubagents.mockResolvedValue([stored("a1", { description: "Set at the start of the step" })]);
      await service.ingest(principal, body([csub(1, "sub_stop", "a1", { desc: DESC })]));
      expect(repo.fillSubagentDescription).not.toHaveBeenCalled();
    });

    it("start desc and stop desc in one batch: the start wins and the stop adds nothing", async () => {
      const { service, repo } = setup(record());
      await service.ingest(principal, body([csub(1, "sub_start", "a1", { desc: DESC }), csub(2, "sub_stop", "a1", { desc: "Something else entirely different" })]));
      expect(inserted(repo)[0]).toMatchObject({ description: DESC });
      expect(repo.fillSubagentDescription).not.toHaveBeenCalled();
    });

    it("a stop for an already ended step without a description still fills it (late desc), once", async () => {
      const { service, repo } = setup(record());
      repo.listSubagents.mockResolvedValue([stored("a1", { state: "ended", outcome: "pass", endedAt: NOW })]);
      await service.ingest(principal, body([csub(1, "sub_stop", "a1", { desc: DESC })]));
      expect(repo.fillSubagentDescription).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", "s-a1", DESC);
    });

    it("a scrub that leaves nothing counts as no description (nothing stored, counted as text)", async () => {
      const { service, repo } = setup(record());
      repo.listSubagents.mockResolvedValue([stored("a1")]);
      await service.ingest(principal, body([csub(1, "sub_stop", "a1", { desc: "ok" })]));
      expect(repo.fillSubagentDescription).not.toHaveBeenCalled();
      expect(reasons()).toEqual([{ reason: "text", count: 1 }]);
    });

    it("an unrecognised sub id of the batch is a step of THIS run: the fill only ever names this run's own row id", async () => {
      const { service, repo } = setup(record());
      repo.listSubagents.mockResolvedValue([stored("other")]);
      await service.ingest(principal, body([csub(1, "sub_stop", "a1", { desc: DESC })]));
      expect(repo.fillSubagentDescription).not.toHaveBeenCalled();
      expect(inserted(repo)[0]).toMatchObject({ clientAgentId: "a1", description: DESC });
    });

    it("Detailed Live off: desc on sub_stop is accepted but dropped and counted setting_off", async () => {
      const { service, repo } = off();
      repo.listSubagents.mockResolvedValue([stored("a1")]);
      await expect(service.ingest(principal, body([csub(1, "sub_stop", "a1", { desc: DESC })]))).resolves.toMatchObject({ accepted: 1 });
      expect(repo.fillSubagentDescription).not.toHaveBeenCalled();
      expect(reasons()).toEqual([{ reason: "setting_off", count: 1 }]);
    });

    it("a batch whose only text is a sub_stop desc takes the settings lock before any write", async () => {
      const { service, repo, textsAllowed } = gated(true);
      repo.listSubagents.mockResolvedValue([stored("a1")]);
      await service.ingest(principal, body([csub(1, "sub_stop", "a1", { desc: DESC })]));
      expect(textsAllowed).toHaveBeenCalledTimes(1);
      expect(repo.lockDetailedLive).toHaveBeenCalledTimes(1);
      expect(repo.lockDetailedLive.mock.invocationCallOrder[0]).toBeLessThan(repo.fillSubagentDescription.mock.invocationCallOrder[0]);
    });
  });

  describe("the label event (AC-07, D-04, D-15)", () => {
    it("stores the scrubbed text, source and cwd basename on the run in one write, and writes NO history row", async () => {
      const { service, repo } = setup(record());
      await service.ingest(principal, body([label(1, "Fix the login flow", "explicit", "allye-api")]));
      expect(repo.setRunLabel).toHaveBeenCalledTimes(1);
      expect(repo.setRunLabel).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", { text: "Fix the login flow", source: "explicit", cwdBase: "allye-api" });
      expect(repo.insertHistory).not.toHaveBeenCalled();
      expect(repo.updateProgress.mock.calls[0][4]).not.toHaveProperty("label");
    });

    it("caps the text at 60 characters after normalization (NFKC, invisibles removed)", async () => {
      const { service, repo } = setup(record());
      const raw = `Ｆix\u200B the ${"very ".repeat(30)}long label`;
      await service.ingest(principal, body([label(1, raw, "ai")]));
      const text = repo.setRunLabel.mock.calls[0][4].text as string;
      expect([...text].length).toBeLessThanOrEqual(60);
      expect(text.startsWith("Fix the very")).toBe(true);
      expect(text).not.toContain("\u200B");
    });

    it("keeps a short two-word label (the three-word minimum of free text does not apply)", async () => {
      const { service, repo } = setup(record());
      await service.ingest(principal, body([label(1, "Auth refactor", "explicit")]));
      expect(repo.setRunLabel.mock.calls[0][4]).toMatchObject({ text: "Auth refactor", source: "explicit", cwdBase: null });
    });

    it("drops a label that is a secret or leaves nothing, counted as text", async () => {
      const { service, repo } = setup(record());
      await service.ingest(principal, body([label(1, "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ai"), label(2, "   ", "ai")]));
      expect(repo.setRunLabel).not.toHaveBeenCalled();
      expect(reasons()).toEqual([{ reason: "text", count: 2 }]);
    });

    it("the cwd basename is one scrubbed path component: a path with separators is dropped, the label is kept", async () => {
      const a = setup(record());
      await a.service.ingest(principal, body([label(1, "Fix the login flow", "ai", "/home/bob/proj")]));
      expect(a.repo.setRunLabel.mock.calls[0][4]).toMatchObject({ cwdBase: null });
      const b = setup(record());
      await b.service.ingest(principal, body([label(1, "Fix the login flow", "ai", "a".repeat(150))]));
      // A 150-character unbroken token looks like a secret: dropped, never stored (and never over the 100 cap).
      expect(b.repo.setRunLabel.mock.calls[0][4].cwdBase).toBeNull();
      const long = setup(record());
      await long.service.ingest(principal, body([label(1, "Fix the login flow", "ai", "my project dir ".repeat(10).trim())]));
      expect([...(long.repo.setRunLabel.mock.calls[0][4].cwdBase as string)].length).toBeLessThanOrEqual(100);
      const c = setup(record());
      await c.service.ingest(principal, body([label(1, "Fix the login flow", "ai", "..")]));
      expect(c.repo.setRunLabel.mock.calls[0][4]).toMatchObject({ cwdBase: null });
    });

    it("in one batch the same or a better source replaces, a worse one does not (explicit beats ai)", async () => {
      const { service, repo } = setup(record());
      await service.ingest(principal, body([label(1, "First ai label", "ai"), label(2, "Second ai label", "ai"), label(3, "Explicit name here", "explicit"), label(4, "Late ai label x", "ai")]));
      expect(repo.setRunLabel).toHaveBeenCalledTimes(1);
      expect(repo.setRunLabel.mock.calls[0][4]).toMatchObject({ text: "Explicit name here", source: "explicit" });
    });

    it("Detailed Live off: accepted but dropped (setting_off), no write", async () => {
      const { service, repo } = off();
      await expect(service.ingest(principal, body([label(1, "Fix the login flow", "explicit", "allye-api")]))).resolves.toMatchObject({ accepted: 1 });
      expect(repo.setRunLabel).not.toHaveBeenCalled();
      expect(reasons()).toEqual([{ reason: "setting_off", count: 1 }]);
    });

    it("a label-only batch asks the port and takes the settings lock before the write", async () => {
      const { service, repo, textsAllowed } = gated(true);
      await service.ingest(principal, body([label(1, "Fix the login flow", "ai")]));
      expect(textsAllowed).toHaveBeenCalledTimes(1);
      expect(repo.lockDetailedLive.mock.invocationCallOrder[0]).toBeLessThan(repo.setRunLabel.mock.invocationCallOrder[0]);
    });

    it("a PATCH that turned Detailed Live off before the in-transaction read wins: label dropped", async () => {
      const { service, repo } = gated(true);
      repo.lockDetailedLive.mockResolvedValue(false);
      await service.ingest(principal, body([label(1, "Fix the login flow", "ai")]));
      expect(repo.setRunLabel).not.toHaveBeenCalled();
    });

    it("a label event does not change the run state and does not reopen an ended run", async () => {
      const ended = setup(record({ state: "ended", endedAt: NOW, endReason: "clear", lastSeq: 1 }));
      const res = await ended.service.ingest(principal, body([label(2, "Fix the login flow", "ai")]));
      expect(res).toMatchObject({ accepted: 0, ignored: 1 });
      expect(ended.repo.setRunLabel).not.toHaveBeenCalled();
    });
  });
});

describe("AgentRunsService.ingest: resumed step segments (ALY-262.7 AC-09, D-05, D-16, BR-04)", () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const T0 = NOW.toISOString();
  const evAt = (seq: number, type: "sub_start" | "sub_tool" | "sub_stop", id: string, sub: Record<string, unknown> = {}, over: Record<string, unknown> = {}): IngestEventDto =>
    ({ seq, at: T0, type, sub: { id, type: "allye:bridge-pilot", ...sub }, ...over }) as IngestEventDto;
  const row = (id: string, segment: number, state: "running" | "ended" = "ended", over: Record<string, unknown> = {}) => ({
    id: `s-${id}-${segment}`,
    clientAgentId: id,
    segment,
    agentType: "allye:bridge-pilot",
    role: "pilot",
    state,
    outcome: state === "ended" ? "pass" : null,
    endedAt: state === "ended" ? NOW : null,
    lastTool: null,
    lastEventAt: NOW,
    ...over,
  });
  const filler = (n: number) => Array.from({ length: n }, (_, i) => row(`f${i}`, 0));
  const inserted = (repo: ReturnType<typeof setup>["repo"]) => (repo.insertSubagents.mock.calls[0]?.[4] ?? []) as Array<Record<string, unknown>>;
  const rejectLines = () => warn.mock.calls.filter((c) => c[0] === "live.activity.rejected").map((c) => c[1].data);
  const subChanges = (sink: { publish: jest.Mock }) => sink.publish.mock.calls.map((c) => c[0] as LiveChange).filter((c) => c.kind === "subagent");
  const toolChanges = (sink: { publish: jest.Mock }) => sink.publish.mock.calls.map((c) => c[0] as LiveChange).filter((c) => c.kind === "tool");

  it("a sub_tool with resumed:true for an agent whose newest segment ended opens segment 1, running, with its own start", async () => {
    const { service, repo, sink } = setup(record());
    repo.listSubagents.mockResolvedValue([row("a1", 0)]);
    const res = await service.ingest(principal, body([evAt(1, "sub_tool", "a1", { resumed: true }, { tool: "Read" })]));
    expect(res).toMatchObject({ accepted: 1, dropped: 0 });
    expect(inserted(repo)).toEqual([
      expect.objectContaining({ clientAgentId: "a1", segment: 1, state: "running", outcome: null, endedAt: null, lastTool: "Read", startedAt: NOW }),
    ]);
    // the ended segment 0 keeps its result: never reopened, never patched
    expect(repo.updateSubagent).not.toHaveBeenCalled();
    const rows: Array<{ kind: string; payload: Record<string, unknown> }> = repo.insertHistory.mock.calls[0][5];
    expect(rows.filter((r) => r.kind === "sub_start")).toHaveLength(1);
    expect(subChanges(sink).map((c) => c.subagentId)).toEqual([inserted(repo)[0].id]);
  });

  it("the same sub_tool WITHOUT the flag is appended to the ended segment and opens nothing", async () => {
    const { service, repo } = setup(record());
    repo.listSubagents.mockResolvedValue([row("a1", 0)]);
    await service.ingest(principal, body([evAt(1, "sub_tool", "a1", {}, { tool: "Read", activity: "Reading the ingest service" })]));
    expect(repo.insertSubagents).not.toHaveBeenCalled();
    expect(repo.updateSubagent).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", "s-a1-0", expect.objectContaining({ state: "ended", outcome: "pass", lastTool: "Read" }));
    expect(repo.appendSubagentActivity).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", "s-a1-0", [expect.objectContaining({ text: "Reading the ingest service" })]);
  });

  it("a late sub_stop without the flag on an ended segment stays ignored (state and result kept)", async () => {
    const { service, repo } = setup(record());
    repo.listSubagents.mockResolvedValue([row("a1", 0)]);
    await service.ingest(principal, body([evAt(1, "sub_stop", "a1", { outcome: "fail", summary: "Second answer" })]));
    expect(repo.insertSubagents).not.toHaveBeenCalled();
    const patch = repo.updateSubagent.mock.calls[0]?.[5] ?? {};
    expect(patch).toMatchObject({ state: "ended", outcome: "pass" });
    expect(patch).not.toHaveProperty("summary");
    expect(patch).not.toHaveProperty("onlyIfRunning");
  });

  it("a sub_stop with resumed:true opens segment 1 and closes it with its own outcome, chips and summary", async () => {
    const { service, repo } = setup(record());
    repo.listSubagents.mockResolvedValue([row("a1", 0)]);
    await service.ingest(
      principal,
      body([evAt(1, "sub_stop", "a1", { resumed: true, outcome: "fail", summary: "Round two result", attempt: 2, checks: { ok: 3, run: 4 } })]),
    );
    expect(inserted(repo)).toEqual([
      expect.objectContaining({ clientAgentId: "a1", segment: 1, state: "ended", outcome: "fail", summary: "Round two result", attempt: 2, checks: { ok: 3, run: 4 } }),
    ]);
    expect(repo.updateSubagent).not.toHaveBeenCalled();
    const rows: Array<{ kind: string }> = repo.insertHistory.mock.calls[0][5];
    expect(rows.map((r) => r.kind).filter((k) => k !== "state")).toEqual(["sub_start", "sub_stop"]);
  });

  it("one batch: stop, resumed tool, plain tool, stop: segment 0 ends, segment 1 takes the later events and is closed by the next stop", async () => {
    const { service, repo, sink } = setup(record());
    repo.listSubagents.mockResolvedValue([row("a1", 0, "running")]);
    await service.ingest(
      principal,
      body([
        evAt(1, "sub_stop", "a1", { outcome: "pass" }),
        evAt(2, "sub_tool", "a1", { resumed: true }, { tool: "Edit", activity: "Editing the service" }),
        evAt(3, "sub_tool", "a1", {}, { tool: "Read", activity: "Reading the spec file" }),
        evAt(4, "sub_stop", "a1", { outcome: "pass", summary: "Round two is done" }),
      ]),
    );
    const patch0 = repo.updateSubagent.mock.calls.find((c) => c[4] === "s-a1-0")?.[5];
    expect(patch0).toMatchObject({ state: "ended", outcome: "pass", lastTool: null });
    expect(inserted(repo)).toEqual([
      expect.objectContaining({ clientAgentId: "a1", segment: 1, state: "ended", outcome: "pass", summary: "Round two is done", lastTool: "Read" }),
    ]);
    const seg1Id = inserted(repo)[0].id as string;
    expect(repo.appendSubagentActivity.mock.calls.map((c) => [c[4], (c[5] as Array<{ text: string }>).map((p) => p.text)])).toEqual([
      [seg1Id, ["Editing the service", "Reading the spec file"]],
    ]);
    expect(subChanges(sink).map((c) => c.subagentId)).toEqual(["s-a1-0", seg1Id]);
  });

  it("a plain sub_tool after a resumed segment is stored in a LATER batch maps to the newest segment, never an older one", async () => {
    const { service, repo } = setup(record());
    repo.listSubagents.mockResolvedValue([row("a1", 1, "running"), row("a1", 0)]);
    await service.ingest(principal, body([evAt(1, "sub_tool", "a1", {}, { tool: "Grep" })]));
    expect(repo.insertSubagents).not.toHaveBeenCalled();
    expect(repo.updateSubagent.mock.calls.map((c) => [c[4], c[5].lastTool])).toEqual([["s-a1-1", "Grep"]]);
  });

  it("a stop in a later batch ends the running newest segment only (onlyIfRunning), segment 0 untouched", async () => {
    const { service, repo } = setup(record());
    repo.listSubagents.mockResolvedValue([row("a1", 0), row("a1", 1, "running")]);
    await service.ingest(principal, body([evAt(1, "sub_stop", "a1", { outcome: "pass", summary: "Done again here now" })]));
    expect(repo.updateSubagent.mock.calls.map((c) => c[4])).toEqual(["s-a1-1"]);
    expect(repo.updateSubagent.mock.calls[0][5]).toMatchObject({ state: "ended", onlyIfRunning: true, summary: "Done again here now" });
  });

  it("resumed:true on a RUNNING newest segment opens nothing", async () => {
    const { service, repo } = setup(record());
    repo.listSubagents.mockResolvedValue([row("a1", 0, "running")]);
    await service.ingest(principal, body([evAt(1, "sub_tool", "a1", { resumed: true }, { tool: "Read" })]));
    expect(repo.insertSubagents).not.toHaveBeenCalled();
    expect(repo.updateSubagent.mock.calls.map((c) => c[4])).toEqual(["s-a1-0"]);
  });

  it("resumed:true on a sub_start or for an unknown agent id changes nothing about the normal path (a first-seen id is segment 0)", async () => {
    const { service, repo } = setup(record());
    await service.ingest(principal, body([evAt(1, "sub_start", "n1", { resumed: true }), evAt(2, "sub_tool", "n2", { resumed: true }, { tool: "Read" })]));
    expect(inserted(repo).map((r) => [r.clientAgentId, r.segment])).toEqual([["n1", 0], ["n2", 0]]);
  });

  it("a lost newest segment counts as ended: a resumed event opens the next segment", async () => {
    const { service, repo } = setup(record());
    repo.listSubagents.mockResolvedValue([row("a1", 0, "ended", { state: "lost", outcome: null })]);
    await service.ingest(principal, body([evAt(1, "sub_tool", "a1", { resumed: true }, { tool: "Read" })]));
    expect(inserted(repo)).toEqual([expect.objectContaining({ segment: 1, state: "running" })]);
  });

  describe("caps (AC-09): 8 segments per agent id, 128 rows per run, 16 reserved for new agent ids", () => {
    const eight = Array.from({ length: 8 }, (_, i) => row("a1", i));

    it("a resumed event for an agent already at segment 7 is dropped without error and counted as segment_cap", async () => {
      const { service, repo } = setup(record());
      repo.listSubagents.mockResolvedValue(eight);
      const res = await service.ingest(principal, body([evAt(1, "sub_tool", "a1", { resumed: true }, { tool: "Read" })]));
      expect(res).toMatchObject({ accepted: 0, dropped: 1 });
      expect(repo.insertSubagents).not.toHaveBeenCalled();
      expect(repo.insertHistory).not.toHaveBeenCalled();
      expect(rejectLines()).toEqual([{ reason: "segment_cap", count: 1 }]);
    });

    it("the same agent WITHOUT the flag still appends to its newest ended segment at the cap", async () => {
      const { service, repo } = setup(record());
      repo.listSubagents.mockResolvedValue(eight);
      const res = await service.ingest(principal, body([evAt(1, "sub_tool", "a1", {}, { tool: "Read" })]));
      expect(res).toMatchObject({ accepted: 1, dropped: 0 });
      expect(repo.updateSubagent.mock.calls.map((c) => c[4])).toEqual(["s-a1-7"]);
      expect(rejectLines()).toEqual([]);
    });

    it("a resumed segment opens while the run has fewer than 112 rows and is dropped at 112 (counted)", async () => {
      const ok = setup(record());
      ok.repo.listSubagents.mockResolvedValue([row("a1", 0), ...filler(110)]); // 111 rows
      expect(await ok.service.ingest(principal, body([evAt(1, "sub_tool", "a1", { resumed: true })]))).toMatchObject({ accepted: 1, dropped: 0 });
      expect(inserted(ok.repo)).toEqual([expect.objectContaining({ segment: 1 })]);

      const full = setup(record());
      full.repo.listSubagents.mockResolvedValue([row("a1", 0), ...filler(111)]); // 112 rows
      expect(await full.service.ingest(principal, body([evAt(1, "sub_tool", "a1", { resumed: true })]))).toMatchObject({ accepted: 0, dropped: 1 });
      expect(full.repo.insertSubagents).not.toHaveBeenCalled();
      expect(rejectLines()).toEqual([{ reason: "segment_cap", count: 1 }]);
    });

    it("rows 112 to 127 are reserved: a NEW agent id still opens at 112 and 127 rows, and is dropped at 128", async () => {
      const at112 = setup(record());
      at112.repo.listSubagents.mockResolvedValue(filler(112));
      expect(await at112.service.ingest(principal, body([evAt(1, "sub_start", "new1")]))).toMatchObject({ accepted: 1 });

      const at127 = setup(record());
      at127.repo.listSubagents.mockResolvedValue(filler(127));
      expect(await at127.service.ingest(principal, body([evAt(1, "sub_start", "new1")]))).toMatchObject({ accepted: 1 });

      const at128 = setup(record());
      at128.repo.listSubagents.mockResolvedValue(filler(128));
      expect(await at128.service.ingest(principal, body([evAt(1, "sub_start", "new1")]))).toMatchObject({ accepted: 0, dropped: 1 });
      expect(at128.repo.insertSubagents).not.toHaveBeenCalled();
    });

    it("rows opened inside the batch count: a resumed segment cannot take the reserved rows", async () => {
      const { service, repo } = setup(record());
      repo.listSubagents.mockResolvedValue([row("a1", 0), row("a2", 0), ...filler(109)]); // 111 rows
      const res = await service.ingest(
        principal,
        body([evAt(1, "sub_tool", "a1", { resumed: true }), evAt(2, "sub_stop", "a1", { outcome: "pass" }), evAt(3, "sub_tool", "a2", { resumed: true })]),
      );
      expect(res).toMatchObject({ accepted: 2, dropped: 1 });
      expect(inserted(repo).map((r) => [r.clientAgentId, r.segment])).toEqual([["a1", 1]]);
    });
  });

  describe("live changes carry the segment row id, the agent key and the segment", () => {
    it("the tool change of a resumed segment names the NEW row id, agentKey and segment, with its phrases", async () => {
      const { service, repo, sink } = setup(record());
      repo.listSubagents.mockResolvedValue([row("a1", 0)]);
      await service.ingest(principal, body([evAt(1, "sub_tool", "a1", { resumed: true }, { tool: "Read", activity: "Reading the ingest service" })]));
      const newId = inserted(repo)[0].id;
      expect(toolChanges(sink)).toEqual([
        {
          kind: "tool", tenantId: "tenant-1", userId: "user-1", runId: "run-1",
          subagentId: newId, agentKey: "a1", segment: 1, tool: "Read", at: T0, activity: "Reading the ingest service",
          phrases: [{ at: T0, text: "Reading the ingest service" }],
        },
      ]);
    });

    it("a plain tool event of a stored segment 1 names that row and segment 1", async () => {
      const { service, repo, sink } = setup(record());
      repo.listSubagents.mockResolvedValue([row("a1", 0), row("a1", 1, "running")]);
      await service.ingest(principal, body([evAt(1, "sub_tool", "a1", {}, { tool: "Read" })]));
      expect(toolChanges(sink)).toEqual([expect.objectContaining({ subagentId: "s-a1-1", agentKey: "a1", segment: 1 })]);
    });
  });
});

// ALY-262.8: run-level trail (AC-11, D-06) and the stateFlips counter (AC-13, D-18).
describe("AgentRunsService.ingest: run trail and stateFlips (ALY-262.8)", () => {
  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const at = (n: number): string => new Date(NOW_MS + n * 1000).toISOString();
  const mtool = (seq: number, activity: unknown, over: Record<string, unknown> = {}): IngestEventDto =>
    ({ seq, at: at(seq), type: "tool", tool: "Read", activity, ...over }) as unknown as IngestEventDto;
  const withPort = (allowed: boolean, rec = record()) => {
    const ctx = setup(rec);
    const service = new AgentRunsService(ctx.repo as never, ctx.clock, ctx.binding, ctx.sink, { textsAllowed: jest.fn().mockResolvedValue(allowed) });
    return { ...ctx, service };
  };
  const stateEv = (seq: number, state: string): IngestEventDto => ({ seq, at: at(seq), type: "state", state }) as unknown as IngestEventDto;

  it("AC-11: the main-session phrases of a batch are appended to the run, in order, in one write (scrubbed, with their verbs)", async () => {
    const { service, repo } = withPort(true);
    await service.ingest(principal, body([mtool(2, "Edit the ingest service"), mtool(1, "Read the ingest service")]));
    expect(repo.appendRunActivity).toHaveBeenCalledTimes(1);
    expect(repo.appendRunActivity).toHaveBeenCalledWith(TX, "tenant-1", "user-1", "run-1", [
      { at: at(1), text: "Read the ingest service", verb: "Read" },
      { at: at(2), text: "Edit the ingest service", verb: "Edit" },
    ]);
    expect(repo.appendSubagentActivity).not.toHaveBeenCalled();
  });

  it("AC-11: a sub_tool phrase never goes to the run trail", async () => {
    const { service, repo } = withPort(true);
    repo.listSubagents.mockResolvedValue([
      { id: "s-a1", clientAgentId: "a1", segment: 0, agentType: "allye:bridge-pilot", role: "pilot", state: "running", outcome: null, endedAt: null, lastTool: null, lastEventAt: NOW, taskId: null, outcomeCode: null, description: null },
    ]);
    await service.ingest(principal, body([{ seq: 1, at: at(1), type: "sub_tool", tool: "Read", sub: { id: "a1", type: "allye:bridge-pilot" }, activity: "Read the ingest service" } as unknown as IngestEventDto]));
    expect(repo.appendRunActivity).not.toHaveBeenCalled();
  });

  it("AC-04: with Detailed Live off, or an invalid or empty-after-scrub phrase, nothing is appended to the run", async () => {
    const off = withPort(false);
    const res = await off.service.ingest(principal, body([mtool(1, "Read the ingest service")]));
    expect(res.accepted).toBe(1);
    expect(off.repo.appendRunActivity).not.toHaveBeenCalled();
    expect(LoggerService.logWarn).toHaveBeenCalledWith("live.activity.rejected", { data: { reason: "setting_off", count: 1 } });
    const on = withPort(true);
    await on.service.ingest(principal, body([mtool(1, "bad\nphrase here"), mtool(2, null), mtool(3, undefined), mtool(4, "ok")]));
    expect(on.repo.appendRunActivity).not.toHaveBeenCalled();
    const locked = withPort(true);
    locked.repo.lockDetailedLive.mockResolvedValue(false);
    await locked.service.ingest(principal, body([mtool(1, "Read the ingest service")]));
    expect(locked.repo.appendRunActivity).not.toHaveBeenCalled();
  });

  it("AC-11: the run append is inside the run lock transaction and keeps the push of the main tool unchanged (no phrases)", async () => {
    const { service, repo, sink } = withPort(true);
    await service.ingest(principal, body([mtool(1, "Read the ingest service")]));
    expect(repo.appendRunActivity.mock.calls[0][0]).toBe(TX);
    const tool = sink.publish.mock.calls.map((c) => c[0]).find((c) => c.kind === "tool");
    expect(tool).toMatchObject({ tool: "Read", activity: "Read the ingest service" });
    expect(tool).not.toHaveProperty("phrases");
  });

  it("AC-13: a working -> idle state event writes stateFlips 1 in the progress update", async () => {
    const { service, repo } = withPort(true, record({ state: "working" }));
    await service.ingest(principal, body([stateEv(1, "idle")]));
    expect(repo.updateProgress.mock.calls[0][4]).toMatchObject({ state: "idle", stateFlips: 1 });
  });

  it("AC-13: idle -> working -> idle in one batch counts 2; a repeat counts none", async () => {
    const two = withPort(true, record({ state: "idle" }));
    await two.service.ingest(principal, body([stateEv(1, "working"), stateEv(2, "idle")]));
    expect(two.repo.updateProgress.mock.calls[0][4].stateFlips).toBe(2);
    const none = withPort(true, record({ state: "working" }));
    await none.service.ingest(principal, body([stateEv(1, "working"), ev(2)]));
    expect(none.repo.updateProgress.mock.calls[0][4]).not.toHaveProperty("stateFlips");
  });

  it("AC-13: a replayed batch (seq already seen) is ignored and writes no flip; flips are not gated by Detailed Live", async () => {
    const replay = withPort(true, record({ state: "idle", lastSeq: 5 }));
    await replay.service.ingest(principal, body([stateEv(1, "working")]));
    for (const c of replay.repo.updateProgress.mock.calls) expect(c[4]).not.toHaveProperty("stateFlips");
    const off = withPort(false, record({ state: "working" }));
    await off.service.ingest(principal, body([stateEv(1, "idle")]));
    expect(off.repo.updateProgress.mock.calls[0][4].stateFlips).toBe(1);
  });
});

describe("AgentRunsService.ingest: stop phase and ready/approved codes (ALY-262.9 AC-12)", () => {
  const stored = (id: string) => ({
    id: `s-${id}`, clientAgentId: id, agentType: "allye:bridge-pilot", role: "pilot", state: "running", outcome: null,
    endedAt: null, lastTool: null, lastEventAt: NOW, taskId: null, outcomeCode: null, description: null,
  });
  const stop = (seq: number, id: string, subExtra: Record<string, unknown> = {}, top: Record<string, unknown> = {}): IngestEventDto =>
    ({ seq, at: NOW.toISOString(), type: "sub_stop", sub: { id, type: "allye:bridge-pilot", ...subExtra }, ...top }) as unknown as IngestEventDto;
  const inserted = (repo: ReturnType<typeof setup>["repo"]) => repo.insertSubagents.mock.calls.flatMap((c: unknown[]) => c[4] as Record<string, unknown>[]);

  it("stores the phase and the ready / approved outcome code on a new step", async () => {
    const { service, repo } = setup(record());
    await service.ingest(principal, body([stop(1, "a1", { phase: "stage" }, { code: "ready" }), stop(2, "a2", { phase: "publish" }, { code: "approved" })]));
    expect(inserted(repo).map((r) => [r.phase, r.outcomeCode])).toEqual([["stage", "ready"], ["publish", "approved"]]);
  });

  it("patches a stored running step with the phase and code in the guarded update", async () => {
    const { service, repo } = setup(record());
    repo.listSubagents.mockResolvedValue([stored("a1")]);
    await service.ingest(principal, body([stop(1, "a1", { phase: "stage" }, { code: "ready" })]));
    expect(repo.updateSubagent.mock.calls[0][5]).toMatchObject({ phase: "stage", outcomeCode: "ready", onlyIfRunning: true });
  });

  it("an unknown phase or code that reached the service is dropped, never stored", async () => {
    const { service, repo } = setup(record());
    await service.ingest(principal, body([stop(1, "a1", { phase: "deploy" }, { code: "shipped" })]));
    const row = inserted(repo)[0];
    expect(row.phase ?? null).toBeNull();
    expect(row.outcomeCode ?? null).toBeNull();
    expect(row).toMatchObject({ state: "ended" });
  });

  it("ready on a run-level event does not become a note code", async () => {
    const { service, repo } = setup(record());
    await service.ingest(principal, body([{ seq: 1, at: NOW.toISOString(), type: "state", state: "idle", code: "ready" } as unknown as IngestEventDto]));
    expect(JSON.stringify(repo.updateProgress.mock.calls)).not.toContain("ready");
  });
});

// ALY-262.11: pr on the gates event (AC-16, D-19): stored in the same write as the gates set.
describe("AgentRunsService.ingest: gates pr (ALY-262.11)", () => {
  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const gev = (seq: number, gates: string[], pr?: unknown): IngestEventDto =>
    ({ seq, at: new Date(NOW_MS + seq * 1000).toISOString(), type: "gates", gates, ...(pr !== undefined && { pr }) }) as unknown as IngestEventDto;

  it("AC-16: gates and pr are written together in the one progress update", async () => {
    const { service, repo } = setup(record());
    await service.ingest(principal, body([gev(1, ["CI_PENDING"], 77)]));
    expect(repo.updateProgress).toHaveBeenCalledTimes(1);
    expect(repo.updateProgress.mock.calls[0][4]).toMatchObject({ gates: ["CI_PENDING"], pr: 77 });
  });

  it("AC-16: the latest valid pr of the batch wins; a gates event without pr adds none", async () => {
    const { service, repo } = setup(record());
    await service.ingest(principal, body([gev(1, ["CI_PENDING"], 5), gev(2, ["CI_PENDING"], 6), gev(3, [])]));
    expect(repo.updateProgress.mock.calls[0][4].pr).toBe(6);
    const none = setup(record());
    await none.service.ingest(principal, body([gev(1, ["CI_PENDING"])]));
    expect(none.repo.updateProgress.mock.calls[0][4]).not.toHaveProperty("pr");
  });

  it("AC-16: pr is not in the history payload", async () => {
    const { service, repo } = setup(record());
    await service.ingest(principal, body([gev(1, ["CI_PENDING"], 4242)]));
    expect(repo.insertHistory).toHaveBeenCalled();
    expect(JSON.stringify(repo.insertHistory.mock.calls)).not.toContain("4242");
  });
});

describe("AgentRunsService.ingest: command ends and tool_use ids (ALY-268 AC-01, AC-02, D-01)", () => {
  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const at = (n: number): string => new Date(NOW_MS + n * 1000).toISOString();
  const H = "c".repeat(64);
  const tool = (seq: number, tu: string | undefined, text = "Run the unit tests"): IngestEventDto =>
    ({ seq, at: at(seq), type: "tool", tool: "Bash", activity: text, ...(tu !== undefined && { tu }) }) as unknown as IngestEventDto;
  const stool = (seq: number, tu: string, text = "Read the ingest service", id = "a1"): IngestEventDto =>
    ({ seq, at: at(seq), type: "sub_tool", tool: "Read", activity: text, tu, sub: { id, type: "allye:bridge-pilot" } }) as unknown as IngestEventDto;
  const cend = (seq: number, over: Record<string, unknown> = {}): IngestEventDto =>
    ({ seq, at: at(seq), type: "cmd_end", ok: true, ...over }) as unknown as IngestEventDto;
  const state = (seq: number, s: string): IngestEventDto => ({ seq, at: at(seq), type: "state", state: s }) as unknown as IngestEventDto;
  const stop = (seq: number, id = "a1"): IngestEventDto =>
    ({ seq, at: at(seq), type: "sub_stop", sub: { id, type: "allye:bridge-pilot", outcome: "pass" } }) as unknown as IngestEventDto;
  const runningRow = (id: string) => ({
    id: `s-${id}`, clientAgentId: id, segment: 0, agentType: "allye:bridge-pilot", role: "pilot", state: "running", outcome: null,
    endedAt: null, lastTool: null, lastEventAt: NOW, taskId: null, outcomeCode: null, description: null,
  });
  const make = (opts: { allowed?: boolean; terminator?: { terminate: jest.Mock } } = {}) => {
    const ctx = setup(record({ state: "working" }));
    ctx.repo.listSubagents.mockResolvedValue([runningRow("a1")]);
    const terminator = opts.terminator ?? { terminate: jest.fn() };
    const service = new AgentRunsService(
      ctx.repo as never, ctx.clock, ctx.binding, ctx.sink,
      { textsAllowed: jest.fn().mockResolvedValue(opts.allowed ?? true) }, terminator,
    );
    return { ...ctx, service, terminator };
  };
  const until = new Date(NOW_MS + 120_000).toISOString();

  it("AC-01: the tu of a tool and of a sub_tool rides on the stored phrase; none is added without one", async () => {
    const { service, repo } = make();
    await service.ingest(principal, body([tool(1, "toolu_A"), stool(2, "toolu_B"), tool(3, undefined, "Edit the service file")]));
    expect(repo.appendRunActivity.mock.calls[0][4]).toEqual([
      { at: at(1), text: "Run the unit tests", verb: "Run", tu: "toolu_A" },
      { at: at(3), text: "Edit the service file", verb: "Edit" },
    ]);
    expect(repo.appendSubagentActivity.mock.calls[0][5]).toEqual([{ at: at(2), text: "Read the ingest service", verb: "Read", tu: "toolu_B" }]);
  });

  it("AC-02: a cmd_end sets the end of the run's item by tu with the event time and ok", async () => {
    const { service, repo } = make();
    await service.ingest(principal, body([cend(1, { tu: "toolu_A", ok: false })]));
    expect(repo.endRunActivityItem).toHaveBeenCalledTimes(1);
    expect(repo.endRunActivityItem.mock.calls[0].slice(0, 4)).toEqual([TX, "tenant-1", "user-1", "run-1"]);
    expect(repo.endRunActivityItem.mock.calls[0][4]).toEqual({ tu: "toolu_A", end: at(1), ok: false, until, now: NOW.toISOString() });
    expect(repo.endSubagentActivityItem).not.toHaveBeenCalled();
  });

  it("AC-02: a cmd_end with sub ends the item of that step; ok absent is null; an unknown step is ignored", async () => {
    const { service, repo } = make();
    await service.ingest(principal, body([cend(1, { tu: "toolu_B", ok: undefined, sub: { id: "a1", type: "allye:bridge-pilot" } })]));
    expect(repo.endSubagentActivityItem).toHaveBeenCalledTimes(1);
    expect(repo.endSubagentActivityItem.mock.calls[0][4]).toBe("s-a1");
    expect(repo.endSubagentActivityItem.mock.calls[0][5]).toMatchObject({ tu: "toolu_B", end: at(1), ok: null });
    const other = make();
    await other.service.ingest(principal, body([cend(1, { tu: "x", sub: { id: "zz", type: "allye:bridge-pilot" } })]));
    expect(other.repo.endSubagentActivityItem).not.toHaveBeenCalled();
    expect(other.repo.endRunActivityItem).not.toHaveBeenCalled();
  });

  it("AC-02: end before start in one batch (seq order): the end is applied first, then the phrase arrives and takes the tombstone with the ingest time", async () => {
    const { service, repo } = make();
    await service.ingest(principal, body([tool(2, "toolu_A"), cend(1, { tu: "toolu_A" })]));
    expect(repo.endRunActivityItem.mock.invocationCallOrder[0]).toBeLessThan(repo.appendRunActivity.mock.invocationCallOrder[0]);
    expect(repo.appendRunActivity.mock.calls[0][5]).toEqual(NOW);
  });

  it("AC-02: a reordered batch (end sent first, listed first) is applied by seq: the phrase, then its end", async () => {
    const { service, repo } = make();
    await service.ingest(principal, body([cend(2, { tu: "toolu_A" }), tool(1, "toolu_A")]));
    expect(repo.appendRunActivity.mock.invocationCallOrder[0]).toBeLessThan(repo.endRunActivityItem.mock.invocationCallOrder[0]);
  });

  it("AC-02: a phrase after the end in the same batch is appended after it (the end sits between two chunks)", async () => {
    const { service, repo } = make();
    await service.ingest(principal, body([tool(1, "toolu_A"), cend(2, { tu: "toolu_A" }), tool(3, "toolu_C", "Edit the service file")]));
    expect(repo.appendRunActivity).toHaveBeenCalledTimes(2);
    expect(repo.appendRunActivity.mock.calls.map((c) => (c[4] as Array<{ tu: string }>).map((p) => p.tu))).toEqual([["toolu_A"], ["toolu_C"]]);
    const order = [repo.appendRunActivity.mock.invocationCallOrder[0], repo.endRunActivityItem.mock.invocationCallOrder[0], repo.appendRunActivity.mock.invocationCallOrder[1]];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("AC-02: a cmd_end without a tu changes no activity", async () => {
    const { service, repo } = make();
    await service.ingest(principal, body([cend(1, { h: H })]));
    expect(repo.endRunActivityItem).not.toHaveBeenCalled();
  });

  it("AC-02: nothing is written while Detailed Live is off (no ends, no closes), but the request layer is still told of the cmd_end and the Stop", async () => {
    const { service, repo, terminator } = make({ allowed: false });
    await service.ingest(principal, body([cend(1, { tu: "toolu_A" }), state(2, "idle")]));
    expect(repo.endRunActivityItem).not.toHaveBeenCalled();
    expect(repo.closeRunOpenActivity).not.toHaveBeenCalled();
    expect(terminator.terminate).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["Stop (idle)", "idle"],
    ["session end", "ended"],
    ["an error", "error"],
  ])("AC-02: %s closes the open items of the run and its steps with the event time", async (_n, next) => {
    const { service, repo } = make();
    await service.ingest(principal, body([state(1, next)]));
    expect(repo.closeRunOpenActivity).toHaveBeenCalledTimes(1);
    expect(repo.closeRunOpenActivity.mock.calls[0]).toEqual([TX, "tenant-1", "user-1", "run-1", at(1)]);
  });

  it("AC-02 (M1): a flip to waiting_input closes nothing; tool(tu) -> waiting_input -> the real cmd_end sets the end and ok", async () => {
    const { service, repo, terminator } = make();
    await service.ingest(principal, body([tool(1, "toolu_A"), state(2, "waiting_input")]));
    expect(repo.closeRunOpenActivity).not.toHaveBeenCalled();
    expect(repo.closeSubagentOpenActivity).not.toHaveBeenCalled();
    expect(terminator.terminate).not.toHaveBeenCalled();
    const next = make();
    next.repo.lockRun.mockResolvedValue(record({ state: "waiting_input", lastSeq: 2 }));
    await next.service.ingest(principal, body([cend(3, { tu: "toolu_A", ok: true })]));
    expect(next.repo.endRunActivityItem.mock.calls[0][4]).toMatchObject({ tu: "toolu_A", end: at(3), ok: true });
    expect(next.repo.closeRunOpenActivity).not.toHaveBeenCalled();
  });

  it("AC-02: a move into working or started closes nothing; the close comes after the batch's own writes", async () => {
    const { service, repo } = make();
    await service.ingest(principal, body([state(1, "working")]));
    expect(repo.closeRunOpenActivity).not.toHaveBeenCalled();
    const second = make();
    await second.service.ingest(principal, body([tool(1, "toolu_A"), state(2, "idle")]));
    expect(second.repo.appendRunActivity.mock.invocationCallOrder[0]).toBeLessThan(second.repo.closeRunOpenActivity.mock.invocationCallOrder[0]);
  });

  it("AC-02: a SubagentStop closes the open items of that step at the event time", async () => {
    const { service, repo } = make();
    await service.ingest(principal, body([stool(1, "toolu_B"), stop(2)]));
    expect(repo.closeSubagentOpenActivity).toHaveBeenCalledTimes(1);
    expect(repo.closeSubagentOpenActivity.mock.calls[0]).toEqual([TX, "tenant-1", "user-1", "run-1", "s-a1", at(2)]);
    expect(repo.appendSubagentActivity.mock.invocationCallOrder[0]).toBeLessThan(repo.closeSubagentOpenActivity.mock.invocationCallOrder[0]);
  });

  it("D-01: the request layer is told after the commit: cmd_end with tu and h, Stop, SubagentStop and session end (cmd_end also carries the event seq and at)", async () => {
    const { service, terminator, order } = make();
    terminator.terminate.mockImplementation(() => void order.push("terminate"));
    await service.ingest(principal, body([cend(1, { tu: "toolu_A", h: H }), state(2, "idle"), stop(3), state(4, "ended")]));
    expect(terminator.terminate.mock.calls).toEqual([
      ["run-1", "cmd_end", "toolu_A", H, 1, at(1)],
      ["run-1", "stop", undefined, undefined],
      ["run-1", "sub_stop", undefined, undefined],
      ["run-1", "session_end", undefined, undefined],
    ]);
    expect(order.indexOf("committed")).toBeLessThan(order.indexOf("terminate"));
  });

  it("D-01 (M2): left_waiting_input fires only when the run was in waiting_input and the new state is not, with that event's seq; no call for working -> waiting_input or other flips", async () => {
    const flips = make();
    await flips.service.ingest(principal, body([state(1, "waiting_input"), state(2, "error")]));
    expect(flips.terminator.terminate.mock.calls).toEqual([["run-1", "left_waiting_input", undefined, undefined, 2]]);
    const none = make();
    await none.service.ingest(principal, body([state(1, "waiting_input")]));
    expect(none.terminator.terminate).not.toHaveBeenCalled();
    const waiting = () => {
      const m = make();
      m.repo.lockRun.mockResolvedValue(record({ state: "waiting_input", lastSeq: 0 }));
      return m;
    };
    const toWorking = waiting();
    await toWorking.service.ingest(principal, body([state(5, "working")]));
    expect(toWorking.terminator.terminate.mock.calls).toEqual([["run-1", "left_waiting_input", undefined, undefined, 5]]);
    const toIdle = waiting();
    await toIdle.service.ingest(principal, body([state(6, "idle")]));
    expect(toIdle.terminator.terminate.mock.calls).toEqual([
      ["run-1", "stop", undefined, undefined],
      ["run-1", "left_waiting_input", undefined, undefined, 6],
    ]);
    const stays = waiting();
    await stays.service.ingest(principal, body([state(7, "waiting_input")]));
    expect(stays.terminator.terminate).not.toHaveBeenCalled();
    const ends = waiting();
    await ends.service.ingest(principal, body([state(8, "ended")]));
    expect(ends.terminator.terminate.mock.calls.map((c) => c[1])).toEqual(["session_end", "left_waiting_input"]);
  });

  it("D-01: a failing terminator never fails the ingest; ingest works without one", async () => {
    const { service } = make({ terminator: { terminate: jest.fn().mockRejectedValue(new Error("boom")) } });
    await expect(service.ingest(principal, body([cend(1, { tu: "toolu_A" })]))).resolves.toMatchObject({ accepted: 1 });
    const bare = setup(record());
    await expect(bare.service.ingest(principal, body([cend(1, { tu: "toolu_A" })]))).resolves.toMatchObject({ accepted: 1 });
  });

  it("AC-02: a cmd_end is published on the live stream through the sink: the run change, and the step's for a step end", async () => {
    const { service, sink } = make();
    await service.ingest(principal, body([cend(1, { tu: "toolu_A" }), cend(2, { tu: "toolu_B", sub: { id: "a1", type: "allye:bridge-pilot" } })]));
    expect(sink.publish.mock.calls.map((c) => [c[0].kind, c[0].subagentId])).toEqual([["run", undefined], ["subagent", "s-a1"]]);
  });
});
