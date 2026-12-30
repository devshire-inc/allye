import { ConfigService } from "@nestjs/config";
import { AuthBridgeStore } from "../../../../access/auth-bridge/auth-bridge.store.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { WaitlistPostResponseProcessor } from "../../../../access/waitlist/waitlist-post-response.processor.js";

const EMAIL = "jane.doe+news@example.com";
const IDENTITY = "jane.doe@example.com";

function build(opts: {
  user?: { id: string; status: string } | null;
  confirmed?: boolean | Error;
  claim?: boolean;
  send?: (...args: unknown[]) => Promise<{ ok: boolean }>;
  capAllowed?: boolean;
  lookupError?: Error;
  gate?: (...args: unknown[]) => Promise<unknown>;
} = {}) {
  const config = { get: (k: string) => (k === "ENCRYPTION_KEY" ? "0".repeat(64) : undefined) } as unknown as ConfigService;
  const store = new AuthBridgeStore({} as never, {} as never, config);
  const hit = jest.spyOn(store, "hit").mockResolvedValue({ count: 1, allowed: opts.capAllowed ?? true });
  const repo = {
    findUserByIdentity: jest.fn(async (..._args: unknown[]) => {
      if (opts.lookupError) throw opts.lookupError;
      return opts.user ?? null;
    }),
    deletePending: jest.fn(async () => undefined),
    claimMail: jest.fn(async () => opts.claim ?? true),
    markMailSent: jest.fn(async () => undefined),
  };
  const supabase = {
    isEmailConfirmed: jest.fn(async () => {
      if (opts.confirmed instanceof Error) throw opts.confirmed;
      return opts.confirmed ?? true;
    }),
  };
  const mail = { send: jest.fn(opts.send ?? (async (..._args: unknown[]) => ({ ok: true }))) };
  const gate = { evaluate: jest.fn(opts.gate ?? (async (..._args: unknown[]) => ({ outcome: "pending", reason: "full" }))) };
  const processor = new WaitlistPostResponseProcessor(repo as never, supabase as never, mail as never, store, gate as never);
  return { processor, repo, supabase, mail, hit, gate };
}

