import { LoggerService } from "../../../../common/logging/logger.service.js";
import { KbTenantSettingsRepository } from "../../../../modules/kb/search/infrastructure/kb-tenant-settings.repository.js";
import { KB_EMBEDDINGS_SETTING_TX, KbTenantSettingsService } from "../../../../modules/kb/search/tenant-settings.service.js";
import { KbTenantSettingsController } from "../../../../modules/kb/search/tenant-settings.controller.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { AuthzApp, buildAuthzApp } from "./authz-harness.js";

/**
 * ALY-48 AC-05, AC-04 (tenant disable), D-114, D-115: the tenant embeddings setting. Admin only
 * (KB_FORBIDDEN otherwise, inactive admins included), default true without a row, tenant from the
 * principal only, and a disable runs the upsert and ONE set-based nulling statement in the same tx.
 * The database effect of the nulling statement is proven by the real-database suite (ALY-48.4).
 */

const principal = (perms: string[], over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u-1",
  tenantId: "t-1",
  teamIds: [],
  permissions: new Set(perms),
  active: true,
  ...over,
});

type Call = { name: string; tx?: unknown; args: unknown[] };

function fakeRepo(stored: boolean | null = null) {
  const calls: Call[] = [];
  const TX = { tx: true };
  const repo = {
    calls,
    TX,
    findEmbeddingsEnabled: jest.fn(async (tenantId: string) => {
      calls.push({ name: "find", args: [tenantId] });
      return stored;
    }),
    transaction: jest.fn(async <T>(fn: (tx: unknown) => Promise<T>, options: unknown) => {
      calls.push({ name: "begin", args: [options] });
      const out = await fn(TX);
      calls.push({ name: "commit", args: [] });
      return out;
    }),
    setStatementTimeout: jest.fn(async (tx: unknown, ms: number) => {
      calls.push({ name: "timeout", tx, args: [ms] });
    }),
    lockEmbeddingsEnabled: jest.fn(async (tx: unknown, tenantId: string) => {
      calls.push({ name: "lock", tx, args: [tenantId] });
      return stored;
    }),
    upsertEmbeddingsEnabled: jest.fn(async (tx: unknown, tenantId: string, enabled: boolean) => {
      calls.push({ name: "upsert", tx, args: [tenantId, enabled] });
    }),
    nullTenantVectors: jest.fn(async (tx: unknown, tenantId: string) => {
      calls.push({ name: "null", tx, args: [tenantId] });
      return 3;
    }),
  };
  return repo;
}

