import { Global, HttpException, Module } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { runWithClientIp } from "../../../../common/client-ip/client-ip.context.js";
import { DEPLOYMENT_MODE } from "../../../../config/deployment.js";
import { PRIVACY_VERSION, TERMS_VERSION } from "../../../../config/terms-versions.js";
import { TermsService } from "../../../../modules/terms/terms.service.js";
import { TermsRepository } from "../../../../modules/terms/infrastructure/terms.repository.js";

const V = { terms: TERMS_VERSION, privacy: PRIVACY_VERSION };
const HOUR = 3_600_000;

describe("TermsService", () => {
  let repo: { insertMany: jest.Mock; findAccepted: jest.Mock };
  let now: number;
  let service: TermsService;
  let warn: jest.SpyInstance;
  let info: jest.SpyInstance;

  beforeEach(() => {
    repo = { insertMany: jest.fn().mockResolvedValue(undefined), findAccepted: jest.fn() };
    now = 1_000_000;
    service = new TermsService(repo as unknown as TermsRepository, { now: () => now });
    warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
    info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const record = (ip: string | undefined, ...args: [string?, (string | null)?, (string | null)?]) => {
    let p: Promise<void> = Promise.resolve();
    runWithClientIp(ip, () => {
      p = service.record(args[0] ?? "u1", V, args[1], args[2]);
    });
    return p;
  };

  it("exposes the current versions", () => {
    expect(service.getCurrentVersions()).toEqual({ terms: "2026-12-30", privacy: "2026-12-30" });
  });

  it("AC-03 stores one row per document type with the IP from getClientIp, UA and tenant", async () => {
    await record("203.0.113.9", "u1", "t1", "agent/1");
    const rows = repo.insertMany.mock.calls[0][0];
    expect(rows).toHaveLength(2);
    expect(rows.map((r: any) => r.documentType).sort()).toEqual(["privacy", "terms"]);
    for (const r of rows) {
      expect(r).toMatchObject({ userId: "u1", tenantId: "t1", ipAddress: "203.0.113.9", userAgent: "agent/1", termsVersion: "2026-12-30" });
      expect(r.acceptedAt).toEqual(new Date(now));
    }
  });

  it("AC-03 tenant is null when omitted and UA is truncated to 512", async () => {
    await record("203.0.113.9", "u1", undefined, "x".repeat(600));
    const rows = repo.insertMany.mock.calls[0][0];
    expect(rows[0].tenantId).toBeNull();
    expect(rows[0].userAgent).toHaveLength(512);
  });

  it("rejects stale versions with the 409 body and writes nothing", async () => {
    await expect(service.record("u1", { terms: "old", privacy: PRIVACY_VERSION })).rejects.toMatchObject({ status: 409 });
    await expect(service.record("u1", { terms: TERMS_VERSION, privacy: "old" })).rejects.toMatchObject({ status: 409 });
    expect(repo.insertMany).not.toHaveBeenCalled();
  });

  it("rejects an empty or non-string user id and writes nothing", async () => {
    await expect(service.record("", V)).rejects.toThrow();
    await expect(service.record(undefined as unknown as string, V)).rejects.toThrow();
    expect(repo.insertMany).not.toHaveBeenCalled();
  });

  it("truncates the user agent by code points without splitting a surrogate pair", async () => {
    const ua = "a".repeat(511) + "\u{1F600}" + "b".repeat(50);
    await record("203.0.113.9", "u1", null, ua);
    const stored: string = repo.insertMany.mock.calls[0][0][0].userAgent;
    expect(Array.from(stored)).toHaveLength(512);
    expect(stored.endsWith("\u{1F600}")).toBe(true);
    expect(stored).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it("an empty-string IP is stored as NULL and counts as missing", async () => {
    await record("");
    expect(repo.insertMany.mock.calls[0][0][0].ipAddress).toBeNull();
    expect(warn).toHaveBeenCalledWith("terms_ip_missing", expect.anything());
  });

  it("AC-02 double record is idempotent (insert is skipDuplicates-based and never fails)", async () => {
    await record("203.0.113.9");
    await record("203.0.113.9");
    expect(repo.insertMany).toHaveBeenCalledTimes(2);
    expect(repo.insertMany.mock.calls[0][0]).toEqual(repo.insertMany.mock.calls[1][0]);
  });

  it("AC-04 undefined IP stores NULL and logs terms_ip_missing without values", async () => {
    await record(undefined, "u1", null, "secret-agent");
    expect(repo.insertMany.mock.calls[0][0][0].ipAddress).toBeNull();
    expect(warn).toHaveBeenCalledWith("terms_ip_missing", expect.anything());
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-agent");
  });

  it("AC-16 warns terms_ip_missing_burst on the 6th NULL-IP record within an hour, not before", async () => {
    for (let i = 0; i < 5; i++) {
      now += 1000;
      await record(undefined);
    }
    expect(warn.mock.calls.filter((c) => c[0] === "terms_ip_missing_burst")).toHaveLength(0);
    now += 1000;
    await record(undefined);
    expect(warn.mock.calls.filter((c) => c[0] === "terms_ip_missing_burst")).toHaveLength(1);
  });

  it("AC-16 does not warn when NULL-IP records are spread beyond the hour", async () => {
    for (let i = 0; i < 8; i++) {
      now += HOUR / 4 + 1;
      await record(undefined);
    }
    expect(warn.mock.calls.filter((c) => c[0] === "terms_ip_missing_burst")).toHaveLength(0);
  });

  const bursts = () => warn.mock.calls.filter((c) => c[0] === "terms_ip_missing_burst").length;

  it("AC-16 5 old (>1h) records plus 1 new do not warn", async () => {
    for (let i = 0; i < 5; i++) await record(undefined);
    now += HOUR + 1;
    await record(undefined);
    expect(bursts()).toBe(0);
  });

  it("AC-16 1 old plus 5 new inside the hour is 5 in the window: no warning until the 6th", async () => {
    await record(undefined);
    now += HOUR + 1;
    for (let i = 0; i < 5; i++) {
      await record(undefined);
      now += 1000;
    }
    expect(bursts()).toBe(0);
    await record(undefined);
    expect(bursts()).toBe(1);
  });

  it("keeps the in-memory window bounded", async () => {
    for (let i = 0; i < 150; i++) await record(undefined);
    expect((service as unknown as { nullIpTimes: number[] }).nullIpTimes.length).toBeLessThanOrEqual(100);
    expect(bursts()).toBeGreaterThan(0);
  });

  it("logs terms_recorded with user id and versions only, never IP or UA", async () => {
    await record("203.0.113.9", "u1", "t1", "secret-agent");
    expect(info).toHaveBeenCalledWith("terms_recorded", expect.anything());
    const all = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
    expect(all).toContain("u1");
    expect(all).not.toContain("203.0.113.9");
    expect(all).not.toContain("secret-agent");
  });

  describe("assertCurrentPayload (AC-12)", () => {
    const catchErr = (fn: () => void): HttpException => {
      try {
        fn();
      } catch (e) {
        return e as HttpException;
      }
      throw new Error("did not throw");
    };
    const expected = (statusCode: number, code: string) => ({
      statusCode,
      code,
      message: "Accept the Terms of Use and Privacy Policy to continue.",
      termsVersion: "2026-12-30",
      privacyVersion: "2026-12-30",
    });

    it("passes a current payload and writes nothing", () => {
      expect(() => service.assertCurrentPayload({ acceptedTerms: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION })).not.toThrow();
      expect(repo.insertMany).not.toHaveBeenCalled();
    });

    it("422 TERMS_NOT_ACCEPTED when acceptedTerms is not true, before the version check", () => {
      const e = catchErr(() => service.assertCurrentPayload({ acceptedTerms: false, termsVersion: "old", privacyVersion: "old" }));
      expect(e.getStatus()).toBe(422);
      expect(e.getResponse()).toEqual(expected(422, "TERMS_NOT_ACCEPTED"));
      expect(catchErr(() => service.assertCurrentPayload({})).getStatus()).toBe(422);
    });

    it("409 for non-string or null versions", () => {
      for (const p of [
        { acceptedTerms: true, termsVersion: null, privacyVersion: PRIVACY_VERSION },
        { acceptedTerms: true, termsVersion: 20261230, privacyVersion: 20261230 },
      ]) {
        expect(catchErr(() => service.assertCurrentPayload(p as never)).getStatus()).toBe(409);
      }
    });

    it("409 TERMS_VERSION_STALE when either version differs", () => {
      for (const p of [
        { acceptedTerms: true, termsVersion: "old", privacyVersion: PRIVACY_VERSION },
        { acceptedTerms: true, termsVersion: TERMS_VERSION, privacyVersion: "old" },
        { acceptedTerms: true },
      ]) {
        const e = catchErr(() => service.assertCurrentPayload(p));
        expect(e.getStatus()).toBe(409);
        expect(e.getResponse()).toEqual(expected(409, "TERMS_VERSION_STALE"));
      }
    });
  });

  describe("getStatus", () => {
    const pair = (documentType: "terms" | "privacy") => ({ documentType, termsVersion: "2026-12-30" });

    it("not required when both current rows exist", async () => {
      repo.findAccepted.mockResolvedValue([pair("terms"), pair("privacy")]);
      await expect(service.getStatus("u1")).resolves.toEqual({ termsAcceptanceRequired: false, termsVersions: V });
      expect(repo.findAccepted).toHaveBeenCalledTimes(1);
    });

    it("required when a row is missing", async () => {
      repo.findAccepted.mockResolvedValue([pair("terms")]);
      expect((await service.getStatus("u1")).termsAcceptanceRequired).toBe(true);
      repo.findAccepted.mockResolvedValue([]);
      expect((await service.getStatus("u1")).termsAcceptanceRequired).toBe(true);
    });

    it("required when the repository returns only a stale-version row", async () => {
      repo.findAccepted.mockResolvedValue([{ documentType: "terms", termsVersion: "old" }, { documentType: "privacy", termsVersion: "old" }]);
      expect((await service.getStatus("u1")).termsAcceptanceRequired).toBe(true);
    });

    it("ALY-345 AC-02 required when the user accepted only the previous privacy version", async () => {
      repo.findAccepted.mockResolvedValue([pair("terms"), { documentType: "privacy", termsVersion: "2026-12-28" }]);
      expect((await service.getStatus("u1")).termsAcceptanceRequired).toBe(true);
    });

    it("throws on DB errors", async () => {
      repo.findAccepted.mockRejectedValue(new Error("db down"));
      await expect(service.getStatus("u1")).rejects.toThrow("db down");
    });
  });

  describe("self-hosted server", () => {
    const selfHosted = () => new TermsService(repo as unknown as TermsRepository, { now: () => now }, "self_hosted");

    it("getStatus does not require acceptance and runs no query", async () => {
      await expect(selfHosted().getStatus("u1")).resolves.toEqual({ termsAcceptanceRequired: false, termsVersions: V });
      await expect(selfHosted().needsAcceptance("u1")).resolves.toBe(false);
      expect(repo.findAccepted).not.toHaveBeenCalled();
    });

    it("assertCurrentPayload accepts anything", () => {
      for (const p of [{}, { acceptedTerms: false }, { acceptedTerms: true, termsVersion: "old", privacyVersion: "old" }]) {
        expect(() => selfHosted().assertCurrentPayload(p)).not.toThrow();
      }
    });

    it("record writes nothing", async () => {
      await selfHosted().record("u1", V, "t1", "agent/1");
      await selfHosted().record("u1", { terms: "old", privacy: "old" });
      expect(repo.insertMany).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });

    it("Nest injects the global DEPLOYMENT_MODE into TermsService", async () => {
      @Global()
      @Module({ providers: [{ provide: DEPLOYMENT_MODE, useValue: "self_hosted" }], exports: [DEPLOYMENT_MODE] })
      class SelfHostedModule {}

      const moduleRef = await Test.createTestingModule({
        imports: [SelfHostedModule],
        providers: [TermsService, { provide: TermsRepository, useValue: repo }],
      }).compile();

      await expect(moduleRef.get(TermsService).getStatus("u1")).resolves.toMatchObject({ termsAcceptanceRequired: false });
      expect(repo.findAccepted).not.toHaveBeenCalled();
      await moduleRef.close();
    });
  });
});
