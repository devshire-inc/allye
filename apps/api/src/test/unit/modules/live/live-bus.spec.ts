import { EventEmitter } from "node:events";
import {
  LIVE_NOTIFY_CHANNEL,
  LiveBus,
  resolveLiveBusConfig,
  type LiveBusConfig,
  type LiveListenerClient,
} from "../../../../modules/live/live-bus.js";
import { MAX_ENVELOPE_BYTES } from "../../../../modules/live/live-envelope.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";

const T = "11111111-1111-4111-8111-111111111111";
const U = "22222222-2222-4222-8222-222222222222";
const U2 = "33333333-3333-4333-8333-333333333333";
const FAKE_URL = "postgresql://fake-user:fake-pass@fake-host.invalid:5432/fake";

class FakeClient extends EventEmitter implements LiveListenerClient {
  queries: string[] = [];
  ended = false;
  connectError = false;
  async connect(): Promise<void> {
    if (this.connectError) throw new Error(`boom ${FAKE_URL}`);
  }
  async query(text: string): Promise<unknown> {
    this.queries.push(text);
    return {};
  }
  async end(): Promise<void> {
    this.ended = true;
  }
  notify(payload: string | undefined, channel = LIVE_NOTIFY_CHANNEL): void {
    this.emit("notification", { channel, payload });
  }
}

function setup(config: LiveBusConfig = { url: FAKE_URL, production: false }) {
  const clients: FakeClient[] = [];
  const urls: string[] = [];
  const failNext = { value: 0 };
  const factory = jest.fn((url: string) => {
    urls.push(url);
    const c = new FakeClient();
    if (failNext.value > 0) {
      failNext.value--;
      c.connectError = true;
    }
    clients.push(c);
    return c;
  });
  const executor = { query: jest.fn().mockResolvedValue({}) };
  const events = { broadcastEphemeral: jest.fn() };
  const recipients = { list: jest.fn().mockReturnValue([{ tenantId: T, userId: U }]) };
  const bus = new LiveBus(events as any, executor, factory, config, recipients);
  return { bus, clients, urls, failNext, factory, executor, events, recipients };
}

const logged = (spies: jest.SpyInstance[]) => JSON.stringify(spies.flatMap((s) => s.mock.calls));

