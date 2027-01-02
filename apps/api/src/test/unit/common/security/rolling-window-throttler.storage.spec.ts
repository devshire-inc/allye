import { RollingWindowThrottlerStorage } from "../../../../common/security/rolling-window-throttler.storage.js";

const MINUTE = 60_000;

describe("RollingWindowThrottlerStorage", () => {
  let storage: RollingWindowThrottlerStorage;
  const hit = (key = "a") => storage.increment(key, MINUTE, 2);

  beforeEach(() => {
    jest.useFakeTimers();
    storage = new RollingWindowThrottlerStorage();
  });
  afterEach(() => jest.useRealTimers());

  it("refuses the request after the limit and says when the window ends, in seconds", async () => {
    expect(await hit()).toEqual({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 60 });
    jest.advanceTimersByTime(10_000);
    expect(await hit()).toMatchObject({ totalHits: 2, isBlocked: false, timeToExpire: 50 });
    expect(await hit()).toEqual({ totalHits: 3, timeToExpire: 50, isBlocked: true, timeToBlockExpire: 50 });
  });

  it("frees each request 60 seconds after it, not a whole window after the refusal", async () => {
    await hit();
    jest.advanceTimersByTime(50_000);
    await hit();
    expect((await hit()).isBlocked).toBe(true);
    jest.advanceTimersByTime(60_000);
    expect(await hit()).toMatchObject({ totalHits: 1, isBlocked: false });
  });

  it("counts refused requests, so a client that keeps trying stays refused", async () => {
    await hit();
    await hit();
    for (let second = 0; second < 180; second += 10) {
      expect((await hit()).isBlocked).toBe(true);
      jest.advanceTimersByTime(10_000);
    }
  });

  it("does not touch the count of another client when a refusal ends", async () => {
    for (let i = 0; i < 3; i += 1) await hit("a");
    jest.advanceTimersByTime(30_000);
    await hit("b");
    jest.advanceTimersByTime(30_000);
    expect((await hit("a")).isBlocked).toBe(false);
    jest.advanceTimersByTime(30_000);
    expect(await hit("b")).toMatchObject({ totalHits: 1 });
  });
});
