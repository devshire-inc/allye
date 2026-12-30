import { spawnSync } from "child_process";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as ts from "typescript";
import {
  COMPLEXITY_RULE,
  configureValidationPool,
  getValidationPoolConfig,
  KB_CONTENT_RULES,
  resolveIsolatedTimeoutMs,
  parseMarkdown,
  shutdownValidationPool,
  splitBlocksIsolated,
  validateContent,
  validateContentIsolated,
} from "../../../../../modules/kb/content-guard/index.js";

interface FixtureCase {
  markdown: string;
}
const fixtures = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../../../../fixtures/kb/xss-fixtures.json"), "utf8"),
) as { reject: FixtureCase[]; accept: FixtureCase[]; rejectText: FixtureCase[] };

// Deadlines here are hang detectors and fault injection, never performance claims.
describe("isolated content guard (worker threads)", () => {
  afterEach(async () => {
    await shutdownValidationPool();
  });

  it("can be imported without starting any worker", () => {
    jest.isolateModules(() => {
      const workerCtor = jest.fn();
      jest.doMock("worker_threads", () => ({ Worker: workerCtor, parentPort: null }));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require("../../../../../modules/kb/content-guard/index.js");
      expect(workerCtor).not.toHaveBeenCalled();
    });
    jest.dontMock("worker_threads");
  });

  it("returns exactly what the synchronous guard returns on the fixture corpus", async () => {
    const documents = [...fixtures.reject, ...fixtures.accept, ...fixtures.rejectText].map((c) => c.markdown);
    documents.push("# Title\n\nSome **bold** text with [a link](https://example.com).\n", "", "x".repeat(10_000));
    for (const markdown of documents) {
      expect(await validateContentIsolated(markdown, { timeoutMs: 10_000 })).toEqual(validateContent(markdown));
    }
  }, 120_000);

  it("fails closed on a timeout, terminates the worker and recovers on the next call", async () => {
    const heavy = "[a](https://example.com) ".repeat(4000);
    expect(await validateContentIsolated(heavy, { timeoutMs: 1 })).toEqual({ rule: COMPLEXITY_RULE });
    expect(await validateContentIsolated("# fine\n", { timeoutMs: 10_000 })).toBeNull();
  }, 60_000);

  it("fails closed when the worker runs out of heap, without crashing the process", async () => {
    configureValidationPool({ maxOldGenerationSizeMb: 8, maxYoungGenerationSizeMb: 1, timeoutMs: 10_000 });
    const verdict = await validateContentIsolated("word [a](https://example.com) ".repeat(20_000));
    expect(verdict).toEqual({ rule: COMPLEXITY_RULE });
    await shutdownValidationPool(); // restores the default limits
    expect(await validateContentIsolated("# fine\n", { timeoutMs: 10_000 })).toBeNull();
  }, 60_000);

  it("answers limit.content_busy when the queue is full", async () => {
    configureValidationPool({ poolSize: 1, queueSize: 1, timeoutMs: 10_000 });
    const first = validateContentIsolated("# one\n");
    const second = validateContentIsolated("# two\n");
    const third = await validateContentIsolated("# three\n");
    expect(third).toEqual({ rule: "limit.content_busy" });
    expect(KB_CONTENT_RULES).toContain("limit.content_busy");
    expect(await first).toBeNull();
    expect(await second).toBeNull();
  }, 60_000);

  it("resolves concurrent calls independently", async () => {
    configureValidationPool({ poolSize: 2, timeoutMs: 10_000 });
    const inputs = ["# ok\n", "<script>x</script>", "[x](javascript:alert(1))", "text‮evil", "AKIA" + "A".repeat(16), "plain"];
    const results = await Promise.all(inputs.map((input) => validateContentIsolated(input)));
    expect(results).toEqual(inputs.map((input) => validateContent(input)));
  }, 60_000);

  it("answers non-string and oversized input without a worker", async () => {
    expect(await validateContentIsolated(undefined as unknown as string)).toEqual({ rule: "content.invalid_input" });
    expect(await validateContentIsolated("a".repeat(2_000_001))).toEqual({ rule: "limit.content_size" });
  });

  it("validates the timeout option", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "1e9", 0, -1, undefined, null]) {
      expect(resolveIsolatedTimeoutMs(bad)).toBe(1500);
    }
    expect(resolveIsolatedTimeoutMs(1e9)).toBe(10_000);
    expect(resolveIsolatedTimeoutMs(250)).toBe(250);
  });
});