describe("LiveBus", () => {
  let info: jest.SpyInstance, warn: jest.SpyInstance, error: jest.SpyInstance, debug: jest.SpyInstance;
  beforeEach(() => {
    jest.useFakeTimers();
    info = jest.spyOn(LoggerService, "logInfo").mockImplementation();
    warn = jest.spyOn(LoggerService, "logWarn").mockImplementation();
    error = jest.spyOn(LoggerService, "logError").mockImplementation();
    debug = jest.spyOn(LoggerService, "logDebug").mockImplementation();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe("config", () => {
    it("prefers LIVE_NOTIFY_DATABASE_URL", () => {
      expect(resolveLiveBusConfig({ LIVE_NOTIFY_DATABASE_URL: "a", OAUTH_DATABASE_URL: "b", NODE_ENV: "development" })).toEqual({ url: "a", production: false });
    });
    it("falls back to the OAuth URL outside production only", () => {
      expect(resolveLiveBusConfig({ OAUTH_DATABASE_URL: "b", NODE_ENV: "development" }).url).toBe("b");
      expect(resolveLiveBusConfig({ OAUTH_DATABASE_URL: "b" }).url).toBe("b");
      expect(resolveLiveBusConfig({ OAUTH_DATABASE_URL: "b", NODE_ENV: "production" })).toEqual({ url: undefined, production: true });
    });
    it("treats blank as unset", () => {
      expect(resolveLiveBusConfig({ LIVE_NOTIFY_DATABASE_URL: "  ", NODE_ENV: "production" }).url).toBeUndefined();
    });
  });

  describe("publish with a configured bus", () => {
    it("sends one pg_notify per call on the fixed channel and does not deliver locally", async () => {
      const { bus, executor, events } = setup();
      await bus.publish(T, U, "live.run.updated", { id: "r1" });
      expect(executor.query).toHaveBeenCalledTimes(1);
      const [sql, values] = executor.query.mock.calls[0];
      expect(sql).toBe("SELECT pg_notify($1, $2)");
      expect(values[0]).toBe(LIVE_NOTIFY_CHANNEL);
      expect(JSON.parse(values[1])).toEqual({ v: 1, tenantId: T, userId: U, event: "live.run.updated", data: { id: "r1" } });
      expect(events.broadcastEphemeral).not.toHaveBeenCalled();
    });

    it("replaces an oversize envelope with live.resync and counts it", async () => {
      const { bus, executor } = setup();
      await bus.publish(T, U, "live.event", { s: "a".repeat(MAX_ENVELOPE_BYTES) });
      expect(JSON.parse(executor.query.mock.calls[0][1][1])).toEqual({ v: 1, tenantId: T, userId: U, event: "live.resync", data: {} });
      expect(bus.stats().oversize).toBe(1);
    });

    it("rate-limits the oversize fallback to one live.resync per client per window (ALY-257 D-31, AC-22)", async () => {
      jest.useFakeTimers({ now: new Date("2026-10-28T12:00:00.000Z"), doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
      try {
        const { bus, executor } = setup();
        const big = { s: "a".repeat(MAX_ENVELOPE_BYTES) };
        await bus.publish(T, U, "live.event", big);
        await bus.publish(T, U, "live.event", big);
        await bus.publish(T, U2, "live.event", big);
        expect(executor.query).toHaveBeenCalledTimes(2);
        expect(bus.stats()).toMatchObject({ oversize: 3, resyncSuppressed: 1 });
        jest.setSystemTime(new Date("2026-10-28T12:00:01.001Z"));
        await bus.publish(T, U, "live.event", big);
        expect(executor.query).toHaveBeenCalledTimes(3);
      } finally {
        jest.useRealTimers();
      }
    });

    it("sends ONE trailing live.resync at the end of the window for a suppressed oversize push, and none after destroy", async () => {
      jest.useFakeTimers({ now: new Date("2026-10-28T12:00:00.000Z"), doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
      try {
        const { bus, executor } = setup();
        const big = { s: "a".repeat(MAX_ENVELOPE_BYTES) };
        await bus.publish(T, U, "live.event", big);
        await bus.publish(T, U, "live.event", big);
        await bus.publish(T, U, "live.event", big);
        expect(executor.query).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1001);
        expect(executor.query).toHaveBeenCalledTimes(2);
        expect(JSON.parse(executor.query.mock.calls[1][1][1])).toMatchObject({ event: "live.resync", userId: U, data: {} });
        await jest.advanceTimersByTimeAsync(5000);
        expect(executor.query).toHaveBeenCalledTimes(2);
        await bus.publish(T, U2, "live.event", big);
        await bus.publish(T, U2, "live.event", big);
        await bus.onModuleDestroy();
        await jest.advanceTimersByTimeAsync(5000);
        expect(executor.query).toHaveBeenCalledTimes(3);
      } finally {
        jest.useRealTimers();
      }
    });

    it("does not throw when the publish fails, and never logs the payload", async () => {
      const { bus, executor } = setup();
      executor.query.mockRejectedValue(new Error("down SECRET-PAYLOAD"));
      await expect(bus.publish(T, U, "live.event", { s: "SECRET-PAYLOAD" })).resolves.toBeUndefined();
      expect(bus.stats().publishErrors).toBe(1);
      expect(logged([info, warn, error, debug])).not.toContain("SECRET-PAYLOAD");
    });
  });

  describe("publish robustness", () => {
    it("never throws when serialization or in-process delivery fails", async () => {
      const a = setup();
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      await expect(a.bus.publish(T, U, "live.event", circular)).resolves.toBeUndefined();
      expect(a.bus.stats().publishErrors).toBe(1);

      const b = setup({ url: undefined, production: false });
      b.events.broadcastEphemeral.mockImplementation(() => {
        throw new Error("x");
      });
      await expect(b.bus.publish(T, U, "live.event", {})).resolves.toBeUndefined();
      expect(b.bus.stats().publishErrors).toBe(1);
    });
  });

  describe("drop log rate limit", () => {
    it("logs the first drop, then every 100 drops or every 10 s, counts only", async () => {
      const { bus, clients } = setup();
      await bus.onModuleInit();
      const dropWarns = () => warn.mock.calls.filter((c) => c[0] === "live.bus.dropped_invalid").length;
      for (let i = 0; i < 99; i++) clients[0].notify("junk SECRET");
      expect(dropWarns()).toBe(1);
      clients[0].notify("junk"); // drop #100
      expect(dropWarns()).toBe(1);
      clients[0].notify("junk"); // drop #101: 100 since the last log line
      expect(dropWarns()).toBe(2);
      clients[0].notify("junk");
      expect(dropWarns()).toBe(2);
      jest.advanceTimersByTime(10_000);
      clients[0].notify("junk");
      expect(dropWarns()).toBe(3);
      expect(bus.stats().dropped).toBe(103);
    });
  });

  describe("receive", () => {
    it("routes only by the envelope's own tenantId and userId to broadcastEphemeral, exactly once", async () => {
      const { bus, clients, events } = setup();
      await bus.onModuleInit();
      expect(clients[0].queries).toEqual([`LISTEN ${LIVE_NOTIFY_CHANNEL}`]);
      clients[0].notify(JSON.stringify({ v: 1, tenantId: T, userId: U2, event: "live.subagent.updated", data: { runId: "r" } }));
      expect(events.broadcastEphemeral).toHaveBeenCalledTimes(1);
      expect(events.broadcastEphemeral).toHaveBeenCalledWith(T, U2, "live.subagent.updated", { runId: "r" });
      expect(bus.stats().delivered).toBe(1);
    });

    it("ALY-216 AC-09: accepts and delivers a live.tool notification to its own recipient only", async () => {
      const { bus, clients, events } = setup();
      await bus.onModuleInit();
      const data = { runId: "r", subagentId: null, tool: "Bash", activity: null, at: "2026-10-23T12:00:00.000Z" };
      clients[0].notify(JSON.stringify({ v: 1, tenantId: T, userId: U2, event: "live.tool", data }));
      expect(events.broadcastEphemeral.mock.calls).toEqual([[T, U2, "live.tool", data]]);
      expect(bus.stats().delivered).toBe(1);
    });

    it("drops hostile envelopes, counts them and never logs the payload", async () => {
      const { bus, clients, events } = setup();
      await bus.onModuleInit();
      const ok = { v: 1, tenantId: T, userId: U, event: "live.event", data: { x: "LEAK-ME" } };
      const hostile = [
        "LEAK-ME not json",
        JSON.stringify({ ...ok, extra: "LEAK-ME" }),
        JSON.stringify({ ...ok, v: 2 }),
        JSON.stringify({ ...ok, tenantId: "LEAK-ME" }),
        JSON.stringify({ ...ok, event: "LEAK-ME" }),
        JSON.stringify({ ...ok, data: "LEAK-ME" }),
        undefined,
      ];
      for (const p of hostile) clients[0].notify(p as string);
      clients[0].notify(JSON.stringify(ok), "other_channel");
      expect(events.broadcastEphemeral).not.toHaveBeenCalled();
      expect(bus.stats().dropped).toBe(hostile.length);
      expect(warn).toHaveBeenCalled();
      expect(logged([info, warn, error, debug])).not.toContain("LEAK-ME");
    });
  });

  describe("no URL", () => {
    it("non-production: warns once at boot and delivers in process; never connects", async () => {
      const { bus, factory, events, executor } = setup({ url: undefined, production: false });
      await bus.onModuleInit();
      await bus.onModuleInit();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalled();
      expect(factory).not.toHaveBeenCalled();
      await bus.publish(T, U, "live.run.ended", { id: "r" });
      expect(events.broadcastEphemeral).toHaveBeenCalledWith(T, U, "live.run.ended", { id: "r" });
      expect(executor.query).not.toHaveBeenCalled();
    });

    it("production: logs an error once, delivers in process, never connects", async () => {
      const { bus, factory, events } = setup({ url: undefined, production: true });
      await bus.onModuleInit();
      expect(error).toHaveBeenCalledTimes(1);
      expect(factory).not.toHaveBeenCalled();
      await bus.publish(T, U, "live.run.ended", { id: "r" });
      expect(events.broadcastEphemeral).toHaveBeenCalledTimes(1);
    });

    it("in-process delivery also replaces an oversize envelope", async () => {
      const { bus, events } = setup({ url: undefined, production: false });
      await bus.publish(T, U, "live.event", { s: "a".repeat(MAX_ENVELOPE_BYTES) });
      expect(events.broadcastEphemeral).toHaveBeenCalledWith(T, U, "live.resync", {});
    });
  });

  describe("connection lifecycle", () => {
    it("connects with the configured URL and never logs it", async () => {
      const { bus, urls, clients } = setup();
      await bus.onModuleInit();
      expect(urls).toEqual([FAKE_URL]);
      clients[0].emit("error", new Error(`bad ${FAKE_URL}`));
      expect(logged([info, warn, error, debug])).not.toContain("fake-pass");
      expect(logged([info, warn, error, debug])).not.toContain("fake-host");
    });

    it("reconnects with exponential backoff capped at 30s and resyncs local subscribers on reconnect", async () => {
      const { bus, clients, failNext, events } = setup();
      await bus.onModuleInit();
      expect(events.broadcastEphemeral).not.toHaveBeenCalled(); // first connect is not a reconnect

      failNext.value = 6;
      clients[0].emit("end");
      const delays = [1000, 2000, 4000, 8000, 16000, 30000];
      for (let i = 0; i < delays.length; i++) {
        const before = clients.length;
        await jest.advanceTimersByTimeAsync(delays[i] - 1);
        expect(clients.length).toBe(before);
        await jest.advanceTimersByTimeAsync(1);
        expect(clients.length).toBe(before + 1);
      }
      // 7th attempt succeeds after 30s again
      await jest.advanceTimersByTimeAsync(30000);
      expect(clients.length).toBe(8);
      expect(events.broadcastEphemeral).toHaveBeenCalledTimes(1);
      expect(events.broadcastEphemeral).toHaveBeenCalledWith(T, U, "live.resync", {});
      expect(bus.stats().resyncs).toBe(1);
      expect(warn.mock.calls.some((c) => JSON.stringify(c).includes('"attempt":1'))).toBe(true);
    });

    it("resets backoff after a successful connect and does not double-schedule on error+end", async () => {
      const { bus, clients } = setup();
      await bus.onModuleInit();
      clients[0].emit("error", new Error("x"));
      clients[0].emit("end");
      await jest.advanceTimersByTimeAsync(1000);
      expect(clients.length).toBe(2);
      clients[1].emit("end");
      await jest.advanceTimersByTimeAsync(1000);
      expect(clients.length).toBe(3);
    });

    it("throws no unhandled error when connect or resync fails", async () => {
      const { bus, clients, recipients, failNext } = setup();
      await expect(bus.onModuleInit()).resolves.toBeUndefined();
      recipients.list.mockImplementation(() => {
        throw new Error("x");
      });
      clients[0].emit("end");
      await expect(jest.advanceTimersByTimeAsync(1000)).resolves.toBeUndefined();
      failNext.value = 1;
      clients[1].emit("end");
      await expect(jest.advanceTimersByTimeAsync(5000)).resolves.toBeUndefined();
    });

    it("a throwing client factory at boot does not reject, never logs the URL and retries with backoff", async () => {
      const { bus, factory, clients } = setup();
      factory.mockImplementation(() => {
        throw new TypeError(`Invalid URL ${FAKE_URL}`);
      });
      await expect(bus.onModuleInit()).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1000);
      expect(factory).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(2000);
      expect(factory).toHaveBeenCalledTimes(3);
      const out = logged([info, warn, error, debug]);
      expect(out).not.toContain("fake-pass");
      expect(out).not.toContain("fake-host");
      expect(out).not.toContain("Invalid URL");
      expect(clients.length).toBe(0);
    });

    it("a throwing factory on reconnect is retried without an unhandled rejection", async () => {
      const { bus, clients, factory, events } = setup();
      await bus.onModuleInit();
      const real = factory.getMockImplementation()!;
      factory.mockImplementationOnce(() => {
        throw new Error(FAKE_URL);
      });
      clients[0].emit("end");
      await jest.advanceTimersByTimeAsync(1000);
      await jest.advanceTimersByTimeAsync(2000);
      expect(clients.length).toBe(2);
      expect(events.broadcastEphemeral).toHaveBeenCalledWith(T, U, "live.resync", {});
      expect(logged([info, warn, error, debug])).not.toContain("fake-host");
      void real;
    });

    it("stops on destroy: ends the client and schedules nothing", async () => {
      const { bus, clients } = setup();
      await bus.onModuleInit();
      await bus.onModuleDestroy();
      expect(clients[0].ended).toBe(true);
      clients[0].emit("end");
      await jest.advanceTimersByTimeAsync(60000);
      expect(clients.length).toBe(1);
    });
  });
});