describe("KbTenantSettingsService (AC-05)", () => {
  it.each([["documentation_items:manage"], ["projects:manage"]])("a tenant admin (%s) reads the default true when no row exists", async (perm) => {
    const repo = fakeRepo(null);
    const out = await new KbTenantSettingsService(repo as never).embeddings(principal([perm]));
    expect(out).toEqual({ embeddings_enabled: true });
    expect(repo.findEmbeddingsEnabled).toHaveBeenCalledWith("t-1");
  });

  it("a tenant admin reads the stored value", async () => {
    const repo = fakeRepo(false);
    await expect(new KbTenantSettingsService(repo as never).embeddings(principal(["projects:manage"]))).resolves.toEqual({ embeddings_enabled: false });
  });

  it.each([
    ["no permission", principal([])],
    ["documentation editor", principal(["documentation_items:select", "documentation_items:update", "projects:update"])],
    ["inactive admin", principal(["documentation_items:manage"], { active: false })],
  ])("%s gets KB_FORBIDDEN on read and on change, and nothing is queried", async (_label, p) => {
    const repo = fakeRepo(null);
    const service = new KbTenantSettingsService(repo as never);
    await expect(service.embeddings(p)).rejects.toMatchObject({ code: "KB_FORBIDDEN" });
    await expect(service.updateEmbeddings(p, { enabled: false })).rejects.toMatchObject({ code: "KB_FORBIDDEN" });
    expect(repo.calls).toEqual([]);
  });

  it("a disable upserts the flag and then nulls the tenant's vectors once, in the same transaction, for the principal's tenant (AC-04)", async () => {
    const repo = fakeRepo(true);
    const out = await new KbTenantSettingsService(repo as never).updateEmbeddings(principal(["projects:manage"]), { enabled: false });
    expect(out).toEqual({ embeddings_enabled: false });
    expect(repo.calls.map((c) => c.name)).toEqual(["begin", "timeout", "upsert", "null", "commit"]);
    expect(repo.calls[1]).toEqual({ name: "timeout", tx: repo.TX, args: [KB_EMBEDDINGS_SETTING_TX.statementTimeoutMs] });
    expect(repo.calls[2]).toEqual({ name: "upsert", tx: repo.TX, args: ["t-1", false] });
    expect(repo.calls[3]).toEqual({ name: "null", tx: repo.TX, args: ["t-1"] });
    expect(repo.nullTenantVectors).toHaveBeenCalledTimes(1);
  });

  it("an enable reads the previous flag under lock and upserts it in the same transaction, never nulls", async () => {
    const repo = fakeRepo(false);
    const out = await new KbTenantSettingsService(repo as never).updateEmbeddings(principal(["documentation_items:manage"]), { enabled: true });
    expect(out).toEqual({ embeddings_enabled: true });
    expect(repo.calls.map((c) => c.name)).toEqual(["begin", "timeout", "lock", "upsert", "commit"]);
    expect(repo.calls[2]).toEqual({ name: "lock", tx: repo.TX, args: ["t-1"] });
    expect(repo.nullTenantVectors).not.toHaveBeenCalled();
  });

  it("C6: a false -> true transition marks the tenant's pages needing embedding AFTER the commit, scoped to the principal's tenant", async () => {
    const repo = fakeRepo(false);
    const embed = { markPagesNeedingEmbedding: jest.fn(async () => {
      repo.calls.push({ name: "mark", args: [] });
      return 4;
    }) };
    await new KbTenantSettingsService(repo as never, embed as never).updateEmbeddings(principal(["projects:manage"]), { enabled: true });
    expect(repo.calls.map((c) => c.name)).toEqual(["begin", "timeout", "lock", "upsert", "commit", "mark"]);
    expect(embed.markPagesNeedingEmbedding).toHaveBeenCalledWith(undefined, "t-1");
  });

  it.each([
    ["true -> true", true, true],
    ["no row (default true) -> true", null, true],
    ["true -> false", true, false],
  ])("C6: %s does not mark", async (_label, stored, enabled) => {
    const repo = fakeRepo(stored as boolean | null);
    const embed = { markPagesNeedingEmbedding: jest.fn(async () => 0) };
    await new KbTenantSettingsService(repo as never, embed as never).updateEmbeddings(principal(["projects:manage"]), { enabled: enabled as boolean });
    expect(embed.markPagesNeedingEmbedding).not.toHaveBeenCalled();
  });

  it("C6: a marking failure after the commit is logged with ids and a code only, and the request still succeeds", async () => {
    const warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
    const repo = fakeRepo(false);
    const embed = { markPagesNeedingEmbedding: jest.fn(async () => {
      throw Object.assign(new Error("boom"), { code: "P2024" });
    }) };
    await expect(
      new KbTenantSettingsService(repo as never, embed as never).updateEmbeddings(principal(["projects:manage"]), { enabled: true }),
    ).resolves.toEqual({ embeddings_enabled: true });
    expect(warn.mock.calls[0][1]).toMatchObject({ data: { code: "P2024", tenant_id: "t-1" } });
    warn.mockRestore();
  });

  it("ignores any tenant carried by the input: the tenant comes from the principal only", async () => {
    const repo = fakeRepo(true);
    await new KbTenantSettingsService(repo as never).updateEmbeddings(principal(["projects:manage"]), {
      enabled: false,
      tenant_id: "t-other",
      tenantId: "t-other",
    } as never);
    for (const c of repo.calls.filter((x) => x.name === "upsert" || x.name === "null")) expect(c.args[0]).toBe("t-1");
  });

  it("runs the disable with a long, named transaction budget: statement timeout below the transaction timeout", async () => {
    expect(KB_EMBEDDINGS_SETTING_TX).toEqual({ timeoutMs: 120_000, maxWaitMs: 10_000, statementTimeoutMs: 115_000 });
    expect(KB_EMBEDDINGS_SETTING_TX.statementTimeoutMs).toBeLessThan(KB_EMBEDDINGS_SETTING_TX.timeoutMs);
    const repo = fakeRepo(true);
    await new KbTenantSettingsService(repo as never).updateEmbeddings(principal(["projects:manage"]), { enabled: false });
    expect(repo.calls[0]).toEqual({ name: "begin", args: [{ timeoutMs: 120_000, maxWaitMs: 10_000 }] });
  });
});

