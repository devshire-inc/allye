import { PrismaClient } from "@prisma/client";
import { KbSweeperLock } from "../../../../modules/kb/sweepers/sweeper-lock.js";
import { describeKbDb as describeDb } from "./kb-db.harness.js";

/** D-16 / AC-40 on a real database with two real connections (ciOnly). */
describeDb("KbSweeperLock on PostgreSQL", () => {
  let first: PrismaClient;
  let second: PrismaClient;
  const name = `test-${process.pid}-${Date.now()}`;

  beforeAll(async () => {
    first = new PrismaClient();
    second = new PrismaClient();
    await Promise.all([first.$connect(), second.$connect()]);
  }, 60_000);

  afterAll(async () => {
    await Promise.all([first?.$disconnect(), second?.$disconnect()]);
  });

  it("the second connection gets null while the first holds the lock, and runs after release", async () => {
    const lockA = new KbSweeperLock(first as never);
    const lockB = new KbSweeperLock(second as never);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));

    const held = lockA.runExclusive(name, async () => {
      started();
      await gate;
      return "first";
    });
    await running;

    const ran = jest.fn(async () => "second");
    await expect(lockB.runExclusive(name, ran)).resolves.toBeNull();
    expect(ran).not.toHaveBeenCalled();

    release();
    await expect(held).resolves.toBe("first");
    await expect(lockB.runExclusive(name, ran)).resolves.toBe("second");
  }, 30_000);

  it("releases the lock when the function throws", async () => {
    const lockA = new KbSweeperLock(first as never);
    const lockB = new KbSweeperLock(second as never);
    await expect(
      lockA.runExclusive(name, async () => {
        throw new Error("sweeper failed");
      }),
    ).rejects.toThrow("sweeper failed");
    await expect(lockB.runExclusive(name, async () => "after")).resolves.toBe("after");
  }, 30_000);

  it("different names do not exclude each other", async () => {
    const lockA = new KbSweeperLock(first as never);
    const lockB = new KbSweeperLock(second as never);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const held = lockA.runExclusive(`${name}-a`, async () => {
      started();
      await gate;
    });
    await running;
    await expect(lockB.runExclusive(`${name}-b`, async () => "ok")).resolves.toBe("ok");
    release();
    await held;
  }, 30_000);
});
