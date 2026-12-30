import { LiveRequestsRepository, type LiveAuditEntry, type NewLiveRequest } from "../../../../modules/live/infrastructure/live-requests.repository.js";
import { retentionDeleteRuns } from "../../../../modules/live/infrastructure/live-requests-retention.js";

/**
 * ALY-268.1 (AC-12, AC-16, BR-04, D-13, D-17): the repository over the three Live request tables. Unit level: a mocked Prisma
 * records the SQL; the trigger, the function and the privileges are proven against a real database in the integration task and
 * by the migration pin spec. Here: the audit surface is insert-only, every state change is one conditional UPDATE on the
 * database clock, and the retention function is the only deletion.
 */

interface Sql {
  strings: string[];
  values: unknown[];
}
const text = (call: Sql) => call.strings.join("?");

function setup(rows: unknown[] = []) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue(rows),
    $executeRaw: jest.fn().mockResolvedValue(1),
  };
  const prisma = {
    ...tx,
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  return { tx, prisma, repository: new LiveRequestsRepository(prisma as never) };
}

const NEW_REQUEST: NewLiveRequest = {
  id: "req-1",
  tenantId: "t-1",
  runId: "run-1",
  userId: "u-1",
  credentialId: "hc-1",
  kind: "permission",
  tu: "toolu_1",
  h: null,
  hash: "a".repeat(64),
  risk: "normal",
  tool: "Read",
  phrase: "Read a file",
  questions: null,
  answerable: true,
  ttlSeconds: 120,
};

const AUDIT: LiveAuditEntry = {
  id: "aud-1",
  tenantId: "t-1",
  requestId: "req-1",
  runId: "run-1",
  event: "opened",
  actorKind: "plugin",
  actorUserId: null,
  clientKind: "plugin",
  device: "laptop",
  latencyMs: null,
  tool: "Read",
  risk: "normal",
  inputHash: "a".repeat(64),
  phraseHash: "b".repeat(64),
  decisionSummary: null,
  credentialId: "hc-1",
};

