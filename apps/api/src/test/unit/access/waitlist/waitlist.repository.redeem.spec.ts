import { WaitlistRepository } from "../../../../access/waitlist/waitlist.repository.js";

const ID = "11111111-1111-4111-8111-111111111111";
const sqlOf = (call: unknown[]): string => (call[0] as string[]).join("?");

describe("WaitlistRepository redeem queries (ALY-243.4 BR-16)", () => {
  const queryRaw = jest.fn();
  const repo = new WaitlistRepository({ $queryRaw: queryRaw } as never);
  beforeEach(() => queryRaw.mockReset());

  it("claimForRedeem is one conditional UPDATE: approved+unexpired or redeeming older than 2 minutes, no committed account", async () => {
    queryRaw.mockResolvedValue([{ id: ID, email: "a@b.co", claim_token: "2026-01-01 00:00:00" }]);
    await expect(repo.claimForRedeem(ID)).resolves.toEqual({ id: ID, email: "a@b.co", claim_token: "2026-01-01 00:00:00" });
    const sql = sqlOf(queryRaw.mock.calls[0]);
    expect(sql).toMatch(/UPDATE public\.waitlist_entries/);
    expect(sql).toMatch(/status = 'redeeming'/);
    expect(sql).toMatch(/status = 'approved' AND access_expires_at >/);
    expect(sql).toMatch(/interval '2 minutes'/);
    expect(sql).toMatch(/user_id IS NULL/);
    expect(sql).toMatch(/RETURNING/);
  });

  it("claimForRedeem returns null for the loser and for a non-uuid id without querying", async () => {
    queryRaw.mockResolvedValue([]);
    await expect(repo.claimForRedeem(ID)).resolves.toBeNull();
    queryRaw.mockClear();
    await expect(repo.claimForRedeem("not-a-uuid")).resolves.toBeNull();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("revertClaim only reverts the claim it holds (token) and never an entry with an attached account", async () => {
    queryRaw.mockResolvedValue([{ id: ID }]);
    await expect(repo.revertClaim(ID, "tok")).resolves.toBe(true);
    const sql = sqlOf(queryRaw.mock.calls[0]);
    expect(sql).toMatch(/SET status = 'approved', claimed_at = NULL/);
    expect(sql).toMatch(/status = 'redeeming' AND user_id IS NULL AND claimed_at::text =/);
    queryRaw.mockResolvedValue([]);
    await expect(repo.revertClaim(ID, "other")).resolves.toBe(false);
  });

  it("attachRedeemUser runs on the tx client and fences on the claim token", async () => {
    const txQuery = jest.fn().mockResolvedValue([{ id: ID }]);
    await expect(repo.attachRedeemUser({ $queryRaw: txQuery } as never, ID, "u1", "tok")).resolves.toBe(true);
    expect(queryRaw).not.toHaveBeenCalled();
    expect(sqlOf(txQuery.mock.calls[0])).toMatch(/SET user_id =/);
    txQuery.mockResolvedValue([]);
    await expect(repo.attachRedeemUser({ $queryRaw: txQuery } as never, ID, "u1", "stale")).resolves.toBe(false);
  });

  it("markRedeemed moves redeeming -> redeemed only with an account attached", async () => {
    queryRaw.mockResolvedValue([{ id: ID }]);
    await expect(repo.markRedeemed(ID)).resolves.toBe(true);
    const sql = sqlOf(queryRaw.mock.calls[0]);
    expect(sql).toMatch(/SET status = 'redeemed', redeemed_at =/);
    expect(sql).toMatch(/status = 'redeeming' AND user_id IS NOT NULL/);
  });
});
