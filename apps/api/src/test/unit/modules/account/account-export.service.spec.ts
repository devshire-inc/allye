import { Prisma } from "@prisma/client";
import { NotFoundException } from "@nestjs/common";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { AccountRepository } from "../../../../modules/account/account.repository.js";
import {
  AccountExportService,
  EXPORT_BATCH_SIZE,
  EXPORT_URL_TTL_SECONDS,
  exportedPersonalModels,
  exportedTenantModels,
  exportJson,
  hasTenantPath,
  type ExportDocument,
} from "../../../../modules/account/account-export.service.js";
import { getInventory, getInventoryEntry } from "../../../../modules/account/data-inventory.js";
import { StorageService } from "../../../../modules/storage/storage.service.js";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TA = "11111111-1111-4111-8111-111111111111";
const TB = "22222222-2222-4222-8222-222222222222";
const EMAIL_A = "ana.silva@example.com";

type Row = Record<string, unknown>;

/** Fake Prisma: every delegate's findMany returns the rows registered for its model and records the arguments. */
function fakePrisma(options: { rows: Record<string, Row[]>; ownedTenants?: Row[]; otherLiveMembers?: number; identity?: Row | null }) {
  const calls: { model: string; args: any }[] = [];
  const identity = options.identity === undefined ? { id: A, email: EMAIL_A, status: "active" } : options.identity;
  const delegates = new Map<string, unknown>();
  const prisma = new Proxy({} as Record<string, unknown>, {
    get(_target, name: string) {
      if (name === "then") return undefined;
      if (!delegates.has(name)) {
        const model = getInventory().find((e) => e.model.charAt(0).toLowerCase() + e.model.slice(1) === name)?.model ?? name.charAt(0).toUpperCase() + name.slice(1);
        delegates.set(name, {
          findMany: jest.fn(async (args: any) => {
            calls.push({ model, args });
            if (name === "tenant") return options.ownedTenants ?? [];
            const all = options.rows[model] ?? [];
            const start = args.skip && args.cursor ? all.findIndex((r) => r.id === Object.values(args.cursor)[0]) + 1 : (args.skip ?? 0);
            return all.slice(start, start + (args.take ?? all.length));
          }),
          findUnique: jest.fn(async () => identity),
          count: jest.fn(async () => options.otherLiveMembers ?? 0),
        });
      }
      return delegates.get(name);
    },
  });
  return { prisma: prisma as unknown as PrismaService, calls };
}

function build(options: Parameters<typeof fakePrisma>[0], sign?: jest.Mock) {
  const fake = fakePrisma(options);
  const signDownloadUrl = sign ?? jest.fn(async (bucket: string, path: string) => `https://signed.invalid/${bucket}/${path}?t=1`);
  const service = new AccountExportService(fake.prisma, new AccountRepository(), { signDownloadUrl } as unknown as StorageService);
  return { service, signDownloadUrl, ...fake };
}

/** One row per model, carrying every secret and vector column of the inventory with a LEAK value. */
function leakyRows(): Record<string, Row[]> {
  const rows: Record<string, Row[]> = {};
  for (const entry of getInventory()) {
    const leak = Object.fromEntries([...entry.secretColumns, ...entry.vectorColumns].map((c) => [c, "LEAK"]));
    rows[entry.model] = [{ id: `${entry.model}-1`, marker: "kept", ...leak }];
  }
  rows.User = [{ id: A, name: "Ana", email: EMAIL_A, status: "active" }];
  rows.Attachment = [
    { id: "att-1", entity_type: "task", entity_id: "t1", storage_path: `${TA}/task/t1/f.png`, filename: "f.png", mime_type: "image/png", size_bytes: 10, created_at: "2026-01-01" },
  ];
  rows.KbAttachment = [
    { id: "kba-1", page_id: "p1", storage_key: `kb/${TA}/p1/ready/a1`, filename: "d.pdf", mime_type: "application/pdf", size_bytes: 20, created_at: "2026-01-02" },
  ];
  return rows;
}

