import { HttpException, HttpStatus } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AuthBridgeStore } from "../../../../access/auth-bridge/auth-bridge.store.js";
import { authBridgeUnavailable } from "../../../../access/auth-bridge/auth-bridge.types.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import {
  WAITLIST_NEUTRAL_MESSAGE,
  WaitlistService,
  type WaitlistScheduler,
} from "../../../../access/waitlist/waitlist.service.js";

const IP = "198.51.100.23";
const EMAIL = "Jane.Doe+news@Example.com";
const NORMALIZED = "jane.doe+news@example.com";
const IDENTITY = "jane.doe@example.com";

type HitFn = (kind: string, key: string, windowMs: number, limit: number) => Promise<{ count: number; allowed: boolean }>;

function build(overrides: { hit?: HitFn; upsert?: jest.Mock; run?: jest.Mock; scheduler?: WaitlistScheduler } = {}) {
  const config = { get: (k: string) => (k === "ENCRYPTION_KEY" ? "0".repeat(64) : undefined) } as unknown as ConfigService;
  const store = new AuthBridgeStore({} as never, {} as never, config);
  const keys: Array<{ key: string; windowMs: number; limit: number; kind: string }> = [];
  const hit = jest.fn(async (kind: string, key: string, windowMs: number, limit: number) => {
    keys.push({ key, windowMs, limit, kind });
    return overrides.hit ? overrides.hit(kind, key, windowMs, limit) : { count: 1, allowed: true };
  });
  jest.spyOn(store, "hit").mockImplementation(hit as never);
  const repo = { upsert: overrides.upsert ?? jest.fn(async () => ({ inserted: true })) };
  const processor = { run: overrides.run ?? jest.fn(async () => undefined) };
  const tasks: Array<() => Promise<void>> = [];
  const scheduler: WaitlistScheduler = overrides.scheduler ?? ((task) => void tasks.push(task));
  const service = new WaitlistService(store, repo as never, processor as never, scheduler);
  return { service, repo, processor, tasks, keys, hit };
}