describe("WaitlistPostResponseProcessor (ALY-237 BR-07, BR-08, AC-13, AC-17)", () => {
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

  it("pending entry, not registered: claims, sends the waitlist mail to the delivered address and records it", async () => {
    const { processor, repo, mail } = build();
    await processor.run(EMAIL, IDENTITY);
    expect(repo.claimMail).toHaveBeenCalledWith(IDENTITY);
    expect(mail.send).toHaveBeenCalledTimes(1);
    expect(mail.send.mock.calls[0][0]).toMatchObject({ to: EMAIL, type: "waitlist" });
    expect(repo.markMailSent).toHaveBeenCalledWith(IDENTITY);
  });

  it("claim refused (24h, 3 total, not pending, concurrent): no mail (AC-17)", async () => {
    const { processor, mail, repo } = build({ claim: false });
    await processor.run(EMAIL, IDENTITY);
    expect(mail.send).not.toHaveBeenCalled();
    expect(repo.markMailSent).not.toHaveBeenCalled();
  });

  it("registered user (active): deletes the pending row, no mail (BR-07)", async () => {
    const { processor, repo, mail } = build({ user: { id: "u1", status: "active" } });
    await processor.run(EMAIL, IDENTITY);
    expect(repo.deletePending).toHaveBeenCalledWith(IDENTITY);
    expect(repo.claimMail).not.toHaveBeenCalled();
    expect(mail.send).not.toHaveBeenCalled();
  });

  it.each(["invited", "suspended"])("a %s user counts as registered", async (status) => {
    const { processor, repo } = build({ user: { id: "u1", status } });
    await processor.run(EMAIL, IDENTITY);
    expect(repo.deletePending).toHaveBeenCalled();
  });

  it("inactive user whose email was confirmed is registered", async () => {
    const { processor, repo, supabase } = build({ user: { id: "u1", status: "inactive" }, confirmed: true });
    await processor.run(EMAIL, IDENTITY);
    expect(supabase.isEmailConfirmed).toHaveBeenCalledWith("u1");
    expect(repo.deletePending).toHaveBeenCalled();
  });

  it("legacy inactive user never confirmed is NOT registered: row kept, mail sent (BR-07)", async () => {
    const { processor, repo, mail } = build({ user: { id: "u1", status: "inactive" }, confirmed: false });
    await processor.run(EMAIL, IDENTITY);
    expect(repo.deletePending).not.toHaveBeenCalled();
    expect(mail.send).toHaveBeenCalledTimes(1);
  });

  it("deleted user is NOT registered", async () => {
    const { processor, repo, mail } = build({ user: { id: "u1", status: "deleted" } });
    await processor.run(EMAIL, IDENTITY);
    expect(repo.deletePending).not.toHaveBeenCalled();
    expect(mail.send).toHaveBeenCalledTimes(1);
  });

  it("confirmation lookup failing is inconclusive: no delete, no mail, nothing thrown", async () => {
    const { processor, repo, mail } = build({ user: { id: "u1", status: "inactive" }, confirmed: new Error("auth.user_lookup_failed") });
    await expect(processor.run(EMAIL, IDENTITY)).resolves.toBeUndefined();
    expect(repo.deletePending).not.toHaveBeenCalled();
    expect(mail.send).not.toHaveBeenCalled();
  });

  it("repository failure is swallowed and logged without the address", async () => {
    const { processor, mail } = build({ lookupError: new Error(`boom ${EMAIL}`) });
    await expect(processor.run(EMAIL, IDENTITY)).resolves.toBeUndefined();
    expect(mail.send).not.toHaveBeenCalled();
    expect(logged()).not.toContain("jane");
  });

  it("mail provider failure: swallowed, logged as waitlist.mail_failed without the address, not marked sent (AC-13)", async () => {
    const { processor, repo } = build({ send: async () => ({ ok: false }) });
    await expect(processor.run(EMAIL, IDENTITY)).resolves.toBeUndefined();
    expect(repo.markMailSent).not.toHaveBeenCalled();
    expect(logged()).toContain("waitlist.mail_failed");
    expect(logged()).not.toContain("jane");
  });

  it("mail sender throwing is swallowed too (AC-13)", async () => {
    const { processor } = build({ send: async () => Promise.reject(new Error(`smtp ${EMAIL}`)) });
    await expect(processor.run(EMAIL, IDENTITY)).resolves.toBeUndefined();
    expect(logged()).toContain("waitlist.mail_failed");
    expect(logged()).not.toContain("jane");
  });

  it("per-recipient mail cap exceeded: no send", async () => {
    const { processor, mail } = build({ capAllowed: false });
    await processor.run(EMAIL, IDENTITY);
    expect(mail.send).not.toHaveBeenCalled();
  });

  describe("ALY-243.2 gate plumbing and alias lookup", () => {
    it("looks the user up by identity key, not only by the delivered address (alias gap)", async () => {
      const { processor, repo, mail } = build({ user: { id: "u1", status: "active" } });
      await processor.run("j.ane.doe+x@gmail.com", "janedoe@gmail.com");
      expect(repo.findUserByIdentity).toHaveBeenCalledWith("j.ane.doe+x@gmail.com", "janedoe@gmail.com");
      expect(repo.deletePending).toHaveBeenCalledWith("janedoe@gmail.com"); // a registered gmail alias is seen as registered
      expect(mail.send).not.toHaveBeenCalled();
    });

    it("a registered user never reaches the gate", async () => {
      const { processor, gate } = build({ user: { id: "u1", status: "active" } });
      await processor.run(EMAIL, IDENTITY, "203.0.113.9");
      expect(gate.evaluate).not.toHaveBeenCalled();
    });

    it("an unconfirmed-lookup 'unknown' result neither evaluates nor mails", async () => {
      const { processor, gate } = build({ user: { id: "u1", status: "inactive" }, confirmed: new Error("x") });
      await processor.run(EMAIL, IDENTITY);
      expect(gate.evaluate).not.toHaveBeenCalled();
    });

    it("evaluates the gate with the identity key and client IP before the waitlist mail", async () => {
      const order: string[] = [];
      const { processor, mail } = build({
        gate: async () => (order.push("gate"), { outcome: "pending", reason: "full" }),
        send: async () => (order.push("mail"), { ok: true }),
      });
      await processor.run(EMAIL, IDENTITY, "203.0.113.9");
      expect(order).toEqual(["gate", "mail"]);
      expect(mail.send).toHaveBeenCalledTimes(1);
    });

    it("passes the client IP to the gate", async () => {
      const { processor, gate } = build();
      await processor.run(EMAIL, IDENTITY, "203.0.113.9");
      expect(gate.evaluate).toHaveBeenCalledWith({ identityKey: IDENTITY, clientIp: "203.0.113.9" });
    });

    it("an auto-approved entry is no longer pending: claimMail refuses it, so no waitlist mail", async () => {
      const { processor, mail } = build({ gate: async () => ({ outcome: "approved", entryId: "e1" }), claim: false });
      await processor.run(EMAIL, IDENTITY);
      expect(mail.send).not.toHaveBeenCalled();
    });

    it("a gate that reports an error keeps the entry pending and the waitlist mail still goes out", async () => {
      const { processor, mail } = build({ gate: async () => ({ outcome: "error" }) });
      await processor.run(EMAIL, IDENTITY);
      expect(mail.send).toHaveBeenCalledTimes(1);
    });
  });
});