describe("LiveRequestsRepository (ALY-268.1)", () => {
  it("exposes only appendAudit, the two audit reads (listAudit, listAuditForRequests) and transitionWithAudit (which only inserts, via appendAudit) for the audit table: no update, delete or truncate method anywhere (BR-04)", () => {
    const methods = Object.getOwnPropertyNames(LiveRequestsRepository.prototype).filter((name) => name !== "constructor");
    expect(methods.filter((name) => /audit/i.test(name)).sort()).toEqual(["appendAudit", "listAudit", "listAuditForRequests", "transitionWithAudit"]);
    expect(methods.filter((name) => /^(update|delete|remove|upsert|truncate|purge|clear)/i.test(name))).toEqual([]);
    expect(methods).toEqual(expect.arrayContaining(["createRequest", "findById", "listByRun", "findPendingByKey", "transition", "recordNonceFailure", "retentionDeleteRun"]));
  });

  describe("appendAudit", () => {
    it("takes a per-run advisory lock, then inserts with the next per-run seq in one transaction", async () => {
      const { tx, prisma, repository } = setup([{ seq: 3 }]);
      const seq = await repository.appendAudit(AUDIT);
      expect(seq).toBe(3);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      const lock = tx.$executeRaw.mock.calls[0][0] as Sql;
      expect(text(lock)).toMatch(/pg_advisory_xact_lock\(hashtextextended\(\?, 0\)\)/);
      expect(lock.values).toEqual(["live-request-audit:run-1"]);
      const insert = tx.$queryRaw.mock.calls[0][0] as Sql;
      const sql = text(insert);
      expect(sql).toMatch(/INSERT INTO live_request_audit/);
      expect(sql).toMatch(/COALESCE\(MAX\(seq\), 0\) \+ 1/);
      expect(sql).toMatch(/FROM live_request_audit\s+WHERE run_id = \?/);
      expect(sql).toMatch(/timezone\('utc', now\(\)\)/);
      expect(sql).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE)\b/i);
      expect(insert.values).toEqual(expect.arrayContaining(["aud-1", "t-1", "req-1", "run-1", "opened", "plugin", "Read", "normal"]));
      expect(insert.values.some((v) => v instanceof Date)).toBe(false);
    });

    it("joins the caller's transaction when one is passed and opens none of its own", async () => {
      const { tx, prisma, repository } = setup([{ seq: 1 }]);
      await repository.appendAudit(AUDIT, tx as never);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    });
  });

  it("listAudit reads the owner's rows of one run in seq order and names tenant, user and run", async () => {
    const { tx, repository } = setup([]);
    await repository.listAudit("t-1", "u-1", "run-1");
    const query = tx.$queryRaw.mock.calls[0][0] as Sql;
    expect(text(query)).toMatch(/FROM live_request_audit a\s+JOIN agent_runs r ON r\.id = a\.run_id/);
    expect(text(query)).toMatch(/a\.tenant_id = \?[\s\S]*r\.user_id = \?[\s\S]*a\.run_id = \?[\s\S]*ORDER BY a\.seq/);
    expect(query.values).toEqual(["t-1", "t-1", "u-1", "run-1"]);
  });

  describe("createRequest", () => {
    it("derives created_at and expires_at from the database clock, never from a JS Date", async () => {
      const { tx, repository } = setup([{ id: "req-1", state: "pending" }]);
      const row = await repository.createRequest(NEW_REQUEST);
      expect(row).toEqual({ id: "req-1", state: "pending" });
      const insert = tx.$queryRaw.mock.calls[0][0] as Sql;
      expect(text(insert)).toMatch(/INSERT INTO live_requests/);
      expect(text(insert)).toMatch(/'pending'/);
      expect(text(insert)).toMatch(/timezone\('utc', now\(\)\) \+ make_interval\(secs => \?\)/);
      expect(insert.values.some((v) => v instanceof Date)).toBe(false);
      expect(insert.values).toEqual(expect.arrayContaining(["req-1", "t-1", "run-1", "u-1", "hc-1", "permission", "toolu_1", "Read", 120]));
    });
  });

  describe("options (ALY-289.1, AC-21)", () => {
    it("createRequest inserts options and options_partial and returns them, defaulting to null and false", async () => {
      const { tx, repository } = setup([{ id: "req-1" }]);
      await repository.createRequest({ ...NEW_REQUEST, options: ["allow_once", "deny"], optionsPartial: true });
      const withOptions = tx.$queryRaw.mock.calls[0][0] as Sql;
      expect(text(withOptions)).toMatch(/decision, options, options_partial, expires_at/);
      expect(text(withOptions)).toMatch(/RETURNING id, [^]*options, options_partial/);
      expect(withOptions.values).toEqual(expect.arrayContaining([JSON.stringify(["allow_once", "deny"]), true]));
      await repository.createRequest(NEW_REQUEST);
      const without = tx.$queryRaw.mock.calls[1][0] as Sql;
      expect(without.values).toEqual(expect.arrayContaining([null, false]));
      // ..., answerable, decision, options, options_partial, ttl
      expect(without.values.slice(-4)).toEqual([null, null, false, 120]);
    });

    it("appendAudit writes option_id, option_scope and auth_time, null when absent", async () => {
      const { tx, repository } = setup([{ seq: 1 }]);
      await repository.appendAudit({ ...AUDIT, event: "answered", optionId: "allow_once", optionScope: "once", authTime: 1760000000 });
      const full = tx.$queryRaw.mock.calls[0][0] as Sql;
      expect(text(full)).toMatch(/credential_id, option_id, option_scope, auth_time, at\)/);
      expect(text(full)).toMatch(/\?::bigint/);
      expect(full.values).toEqual(expect.arrayContaining(["allow_once", "once", 1760000000]));
      await repository.appendAudit(AUDIT);
      const bare = tx.$queryRaw.mock.calls[1][0] as Sql;
      expect(bare.values.filter((v) => v === null).length).toBeGreaterThanOrEqual(3);
      expect(bare.values).not.toContain("allow_once");
    });

    it("the audit reads never select auth_time", async () => {
      const { tx, repository } = setup([]);
      await repository.listAudit("t-1", "u-1", "run-1");
      await repository.listAuditForRequests("t-1", "u-1", "run-1", ["req-1"], 5);
      for (const call of tx.$queryRaw.mock.calls) expect(text(call[0] as Sql)).not.toMatch(/auth_time/);
    });
  });

  describe("transition (conditional UPDATE on the database clock)", () => {
    it("moves pending to answered only while unexpired, nulls the texts and returns the row", async () => {
      const { tx, repository } = setup([{ id: "req-1", state: "answered" }]);
      const row = await repository.transition({ tenantId: "t-1", id: "req-1", from: ["pending"], to: "answered", decision: { behavior: "allow" }, requireUnexpired: true });
      expect(row).toEqual({ id: "req-1", state: "answered" });
      const update = tx.$queryRaw.mock.calls[0][0] as Sql;
      const sql = text(update);
      expect(sql).toMatch(/UPDATE live_requests SET/);
      expect(sql).toMatch(/phrase = CASE WHEN state = 'pending' THEN NULL ELSE phrase END/);
      expect(sql).toMatch(/questions = CASE WHEN state = 'pending' THEN NULL ELSE questions END/);
      expect(sql).toMatch(/resolved_at = CASE WHEN \?::text IN \('answered', 'terminal', 'expired'\) THEN timezone\('utc', now\(\)\)/);
      expect(sql).toMatch(/WHERE id = \? AND tenant_id = \? AND state IN \(\?\)\s+AND expires_at > timezone\('utc', now\(\)\)/);
      expect(sql).toMatch(/RETURNING/);
      expect(update.values.some((v) => v instanceof Date)).toBe(false);
      expect(update.values).toContain("req-1");
      expect(update.values).toContain(JSON.stringify({ behavior: "allow" }));
    });

    it("returns null when the conditional UPDATE matched nothing (the race loser)", async () => {
      const { repository } = setup([]);
      await expect(repository.transition({ tenantId: "t-1", id: "req-1", from: ["pending"], to: "terminal" })).resolves.toBeNull();
    });

    it("omits the expiry guard unless asked (terminal and expiry settle a pending row at any time)", async () => {
      const { tx, repository } = setup([{ id: "req-1" }]);
      await repository.transition({ tenantId: "t-1", id: "req-1", from: ["pending"], to: "expired", decision: { reason: "no_audience" } });
      expect(text(tx.$queryRaw.mock.calls[0][0] as Sql)).not.toMatch(/expires_at >/);
    });

    it("stamps delivered_at on delivered, from answered only", async () => {
      const { tx, repository } = setup([{ id: "req-1" }]);
      await repository.transition({ tenantId: "t-1", id: "req-1", from: ["answered"], to: "delivered" });
      const update = tx.$queryRaw.mock.calls[0][0] as Sql;
      expect(text(update)).toMatch(/delivered_at = CASE WHEN \?::text = 'delivered' THEN timezone\('utc', now\(\)\)/);
      expect(update.values).toContain("answered");
    });

    it("refuses a transition that is not in the state machine without touching the database", async () => {
      const { tx, repository } = setup();
      await expect(repository.transition({ tenantId: "t-1", id: "req-1", from: ["terminal"], to: "answered" })).rejects.toThrow(/not allowed/);
      await expect(repository.transition({ tenantId: "t-1", id: "req-1", from: ["pending"], to: "pending" })).rejects.toThrow(/not allowed/);
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });
  });

  it("recordNonceFailure counts a failure of a pending row only, in one UPDATE ... RETURNING", async () => {
    const { tx, repository } = setup([{ nonce_failures: 2 }]);
    await expect(repository.recordNonceFailure("t-1", "req-1")).resolves.toBe(2);
    const sql = text(tx.$queryRaw.mock.calls[0][0] as Sql);
    expect(sql).toMatch(/SET nonce_failures = nonce_failures \+ 1/);
    expect(sql).toMatch(/WHERE id = \? AND tenant_id = \? AND state = 'pending'/);
  });

  it("findPendingByKey matches a pending, unexpired row of the run by (tu, kind) with the database clock", async () => {
    const { tx, repository } = setup([]);
    await repository.findPendingByKey("t-1", "run-1", "toolu_1", "permission");
    const query = tx.$queryRaw.mock.calls[0][0] as Sql;
    expect(text(query)).toMatch(/state = 'pending'[\s\S]*expires_at > timezone\('utc', now\(\)\)/);
    expect(query.values).toEqual(expect.arrayContaining(["t-1", "run-1", "toolu_1", "permission"]));
  });

  describe("retention (the only deletion, AC-16)", () => {
    it("calls the security-definer function for each run id in one statement", async () => {
      const client = { $queryRaw: jest.fn().mockResolvedValue([{ deleted: 2 }, { deleted: 0 }]) };
      await expect(retentionDeleteRuns(client as never, ["run-1", "run-2"])).resolves.toBe(2);
      const query = client.$queryRaw.mock.calls[0][0] as Sql;
      expect(text(query)).toMatch(/SELECT public\.live_requests_retention_delete_run\(r\) AS deleted FROM unnest\(\?::text\[\]\) AS r/);
      expect(query.values).toEqual([["run-1", "run-2"]]);
    });

    it("does nothing for no runs", async () => {
      const client = { $queryRaw: jest.fn() };
      await expect(retentionDeleteRuns(client as never, [])).resolves.toBe(0);
      expect(client.$queryRaw).not.toHaveBeenCalled();
    });

    it("the repository method delegates to the same function with its own client or the caller's transaction", async () => {
      const { tx, prisma, repository } = setup([{ deleted: 4 }]);
      await expect(repository.retentionDeleteRun("run-1")).resolves.toBe(4);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      await repository.retentionDeleteRun("run-1", tx as never);
      expect(text(tx.$queryRaw.mock.calls[0][0] as Sql)).toMatch(/live_requests_retention_delete_run/);
    });
  });
});