describe("synchronous guard options never throw", () => {
  it("normalises null, non-object and throwing option objects", () => {
    expect(() => validateContent("# a\n", null as unknown as undefined)).not.toThrow();
    expect(validateContent("# a\n", null as unknown as undefined)).toBeNull();
    expect(validateContent("# a\n", 5 as unknown as undefined)).toBeNull();
    const hostile = {
      get maxCpuMs(): number {
        throw new Error("boom");
      },
    };
    expect(validateContent("# a\n", hostile)).toBeNull();
  });
});

describe("round 9: clock, queue wait, process liveness, configuration, replies", () => {
  afterEach(async () => {
    await shutdownValidationPool();
  });

  it("uses the wall clock by default and process CPU time only when asked", () => {
    const spy = jest.spyOn(process, "cpuUsage");
    try {
      expect(validateContent("# fine\n\nsome [link](https://example.com) here.\n")).toBeNull();
      expect(spy).not.toHaveBeenCalled();
      expect(validateContent("# fine\n", { clock: "cpu" })).toBeNull();
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("sanitises the pool configuration: out-of-range or odd values fall back to defaults", () => {
    const defaults = getValidationPoolConfig();
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "5", -1, 0, 1.5, 1e12, null]) {
      configureValidationPool({
        poolSize: bad as number,
        queueSize: bad as number,
        timeoutMs: bad as number,
        queueWaitMs: bad as number,
      });
      const now = getValidationPoolConfig();
      expect([now.poolSize, now.queueSize, now.timeoutMs, now.queueWaitMs]).toEqual([
        defaults.poolSize,
        defaults.queueSize,
        defaults.timeoutMs,
        defaults.queueWaitMs,
      ]);
    }
    configureValidationPool({ poolSize: 3, queueSize: 5, timeoutMs: 2500, queueWaitMs: 400 });
    expect(getValidationPoolConfig()).toMatchObject({ poolSize: 3, queueSize: 5, timeoutMs: 2500, queueWaitMs: 400 });
    configureValidationPool({ poolSize: 9, queueSize: 5000, timeoutMs: 50, queueWaitMs: 99_999 });
    expect(getValidationPoolConfig()).toMatchObject({ poolSize: 2, queueSize: 32, timeoutMs: 1500, queueWaitMs: 3000 });
  });

  /**
   * Loads a fresh copy of the guard whose Worker is scripted by `behaviour` (job messages). The first message a
   * new worker gets is its readiness probe (ALY-54 D-01), answered by `boot` (default: online at once). Every
   * message posted to any fake worker is recorded in `posted`, handed to `run`.
   */
  function withFakeWorkers<T>(
    behaviour: (message: { id: number; text: string }, worker: EventEmitter) => void,
    run: (
      guard: typeof import("../../../../../modules/kb/content-guard/index.js"),
      posted: Array<{ id: number; text: string }>,
    ) => Promise<T>,
    boot: (message: { id: number; text: string }, worker: EventEmitter) => void = (message, worker) =>
      worker.emit("message", { id: message.id, result: null }),
  ): Promise<T> {
    let guard: typeof import("../../../../../modules/kb/content-guard/index.js") | undefined;
    const posted: Array<{ id: number; text: string }> = [];
    jest.isolateModules(() => {
      class FakeWorker extends EventEmitter {
        private probed = false;
        postMessage(message: { id: number; text: string }): void {
          posted.push(message);
          if (!this.probed) {
            this.probed = true;
            boot(message, this);
            return;
          }
          behaviour(message, this);
        }
        terminate(): Promise<number> {
          return Promise.resolve(0);
        }
        ref(): void {}
        unref(): void {}
      }
      jest.doMock("worker_threads", () => ({ Worker: FakeWorker, parentPort: null }));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      guard = require("../../../../../modules/kb/content-guard/index.js");
    });
    const loaded = guard as NonNullable<typeof guard>;
    return run(loaded, posted).finally(async () => {
      await loaded.shutdownValidationPool();
      jest.dontMock("worker_threads");
    });
  }

  it("only a cold worker pays the readiness probe: a warm worker gets the next job directly (D-01)", async () => {
    await withFakeWorkers(
      (message, worker) => worker.emit("message", { id: message.id, result: null }),
      async (guard, posted) => {
        guard.configureValidationPool({ poolSize: 1 });
        expect(await guard.validateContentIsolated("# job one\n")).toBeNull();
        expect(await guard.validateContentIsolated("# job two\n")).toBeNull();
        expect(posted.map((m) => m.text)).toEqual(["", "# job one\n", "# job two\n"]);
      },
    );
  });

  it("maps a worker failure outside the document to limit.content_unavailable, heap exhaustion to complexity", async () => {
    await withFakeWorkers(
      (_message, worker) => worker.emit("error", Object.assign(new Error("Cannot find module"), { code: "MODULE_NOT_FOUND" })),
      async (guard) => {
        expect(await guard.validateContentIsolated("# hi\n")).toEqual({ rule: "limit.content_unavailable" });
      },
    );
    await withFakeWorkers(
      (_message, worker) => worker.emit("error", Object.assign(new Error("heap"), { code: "ERR_WORKER_OUT_OF_MEMORY" })),
      async (guard) => {
        expect(await guard.validateContentIsolated("# hi\n")).toEqual({ rule: COMPLEXITY_RULE });
      },
    );
    await withFakeWorkers(
      (_message, worker) => worker.emit("exit", 1),
      async (guard) => {
        expect(await guard.validateContentIsolated("# hi\n")).toEqual({ rule: "limit.content_unavailable" });
      },
    );
  }, 60_000);

  it("resolves limit.content_busy for a job that waits longer than the queue wait bound", async () => {
    await withFakeWorkers(
      () => undefined, // the worker never answers: the slot stays busy
      async (guard) => {
        guard.configureValidationPool({ poolSize: 1, queueSize: 4, timeoutMs: 10_000, queueWaitMs: 100 });
        const running = guard.validateContentIsolated("# running\n");
        const waiting = guard.validateContentIsolated("# waiting\n");
        expect(await waiting).toEqual({ rule: "limit.content_busy" });
        await guard.shutdownValidationPool();
        expect(await running).toEqual({ rule: COMPLEXITY_RULE });
      },
    );
  }, 30_000);

  it("accepts only well-formed replies from a worker (forged or malformed ones fail closed)", async () => {
    const replies: unknown[] = [
      { result: null }, // no id
      { id: "1", result: null },
      { id: 0, result: { rule: "evil.rule" } },
      { id: 0, result: "content.html_block" },
      { id: 0 },
      null,
      "text",
    ];
    for (const reply of replies) {
      await withFakeWorkers(
        (message, worker) => {
          const id = (reply as { id?: unknown } | null)?.id === 0 ? message.id : (reply as { id?: unknown } | null)?.id;
          const forged =
            reply !== null && typeof reply === "object" ? { ...(reply as object), id: id ?? undefined } : reply;
          worker.emit("message", forged);
        },
        async (guard) => {
          guard.configureValidationPool({ timeoutMs: 2000 });
          expect(await guard.validateContentIsolated("# hi\n")).toEqual({ rule: COMPLEXITY_RULE });
        },
      );
    }
    await withFakeWorkers(
      (message, worker) => worker.emit("message", { id: message.id, result: { rule: "content.html_block", extra: "x" } }),
      async (guard) => {
        expect(await guard.validateContentIsolated("# hi\n")).toEqual({ rule: "content.html_block" });
      },
    );
    await withFakeWorkers(
      (message, worker) => worker.emit("message", { id: message.id, result: null }),
      async (guard) => {
        expect(await guard.validateContentIsolated("# hi\n")).toBeNull();
      },
    );
  }, 60_000);

  it("hands the job to a new worker only once it answered its readiness probe; a boot past the bound is 503, never a verdict (D-01)", async () => {
    await withFakeWorkers(
      () => undefined,
      async (guard, posted) => {
        guard.configureValidationPool({ timeoutMs: 100, bootTimeoutMs: 300 });
        expect(await guard.validateContentIsolated("# job text\n")).toEqual({ rule: "limit.content_unavailable" });
        // only the empty probe was sent: the job's text never reached a worker that was not online
        expect(posted.map((m) => m.text)).toEqual([""]);
      },
      () => undefined, // the worker never comes online
    );
  }, 30_000);

  it("a message other than the probe answer before the worker is online is the machinery's failure (503)", async () => {
    await withFakeWorkers(
      (message, worker) => worker.emit("message", { id: message.id, result: null }),
      async (guard) => {
        expect(await guard.validateContentIsolated("# hi\n")).toEqual({ rule: "limit.content_unavailable" });
      },
      (_message, worker) => worker.emit("message", { id: -1, result: { rule: "content.html_block" } }),
    );
  }, 30_000);

  it("an out-of-memory error before the probe answer is the machinery's failure (503), never a content verdict", async () => {
    await withFakeWorkers(
      (message, worker) => worker.emit("message", { id: message.id, result: null }),
      async (guard) => {
        expect(await guard.validateContentIsolated("# hi\n")).toEqual({ rule: "limit.content_unavailable" });
      },
      (_message, worker) => worker.emit("error", Object.assign(new Error("heap"), { code: "ERR_WORKER_OUT_OF_MEMORY" })),
    );
  }, 30_000);

  it("keeps the process alive while a validation is pending", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-guard-alive-"));
    try {
      const source = path.join(__dirname, "../../../../../modules/kb/content-guard");
      for (const file of fs.readdirSync(source).filter((f) => f.endsWith(".ts"))) {
        const out = ts.transpileModule(fs.readFileSync(path.join(source, file), "utf8"), {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        });
        fs.writeFileSync(path.join(dir, file.replace(/\.ts$/, ".js")), out.outputText);
      }
      const marked = require.resolve("marked");
      const nodeModules = marked.slice(0, marked.indexOf(`${path.sep}node_modules${path.sep}`) + `${path.sep}node_modules`.length);
      fs.symlinkSync(nodeModules, path.join(dir, "node_modules"), "dir");
      fs.writeFileSync(
        path.join(dir, "entry.js"),
        'const g = require("./index.js");\n' +
          'g.validateContentIsolated("# hello\\n\\n" + "word ".repeat(2000)).then((v) => console.log("RESULT " + JSON.stringify(v)));\n',
      );
      const child = spawnSync(process.execPath, [path.join(dir, "entry.js")], { encoding: "utf8", timeout: 60_000 });
      expect({ status: child.status, stdout: child.stdout.trim(), stderr: child.stderr.slice(0, 200) }).toEqual({
        status: 0,
        stdout: "RESULT null",
        stderr: "",
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("splitBlocksIsolated (offsets only, same pool and fail-closed rules)", () => {
  afterEach(async () => {
    await shutdownValidationPool();
  });

  const spansOf = (md: string) => parseMarkdown(md).map((b) => ({ type: b.type, start: b.start, end: b.end }));

  it("round trips the offsets of the synchronous parser on the fixture corpus, CRLF included", async () => {
    const documents = [...fixtures.accept, ...fixtures.reject].map((c) => c.markdown);
    documents.push(
      "# A\r\n\r\nOne.\r\n\r\n- a\r\n- b\r\n",
      "---\ntitle: x\n---\n\nbody\n",
      "line\rcarriage\r\nmix\n",
      "```js\ncode\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n",
    );
    for (const md of documents) {
      let expected: ReturnType<typeof spansOf>;
      try {
        expected = spansOf(md);
      } catch {
        continue; // documents the sync parser itself refuses are covered by the guard specs
      }
      const out = await splitBlocksIsolated(md, { timeoutMs: 10_000 });
      expect(out).toEqual({ blocks: expected });
      const joined = (out as { blocks: Array<{ start: number; end: number }> }).blocks.map((b) => md.slice(b.start, b.end)).join("");
      expect(joined).toBe(md);
    }
  }, 120_000);

  it("answers an empty list for an empty document and violations without a worker for bad input", async () => {
    expect(await splitBlocksIsolated("")).toEqual({ blocks: [] });
    expect(await splitBlocksIsolated(undefined as unknown as string)).toEqual({ rule: "content.invalid_input" });
    expect(await splitBlocksIsolated("a".repeat(2_000_001))).toEqual({ rule: "limit.content_size" });
  });

  it("fails closed on a timeout, terminates the worker and recovers", async () => {
    const heavy = "[a](https://example.com) ".repeat(4000);
    expect(await splitBlocksIsolated(heavy, { timeoutMs: 1 })).toEqual({ rule: COMPLEXITY_RULE });
    expect(await splitBlocksIsolated("# fine\n", { timeoutMs: 10_000 })).toEqual({ blocks: spansOf("# fine\n") });
  }, 60_000);

  it("answers limit.content_busy when the queue is full (shared queue with validate)", async () => {
    configureValidationPool({ poolSize: 1, queueSize: 1, timeoutMs: 10_000 });
    const first = splitBlocksIsolated("# one\n");
    const second = validateContentIsolated("# two\n");
    expect(await splitBlocksIsolated("# three\n")).toEqual({ rule: "limit.content_busy" });
    expect(await first).toEqual({ blocks: spansOf("# one\n") });
    expect(await second).toBeNull();
  }, 60_000);

  /** As above: the readiness probe of a new worker (ALY-54 D-01) is answered at once, `behaviour` gets the jobs. */
  function withFakeWorkers<T>(
    behaviour: (message: { id: number; text: string; op?: string }, worker: EventEmitter) => void,
    run: (guard: typeof import("../../../../../modules/kb/content-guard/index.js")) => Promise<T>,
  ): Promise<T> {
    let guard: typeof import("../../../../../modules/kb/content-guard/index.js") | undefined;
    jest.isolateModules(() => {
      class FakeWorker extends EventEmitter {
        private probed = false;
        postMessage(message: { id: number; text: string; op?: string }): void {
          if (!this.probed) {
            this.probed = true;
            this.emit("message", { id: message.id, result: null });
            return;
          }
          behaviour(message, this);
        }
        terminate(): Promise<number> {
          return Promise.resolve(0);
        }
        ref(): void {}
        unref(): void {}
      }
      jest.doMock("worker_threads", () => ({ Worker: FakeWorker, parentPort: null }));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      guard = require("../../../../../modules/kb/content-guard/index.js");
    });
    const loaded = guard as NonNullable<typeof guard>;
    return run(loaded).finally(async () => {
      await loaded.shutdownValidationPool();
      jest.dontMock("worker_threads");
    });
  }

  it("sends the op and only the text and a deadline to the worker", async () => {
    let seen: Record<string, unknown> | null = null;
    await withFakeWorkers(
      (message, worker) => {
        seen = message as unknown as Record<string, unknown>;
        worker.emit("message", { id: message.id, blocks: [{ type: "paragraph", start: 0, end: message.text.length }] });
      },
      async (guard) => {
        expect(await guard.splitBlocksIsolated("hello")).toEqual({ blocks: [{ type: "paragraph", start: 0, end: 5 }] });
      },
    );
    expect(Object.keys(seen as unknown as object).sort()).toEqual(["id", "maxCpuMs", "op", "text"]);
    expect((seen as unknown as { op: string }).op).toBe("blocks");
  });

  it("accepts only well-formed block replies: forged ones terminate the worker and fail closed", async () => {
    const text = "# hi\n\nbody\n"; // 11 chars
    const good = [{ type: "heading", start: 0, end: 6 }, { type: "paragraph", start: 6, end: 11 }];
    const forged: unknown[] = [
      [{ type: "heading", start: 0, end: 6 }], // does not cover the input
      [{ type: "heading", start: 1, end: 11 }], // does not start at 0
      [good[0], { type: "paragraph", start: 7, end: 11 }], // gap
      [good[0], { type: "paragraph", start: 5, end: 11 }], // overlap
      [{ type: "heading", start: 0, end: 99 }], // out of range
      [{ type: "heading", start: 0, end: 6.5 }, { type: "paragraph", start: 6.5, end: 11 }],
      [{ type: "script", start: 0, end: 11 }], // unknown type
      [{ type: "heading", start: 0, end: 11 }, { type: "paragraph", start: 11, end: 5 }],
      [null],
      "blocks",
      Array.from({ length: 100 }, () => ({ type: "space", start: 0, end: 0 })), // more blocks than characters
    ];
    for (const blocks of forged) {
      await withFakeWorkers(
        (message, worker) => worker.emit("message", { id: message.id, blocks }),
        async (guard) => {
          expect(await guard.splitBlocksIsolated(text)).toEqual({ rule: COMPLEXITY_RULE });
        },
      );
    }
    // a validate-style reply to a blocks job: null result is not a split
    await withFakeWorkers(
      (message, worker) => worker.emit("message", { id: message.id, result: null }),
      async (guard) => {
        expect(await guard.splitBlocksIsolated(text)).toEqual({ rule: COMPLEXITY_RULE });
      },
    );
    await withFakeWorkers(
      (message, worker) => worker.emit("message", { id: message.id, blocks: good }),
      async (guard) => {
        expect(await guard.splitBlocksIsolated(text)).toEqual({ blocks: good });
      },
    );
    await withFakeWorkers(
      (message, worker) => worker.emit("message", { id: message.id, result: { rule: "limit.content_complexity" } }),
      async (guard) => {
        expect(await guard.splitBlocksIsolated(text)).toEqual({ rule: COMPLEXITY_RULE });
      },
    );
  }, 60_000);
});
