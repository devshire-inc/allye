import { AttachmentsPurgeContributor, KbAttachmentsPurgeRegistrar } from "../../../../../modules/kb/attachments/attachments-purge.contributor.js";
import { kbObjectKey } from "../../../../../modules/kb/attachments/kb-object-storage.js";
import { PurgeContributorRegistry } from "../../../../../modules/kb/purge/purge-contributor.js";
import { FakeStorage, Trace } from "./fakes.js";

const T = "11111111-1111-4111-8111-111111111111";
const P1 = "22222222-2222-4222-8222-222222222222";
const P2 = "33333333-3333-4333-8333-333333333333";
const A1 = "44444444-4444-4444-8444-444444444444";
const A2 = "55555555-5555-4555-8555-555555555555";

describe("attachments purge contributor (AC-24)", () => {
  const trace = (): Trace => ({ events: [], inTx: false });

  const rowsFor = (storage: FakeStorage) => {
    const s1 = kbObjectKey({ tenantId: T, pageId: P1 }, "staging", A1);
    const r1 = kbObjectKey({ tenantId: T, pageId: P1 }, "ready", A1);
    const r2 = kbObjectKey({ tenantId: T, pageId: P2 }, "ready", A2);
    for (const k of [r1, r2]) storage.put(k, new Uint8Array([1]));
    return { s1, r1, r2 };
  };

  it("deletes the rows in the purge transaction (RETURNING the keys) and removes the objects only after commit", async () => {
    const t = trace();
    const storage = new FakeStorage(t);
    const { r1, r2 } = rowsFor(storage);
    const tx = {
      $queryRaw: jest.fn(async () => [
        { id: A1, tenant_id: T, page_id: P1, staging_key: null, storage_key: r1 },
        { id: A2, tenant_id: T, page_id: P2, staging_key: null, storage_key: r2 },
      ]),
    };
    const c = new AttachmentsPurgeContributor(storage);
    await c.purge(tx as never, [P1, P2]);
    const q: any = (tx.$queryRaw.mock.calls as any[][])[0][0];
    expect(String(q.text ?? q.sql).replace(/\s+/g, " ")).toContain("DELETE FROM kb_attachments WHERE page_id = ANY($1::text[]) RETURNING id, tenant_id, page_id, staging_key, storage_key");
    // inside the transaction nothing touched storage
    expect(t.events).toEqual([]);
    expect(storage.objects.size).toBe(2);

    await c.afterCommit([P1, P2]);
    expect(storage.objects.size).toBe(0);
  });

  it("removes the derived staging key too (a re-upload after completion) and only under each page's own prefix", async () => {
    const t = trace();
    const storage = new FakeStorage(t);
    const { r1 } = rowsFor(storage);
    const staged = kbObjectKey({ tenantId: T, pageId: P1 }, "staging", A1);
    storage.put(staged, new Uint8Array([9]));
    const tx = { $queryRaw: jest.fn(async () => [{ id: A1, tenant_id: T, page_id: P1, staging_key: staged, storage_key: r1 }]) };
    const spy = jest.spyOn(storage, "remove");
    const c = new AttachmentsPurgeContributor(storage);
    await c.purge(tx as never, [P1]);
    await c.afterCommit([P1]);
    expect(storage.objects.has(staged)).toBe(false);
    expect(storage.objects.has(r1)).toBe(false);
    for (const [scope, keys] of spy.mock.calls) {
      for (const key of keys) expect(key.startsWith(`kb/${scope.tenantId}/${scope.pageId}/`)).toBe(true);
    }
  });

  it("an object delete failure is only logged: afterCommit does not throw and the other pages are still handled", async () => {
    const t = trace();
    const storage = new FakeStorage(t);
    const { r1, r2 } = rowsFor(storage);
    const tx = {
      $queryRaw: jest.fn(async () => [
        { id: A1, tenant_id: T, page_id: P1, staging_key: null, storage_key: r1 },
        { id: A2, tenant_id: T, page_id: P2, staging_key: null, storage_key: r2 },
      ]),
    };
    const c = new AttachmentsPurgeContributor(storage);
    await c.purge(tx as never, [P1, P2]);
    storage.failRemove = true;
    await expect(c.afterCommit([P1, P2])).resolves.toBeUndefined();
    storage.failRemove = false;
    await c.afterCommit([P1, P2]); // collected keys were dropped: nothing to retry in memory (operator prefix sweep)
    expect(storage.objects.size).toBe(2);
  });

  it("is idempotent: a page without rows collects nothing, and an empty id list does no query", async () => {
    const storage = new FakeStorage(trace());
    const tx = { $queryRaw: jest.fn(async () => []) };
    const c = new AttachmentsPurgeContributor(storage);
    await c.purge(tx as never, []);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    await c.purge(tx as never, [P1]);
    await expect(c.afterCommit([P1])).resolves.toBeUndefined();
  });

  it("is registered under the name `attachments` on module init, after the built-ins", () => {
    const registry = new PurgeContributorRegistry();
    registry.register({ name: "versions", purge: jest.fn() });
    new KbAttachmentsPurgeRegistrar(registry, new FakeStorage(trace())).onModuleInit();
    expect(registry.list().map((x) => x.name)).toEqual(["versions", "attachments"]);
    expect(registry.list()[1].afterCommit).toBeDefined();
  });

  it("recorded and derived keys are removed in SEPARATE calls; keys failing the prefix assertion are skipped and only counted", async () => {
    const t = trace();
    const storage = new FakeStorage(t);
    const spy = jest.spyOn(storage, "remove");
    const r1 = kbObjectKey({ tenantId: T, pageId: P1 }, "ready", A1);
    storage.put(r1, new Uint8Array([1]));
    const tx = {
      $queryRaw: jest.fn(async () => [
        { id: A1, tenant_id: T, page_id: P1, staging_key: `kb/${T}/${P2}/staging/${A2}`, storage_key: r1 }, // a corrupted recorded key of another page
      ]),
    };
    const c = new AttachmentsPurgeContributor(storage);
    await c.purge(tx as never, [P1]);
    await c.afterCommit([P1]);
    expect(spy).toHaveBeenCalledTimes(2);
    const [recorded, derived] = spy.mock.calls.map((call) => call[1]);
    expect(recorded).toEqual([r1]);
    expect(derived).toEqual([kbObjectKey({ tenantId: T, pageId: P1 }, "staging", A1)]);
    expect(storage.objects.size).toBe(0);
  });

  it("a failing recorded-key call does not stop the derived keys", async () => {
    const t = trace();
    const storage = new FakeStorage(t);
    const r1 = kbObjectKey({ tenantId: T, pageId: P1 }, "ready", A1);
    const staged = kbObjectKey({ tenantId: T, pageId: P1 }, "staging", A1);
    storage.put(r1, new Uint8Array([1]));
    storage.put(staged, new Uint8Array([1]));
    const real = (storage as any).doRemove.bind(storage);
    let calls = 0;
    (storage as any).doRemove = async (keys: string[]) => {
      if (calls++ === 0) throw new Error("boom");
      return real(keys);
    };
    const tx = { $queryRaw: jest.fn(async () => [{ id: A1, tenant_id: T, page_id: P1, staging_key: null, storage_key: r1 }]) };
    const c = new AttachmentsPurgeContributor(storage);
    await c.purge(tx as never, [P1]);
    await expect(c.afterCommit([P1])).resolves.toBeUndefined();
    expect(storage.objects.has(staged)).toBe(false);
    expect(storage.objects.has(r1)).toBe(true);
  });
});