describe("WaitlistService.join (ALY-237)", () => {
  let info: jest.SpyInstance;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
    jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const logged = () => JSON.stringify([...info.mock.calls, ...warn.mock.calls, ...(LoggerService.logError as jest.Mock).mock.calls]);

  it("new email: one upsert with the normalized pair, one post-response task, neutral result (AC-03)", async () => {
    const { service, repo, tasks, processor } = build();
    await expect(service.join(EMAIL, IP)).resolves.toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect(repo.upsert).toHaveBeenCalledTimes(1);
    expect(repo.upsert).toHaveBeenCalledWith(NORMALIZED, IDENTITY);
    expect(tasks).toHaveLength(1);
    expect(processor.run).not.toHaveBeenCalled(); // runs only when the scheduler runs it
    await tasks[0]();
    expect(processor.run).toHaveBeenCalledWith(NORMALIZED, IDENTITY, IP);
  });

  it("new, listed, registered, rejected and per-email-throttled give identical results (AC-04, BR-04)", async () => {
    const results: unknown[] = [];
    results.push(await build().service.join(EMAIL, IP)); // new
    results.push(await build({ upsert: jest.fn(async () => ({ inserted: false })) }).service.join(EMAIL, IP)); // listed / rejected / registered row
    results.push(
      await build({ hit: async (_k, key) => (key.startsWith("wl:email:") ? { count: 4, allowed: false } : { count: 1, allowed: true }) }).service.join(EMAIL, IP),
    );
    for (const r of results) expect(r).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
  });

  it("the request path awaits nothing outcome-dependent: a processor that never settles does not block (AC-14, NFR-02)", async () => {
    const never = new Promise<void>(() => undefined);
    const run = jest.fn(() => never);
    // scheduler that starts the task immediately, as the real one does after the current turn
    const scheduler: WaitlistScheduler = (task) => void task();
    const { service } = build({ run, scheduler });
    await expect(service.join(EMAIL, IP)).resolves.toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("the same work runs for every outcome: normalize, throttle checks, one upsert (BR-09)", async () => {
    const fresh = build({ upsert: jest.fn(async () => ({ inserted: true })) });
    const known = build({ upsert: jest.fn(async () => ({ inserted: false })) });
    await fresh.service.join(EMAIL, IP);
    await known.service.join(EMAIL, IP);
    expect(fresh.keys.map((k) => k.key.split(":").slice(0, 2).join(":"))).toEqual(known.keys.map((k) => k.key.split(":").slice(0, 2).join(":")));
    expect(fresh.tasks).toHaveLength(1);
    expect(known.tasks).toHaveLength(1);
  });

  it("per-email excess: neutral, no upsert, no post-response task (AC-07)", async () => {
    const { service, repo, tasks } = build({ hit: async (_k, key) => (key.startsWith("wl:email:") ? { count: 4, allowed: false } : { count: 1, allowed: true }) });
    await expect(service.join(EMAIL, IP)).resolves.toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect(repo.upsert).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(0);
  });

  it("per-IP excess answers 429 and stores nothing (AC-07)", async () => {
    const { service, repo, tasks, hit } = build({ hit: async (_k, key) => (key.startsWith("wl:ip:") ? { count: 11, allowed: false } : { count: 1, allowed: true }) });
    const error = await service.join(EMAIL, IP).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect((error as HttpException).getResponse()).toMatchObject({
      message: "Too many attempts from this network. Wait a few minutes and try again.",
    });
    expect(repo.upsert).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(0);
    expect(hit).toHaveBeenCalledTimes(1); // the email counter is not touched once the IP is refused
  });

  it("limits: 10/h per IP, 3/h per email, one hour windows, kind mail_cap", async () => {
    const { service, keys } = build();
    await service.join(EMAIL, IP);
    const ip = keys.find((k) => k.key.startsWith("wl:ip:"));
    const email = keys.find((k) => k.key.startsWith("wl:email:"));
    expect(ip).toMatchObject({ kind: "mail_cap", windowMs: 3_600_000, limit: 10 });
    expect(email).toMatchObject({ kind: "mail_cap", windowMs: 3_600_000, limit: 3 });
  });

  it("email variants of one mailbox share one counter key (AC-06)", async () => {
    const a = build();
    const b = build();
    await a.service.join("J.o.h.n+x@gmail.com", IP);
    await b.service.join(" john@GMAIL.com", IP);
    const pick = (x: typeof a) => x.keys.find((k) => k.key.startsWith("wl:email:"))?.key;
    expect(pick(a)).toBe(pick(b));
    expect(a.repo.upsert.mock.calls[0][1]).toBe(b.repo.upsert.mock.calls[0][1]);
  });

  it("unknown IP: shared 60/h bucket, ip_unknown logged without a value, neutral (AC-15, BR-11)", async () => {
    const { service, keys } = build();
    await expect(service.join(EMAIL, undefined)).resolves.toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect(keys.find((k) => k.key === "wl:ipunknown")).toMatchObject({ kind: "mail_cap", windowMs: 3_600_000, limit: 60 });
    expect(keys.some((k) => k.key.startsWith("wl:ip:"))).toBe(false);
    expect(logged()).toContain("waitlist.ip_unknown");
  });

  it("unknown bucket over its cap stays neutral and stores nothing", async () => {
    const { service, repo } = build({ hit: async (_k, key) => (key === "wl:ipunknown" ? { count: 61, allowed: false } : { count: 1, allowed: true }) });
    await expect(service.join(EMAIL, undefined)).resolves.toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect(repo.upsert).not.toHaveBeenCalled();
  });

  it("keys and logs contain no raw IP or email (AC-08, BR-06)", async () => {
    const { service, keys } = build();
    await service.join(EMAIL, IP);
    await build({ hit: async () => ({ count: 99, allowed: false }) }).service.join(EMAIL, IP).catch(() => undefined);
    for (const { key } of keys) {
      expect(key).not.toContain(IP);
      expect(key.toLowerCase()).not.toContain("jane");
      expect(key.toLowerCase()).not.toContain("example");
      expect(key).toMatch(/^wl:(ip|email):[0-9a-f]{64}$/);
    }
    expect(logged()).not.toContain(IP);
    expect(logged().toLowerCase()).not.toContain("jane");
  });

  it("malformed email: 422 EMAIL_INVALID and nothing counted or stored", async () => {
    const { service, repo, hit } = build();
    const error = await service.join("not-an-email", IP).catch((e: unknown) => e);
    expect((error as HttpException).getStatus()).toBe(422);
    expect((error as HttpException).getResponse()).toMatchObject({ code: "EMAIL_INVALID", message: "Enter a valid email address." });
    expect(hit).not.toHaveBeenCalled();
    expect(repo.upsert).not.toHaveBeenCalled();
  });

  it("store failure on a counter becomes the specific 503 (logged, no address)", async () => {
    const { service, repo } = build({
      hit: async () => {
        throw authBridgeUnavailable();
      },
    });
    const error = await service.join(EMAIL, IP).catch((e: unknown) => e);
    expect((error as HttpException).getStatus()).toBe(503);
    expect((error as HttpException).getResponse()).toMatchObject({ message: "The waitlist is temporarily unavailable. Try again in a few minutes." });
    expect(repo.upsert).not.toHaveBeenCalled();
    expect(logged().toLowerCase()).not.toContain("jane");
  });

  it("upsert failure becomes the same 503", async () => {
    const { service, tasks } = build({ upsert: jest.fn(async () => Promise.reject(new Error("db down"))) });
    const error = await service.join(EMAIL, IP).catch((e: unknown) => e);
    expect((error as HttpException).getStatus()).toBe(503);
    expect(tasks).toHaveLength(0);
  });

  it("logs joined or duplicate without the address", async () => {
    await build().service.join(EMAIL, IP);
    await build({ upsert: jest.fn(async () => ({ inserted: false })) }).service.join(EMAIL, IP);
    const text = logged();
    expect(text).toContain("waitlist.joined");
    expect(text).toContain("waitlist.duplicate");
  });
});
