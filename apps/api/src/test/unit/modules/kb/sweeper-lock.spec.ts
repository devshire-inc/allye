import { KbSweeperLock } from "../../../../modules/kb/sweepers/sweeper-lock.js";

type Tx = { $queryRaw: jest.Mock };

/** Fake prisma: the advisory lock is held by the first transaction until it finishes. */
function createFakePrisma() {
  const held = new Set<string>();
  const sqlSeen: string[] = [];
  const prisma = {
    $transaction: jest.fn(async (fn: (tx: Tx) => Promise<unknown>, _options?: unknown) => {
      const mine = new Set<string>();
      const tx: Tx = {
        $queryRaw: jest.fn(async (strings: TemplateStringsArray, key: string) => {
          sqlSeen.push(strings.join("?"));
          if (held.has(key)) return [{ acquired: false }];
          held.add(key);
          mine.add(key);
          return [{ acquired: true }];
        }),
      };
      try {
        return await fn(tx);
      } finally {
        for (const k of mine) held.delete(k); // xact lock released at transaction end
      }
    }),
  };
  return { prisma, sqlSeen };
}

describe("KbSweeperLock.runExclusive (D-16, AC-40)", () => {
  const lockOf = (prisma: unknown) => new KbSweeperLock(prisma as never);

  it("runs the function inside the transaction and returns its result when the lock is free", async () => {
    const { prisma, sqlSeen } = createFakePrisma();
    const fn = jest.fn(async (_tx: unknown) => 42);
    await expect(lockOf(prisma).runExclusive("trash-purge", fn)).resolves.toBe(42);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0][0]).toBeDefined();
    expect(sqlSeen[0]).toContain("pg_try_advisory_xact_lock(hashtextextended(");
    expect(sqlSeen[0]).toContain("::text, 0)");
  });

  it("defaults to a 30 s transaction timeout and lets the caller raise it", async () => {
    const { prisma } = createFakePrisma();
    await lockOf(prisma).runExclusive("a", async () => 1);
    await lockOf(prisma).runExclusive("a", async () => 1, { timeoutMs: 90_000 });
    expect(prisma.$transaction.mock.calls[0][1]).toEqual({ timeout: 30_000 });
    expect(prisma.$transaction.mock.calls[1][1]).toEqual({ timeout: 90_000 });
  });

  it("returns null without running when the lock is held (two concurrent calls, one runs)", async () => {
    const { prisma } = createFakePrisma();
    const lock = lockOf(prisma);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = jest.fn(async () => {
      await gate;
      return "first";
    });
    const second = jest.fn(async () => "second");
    const p1 = lock.runExclusive("kb:session-close", first);
    await new Promise((r) => setImmediate(r));
    await expect(lock.runExclusive("kb:session-close", second)).resolves.toBeNull();
    release();
    await expect(p1).resolves.toBe("first");
    expect(second).not.toHaveBeenCalled();
  });

  it("different names do not exclude each other and the lock is free again afterwards", async () => {
    const { prisma } = createFakePrisma();
    const lock = lockOf(prisma);
    await expect(lock.runExclusive("a", async () => 1)).resolves.toBe(1);
    await expect(lock.runExclusive("a", async () => 2)).resolves.toBe(2);
    await expect(lock.runExclusive("b", async () => 3)).resolves.toBe(3);
  });

  it("propagates the function's error and releases the lock", async () => {
    const { prisma } = createFakePrisma();
    const lock = lockOf(prisma);
    await expect(
      lock.runExclusive("a", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(lock.runExclusive("a", async () => 1)).resolves.toBe(1);
  });

  it("rejects an empty name", async () => {
    const { prisma } = createFakePrisma();
    await expect(lockOf(prisma).runExclusive("", async () => 1)).rejects.toThrow();
  });
});
