import { TermsRepository } from "../../../../modules/terms/infrastructure/terms.repository.js";

describe("TermsRepository", () => {
  const at = new Date(0);
  it("insertMany uses createMany with skipDuplicates (ON CONFLICT DO NOTHING)", async () => {
    const createMany = jest.fn().mockResolvedValue({ count: 2 });
    const repo = new TermsRepository({ termsAcceptance: { createMany } } as any);
    await repo.insertMany([
      { userId: "u", tenantId: null, documentType: "terms", termsVersion: "v", ipAddress: null, userAgent: null, acceptedAt: at },
    ]);
    expect(createMany).toHaveBeenCalledWith({
      data: [{ user_id: "u", tenant_id: null, document_type: "terms", terms_version: "v", ip_address: null, user_agent: null, accepted_at: at }],
      skipDuplicates: true,
    });
  });

  it("findAccepted is one findMany filtered by user and pairs, selecting type+version only", async () => {
    const findMany = jest.fn().mockResolvedValue([{ document_type: "terms", terms_version: "v" }]);
    const repo = new TermsRepository({ termsAcceptance: { findMany } } as any);
    const out = await repo.findAccepted("u", [{ documentType: "terms", termsVersion: "v" }]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { user_id: "u", OR: [{ document_type: "terms", terms_version: "v" }] },
      select: { document_type: true, terms_version: true },
    });
    expect(out).toEqual([{ documentType: "terms", termsVersion: "v" }]);
  });
});
