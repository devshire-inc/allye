import { WaveCapacityService } from "../../../../access/gate/wave-capacity.service.js";

function build(row: Record<string, unknown> | undefined) {
  const queryRaw = jest.fn(async (..._args: unknown[]) => (row === undefined ? [] : [row]));
  const prisma = { $queryRaw: queryRaw };
  return { service: new WaveCapacityService(prisma as never), queryRaw };
}

/** ALY-243.2 BR-03, D-51: cap from alpha_settings, used = active users, reserved = unexpired approvals + fresh claims. */
describe("WaveCapacityService", () => {
  it("maps the counts and computes the room", async () => {
    const { service } = build({ cap: 50, used: 10, reserved: 5, auto_reserved: 2 });
    expect(await service.snapshot()).toEqual({ cap: 50, used: 10, reserved: 5, autoReserved: 2, room: 35 });
  });

  it("bigint counts from the driver become numbers", async () => {
    const { service } = build({ cap: 3, used: BigInt(1), reserved: BigInt(1), auto_reserved: BigInt(0) });
    expect(await service.snapshot()).toEqual({ cap: 3, used: 1, reserved: 1, autoReserved: 0, room: 1 });
  });

  it("a missing alpha_settings row (null cap) means cap 0 and no room", async () => {
    const { service } = build({ cap: null, used: 0, reserved: 0, auto_reserved: 0 });
    expect(await service.snapshot()).toMatchObject({ cap: 0, room: 0 });
  });

  it("no row at all behaves like cap 0", async () => {
    const { service } = build(undefined);
    expect(await service.snapshot()).toEqual({ cap: 0, used: 0, reserved: 0, autoReserved: 0, room: 0 });
  });

  it("room never goes negative when used + reserved exceed the cap", async () => {
    const { service } = build({ cap: 5, used: 4, reserved: 3, auto_reserved: 0 });
    expect((await service.snapshot()).room).toBe(0);
    expect(await service.room()).toBe(0);
  });

  it("uses the client it is given (the gate transaction) and the BR-03 definitions, in lockstep with waitlist_counts", async () => {
    const { service } = build({ cap: 1, used: 0, reserved: 0, auto_reserved: 0 });
    const txQuery = jest.fn(async (..._args: unknown[]) => [{ cap: 1, used: 0, reserved: 0, auto_reserved: 0 }]);
    await service.snapshot({ $queryRaw: txQuery } as never);
    expect(txQuery).toHaveBeenCalledTimes(1);
    const sql = (txQuery.mock.calls[0][0] as unknown as string[]).join("?").replace(/\s+/g, " ");
    expect(sql).toContain("u.status = 'active'");
    expect(sql).toContain("w.status = 'approved' AND w.access_expires_at >");
    expect(sql).toContain("w.status = 'redeeming'");
    expect(sql).toContain("interval '2 minutes'");
    expect(sql).toContain("clock_timestamp()");
    expect(sql).toContain("FROM public.alpha_settings");
  });
});