describe("owner read statements (ALY-268.8, AC-15)", () => {
  it("ownsRun names the run, the tenant and the user", async () => {
    const { prisma, repository } = setup([{ id: "run-1" }]);
    await expect(repository.ownsRun("t-1", "u-1", "run-1")).resolves.toBe(true);
    const call = prisma.$queryRaw.mock.calls[0][0] as Sql;
    expect(text(call)).toMatch(/FROM agent_runs WHERE id = \? AND tenant_id = \? AND user_id = \?/);
    expect(call.values).toEqual(["run-1", "t-1", "u-1"]);
    const none = setup([]);
    await expect(none.repository.ownsRun("t-1", "u-1", "run-1")).resolves.toBe(false);
  });

  it("listRecentByRun is tenant + user + run scoped, newest first and limited", async () => {
    const { prisma, repository } = setup([]);
    await repository.listRecentByRun("t-1", "u-1", "run-1", 50);
    const call = prisma.$queryRaw.mock.calls[0][0] as Sql;
    expect(text(call)).toMatch(/tenant_id = \? AND user_id = \? AND run_id = \?\s+ORDER BY created_at DESC, id DESC\s+LIMIT \?/);
    expect(call.values).toEqual(["t-1", "u-1", "run-1", 50]);
  });

  it("listAuditForRequests is ONE statement for all ids, ownership through the run, capped per request, and read-only", async () => {
    const { prisma, repository } = setup([]);
    await repository.listAuditForRequests("t-1", "u-1", "run-1", ["r-1", "r-2", "r-3"], 20);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const call = prisma.$queryRaw.mock.calls[0][0] as Sql;
    const sql = text(call);
    expect(sql).toMatch(/JOIN agent_runs r ON r\.id = a\.run_id/);
    expect(sql).toMatch(/r\.tenant_id = \? AND r\.user_id = \?/);
    expect(sql).toMatch(/row_number\(\) OVER \(PARTITION BY a\.request_id ORDER BY a\.seq ASC\)/);
    expect(sql).toMatch(/WHERE rn <= \?/);
    expect(sql).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|INSERT)\b/i);
    expect(call.values).toEqual(expect.arrayContaining(["t-1", "u-1", "run-1", "r-1", "r-2", "r-3", 20]));
  });

  it("listAuditForRequests with no ids does not touch the database", async () => {
    const { prisma, repository } = setup([]);
    await expect(repository.listAuditForRequests("t-1", "u-1", "run-1", [], 20)).resolves.toEqual([]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});