describe("KbTenantSettingsRepository", () => {
  function fakePrisma(rows: unknown[] = []) {
    const tx = { $executeRaw: jest.fn(async () => 1) };
    return {
      tx,
      $queryRaw: jest.fn(async () => rows),
      $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>, _options?: unknown) => fn(tx)),
    };
  }

  it("reads the flag of the tenant (null when there is no row)", async () => {
    const prisma = fakePrisma([]);
    const repo = new KbTenantSettingsRepository(prisma as never);
    await expect(repo.findEmbeddingsEnabled("t-1")).resolves.toBeNull();
    const sql = (prisma.$queryRaw.mock.calls[0] as unknown[])[0] as { text: string; values: unknown[] };
    expect(sql.text).toMatch(/FROM kb_tenant_settings/);
    expect(sql.values).toEqual(["t-1"]);
    prisma.$queryRaw.mockResolvedValueOnce([{ embeddings_enabled: false }]);
    await expect(repo.findEmbeddingsEnabled("t-1")).resolves.toBe(false);
  });

  it("reads the previous flag under a row lock in the setting transaction (C6 transition)", async () => {
    const tx = { $queryRaw: jest.fn(async () => [{ embeddings_enabled: false }]) };
    await expect(new KbTenantSettingsRepository(fakePrisma() as never).lockEmbeddingsEnabled(tx as never, "t-1")).resolves.toBe(false);
    const sql = (tx.$queryRaw.mock.calls[0] as unknown[])[0] as { text: string; values: unknown[] };
    expect(sql.text.replace(/\s+/g, " ").trim()).toBe("SELECT embeddings_enabled FROM kb_tenant_settings WHERE tenant_id = $1 FOR UPDATE");
    expect(sql.values).toEqual(["t-1"]);
    tx.$queryRaw.mockResolvedValueOnce([]);
    await expect(new KbTenantSettingsRepository(fakePrisma() as never).lockEmbeddingsEnabled(tx as never, "t-1")).resolves.toBeNull();
  });

  it("upserts the flag on the tenant row without touching the budget columns", async () => {
    const prisma = fakePrisma();
    await new KbTenantSettingsRepository(prisma as never).upsertEmbeddingsEnabled(prisma.tx as never, "t-1", false);
    expect(prisma.tx.$executeRaw).toHaveBeenCalledTimes(1);
    const sql = (prisma.tx.$executeRaw.mock.calls[0] as unknown[])[0] as { text: string; values: unknown[] };
    expect(sql.text).toMatch(/INSERT INTO kb_tenant_settings \(tenant_id, embeddings_enabled\)/);
    expect(sql.text).toMatch(/ON CONFLICT \(tenant_id\) DO UPDATE SET embeddings_enabled = EXCLUDED\.embeddings_enabled/);
    expect(sql.text).not.toMatch(/embed_chunks_day|embed_day/);
    expect(sql.values).toEqual(["t-1", false]);
  });

  it("nulls the tenant's vectors in ONE set-based statement scoped by tenant (AC-04)", async () => {
    const prisma = fakePrisma();
    prisma.tx.$executeRaw.mockResolvedValueOnce(7);
    const n = await new KbTenantSettingsRepository(prisma as never).nullTenantVectors(prisma.tx as never, "t-1");
    expect(n).toBe(7);
    expect(prisma.tx.$executeRaw).toHaveBeenCalledTimes(1);
    const sql = (prisma.tx.$executeRaw.mock.calls[0] as unknown[])[0] as { text: string; values: unknown[] };
    const flat = sql.text.replace(/\s+/g, " ").trim();
    expect(flat).toBe(
      "UPDATE kb_chunks SET embedding = NULL, embedding_model = NULL, embedding_dim = NULL, embedded_at = NULL WHERE tenant_id = $1 AND (embedding IS NOT NULL OR embedding_model IS NOT NULL OR embedding_dim IS NOT NULL OR embedded_at IS NOT NULL)",
    );
    expect(sql.values).toEqual(["t-1"]);
  });

  it("runs the transaction on the Prisma client with the given timeout and maxWait", async () => {
    const prisma = fakePrisma();
    const out = await new KbTenantSettingsRepository(prisma as never).transaction(async (tx) => ((tx as unknown) === prisma.tx ? "same" : "other"), {
      timeoutMs: 120_000,
      maxWaitMs: 10_000,
    });
    expect(out).toBe("same");
    expect((prisma.$transaction.mock.calls[0] as unknown[])[1]).toEqual({ timeout: 120_000, maxWait: 10_000 });
  });

  it("sets a transaction-local statement timeout", async () => {
    const prisma = fakePrisma();
    await new KbTenantSettingsRepository(prisma as never).setStatementTimeout(prisma.tx as never, 115_000);
    const sql = (prisma.tx.$executeRaw.mock.calls[0] as unknown[])[0] as { text: string; values: unknown[] };
    expect(sql.text).toMatch(/set_config\('statement_timeout', \$1, true\)/);
    expect(sql.values).toEqual(["115000"]);
  });
});

