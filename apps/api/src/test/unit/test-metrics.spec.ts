import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Prisma, PrismaClient } from "@prisma/client";
import {
  createStatementCounter,
  measureScaling,
  median,
  recordMetric,
  recordScaling,
  timeMs,
  timeMsAsync,
} from "../test-metrics.js";

/**
 * ALY-54 AC-03 helper contract (src/test/test-metrics.ts). Deterministic: no database, no network,
 * no wall-clock assertion (measureScaling runs on a fake CPU clock).
 */

const SUMMARY = "GITHUB_STEP_SUMMARY";

describe("recordMetric", () => {
  const saved = process.env[SUMMARY];
  let info: jest.SpyInstance;
  let dir: string;

  beforeEach(() => {
    info = jest.spyOn(console, "info").mockImplementation(() => undefined);
    dir = mkdtempSync(join(tmpdir(), "test-metrics-"));
    delete process.env[SUMMARY];
  });

  afterEach(() => {
    info.mockRestore();
    rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env[SUMMARY];
    else process.env[SUMMARY] = saved;
  });

  it("prints ONE line: prefix, name, value, unit, advisory target and key=value context", () => {
    const line = recordMetric("kb.pages.list-tree.10k", 123.4567, "ms", { target: 500, context: { samples: 5, maxMs: 140.26, ok: true } });
    expect(line).toBe("[metric] kb.pages.list-tree.10k 123.5 ms target=500ms samples=5 maxMs=140.3 ok=true");
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(line);
    expect(line).not.toContain("\n");
  });

  it("prints non-integers with 4 significant digits, so sub-microsecond values do not read 0.000", () => {
    expect(recordMetric("tiny", 0.0001234, "ms")).toBe("[metric] tiny 0.0001234 ms");
    expect(recordMetric("ratio", 7.891234, "ratio")).toBe("[metric] ratio 7.891 ratio");
    expect(recordMetric("big", 12345.678, "ms")).toBe("[metric] big 12350 ms");
  });

  it("keeps every field one token (whitespace becomes _) and integers without decimals", () => {
    expect(recordMetric(" a name\twith  spaces ", 7, "count", { context: { "two words": "x y" } })).toBe(
      "[metric] a_name_with_spaces 7 count two_words=x_y",
    );
    expect(recordMetric("", 0, "")).toBe("[metric] _ 0 _");
  });

  it("appends the line to GITHUB_STEP_SUMMARY when it is set", () => {
    const file = join(dir, "summary.md");
    process.env[SUMMARY] = file;
    const first = recordMetric("one", 1, "ms");
    const second = recordMetric("two", 2.5, "ratio");
    expect(readFileSync(file, "utf8")).toBe(`- \`${first}\`\n- \`${second}\`\n`);
  });

  it("never throws when the summary variable is unset or its path cannot be written", () => {
    expect(() => recordMetric("unset", 1, "ms")).not.toThrow();
    process.env[SUMMARY] = join(dir, "missing-directory", "summary.md");
    expect(() => recordMetric("unwritable", 1, "ms")).not.toThrow();
    expect(info).toHaveBeenCalledTimes(2);
  });
});

describe("timeMs / timeMsAsync", () => {
  it("return the result of the function with a non-negative duration (recorded, never asserted against a bound)", async () => {
    const sync = timeMs(() => 42);
    expect(sync.result).toBe(42);
    expect(sync.ms).toBeGreaterThanOrEqual(0);
    const async = await timeMsAsync(async () => "done");
    expect(async.result).toBe("done");
    expect(async.ms).toBeGreaterThanOrEqual(0);
  });
});

describe("median", () => {
  it("takes the middle value (odd) or the mean of the two middle values (even), without sorting the input", () => {
    const values = [9, 1, 5];
    expect(median(values)).toBe(5);
    expect(values).toEqual([9, 1, 5]);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([7])).toBe(7);
  });

  it("refuses an empty list", () => {
    expect(() => median([])).toThrow(RangeError);
  });
});

