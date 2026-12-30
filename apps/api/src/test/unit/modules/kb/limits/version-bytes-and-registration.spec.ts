import { LoggerService } from "../../../../../common/logging/logger.service.js";
import { KbCapsHooksRegistrar } from "../../../../../modules/kb/limits/kb-caps.hook.js";
import { KB_LIMIT_ENV, KbLimitsConfig } from "../../../../../modules/kb/limits/kb-limits-config.js";
import { KbVersionBytesMetric, KB_VERSION_BYTES_SWEEPER_LOCK } from "../../../../../modules/kb/limits/version-bytes.metric.js";
import { KbSaveHookRegistry } from "../../../../../modules/kb/pages/save-hooks.js";
import type { KbSweeperLock } from "../../../../../modules/kb/sweepers/sweeper-lock.js";

describe("caps hooks registration", () => {
  it("registers daily-caps then agent-caps, once each, with the configured numbers", async () => {
    const registry = new KbSaveHookRegistry();
    const limits = new KbLimitsConfig({ get: (n: string) => (n === KB_LIMIT_ENV.versionsPerPagePerDay ? "1" : undefined) } as never);
    new KbCapsHooksRegistrar(registry, limits).onModuleInit();
    const names = (registry as unknown as { hooks: Array<{ name: string }> }).hooks.map((h) => h.name);
    expect(names).toEqual(["daily-caps", "agent-caps"]);
    expect(() => new KbCapsHooksRegistrar(registry, limits).onModuleInit()).toThrow(/already registered/);
  });

  it("a daily cap of 1 refuses the second version row of a page (the configured value is the one used)", async () => {
    const registry = new KbSaveHookRegistry();
    const limits = new KbLimitsConfig({ get: (n: string) => (n === KB_LIMIT_ENV.versionsPerPagePerDay ? "1" : undefined) } as never);
    new KbCapsHooksRegistrar(registry, limits).onModuleInit();
    const rows = [{ n: 2 }];
    const tx = { $queryRaw: jest.fn(async () => rows) } as never;
    const source = Object.freeze({ source: "human", actorUserId: "u", actorClient: null, missionRef: null, tenantId: "t", teamIds: [] }) as never;
    await expect(
      registry.run(tx, {
        pageId: "p", spaceId: "s", tenantId: "t", contentMd: "", title: "", revision: 2, version: 2, sessionClosed: false, source, kind: "save",
      }),
    ).rejects.toMatchObject({ response: { code: "KB_LIMIT_EXCEEDED", details: { limit: "versions_per_page_per_day", cap: 1 } } });
  });
});