describe("KbTenantSettingsController", () => {
  it("builds the principal from the request in every handler and passes only the body flag", async () => {
    const p = principal(["projects:manage"]);
    const principals = { fromRequest: jest.fn(async () => p) };
    const service = {
      embeddings: jest.fn(async () => ({ embeddings_enabled: true })),
      updateEmbeddings: jest.fn(async () => ({ embeddings_enabled: false })),
    };
    const controller = new KbTenantSettingsController(principals as never, service as never);
    const req = { user: { userId: "u-1", tenantId: "t-1" } };
    await expect(controller.get(req)).resolves.toEqual({ embeddings_enabled: true });
    await expect(controller.update(req, { enabled: false })).resolves.toEqual({ embeddings_enabled: false });
    expect(principals.fromRequest).toHaveBeenCalledTimes(2);
    expect(service.embeddings).toHaveBeenCalledWith(p);
    expect(service.updateEmbeddings).toHaveBeenCalledWith(p, { enabled: false });
  });
});

describe("PUT /api/kb/settings/embeddings body validation (HTTP stack, global validation pipe)", () => {
  let h: AuthzApp;
  beforeAll(async () => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    h = await buildAuthzApp();
  });
  afterAll(async () => {
    await h.close();
    jest.restoreAllMocks();
  });

  const settingsCalls = () => h.lookups.filter((l) => l.method.startsWith("settings."));

  it.each([
    ["a non-boolean enabled", { enabled: "yes" }],
    ["a missing enabled", {}],
    ["no body", undefined],
  ])("%s answers 400 VALIDATION_FAILED and reaches no repository", async (_label, body) => {
    h.lookups.length = 0;
    const res = await h.call("tenantAdmin", "full", { method: "PUT", path: "/kb/settings/embeddings", body });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("VALIDATION_FAILED");
    expect(settingsCalls()).toEqual([]);
  });

  it("control: a boolean body from a tenant admin reaches the repository with the token tenant", async () => {
    h.lookups.length = 0;
    const res = await h.call("tenantAdmin", "full", { method: "PUT", path: "/kb/settings/embeddings", body: { enabled: false } });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ embeddings_enabled: false });
    expect(settingsCalls().map((l) => l.method)).toEqual(["settings.upsertEmbeddingsEnabled", "settings.nullTenantVectors"]);
    expect(settingsCalls().every((l) => l.tenantId === "tenant-1")).toBe(true);
  });
});