describe("measureScaling (fake CPU clock: deterministic)", () => {
  /** CPU microseconds of the fake clock; each fake function "costs" what it adds. */
  let cpuMicros = 0;
  let cpu: jest.SpyInstance;

  beforeEach(() => {
    cpuMicros = 0;
    cpu = jest.spyOn(process, "cpuUsage").mockImplementation(() => ({ user: cpuMicros, system: 0 }));
  });

  afterEach(() => {
    cpu.mockRestore();
  });

  const costing = (micros: number) => {
    const fn = jest.fn(() => {
      cpuMicros += micros;
    });
    return fn;
  };

  it("returns the median CPU ms per call of each side and their ratio, alternating warm-up and timed rounds", () => {
    const small = costing(1_000);
    const large = costing(8_000);
    const scaling = measureScaling(small, large, { samples: 7, warmup: 2 });
    expect(scaling).toEqual({ smallMs: 1, largeMs: 8, ratio: 8, repeat: 1 });
    // 2 warm-up rounds, 1 calibration sample of the small side, 7 timed rounds
    expect(small).toHaveBeenCalledTimes(10);
    expect(large).toHaveBeenCalledTimes(9);
  });

  it("repeats a function too fast to time so a small sample lasts minSampleMs, same count on both sides", () => {
    const small = costing(30); // 0.03 ms per call: ceil(1 / 0.03) = 34 calls per sample
    const large = costing(240);
    const scaling = measureScaling(small, large, { samples: 3, warmup: 1, minSampleMs: 1 });
    expect(scaling.repeat).toBe(34);
    expect(scaling.smallMs).toBeCloseTo(0.03, 9);
    expect(scaling.largeMs).toBeCloseTo(0.24, 9);
    expect(scaling.ratio).toBeCloseTo(8, 6);
    // warm-up and calibration at repeat 1, then 3 timed rounds at repeat 34
    expect(small).toHaveBeenCalledTimes(1 + 1 + 3 * 34);
    expect(large).toHaveBeenCalledTimes(1 + 3 * 34);
  });

  it("drops an outlier sample through the median", () => {
    let call = 0;
    const small = jest.fn(() => {
      call += 1;
      cpuMicros += call === 5 ? 1_000_000 : 1_000; // one timed sample hit by a spike
    });
    const scaling = measureScaling(small, costing(4_000), { samples: 5, warmup: 1 });
    expect(scaling.smallMs).toBe(1);
    expect(scaling.ratio).toBe(4);
  });

  describe("maxRatio (optional)", () => {
    /** Each call costs the next value of `costs` (the last one repeats). */
    const costingSeries = (costs: number[]) => {
      let call = 0;
      return jest.fn(() => {
        cpuMicros += costs[Math.min(call, costs.length - 1)];
        call += 1;
      });
    };

    it("stops after the first two timed pairs when both exceed 2 x maxRatio (a regression: no slow samples left to run)", () => {
      const small = costing(1_000);
      const large = costing(100_000); // 100x
      const scaling = measureScaling(small, large, { samples: 7, warmup: 2, maxRatio: 32 });
      expect(scaling.ratio).toBe(100);
      // 2 warm-up rounds and 2 timed pairs instead of 7
      expect(large).toHaveBeenCalledTimes(2 + 2);
      expect(small).toHaveBeenCalledTimes(2 + 1 + 2);
    });

    it("does not stop on ONE noisy pair above 2 x maxRatio", () => {
      const small = costing(1_000);
      const large = costingSeries([8_000, 8_000, 1_000_000, 8_000]); // warm-up x2, then a spike on the first timed pair
      const scaling = measureScaling(small, large, { samples: 7, warmup: 2, maxRatio: 32 });
      expect(scaling.ratio).toBe(8);
      expect(large).toHaveBeenCalledTimes(2 + 7);
    });

    it("measures a ratio just above maxRatio once more and returns the second result (noise must hit twice)", () => {
      const small = costing(1_000);
      const large = costingSeries([40_000, 40_000, 40_000, 40_000, 8_000]); // warm-up + 3 timed at 40x, then 8x
      const scaling = measureScaling(small, large, { samples: 3, warmup: 1, maxRatio: 32 });
      expect(scaling.ratio).toBe(8);
      expect(large).toHaveBeenCalledTimes(1 + 3 + 3);
      expect(small).toHaveBeenCalledTimes(1 + 1 + 3 + 3);
    });

    it("reports a ratio that stays just above maxRatio on the second measurement", () => {
      const large = costing(40_000);
      const scaling = measureScaling(costing(1_000), large, { samples: 3, warmup: 1, maxRatio: 32 });
      expect(scaling.ratio).toBe(40);
      expect(large).toHaveBeenCalledTimes(1 + 3 + 3);
    });

    it("changes nothing when absent: no early stop, no second measurement", () => {
      const fast = costing(100_000);
      expect(measureScaling(costing(1_000), fast, { samples: 7, warmup: 2 }).ratio).toBe(100);
      expect(fast).toHaveBeenCalledTimes(2 + 7);
      const above = costing(40_000);
      expect(measureScaling(costing(1_000), above, { samples: 3, warmup: 1 }).ratio).toBe(40);
      expect(above).toHaveBeenCalledTimes(1 + 3);
    });
  });

  it("records the result as one ratio metric with both medians and the repeat count", () => {
    const info = jest.spyOn(console, "info").mockImplementation(() => undefined);
    const saved = process.env[SUMMARY];
    delete process.env[SUMMARY];
    try {
      const line = recordScaling("kb.example.8x", { smallMs: 1, largeMs: 8, ratio: 8, repeat: 1 }, { chars: 400 });
      expect(line).toBe("[metric] kb.example.8x 8 ratio chars=400 smallMs=1 largeMs=8 repeat=1");
    } finally {
      info.mockRestore();
      if (saved !== undefined) process.env[SUMMARY] = saved;
    }
  });
});

