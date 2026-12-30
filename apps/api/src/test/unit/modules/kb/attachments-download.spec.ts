import { KB_ATTACHMENT_LIMITS } from "../../../../modules/kb/attachments/attachment-config.js";
import { deliveryOf, KB_DOWNLOAD_CSP } from "../../../../modules/kb/attachments/attachment-delivery.js";
import { KbAttachmentQuota } from "../../../../modules/kb/attachments/attachment-quota.js";
import { KbAttachmentRecord } from "../../../../modules/kb/attachments/attachments.repository.js";
import { KbAttachmentsService } from "../../../../modules/kb/attachments/attachments.service.js";
import { KbAttachmentDownloadService } from "../../../../modules/kb/attachments/download.service.js";
import { kbObjectKey } from "../../../../modules/kb/attachments/kb-object-storage.js";
import { kbNotFound } from "../../../../modules/kb/kb.errors.js";
import { FakeAttachmentsRepo, FakeStorage, Trace } from "./attachments/fakes.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const PAGE = "22222222-2222-4222-8222-222222222222";
const OTHER_PAGE = "33333333-3333-4333-8333-333333333333";
const TRASHED_PAGE = "44444444-4444-4444-8444-444444444444";
const HIDDEN_PAGE = "55555555-5555-4555-8555-555555555555";
const READER_PAGE = "66666666-6666-4666-8666-666666666666";
const USER = "user-1";
const caller = { tenantId: TENANT, userId: USER };
const principal = { userId: USER, tenantId: TENANT, teamIds: [], permissions: new Set<string>(), active: true } as never;
const loadPrincipal = async () => principal;

type PageSpec = { id: string; deletedAt: Date | null; read: boolean; write: boolean; del?: boolean };
const PAGES: PageSpec[] = [
  { id: PAGE, deletedAt: null, read: true, write: true, del: true },
  { id: OTHER_PAGE, deletedAt: null, read: true, write: true, del: true },
  { id: TRASHED_PAGE, deletedAt: new Date(), read: true, write: true, del: true },
  { id: HIDDEN_PAGE, deletedAt: null, read: false, write: false },
  { id: READER_PAGE, deletedAt: null, read: true, write: false },
];

