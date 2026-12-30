import { HttpException } from "@nestjs/common";
import { configureValidationPool, shutdownValidationPool } from "../../../../../modules/kb/content-guard/index.js";
import { KbContentValidationGate, mergeWaitBoundMs, mergeWaitCapMs } from "../../../../../modules/kb/content/content-validation-gate.js";
import { KB_LIMITS } from "../../../../../modules/kb/limits/kb-limits.js";

const u1 = { tenantId: "t1", userId: "u1" };
const u2 = { tenantId: "t1", userId: "u2" };
const u3 = { tenantId: "t1", userId: "u3" };

const deferred = () => {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
};
const flush = async (times = 3) => {
  for (let i = 0; i < times; i += 1) await new Promise((r) => setImmediate(r));
};
const BUSY = { status: 429, code: "KB_LIMIT_EXCEEDED", limit: "content_validation_concurrency", rule: "limit.content_busy" };
const answerOf = (error: unknown) => {
  expect(error).toBeInstanceOf(HttpException);
  const e = error as HttpException;
  const body = e.getResponse() as { code?: string; details?: { limit?: string; rule?: string } };
  return { status: e.getStatus(), code: body.code, limit: body.details?.limit, rule: body.details?.rule };
};

describe("KbContentValidationGate.withMergeSlot (ALY-54 D-01: the per-user merge slot is a FIFO wait slot)", () => {
  let gate: KbContentValidationGate;

  beforeEach(() => {
    gate = new KbContentValidationGate();
  });
  afterEach(async () => {
    jest.useRealTimers();
    await shutdownValidationPool(); // restores the default pool bounds
  });

  it("a second merge of the same user waits for the first and runs once the first released the slot", async () => {
    const order: string[] = [];
    const hold = deferred();
    const first = gate.withMergeSlot(u1, async () => {
      order.push("first:start");
      await hold.wait;
      order.push("first:end");
      return 1;
    });
    const second = gate.withMergeSlot(u1, async () => {
      order.push("second:start");
      return 2;
    });
    await flush();
    expect(order).toEqual(["first:start"]);
    hold.open();
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(order).toEqual(["first:start", "first:end", "second:start"]);
  });

  it("hands the slot to the waiter (FIFO): a later merge of the user queues behind it, and a failing holder hands it on too", async () => {
    const order: string[] = [];
    const hold = deferred();
    const holdSecond = deferred();
    const first = gate.withMergeSlot(u1, async () => {
      await hold.wait;
      throw new Error("merge failed");
    });
    const second = gate.withMergeSlot(u1, async () => {
      order.push("second");
      await holdSecond.wait;
    });
    await flush();
    hold.open();
    await expect(first).rejects.toThrow("merge failed");
    const third = gate.withMergeSlot(u1, async () => {
      order.push("third");
    });
    await flush();
    expect(order).toEqual(["second"]);
    holdSecond.open();
    await Promise.all([second, third]);
    expect(order).toEqual(["second", "third"]);
    await expect(gate.withMergeSlot(u1, async () => "free again")).resolves.toBe("free again");
  });

  it("at most one waiter per user: one more merge of that user answers 429 limit.content_busy at once; another user is not affected", async () => {
    expect(KB_LIMITS.mergeWaitersPerUser).toBe(1);
    const hold = deferred();
    const first = gate.withMergeSlot(u1, () => hold.wait);
    const second = gate.withMergeSlot(u1, async () => "second");
    expect(answerOf(await gate.withMergeSlot(u1, async () => "third").catch((e: unknown) => e))).toEqual(BUSY);
    await expect(gate.withMergeSlot(u2, async () => "other user")).resolves.toBe("other user");
    hold.open();
    await first;
    await expect(second).resolves.toBe("second");
  });

  it("a waiter not served within the safety cap answers 429 limit.content_busy and leaves no trace", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
    const hold = deferred();
    const first = gate.withMergeSlot(u1, () => hold.wait);
    let answered = false;
    const second = gate
      .withMergeSlot(u1, async () => "second")
      .catch((e: unknown) => e)
      .finally(() => {
        answered = true;
      });
    await jest.advanceTimersByTimeAsync(mergeWaitCapMs() - 1);
    expect(answered).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(answerOf(await second)).toEqual(BUSY);
    // the expired waiter left its place: a new one is accepted and served when the holder releases
    const third = gate.withMergeSlot(u1, async () => "third");
    hold.open();
    await first;
    await expect(third).resolves.toBe("third");
  });

  it("caps the wait at 10 s (a waiter plus its own merge fits the MCP client's 30 s HTTP timeout); the pool-derived bound stays the upper bound", () => {
    expect(mergeWaitBoundMs()).toBe(38_250); // 4 round trips x (3,000 queue + 5,000 boot + 1,500 timeout) + 250 merge budget
    expect(mergeWaitCapMs()).toBe(10_000);
    configureValidationPool({ timeoutMs: 100, queueWaitMs: 100, bootTimeoutMs: 100 });
    expect(mergeWaitBoundMs()).toBe(1_450); // 4 round trips x 300 ms + 250
    expect(mergeWaitCapMs()).toBe(1_450);
  });

  it("the waiter's safety timer never keeps the process alive (unref)", async () => {
    const hold = deferred();
    const first = gate.withMergeSlot(u1, () => hold.wait);
    const spy = jest.spyOn(global, "setTimeout");
    const second = gate.withMergeSlot(u1, async () => "second");
    // the waiter's own timer is the one armed with the safety cap; other timers do not matter here
    const waiterTimers = spy.mock.calls.flatMap((call, i) =>
      call[1] === mergeWaitCapMs() ? [spy.mock.results[i].value as NodeJS.Timeout] : [],
    );
    spy.mockRestore();
    expect(waiterTimers.length).toBeGreaterThan(0);
    expect(waiterTimers.map((timer) => timer.hasRef())).toEqual(waiterTimers.map(() => false));
    hold.open();
    await first;
    await expect(second).resolves.toBe("second");
  });

  it("the instance cap stays reject-not-queue: a merge that finds it full answers 429 at once and frees its user's slot", async () => {
    expect(KB_LIMITS.mergesInFlightInstance).toBe(2);
    const holds = [deferred(), deferred()];
    const a = gate.withMergeSlot(u1, () => holds[0].wait);
    const b = gate.withMergeSlot(u2, () => holds[1].wait);
    await flush();
    expect(answerOf(await gate.withMergeSlot(u3, async () => "never").catch((e: unknown) => e))).toEqual(BUSY);
    holds[0].open();
    holds[1].open();
    await Promise.all([a, b]);
    // nothing was queued and u3's own slot was released with the refusal
    await expect(gate.withMergeSlot(u3, async () => "u3 later")).resolves.toBe("u3 later");
  });
});