const deepKeys = (value: unknown, out: Set<string> = new Set()): Set<string> => {
  if (Array.isArray(value)) value.forEach((v) => deepKeys(v, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      deepKeys(v, out);
    }
  }
  return out;
};

describe("AccountExportService (ALY-245.6)", () => {
  let logs: jest.SpyInstance[];
  beforeEach(() => {
    logs = (["logInfo", "logWarn", "logError", "logDebug"] as const).map((m) => jest.spyOn(LoggerService, m).mockImplementation(() => {}));
  });
  afterEach(() => jest.restoreAllMocks());

  const solo = { rows: leakyRows(), ownedTenants: [{ id: TA, name: "Ana", type: "individual" }] };

  it("AC-15: no secret or vector column of the inventory appears, in the select or in the document", async () => {
    const { service, calls } = build(solo);
    const doc = await service.build(A);
    for (const entry of getInventory()) {
      const secret = [...entry.secretColumns, ...entry.vectorColumns];
      for (const call of calls.filter((c) => c.model === entry.model && c.args.select)) {
        for (const column of secret) expect(Object.keys(call.args.select)).not.toContain(column);
      }
      const section = doc.personal[entry.table] ?? doc.tenant[entry.table];
      for (const row of section ?? []) for (const column of secret) expect(row).not.toHaveProperty(column);
    }
    const text = JSON.stringify(doc);
    expect(text).not.toContain("LEAK");
    const keys = deepKeys(doc);
    for (const name of ["api_key_encrypted", "token_hash", "code_hash", "payload_ciphertext", "embedding_v2", "search_vector", "tsv", "csrf_hash", "uid_hash", "id_hash"]) {
      expect(keys.has(name)).toBe(false);
    }
    expect(doc.personal.auth_pats?.[0]).toEqual({ id: "AuthPat-1", marker: "kept" });
    expect(doc.personal.auth_bridge_entry?.[0]).not.toHaveProperty("payload");
  });

  it("the document has the meta, the profile, personal and tenant sections keyed by table", async () => {
    const { service } = build(solo);
    const doc = await service.build(A, new Date("2026-10-26T10:00:00Z"));
    expect(doc.meta).toEqual({ exportedAt: "2026-10-26T10:00:00.000Z", userId: A, version: 1, format: "allye-account-export", tenantIds: [TA] });
    expect(doc.user).toEqual({ id: A, name: "Ana", email: EMAIL_A, status: "active" });
    for (const model of exportedPersonalModels()) expect(doc.personal).toHaveProperty([getInventoryEntry(model)!.table]);
    for (const model of exportedTenantModels()) expect(doc.tenant).toHaveProperty([getInventoryEntry(model)!.table]);
    expect(doc.tenant.tenants).toHaveLength(1);
    expect(doc.personal).not.toHaveProperty("bko_users");
    expect(doc.counts.attachments).toBe(2);
  });

  it("AC-19: every personal query is filtered by the caller and no tenant query names another tenant or user", async () => {
    const { service, calls } = build({ ...solo, rows: { ...leakyRows() } });
    await service.build(A);
    const text = JSON.stringify(calls.map((c) => c.args.where));
    expect(text).not.toContain(B);
    expect(text).not.toContain(TB);
    const personal = new Set(exportedPersonalModels());
    for (const call of calls.filter((c) => personal.has(c.model) && c.args.select)) {
      expect(JSON.stringify(call.args.where)).toContain(call.model === "TenantUserAccessGroup" ? '"in":' : A);
    }
    const tenantModels = new Set(exportedTenantModels());
    for (const call of calls.filter((c) => tenantModels.has(c.model))) {
      expect(JSON.stringify(call.args.where)).toContain(TA);
    }
    expect(JSON.stringify(calls.find((c) => c.model === "Comment")!.args.where)).toContain(`"created_by":"${A}"`);
  });

  it("AC-16: attachments are metadata plus a 60 s signed URL per request, without storage paths or binaries", async () => {
    const { service, signDownloadUrl } = build(solo);
    const doc = await service.build(A);
    expect(signDownloadUrl).toHaveBeenCalledTimes(2);
    expect(signDownloadUrl).toHaveBeenCalledWith("uploads", `${TA}/task/t1/f.png`, EXPORT_URL_TTL_SECONDS);
    expect(signDownloadUrl).toHaveBeenCalledWith("kb", `kb/${TA}/p1/ready/a1`, EXPORT_URL_TTL_SECONDS);
    expect(EXPORT_URL_TTL_SECONDS).toBe(60);
    expect(doc.attachments).toEqual([
      expect.objectContaining({ id: "att-1", source: "attachment", filename: "f.png", mimeType: "image/png", sizeBytes: 10, entityType: "task", entityId: "t1", expiresInSeconds: 60, downloadUrl: expect.stringContaining("https://signed.invalid/uploads/") }),
      expect.objectContaining({ id: "kba-1", source: "kb_attachment", pageId: "p1", expiresInSeconds: 60, downloadUrl: expect.stringContaining("https://signed.invalid/kb/") }),
    ]);
    const text = JSON.stringify(doc.attachments.map(({ downloadUrl: _url, ...metadata }) => metadata));
    expect(text).not.toContain("storage_path");
    expect(text).not.toContain("storage_key");
    expect(text).not.toContain(`${TA}/task`);
    expect(doc.tenant).not.toHaveProperty("attachments");
  });

  it("a failed signature lists the file with a null URL instead of failing the export", async () => {
    const { service } = build(solo, jest.fn().mockResolvedValue(null));
    const doc = await service.build(A);
    expect(doc.attachments.map((a) => a.downloadUrl)).toEqual([null, null]);
  });

  it("AC-18: a tenant with another live member contributes nothing (no tenant content, no attachments, no signing)", async () => {
    const shared = build({ ...solo, otherLiveMembers: 1 });
    const doc = await shared.service.build(A);
    expect(doc.meta.tenantIds).toEqual([]);
    expect(doc.tenant).toEqual({});
    expect(doc.attachments).toEqual([]);
    expect(shared.signDownloadUrl).not.toHaveBeenCalled();
    expect(shared.calls.some((c) => exportedTenantModels().includes(c.model))).toBe(false);
    expect(Object.keys(doc.personal).length).toBeGreaterThan(5);
  });

  it("reads in batches of EXPORT_BATCH_SIZE with a keyset cursor and keeps every row", async () => {
    const memories = Array.from({ length: EXPORT_BATCH_SIZE + 25 }, (_, i) => ({ id: `m-${String(i).padStart(4, "0")}`, title: "t" }));
    const { service, calls } = build({ ...solo, rows: { ...leakyRows(), Memory: memories } });
    const doc = await service.build(A);
    expect(doc.personal.memories).toHaveLength(EXPORT_BATCH_SIZE + 25);
    const pages = calls.filter((c) => c.model === "Memory");
    expect(pages).toHaveLength(2);
    expect(pages.every((p) => p.args.take === EXPORT_BATCH_SIZE)).toBe(true);
    expect(pages[1].args.cursor).toEqual({ id: `m-${String(EXPORT_BATCH_SIZE - 1).padStart(4, "0")}` });
  });

  it("does not use the other user's other-people columns (invitee hash) and drops them", async () => {
    const rows = { ...leakyRows(), InviteInvitation: [{ inviter_user_id: A, invitee_email_hmac: "hmac", created_at: "x" }] };
    const doc = await build({ ...solo, rows }).service.build(A);
    expect(doc.personal.invite_invitations).toEqual([{ inviter_user_id: A, created_at: "x" }]);
  });

  it("404 for a missing or already deleted account, before any data is read", async () => {
    for (const identity of [null, { id: A, email: "deleted-x@deleted.invalid", status: "deleted" }]) {
      const { service, calls } = build({ ...solo, identity });
      await expect(service.open(A)).rejects.toBeInstanceOf(NotFoundException);
      expect(calls.filter((c) => c.args.select && c.model !== "Tenant" && c.model !== "TenantUser")).toHaveLength(0);
    }
  });

  it("open() names the file after the user and the date", async () => {
    const { service } = build(solo);
    const { filename } = await service.open(A, new Date("2026-10-26T10:00:00Z"));
    expect(filename).toBe(`allye-export-${A}-2026-10-26.json`);
  });

  it("logs account_export_built with ids and counts only: never the document or the email", async () => {
    const { service } = build(solo);
    await service.build(A);
    const logged = JSON.stringify(logs.flatMap((s) => s.mock.calls));
    expect(logged).toContain("account_export_built");
    expect(logged).toContain(A);
    expect(logged).not.toContain(EMAIL_A);
    expect(logged).not.toContain("kept");
    expect(logged).not.toContain("LEAK");
  });

  it("BR-09: OAuth provider artifacts are never read nor exported", async () => {
    const { service, calls } = build(solo);
    const doc = await service.build(A);
    expect(exportedPersonalModels()).not.toContain("OAuthProviderArtifact");
    expect(doc.personal).not.toHaveProperty("oauth_provider_artifacts");
    expect(calls.some((c) => c.model === "OAuthProviderArtifact")).toBe(false);
  });

  it("BigInt columns serialize as strings and the document stays valid JSON", async () => {
    const rows = { ...leakyRows(), AgentRun: [{ id: "run-1", last_seq: 9007199254740993n, state: "ended" }] };
    const { service } = build({ ...solo, rows });
    const { stream } = await service.open(A);
    let text = "";
    for await (const chunk of stream) text += chunk.toString();
    const doc = JSON.parse(text) as ExportDocument;
    expect(doc.tenant.agent_runs).toEqual([{ id: "run-1", last_seq: "9007199254740993", state: "ended" }]);
  });

  it("every BigInt / Bytes column of an exported model is covered (Bytes never selected)", async () => {
    const { service, calls } = build(solo);
    await service.build(A);
    const exported = new Set([...exportedPersonalModels(), ...exportedTenantModels(), "User"]);
    for (const model of Prisma.dmmf.datamodel.models.filter((m) => exported.has(m.name))) {
      for (const field of model.fields.filter((f) => f.type === "Bytes")) {
        const entry = getInventoryEntry(model.name)!;
        expect({ model: model.name, field: field.name, omitted: entry.secretColumns.includes(field.name) }).toEqual({ model: model.name, field: field.name, omitted: true });
        for (const call of calls.filter((c) => c.model === model.name && c.args.select)) expect(Object.keys(call.args.select)).not.toContain(field.name);
      }
    }
    expect(exportJson({ n: 1n, d: { toJSON: () => "1.5" } })).toBe('{"n":"1","d":"1.5"}');
  });

  it("the profile and tenant lookups run in open(), so a failure there is a proper error before any stream", async () => {
    const fake = build(solo);
    (fake.prisma as any).tenant.findMany.mockRejectedValueOnce(new Error("db down"));
    await expect(fake.service.open(A)).rejects.toThrow("db down");
  });

  it("registry guard: every exported model is reachable from the caller (user_id, a custom filter, or a tenant path)", () => {
    const models = Prisma.dmmf.datamodel.models;
    for (const model of exportedTenantModels()) expect({ model, ok: hasTenantPath(model) }).toEqual({ model, ok: true });
    const defaultUserKey = new Set(
      exportedPersonalModels().filter((m) => models.find((x) => x.name === m)!.fields.some((f) => f.name === "user_id")),
    );
    const custom = ["TenantUserAccessGroup", "ConversationMessage", "MemoryRelation", "MemorySkillLink", "SkillCorrelation", "InviteCode", "InviteInvitation"];
    for (const model of exportedPersonalModels()) expect({ model, ok: defaultUserKey.has(model) || custom.includes(model) }).toEqual({ model, ok: true });
  });
});