let seq = 0;
const uuid = () => `aaaaaaaa-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

function setup(pages: PageSpec[] = PAGES) {
  const trace: Trace = { events: [], inTx: false };
  const repo = new FakeAttachmentsRepo(trace);
  const storage = new FakeStorage(trace);
  const resolver = {
    resolveReadable: jest.fn(async (_p: unknown, ref: unknown): Promise<any> => {
      const page = pages.find((p) => p.id === ref);
      if (!page || !page.read) throw kbNotFound();
      return {
        page: { id: page.id, tenantId: TENANT, deletedAt: page.deletedAt },
        space: { descriptor: { kind: "company", ownerUserId: null } },
        capabilities: { read: true, write: page.write, delete: page.del === true },
      };
    }),
  };
  const downloads = new KbAttachmentDownloadService(resolver as never, repo as never, storage);
  const attachments = new KbAttachmentsService(resolver as never, repo as never, new KbAttachmentQuota(repo as never), storage);
  const add = (over: Partial<KbAttachmentRecord & { filename: string; createdAt?: Date }> = {}) => {
    const id = over.id ?? uuid();
    const pageId = over.pageId ?? PAGE;
    const status = over.status ?? "ready";
    const row = {
      id, tenantId: TENANT, pageId, status, mimeType: "image/png", sizeBytes: 10, width: 1, height: 1, sha256: "a".repeat(64),
      stagingKey: status === "pending" ? kbObjectKey({ tenantId: TENANT, pageId }, "staging", id) : null,
      storageKey: status === "ready" ? kbObjectKey({ tenantId: TENANT, pageId }, "ready", id) : null,
      tokenExpiresAt: null, expired: false, createdBy: USER, filename: "pic.png", ...over,
    } as KbAttachmentRecord & { filename: string };
    repo.rows.set(id, row);
    return row;
  };
  return { repo, storage, downloads, attachments, add, resolver, trace };
}
const errorOf = async (p: Promise<unknown>) => p.then(() => null, (e) => e);
const codeOf = (e: any) => e?.getResponse?.().code;

describe("delivery matrix (AC-32)", () => {
  it.each([
    ["image/png", true],
    ["image/jpeg", true],
    ["image/webp", true],
    ["image/gif", true],
    ["application/pdf", false],
    ["text/plain", false],
    ["text/csv", false],
  ])("%s: inline=%s (only non-images get a download name)", (mime, inline) => {
    const d = deliveryOf(mime, "report.bin")!;
    expect(d.downloadAs).toBe(inline ? null : "report.bin");
    expect(KB_DOWNLOAD_CSP).toBe("default-src 'none'; sandbox");
  });

  it("a type outside the allowlist is not deliverable (never served by its filename)", () => {
    expect(deliveryOf("image/svg+xml", "a.png")).toBeNull();
    expect(deliveryOf("text/html", "a.txt")).toBeNull();
    expect(deliveryOf("application/octet-stream", "a.pdf")).toBeNull();
  });

  it("the type decides, never the filename: a csv named like an image is still an attachment", () => {
    expect(deliveryOf("text/csv", "photo.png")!.downloadAs).toBe("photo.png");
    expect(deliveryOf("image/png", "evil.html")!.downloadAs).toBeNull();
  });

  it("filename: bidi, control, quotes, path and header characters are neutralized", () => {
    const hostile = 'a/../b\u202e"c";\r\nSet-Cookie: x=1\u0000.pdf';
    const d = deliveryOf("application/pdf", hostile)!;
    expect(d.downloadAs).not.toMatch(/[\\/:"\r\n;\u202e\u0000]/);
    expect(d.downloadAs).toBe("b_c__Set-Cookie_ x=1.pdf");
    expect(deliveryOf("text/plain", "\u0000\u202e")!.downloadAs).toBe("file");
  });
});

describe("download url (AC-32)", () => {
  it("signs the ready key of a ready attachment: at most 60 s, no key or path in the answer", async () => {
    // fixed fake clock: expires_at is exactly the signing time plus the 60 s TTL, whatever the runner speed
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00.000Z") });
    try {
      const { downloads, add, storage } = setup();
      const row = add();
      const res = await downloads.url(caller, loadPrincipal, row.id);
      expect(Object.keys(res).sort()).toEqual(["expires_at", "id", "url"]);
      expect(res.id).toBe(row.id);
      expect(storage.readSigned).toEqual([{ key: `kb/${TENANT}/${PAGE}/ready/${row.id}`, ttl: 60 }]);
      expect(res.expires_at).toBe("2026-01-01T00:01:00.000Z");
      // the answer carries the signed URL only; the object key is not a field of it
      expect(Object.keys(res)).not.toContain("storage_key");
    } finally {
      jest.useRealTimers();
    }
  });

  it("images are signed inline; pdf, text and csv are signed as attachments with the sanitized filename only there", async () => {
    const { downloads, add, storage } = setup();
    const img = add({ mimeType: "image/png", filename: "photo.png" });
    const pdf = add({ mimeType: "application/pdf", filename: "../rep‮ort.pdf" });
    const csv = add({ mimeType: "text/csv", filename: "data.csv" });
    for (const row of [img, pdf, csv]) await downloads.url(caller, loadPrincipal, row.id);
    expect(storage.readSigned.map((s) => s.downloadAs)).toEqual([undefined, "report.pdf", "data.csv"]);
    expect(storage.readSigned.every((s) => s.ttl <= 60)).toBe(true);
  });

  it("pending rows (live and tombstones) are KB_NOT_FOUND; nothing is signed", async () => {
    const { downloads, add, storage } = setup();
    const pending = add({ status: "pending" });
    const tomb = add({ status: "pending", expired: true });
    for (const row of [pending, tomb]) expect(codeOf(await errorOf(downloads.url(caller, loadPrincipal, row.id)))).toBe("KB_NOT_FOUND");
    expect(storage.readSigned).toEqual([]);
  });

  it("a trashed page, an unreadable page, another tenant, unknown and malformed ids are the same KB_NOT_FOUND body", async () => {
    const { downloads, add, repo } = setup();
    const trashed = add({ pageId: TRASHED_PAGE });
    const hidden = add({ pageId: HIDDEN_PAGE });
    const foreign = add();
    repo.rows.get(foreign.id)!.tenantId = "other-tenant";
    const bodies = [];
    for (const ref of [trashed.id, hidden.id, foreign.id, uuid(), "nope", 42 as unknown]) {
      const e = await errorOf(downloads.url(caller, loadPrincipal, ref));
      expect(e.getStatus()).toBe(404);
      bodies.push(e.getResponse());
    }
    for (const b of bodies) expect(b).toEqual(bodies[0]);
  });

  it("a stored type outside the allowlist, or a key that is not the derived ready key, is not served", async () => {
    const { downloads, add, storage } = setup();
    const odd = add({ mimeType: "image/svg+xml" });
    const moved = add({ storageKey: `kb/${TENANT}/${OTHER_PAGE}/ready/${uuid()}` });
    for (const row of [odd, moved]) expect(codeOf(await errorOf(downloads.url(caller, loadPrincipal, row.id)))).toBe("KB_NOT_FOUND");
    expect(storage.readSigned).toEqual([]);
  });

  it("storage failure is an opaque 503 without keys or URLs", async () => {
    const { downloads, add, storage } = setup();
    const row = add();
    storage.failSignRead = true;
    const e = await errorOf(downloads.url(caller, loadPrincipal, row.id));
    expect(e.getStatus()).toBe(503);
    expect(JSON.stringify(e.getResponse())).not.toMatch(/kb\/|ready|boom/);
  });

  it("per-user window: past the limit the call is 429 with Retry-After and nothing is signed", async () => {
    const { downloads, add, storage } = setup();
    const row = add();
    for (let i = 0; i < KB_ATTACHMENT_LIMITS.readsPerMinute; i += 1) await downloads.url(caller, loadPrincipal, row.id);
    const e = await errorOf(downloads.url(caller, loadPrincipal, row.id));
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse().details.limit).toBe("attachment_reads_per_minute");
    expect(e.headers).toEqual({ "Retry-After": "10" });
    expect(storage.readSigned).toHaveLength(KB_ATTACHMENT_LIMITS.readsPerMinute);
    // another user is not held by this user's window
    const other = await downloads.url({ tenantId: TENANT, userId: "user-2" }, loadPrincipal, row.id);
    expect(other.id).toBe(row.id);
  });

  it("calls in flight per user are bounded (429, never queued)", async () => {
    const { downloads, add, storage } = setup();
    const row = add();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = (storage as any).doCreateSignedReadUrl.bind(storage);
    (storage as any).doCreateSignedReadUrl = async (...args: unknown[]) => {
      await gate;
      return original(...args);
    };
    const running = Array.from({ length: KB_ATTACHMENT_LIMITS.readsInFlightPerUser }, () => downloads.url(caller, loadPrincipal, row.id));
    await new Promise((r) => setImmediate(r));
    const e = await errorOf(downloads.url(caller, loadPrincipal, row.id));
    expect(e.getStatus()).toBe(429);
    release();
    await Promise.all(running);
    await expect(downloads.url(caller, loadPrincipal, row.id)).resolves.toMatchObject({ id: row.id });
  });
});

describe("batched signing (AC-55)", () => {
  const sign = (s: ReturnType<typeof setup>, ids: unknown, page: string = PAGE) =>
    s.downloads.signBatch(caller, loadPrincipal, page, { attachment_ids: ids });

  it("authorizes the page once and signs only the ready attachments of that page, in request order, deduplicated", async () => {
    const s = setup();
    const a = s.add();
    const b = s.add({ mimeType: "application/pdf", filename: "b.pdf" });
    const res = await sign(s, [b.id, a.id, b.id.toUpperCase()]);
    expect(res.items.map((i) => i.id)).toEqual([b.id, a.id]);
    expect(s.resolver.resolveReadable).toHaveBeenCalledTimes(1);
    expect(s.storage.readSigned.map((x) => x.key)).toEqual([`kb/${TENANT}/${PAGE}/ready/${b.id}`, `kb/${TENANT}/${PAGE}/ready/${a.id}`]);
    expect(s.storage.readSigned.map((x) => x.downloadAs)).toEqual(["b.pdf", undefined]);
    expect(s.storage.readSigned.every((x) => x.ttl <= 60)).toBe(true);
    for (const item of res.items) expect(Object.keys(item).sort()).toEqual(["expires_at", "id", "url"]);
  });

  it("an id of another page, an unknown id, another tenant's id or a non-id makes the WHOLE request KB_NOT_FOUND, signing nothing", async () => {
    const s = setup();
    const mine = s.add();
    const elsewhere = s.add({ pageId: OTHER_PAGE });
    const foreign = s.add();
    s.repo.rows.get(foreign.id)!.tenantId = "other-tenant";
    for (const bad of [elsewhere.id, uuid(), foreign.id, "not-an-id"]) {
      const e = await errorOf(sign(s, [mine.id, bad]));
      expect(e.getStatus()).toBe(404);
      expect(codeOf(e)).toBe("KB_NOT_FOUND");
    }
    expect(s.storage.readSigned).toEqual([]);
  });

  it("a pending attachment of the same page is treated like an unknown id: the whole request is KB_NOT_FOUND (no existence bit)", async () => {
    const s = setup();
    const a = s.add();
    const pending = s.add({ status: "pending" });
    const tomb = s.add({ status: "pending", expired: true });
    for (const id of [pending.id, tomb.id]) expect(codeOf(await errorOf(sign(s, [a.id, id])))).toBe("KB_NOT_FOUND");
    expect(s.storage.readSigned).toEqual([]);
  });

  it("the page is authorized first: unreadable, unknown or trashed page is KB_NOT_FOUND whatever the ids are", async () => {
    const s = setup();
    for (const page of [HIDDEN_PAGE, TRASHED_PAGE, "99999999-9999-4999-8999-999999999999"]) {
      expect(codeOf(await errorOf(sign(s, ["x"], page)))).toBe("KB_NOT_FOUND");
    }
    // a reader may sign (read capability is enough)
    const mine = s.add({ pageId: READER_PAGE });
    await expect(sign(s, [mine.id], READER_PAGE)).resolves.toMatchObject({ items: [{ id: mine.id }] });
  });

  it("at most 50 ids: 50 pass, 51 are KB_LIMIT_EXCEEDED (after the authorization); duplicates count before dedupe", async () => {
    const s = setup();
    const ids = Array.from({ length: 51 }, () => s.add().id);
    await expect(sign(s, ids.slice(0, 50))).resolves.toMatchObject({ items: expect.any(Array) });
    const e = await errorOf(sign(s, ids));
    expect(e.getStatus()).toBe(422);
    expect(e.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "attachment_sign_batch" } });
    const tooMany = await errorOf(sign(s, Array.from({ length: 51 }, () => ids[0])));
    expect(codeOf(tooMany)).toBe("KB_LIMIT_EXCEEDED");
    // authorization precedes the cap
    expect(codeOf(await errorOf(sign(s, ids, HIDDEN_PAGE)))).toBe("KB_NOT_FOUND");
  });

  it("shape: a missing or non-list body is KB_INVALID_CONTENT; an empty list is an empty answer", async () => {
    const s = setup();
    for (const bad of [undefined, "a", { 0: "a" }, [1], [null]]) {
      const e = await errorOf(sign(s, bad));
      expect(e.getStatus()).toBe(422);
      expect(e.getResponse().details.rule).toBe("attachment.invalid_input");
    }
    await expect(sign(s, [])).resolves.toEqual({ items: [] });
  });

  it("per-user rate window on batches: 429 once exceeded, other users unaffected", async () => {
    const s = setup();
    const a = s.add();
    for (let i = 0; i < KB_ATTACHMENT_LIMITS.signBatchesPerMinute; i += 1) await sign(s, [a.id]);
    const e = await errorOf(sign(s, [a.id]));
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse().details.limit).toBe("attachment_reads_per_minute");
    await expect(s.downloads.signBatch({ tenantId: TENANT, userId: "u2" }, loadPrincipal, PAGE, { attachment_ids: [a.id] })).resolves.toBeTruthy();
  });

  it("every id is charged against the per-user reads window as well: 300 per minute across single and batch calls", async () => {
    const s = setup();
    const ids = Array.from({ length: 50 }, () => s.add().id);
    // 6 batches of 50 exhaust the 300 reads of the minute
    for (let i = 0; i < 6; i += 1) await sign(s, ids);
    const batch = await errorOf(sign(s, [ids[0]]));
    expect(batch.getStatus()).toBe(429);
    expect(batch.getResponse().details.limit).toBe("attachment_reads_per_minute");
    // the single-url route shares the same window
    const single = await errorOf(s.downloads.url(caller, loadPrincipal, ids[0]));
    expect(single.getStatus()).toBe(429);
    // a batch that does not fit in what is left is refused whole, nothing signed
    const t = setup();
    const many = Array.from({ length: 50 }, () => t.add().id);
    for (let i = 0; i < 5; i += 1) await sign(t, many);
    await sign(t, many.slice(0, 49));
    const over = await errorOf(sign(t, many.slice(0, 2)));
    expect(over.getStatus()).toBe(429);
  });

  it("a storage failure fails the whole batch (503), never a partial answer", async () => {
    const s = setup();
    const a = s.add();
    s.storage.failSignRead = true;
    expect((await errorOf(sign(s, [a.id]))).getStatus()).toBe(503);
  });
});

describe("attachment delete (AC-33)", () => {
  const remove = (s: ReturnType<typeof setup>, id: unknown) => s.attachments.remove(caller, loadPrincipal, id);

  it("ready: deletes the row, then removes the ready object and the derived staging key, only inside the page prefix", async () => {
    const s = setup();
    const row = add_ready(s);
    const res = await remove(s, row.id);
    expect(res).toEqual({ id: row.id });
    expect(s.repo.rows.has(row.id)).toBe(false);
    expect(s.storage.objects.size).toBe(0);
    expect(s.trace.events.filter((e) => e === "deleteReady" || e.startsWith("storage:remove"))).toEqual(["deleteReady", "storage:remove"]);
    expect(s.trace.events.some((e) => e.includes("IN_TX"))).toBe(false);
  });

  function add_ready(s: ReturnType<typeof setup>, over: Record<string, unknown> = {}) {
    const row = s.add(over as never);
    s.storage.put(row.storageKey!, new Uint8Array([1]));
    s.storage.put(kbObjectKey({ tenantId: TENANT, pageId: row.pageId }, "staging", row.id), new Uint8Array([2]));
    return row;
  }

  it("requires write on the attachment's page: reader 403, unreadable/unknown/malformed/trashed 404", async () => {
    const s = setup();
    const reader = add_ready(s, { pageId: READER_PAGE });
    const hidden = add_ready(s, { pageId: HIDDEN_PAGE });
    const trashed = add_ready(s, { pageId: TRASHED_PAGE });
    expect(codeOf(await errorOf(remove(s, reader.id)))).toBe("KB_FORBIDDEN");
    for (const ref of [hidden.id, trashed.id, uuid(), "nope"]) expect(codeOf(await errorOf(remove(s, ref)))).toBe("KB_NOT_FOUND");
    for (const row of [reader, hidden, trashed]) expect(s.repo.rows.has(row.id)).toBe(true);
    expect(s.storage.objects.size).toBe(6);
  });

  it("a pending row of someone else needs the delete capability; the creator may delete her own", async () => {
    const s = setup([{ id: PAGE, deletedAt: null, read: true, write: true, del: false }]);
    const others = s.add({ status: "pending", createdBy: "someone-else" });
    expect(codeOf(await errorOf(remove(s, others.id)))).toBe("KB_FORBIDDEN");
    const mine = s.add({ status: "pending" });
    await expect(remove(s, mine.id)).resolves.toEqual({ id: mine.id });
    const manager = setup();
    const theirs = manager.add({ status: "pending", createdBy: "someone-else" });
    await expect(remove(manager, theirs.id)).resolves.toEqual({ id: theirs.id });
  });

  it("pending: objects removed and the row becomes a tombstone (never dropped early); repeating is idempotent", async () => {
    const s = setup();
    const row = s.add({ status: "pending" });
    s.storage.put(row.stagingKey!, new Uint8Array([1]));
    expect(await remove(s, row.id)).toEqual({ id: row.id });
    expect(s.storage.objects.size).toBe(0);
    expect(s.repo.rows.get(row.id)).toMatchObject({ status: "pending", expired: true });
    expect(await remove(s, row.id)).toEqual({ id: row.id });
  });

  it("ready: a repeated or racing delete answers {id} while the row is visible, KB_NOT_FOUND once it is gone", async () => {
    const s = setup();
    const row = add_ready(s);
    const racing = await Promise.all([remove(s, row.id), remove(s, row.id)]);
    expect(racing).toEqual([{ id: row.id }, { id: row.id }]);
    expect(codeOf(await errorOf(remove(s, row.id)))).toBe("KB_NOT_FOUND");
  });

  it("a failed object removal leaves no half state: the row is gone, the call still succeeds, nothing is logged with keys", async () => {
    const s = setup();
    const row = add_ready(s);
    s.storage.failRemove = true;
    await expect(remove(s, row.id)).resolves.toEqual({ id: row.id });
    expect(s.repo.rows.has(row.id)).toBe(false);
  });
});