describe("createStatementCounter", () => {
  /** A Prisma-like client: raw statements, a model delegate and an interactive transaction. */
  const fakeClient = () => {
    const tx = {
      $queryRaw: jest.fn((..._args: unknown[]) => Promise.resolve([{ id: "row" }])),
      $executeRaw: jest.fn((..._args: unknown[]) => Promise.resolve(1)),
      specAnchor: { updateMany: jest.fn((_args: unknown) => Promise.resolve({ count: 2 })) },
    };
    return { ...tx, $transaction: jest.fn(<T>(fn: (client: typeof tx) => Promise<T>) => fn(tx)), tx };
  };

  it("records $queryRaw, $executeRaw and model delegate calls in order, with the SQL text, and forwards them unchanged", async () => {
    const client = fakeClient();
    const counter = createStatementCounter();
    const db = counter.wrap(client);
    const query = Prisma.sql`SELECT id FROM kb_pages WHERE id = ${"x"} ORDER BY position`;
    await expect(db.$queryRaw(query)).resolves.toEqual([{ id: "row" }]);
    await expect(db.$executeRaw`UPDATE kb_pages SET title = ${"t"}`).resolves.toBe(1);
    await expect(db.specAnchor.updateMany({ where: { spec_id: "s" } })).resolves.toEqual({ count: 2 });

    expect(counter.count).toBe(3);
    expect(counter.statements).toEqual([
      { method: "$queryRaw", sql: "SELECT id FROM kb_pages WHERE id = ? ORDER BY position" },
      { method: "$executeRaw", sql: "UPDATE kb_pages SET title = ?" },
      { method: "specAnchor.updateMany" },
    ]);
    // the real client received the very same arguments
    expect(client.$queryRaw.mock.calls[0][0]).toBe(query);
    expect(client.specAnchor.updateMany).toHaveBeenCalledWith({ where: { spec_id: "s" } });
  });

  it("counts the statements of a transaction client handed out by a wrapped $transaction", async () => {
    const client = fakeClient();
    const counter = createStatementCounter();
    const result = await client.$transaction(async (tx) => {
      const counted = counter.wrap(tx);
      await counted.$queryRaw`SELECT 1`;
      await counted.specAnchor.updateMany({});
      return "committed";
    });
    expect(result).toBe("committed");
    expect(counter.statements.map((s) => s.method)).toEqual(["$queryRaw", "specAnchor.updateMany"]);
  });

  it("leaves the wrapped client untouched: calls on the client itself are not counted, reset clears the record", async () => {
    const client = fakeClient();
    const originalQuery = client.$queryRaw;
    const counter = createStatementCounter();
    const db = counter.wrap(client);
    await db.$queryRaw`SELECT 1`;
    await client.$queryRaw`SELECT 2`;
    expect(client.$queryRaw).toBe(originalQuery);
    expect(counter.count).toBe(1);
    counter.reset();
    expect(counter.count).toBe(0);
    expect(counter.statements).toEqual([]);
    await db.$executeRaw`SELECT 3`;
    expect(counter.statements).toEqual([{ method: "$executeRaw", sql: "SELECT 3" }]);
  });

  describe("on a real PrismaClient (never connected: Prisma promises run only when awaited, none is)", () => {
    // explicit unreachable datasource: nothing here opens a connection
    const prisma = new PrismaClient({ datasources: { db: { url: "postgresql://unused:unused@127.0.0.1:1/unused" } } });

    it("records $queryRaw with the Prisma.sql text and model delegate calls without executing them", () => {
      const counter = createStatementCounter();
      const db = counter.wrap(prisma);
      void db.$queryRaw(Prisma.sql`SELECT t.id FROM tree t ORDER BY t.lvl, t.position COLLATE "C", t.id`);
      void db.kbPage.findMany({ where: { id: "x" } });
      expect(counter.statements).toEqual([
        { method: "$queryRaw", sql: 'SELECT t.id FROM tree t ORDER BY t.lvl, t.position COLLATE "C", t.id' },
        { method: "kbPage.findMany" },
      ]);
    });

    it("lets a test count the statements of $transaction through jest.spyOn and restores the client cleanly", async () => {
      const original = prisma.$transaction;
      const counter = createStatementCounter();
      const fakeTx = { $queryRaw: jest.fn(() => Promise.resolve([])) } as unknown as Prisma.TransactionClient;
      const spy = jest
        .spyOn(prisma, "$transaction")
        .mockImplementation(((fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => fn(counter.wrap(fakeTx))) as typeof prisma.$transaction);
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1`;
      });
      expect(counter.statements).toEqual([{ method: "$queryRaw", sql: "SELECT 1" }]);
      spy.mockRestore();
      expect(jest.isMockFunction(prisma.$transaction)).toBe(false);
      expect(prisma.$transaction).toBe(original);
    });
  });
});