describe("kb_version_bytes metric (NFR-04)", () => {
  function setup(rows: unknown[] | null) {
    const calls: Array<{ name: string; sql: string; values: unknown[] }> = [];
    const lock = {
      runExclusive: jest.fn(async (name: string, fn: (tx: unknown) => Promise<unknown>) => {
        if (rows === null) return null;
        const tx = {
          $queryRaw: jest.fn(async (q: { sql: string; values: unknown[] }) => {
            calls.push({ name, sql: q.sql, values: q.values });
            return rows;
          }),
        };
        return fn(tx);
      }),
    } as unknown as KbSweeperLock;
    return { metric: new KbVersionBytesMetric(lock), lock, calls };
  }

  it("runs under the shared sweeper lock and groups per tenant without reading text", async () => {
    const { metric, lock, calls } = setup([{ tenant_id: "t1", versions: 3, bytes: BigInt(1200), added_today: BigInt(300) }]);
    const out = await metric.collect(Date.parse("2026-10-12T12:00:00.000Z"));
    expect(out).toEqual([{ tenantId: "t1", versions: 3, bytes: 1200, addedTodayBytes: 300 }]);
    expect((lock.runExclusive as jest.Mock).mock.calls[0][0]).toBe(KB_VERSION_BYTES_SWEEPER_LOCK);
    const timeout = calls.find((c) => c.sql.includes("set_config"));
    expect(timeout!.sql).toContain("statement_timeout");
    expect(timeout!.values).toEqual(["60000"]);
    const group = calls.find((c) => c.sql.includes("GROUP BY"))!;
    const sql = group.sql.replace(/\s+/g, " ");
    expect(sql).toContain("pg_column_size(content_md)");
    expect(sql).toContain("GROUP BY tenant_id");
    expect(sql).not.toMatch(/SELECT[^;]*\bcontent_md\b(?!\))/); // only inside pg_column_size(...)
    // today's window is the UTC day of the clock
    expect(group.values).toEqual([new Date("2026-10-12T00:00:00.000Z"), new Date("2026-10-13T00:00:00.000Z")]);
  });

  it("emits one content-free line per tenant: ids and numbers only", async () => {
    const info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    const { metric } = setup([
      { tenant_id: "t1", versions: 3, bytes: 1200, added_today: 300 },
      { tenant_id: "t2", versions: 1, bytes: 10, added_today: 0 },
    ]);
    expect(await metric.emit(Date.parse("2026-10-12T12:00:00.000Z"))).toBe(2);
    expect(info).toHaveBeenCalledTimes(2);
    const [message, context] = info.mock.calls[0] as [string, { data: Record<string, unknown> }];
    expect(message).toBe("kb_version_bytes");
    expect(context.data).toEqual({
      metric: "kb_version_bytes",
      tenant_id: "t1",
      bytes: 1200,
      versions: 3,
      added_today_bytes: 300,
      day: "2026-10-12",
    });
    for (const v of Object.values(context.data)) expect(["string", "number"]).toContain(typeof v);
    info.mockRestore();
  });

  it("an instance that already emitted for the UTC day skips (no second read), the next day runs again", async () => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    const { metric, lock } = setup([{ tenant_id: "t1", versions: 1, bytes: 10, added_today: 1 }]);
    const day1 = Date.parse("2026-10-12T03:23:00.000Z");
    expect(await metric.emit(day1)).toBe(1);
    expect(await metric.emit(day1 + 3_600_000)).toBeNull();
    expect(lock.runExclusive).toHaveBeenCalledTimes(1);
    expect(await metric.emit(day1 + 24 * 3_600_000)).toBe(1);
    expect(lock.runExclusive).toHaveBeenCalledTimes(2);
  });

  it("a tenant above KB_METRIC_VERSION_BYTES_WARN also gets one WARN line, ids and numbers only", async () => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    const warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
    const limits = new KbLimitsConfig({ get: (n: string) => (n === KB_LIMIT_ENV.versionBytesWarn ? "1000" : undefined) } as never);
    const lock = {
      runExclusive: jest.fn(async (_n: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $queryRaw: jest.fn(async (q: { sql: string }) =>
            q.sql.includes("GROUP BY")
              ? [
                  { tenant_id: "big", versions: 9, bytes: 9_000, added_today: 1_001 },
                  { tenant_id: "edge", versions: 2, bytes: 2_000, added_today: 1_000 },
                ]
              : [],
          ),
        }),
      ),
    } as unknown as KbSweeperLock;
    await new KbVersionBytesMetric(lock, limits).emit(Date.parse("2026-10-12T12:00:00.000Z"));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toMatchObject({
      data: { code: "KB_VERSION_BYTES_THRESHOLD", tenant_id: "big", added_today_bytes: 1_001, threshold_bytes: 1000 },
    });
    warn.mockRestore();
  });

  it("another instance holding the lock skips the run", async () => {
    const { metric } = setup(null);
    expect(await metric.emit()).toBeNull();
  });

  it("the timer never throws and logs a code only", async () => {
    const lock = { runExclusive: jest.fn(async () => { throw new Error("boom: secret"); }) } as unknown as KbSweeperLock;
    const error = jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
    await expect(new KbVersionBytesMetric(lock).tick()).resolves.toBeUndefined();
    expect(JSON.stringify(error.mock.calls)).not.toContain("secret");
    error.mockRestore();
  });
});
