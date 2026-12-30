import * as path from "path";
import { fromContentViolation } from "../../../../../modules/kb/kb.errors.js";
import {
  COMPLEXITY_RULE,
  configureValidationPool,
  getValidationPoolConfig,
  setWorkerFileForTests,
  shutdownValidationPool,
  validateContentIsolated,
} from "../../../../../modules/kb/content-guard/index.js";

/** A real worker whose entry takes 1,500 ms to load before it answers (see the fixture header). */
const SLOW_BOOT_WORKER = path.join(__dirname, "../../../../fixtures/workers/slow-boot.worker.cjs");

// Fault injection, never a performance claim: the fixture's boot is several times the job timeout.
describe("isolated pool: a cold worker's boot is not content time (ALY-54 D-01)", () => {
  beforeEach(() => setWorkerFileForTests(SLOW_BOOT_WORKER));
  afterEach(async () => {
    await shutdownValidationPool();
    setWorkerFileForTests(null);
  });

  it("a cold worker that boots slower than the job timeout still answers: the wall clock starts once it is online", async () => {
    // job timeout still below the fixture's 1,500 ms boot; a 10 s boot bound leaves 8.5 s of headroom under CI load
    configureValidationPool({ poolSize: 1, timeoutMs: 1000, bootTimeoutMs: 10_000 });
    expect(await validateContentIsolated("# fine\n")).toBeNull();
    // once the worker is online the job timeout applies to the content as before
    expect(await validateContentIsolated("hang")).toEqual({ rule: COMPLEXITY_RULE });
  }, 30_000);

  it("a boot slower than the boot bound answers limit.content_unavailable (503), never a content verdict", async () => {
    configureValidationPool({ poolSize: 1, timeoutMs: 300, bootTimeoutMs: 400 });
    expect(getValidationPoolConfig().bootTimeoutMs).toBe(400);
    const verdict = await validateContentIsolated("# fine\n");
    expect(verdict).toEqual({ rule: "limit.content_unavailable" });
    expect(fromContentViolation("limit.content_unavailable").getStatus()).toBe(503);
  }, 30_000);

  it("the worker-file override is a test hook only: it throws outside NODE_ENV=test", () => {
    const previous = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      expect(() => setWorkerFileForTests(SLOW_BOOT_WORKER)).toThrow("test hook");
      expect(() => setWorkerFileForTests(null)).toThrow("test hook");
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  it("bounds the boot like the other timeouts (100 to 10,000 ms, default 5,000) and restores the default on shutdown", async () => {
    expect(getValidationPoolConfig().bootTimeoutMs).toBe(5000);
    for (const bad of [Number.NaN, 0, 99, 10_001, 1.5, "400"]) {
      configureValidationPool({ bootTimeoutMs: bad as number });
      expect(getValidationPoolConfig().bootTimeoutMs).toBe(5000);
    }
    configureValidationPool({ bootTimeoutMs: 2500 });
    expect(getValidationPoolConfig().bootTimeoutMs).toBe(2500);
    await shutdownValidationPool();
    expect(getValidationPoolConfig().bootTimeoutMs).toBe(5000);
  });
});
