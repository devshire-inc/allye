import { LoggerService } from "../../../../common/logging/logger.service.js";
import { DisposableDomains } from "../../../../access/gate/disposable-domains.js";
import { WaitlistGateService } from "../../../../access/gate/waitlist-gate.service.js";

const TX = { tx: true };
const IDENTITY = "jane.doe@example.com";
const EMAIL = "jane.doe+news@example.com";

interface Opts {
  entry?: Partial<{ id: string; email: string; status: string; approval_mode: string | null; access_valid: boolean }> | null;
  cap?: number;
  used?: number;
  reserved?: number;
  autoReserved?: number;
  ipCount?: number;
  domainCount?: number;
  port?: () => Promise<void>;
  txError?: Error;
}

function build(o: Opts = {}) {
  const calls: string[] = [];
  const entry = o.entry === null ? null : { id: "e1", email: EMAIL, status: "pending", approval_mode: null, access_valid: false, ...o.entry };
  const cap = o.cap ?? 50;
  const repo = {
    transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      calls.push("begin");
      if (o.txError) throw o.txError;
      const result = await fn(TX);
      calls.push("commit");
      return result;
    }),
    lockWave: jest.fn(async () => void calls.push("lock")),
    lockEntryForGate: jest.fn(async () => (calls.push("entry"), entry)),
    countAutoApprovalsByIp: jest.fn(async () => o.ipCount ?? 0),
    countAutoApprovalsByDomain: jest.fn(async () => o.domainCount ?? 0),
    approveAuto: jest.fn(async () => (calls.push("approve"), true)),
    markPending: jest.fn(async () => void calls.push("markPending")),
  };
  const used = o.used ?? 0;
  const reserved = o.reserved ?? 0;
  const capacity = {
    snapshot: jest.fn(async () => (calls.push("capacity"), { cap, used, reserved, autoReserved: o.autoReserved ?? 0, room: Math.max(cap - used - reserved, 0) })),
  };
  const store = { hmac: jest.fn((label: string, value: string) => `${label}#${value}`) };
  const port = { sendAccessMail: jest.fn(o.port ?? (async () => void calls.push("port"))) };
  const service = new WaitlistGateService(repo as never, capacity as never, DisposableDomains.fromList(["mailinator.com"]), store as never, port as never);
  return { service, repo, capacity, store, port, calls };
}

