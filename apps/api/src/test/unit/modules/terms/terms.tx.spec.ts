import { PRIVACY_VERSION, TERMS_VERSION } from "../../../../config/terms-versions.js";
import { TermsService } from "../../../../modules/terms/terms.service.js";
import { TermsRepository } from "../../../../modules/terms/infrastructure/terms.repository.js";

const V = { terms: TERMS_VERSION, privacy: PRIVACY_VERSION };

describe("terms transaction awareness (ALY-243.4 BR-06)", () => {
  it("TermsRepository.insertMany writes through the given tx client, not the root client", async () => {
    const root = jest.fn();
    const inTx = jest.fn().mockResolvedValue({ count: 1 });
    const repo = new TermsRepository({ termsAcceptance: { createMany: root } } as never);
    await repo.insertMany(
      [{ userId: "u", tenantId: "t", documentType: "terms", termsVersion: "v", ipAddress: null, userAgent: null, acceptedAt: new Date(0) }],
      { termsAcceptance: { createMany: inTx } } as never,
    );
    expect(inTx).toHaveBeenCalledTimes(1);
    expect(root).not.toHaveBeenCalled();
  });

  it("TermsService.record forwards the tx to the repository (terms and privacy rows in the account tx)", async () => {
    const insertMany = jest.fn().mockResolvedValue(undefined);
    const service = new TermsService({ insertMany } as never, { now: () => 1 });
    const tx = { marker: true };
    await service.record("u1", V, "t1", "ua", tx as never);
    expect(insertMany).toHaveBeenCalledTimes(1);
    expect(insertMany.mock.calls[0][0]).toHaveLength(2);
    expect(insertMany.mock.calls[0][1]).toBe(tx);
  });

  it("existing callers (no tx) keep working and pass no second argument value", async () => {
    const insertMany = jest.fn().mockResolvedValue(undefined);
    const service = new TermsService({ insertMany } as never, { now: () => 1 });
    await service.record("u1", V);
    expect(insertMany.mock.calls[0][1]).toBeUndefined();
  });

  it("a stale version still throws before any write even with a tx", async () => {
    const insertMany = jest.fn();
    const service = new TermsService({ insertMany } as never, { now: () => 1 });
    await expect(service.record("u1", { terms: "old", privacy: PRIVACY_VERSION }, null, null, {} as never)).rejects.toMatchObject({ status: 409 });
    expect(insertMany).not.toHaveBeenCalled();
  });
});