describe("WaitlistGateService.evaluate (ALY-243.2 BR-02, BR-13, BR-15)", () => {
  let logs: jest.SpyInstance[];
  beforeEach(() => {
    logs = [
      jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined),
      jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined),
      jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined),
    ];
  });
  afterEach(() => jest.restoreAllMocks());
  const logged = () => JSON.stringify(logs.flatMap((l) => l.mock.calls)).toLowerCase();

  it("auto-approves: lock first, then the entry, then capacity, approval, commit, and only then the mail port (AC-01)", async () => {
    const { service, calls, repo, port } = build();
    const outcome = await service.evaluate({ identityKey: IDENTITY, clientIp: "203.0.113.9" });
    expect(outcome).toEqual({ outcome: "approved", entryId: "e1" });
    expect(calls).toEqual(["begin", "lock", "entry", "capacity", "approve", "commit", "port"]);
    expect(repo.approveAuto).toHaveBeenCalledWith(TX, "e1", { ipHash: "gate-ip#203.0.113.9", domainHash: "gate-domain#example.com" });
    expect(port.sendAccessMail).toHaveBeenCalledWith("e1");
    expect(logged()).toContain("gate.approved");
    expect(logged()).not.toContain("jane");
  });

  it("a disposable domain, also through a parent suffix, stays pending without touching capacity (AC-02, AC-17)", async () => {
    const { service, capacity, port, repo } = build({ entry: { email: "x@a.b.mailinator.com" } });
    expect(await service.evaluate({ identityKey: "x@a.b.mailinator.com" })).toEqual({ outcome: "pending", reason: "disposable" });
    expect(capacity.snapshot).not.toHaveBeenCalled();
    expect(repo.approveAuto).not.toHaveBeenCalled();
    expect(port.sendAccessMail).not.toHaveBeenCalled();
    expect(logged()).toContain("gate.pending");
    expect(logged()).toContain("disposable");
  });

  it("a full wave leaves the entry pending (AC-02)", async () => {
    const { service, port } = build({ cap: 10, used: 6, reserved: 4 });
    expect(await service.evaluate({ identityKey: IDENTITY })).toEqual({ outcome: "pending", reason: "full" });
    expect(port.sendAccessMail).not.toHaveBeenCalled();
  });

  it("cap 0 is full", async () => {
    const { service } = build({ cap: 0 });
    expect(await service.evaluate({ identityKey: IDENTITY })).toEqual({ outcome: "pending", reason: "full" });
  });

  it.each([
    [5, 1, "approved"],
    [5, 2, "pending"],
    [4, 2, "pending"],
    [4, 1, "approved"],
    [1, 0, "pending"],
    [2, 0, "approved"],
  ])("auto-reserved below floor(cap/2): cap %i with %i auto-reserved -> %s (AC-16)", async (cap, autoReserved, expected) => {
    const { service } = build({ cap, autoReserved });
    const result = await service.evaluate({ identityKey: IDENTITY });
    expect(result.outcome).toBe(expected);
    if (expected === "pending") expect(result).toEqual({ outcome: "pending", reason: "limit" });
  });

  it("3 auto-approvals per IP hash in 24 hours: the 4th stays pending; 2 still approve (AC-16)", async () => {
    expect((await build({ ipCount: 3 }).service.evaluate({ identityKey: IDENTITY, clientIp: "203.0.113.9" })).outcome).toBe("pending");
    expect((await build({ ipCount: 2 }).service.evaluate({ identityKey: IDENTITY, clientIp: "203.0.113.9" })).outcome).toBe("approved");
  });

  it("without a client IP the IP counter is skipped but the domain is still counted, and no ip hash is stored", async () => {
    const { service, repo } = build({ ipCount: 99 });
    expect((await service.evaluate({ identityKey: IDENTITY })).outcome).toBe("approved");
    expect(repo.countAutoApprovalsByIp).not.toHaveBeenCalled();
    expect(repo.approveAuto).toHaveBeenCalledWith(TX, "e1", { ipHash: null, domainHash: "gate-domain#example.com" });
    const blocked = build({ domainCount: 5 });
    expect((await blocked.service.evaluate({ identityKey: IDENTITY })).outcome).toBe("pending");
  });

  it("5 per domain hash in 24 hours for a non-major domain (AC-16)", async () => {
    expect((await build({ domainCount: 5 }).service.evaluate({ identityKey: IDENTITY })).outcome).toBe("pending");
    expect((await build({ domainCount: 4 }).service.evaluate({ identityKey: IDENTITY })).outcome).toBe("approved");
  });

  it.each(["gmail.com", "outlook.com", "icloud.com", "proton.me"])("major provider %s is exempt from the domain limit", async (domain) => {
    const { service, repo } = build({ domainCount: 500, entry: { email: `someone@${domain}` } });
    expect((await service.evaluate({ identityKey: `someone@${domain}` })).outcome).toBe("approved");
    expect(repo.countAutoApprovalsByDomain).not.toHaveBeenCalled();
  });

  it("a rejected entry is never approved or even evaluated (AC-11)", async () => {
    const { service, capacity, repo, port } = build({ entry: { status: "rejected" } });
    expect(await service.evaluate({ identityKey: IDENTITY })).toEqual({ outcome: "none" });
    expect(capacity.snapshot).not.toHaveBeenCalled();
    expect(repo.approveAuto).not.toHaveBeenCalled();
    expect(repo.markPending).not.toHaveBeenCalled();
    expect(port.sendAccessMail).not.toHaveBeenCalled();
  });

  it.each(["redeemed", "redeeming"])("a %s entry is left alone", async (status) => {
    const { service, repo } = build({ entry: { status } });
    expect(await service.evaluate({ identityKey: IDENTITY })).toEqual({ outcome: "none" });
    expect(repo.approveAuto).not.toHaveBeenCalled();
  });

  it("an approved entry with a still valid link does nothing: no new link, no mail (BR-15)", async () => {
    const { service, repo, port, capacity } = build({ entry: { status: "approved", approval_mode: "auto", access_valid: true } });
    expect(await service.evaluate({ identityKey: IDENTITY })).toEqual({ outcome: "none" });
    expect(capacity.snapshot).not.toHaveBeenCalled();
    expect(repo.approveAuto).not.toHaveBeenCalled();
    expect(port.sendAccessMail).not.toHaveBeenCalled();
  });

  it("an approved entry whose link expired is re-evaluated and re-approved (AC-04)", async () => {
    const { service, repo, port } = build({ entry: { status: "approved", approval_mode: "auto", access_valid: false } });
    expect((await service.evaluate({ identityKey: IDENTITY })).outcome).toBe("approved");
    expect(repo.approveAuto).toHaveBeenCalledTimes(1);
    expect(port.sendAccessMail).toHaveBeenCalledWith("e1");
  });

  it("an expired approval that cannot be re-approved becomes pending (AC-04)", async () => {
    const { service, repo } = build({ entry: { status: "approved", access_valid: false }, cap: 3, used: 3 });
    expect(await service.evaluate({ identityKey: IDENTITY })).toEqual({ outcome: "pending", reason: "full" });
    expect(repo.markPending).toHaveBeenCalledWith(TX, "e1");
  });

  it("a pending entry that stays pending is not rewritten", async () => {
    const { service, repo } = build({ cap: 0 });
    await service.evaluate({ identityKey: IDENTITY });
    expect(repo.markPending).not.toHaveBeenCalled();
  });

  it("an unknown entry (deleted meanwhile) does nothing", async () => {
    const { service, port } = build({ entry: null });
    expect(await service.evaluate({ identityKey: IDENTITY })).toEqual({ outcome: "none" });
    expect(port.sendAccessMail).not.toHaveBeenCalled();
  });

  it("a failing mail port never undoes the approval and is logged without the address (gate.mail_port_failed)", async () => {
    const { service } = build({ port: async () => Promise.reject(new Error(`smtp ${EMAIL}`)) });
    expect((await service.evaluate({ identityKey: IDENTITY })).outcome).toBe("approved");
    expect(logged()).toContain("gate.mail_port_failed");
    expect(logged()).not.toContain("jane");
  });

  it("a database failure is swallowed and reported as error: nothing thrown, no mail", async () => {
    const { service, port } = build({ txError: new Error(`db ${EMAIL}`) });
    expect(await service.evaluate({ identityKey: IDENTITY })).toEqual({ outcome: "error" });
    expect(port.sendAccessMail).not.toHaveBeenCalled();
    expect(logged()).toContain("gate.evaluate_failed");
    expect(logged()).not.toContain("jane");
  });
});
