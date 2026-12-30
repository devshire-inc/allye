import { KbAttachmentQuota } from "../../../../../modules/kb/attachments/attachment-quota.js";
import { KbAttachmentsService, validateUploadRequest } from "../../../../../modules/kb/attachments/attachments.service.js";
import { kbNotFound } from "../../../../../modules/kb/kb.errors.js";
import { KbLimitsConfig } from "../../../../../modules/kb/limits/kb-limits-config.js";
import { FakeAttachmentsRepo, FakeStorage, Trace } from "./fakes.js";
import { gif, HTML, jpeg, pdf, png, SVG, webp } from "./fixtures.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const PAGE = "22222222-2222-4222-8222-222222222222";
const OTHER_PAGE = "33333333-3333-4333-8333-333333333333";
const USER = "user-1";
const caller = { tenantId: TENANT, userId: USER };
const principal = { userId: USER, tenantId: TENANT, teamIds: [], permissions: new Set<string>(), active: true } as never;

/** The optional byte caps as an operator sets them (ALY-342 D-10); without them only the plan limits the files. */
const TENANT_CAP = 5 * 1024 ** 3;
const PERSONAL_CAP = 500 * 1024 ** 2;
const CAPS: Record<string, string> = {
  KB_LIMIT_TENANT_ATTACHMENT_BYTES: String(TENANT_CAP),
  KB_LIMIT_PERSONAL_ATTACHMENT_BYTES: String(PERSONAL_CAP),
};

type PageSpec = { id: string; deletedAt: Date | null; write: boolean; read: boolean; kind: "company" | "personal" | "project"; owner?: string | null };

function setup(pages: PageSpec[] = [{ id: PAGE, deletedAt: null, write: true, read: true, kind: "company" }]) {
  const trace: Trace = { events: [], inTx: false };
  const repo = new FakeAttachmentsRepo(trace);
  const storage = new FakeStorage(trace);
  const resolver = {
    resolveReadable: jest.fn(async (_p: unknown, ref: unknown): Promise<any> => {
      const page = pages.find((p) => p.id === ref);
      if (!page || !page.read) throw kbNotFound();
      return {
        page: { id: page.id, tenantId: TENANT, deletedAt: page.deletedAt },
        space: { descriptor: { kind: page.kind, ownerUserId: page.owner ?? null } },
        capabilities: { read: true, write: page.write, delete: page.write },
      };
    }),
  };
  for (const p of pages) if (p.kind === "personal" && p.owner) repo.personalOwnerOf.set(p.id, p.owner);
  const quota = new KbAttachmentQuota(repo as never, new KbLimitsConfig({ get: (name: string) => CAPS[name] } as never));
  const service = new KbAttachmentsService(resolver as never, repo as never, quota, storage);
  const loadPrincipal = async () => principal;
  const request = (body: Record<string, unknown>, page: string = PAGE) => service.requestUpload(caller, loadPrincipal, page, body);
  const complete = (id: string) => service.complete(caller, loadPrincipal, id);
  return { trace, repo, storage, service, request, complete, resolver };
}

const body = (over: Record<string, unknown> = {}) => ({ filename: "a.png", mime_type: "image/png", size_bytes: png().length, ...over });
const errorOf = async (p: Promise<unknown>) => p.then(() => null, (e) => e);
const bodyOf = (e: any) => e.getResponse();

describe("attachments upload-url (AC-30)", () => {
  it("issues a reservation: pending row, server-built staging key, single-use token, expiry", async () => {
    const { request, repo, storage } = setup();
    const res = await request(body());
    expect(Object.keys(res).sort()).toEqual(["attachment_id", "expires_at", "token", "upload_url"]);
    const row = repo.rows.get(res.attachment_id)!;
    expect(row).toMatchObject({ status: "pending", tenantId: TENANT, pageId: PAGE, mimeType: "image/png", createdBy: USER, storageKey: null });
    expect(row.stagingKey).toBe(`kb/${TENANT}/${PAGE}/staging/${res.attachment_id}`);
    expect(storage.signed).toEqual([row.stagingKey]);
    expect(new Date(res.expires_at).getTime()).toBeGreaterThan(Date.now());
  });

  it("the key never contains the filename; the filename is sanitized in the row", async () => {
    const { request, repo } = setup();
    const res = await request(body({ filename: "../../etc/pass\u0000wd‮.png" }));
    const row = repo.rows.get(res.attachment_id)!;
    expect(row.stagingKey).not.toMatch(/etc|passwd|png/);
    expect(row.filename).toBe("passwd.png");
  });

  it("authorization order: unreadable/unknown -> KB_NOT_FOUND, reader -> KB_FORBIDDEN, trashed -> KB_NOT_FOUND; nothing issued", async () => {
    const pages: PageSpec[] = [
      { id: PAGE, deletedAt: null, write: false, read: true, kind: "company" },
      { id: OTHER_PAGE, deletedAt: new Date(), write: true, read: true, kind: "company" },
      { id: "44444444-4444-4444-8444-444444444444", deletedAt: null, write: false, read: false, kind: "personal", owner: "someone-else" },
    ];
    const { request, repo, storage } = setup(pages);
    expect(bodyOf(await errorOf(request(body(), PAGE))).code).toBe("KB_FORBIDDEN");
    expect(bodyOf(await errorOf(request(body(), OTHER_PAGE))).code).toBe("KB_NOT_FOUND");
    expect(bodyOf(await errorOf(request(body(), "44444444-4444-4444-8444-444444444444"))).code).toBe("KB_NOT_FOUND");
    expect(bodyOf(await errorOf(request(body(), "55555555-5555-4555-8555-555555555555"))).code).toBe("KB_NOT_FOUND");
    // a reader with an invalid body is still forbidden first (authorization precedes validation)
    expect(bodyOf(await errorOf(request({}, PAGE))).code).toBe("KB_FORBIDDEN");
    expect(repo.rows.size).toBe(0);
    expect(storage.signed).toEqual([]);
  });

  it("rejects a disallowed type, bad shapes and an oversize file before issuing anything", async () => {
    const { request, repo, storage } = setup();
    for (const mime of ["image/svg+xml", "text/html", "application/octet-stream", "IMAGE/PNG", "image/png; charset=x"]) {
      expect(bodyOf(await errorOf(request(body({ mime_type: mime })))).details.rule).toBe("attachment.type_not_allowed");
    }
    for (const bad of [{ filename: "" }, { filename: 5 }, { size_bytes: 0 }, { size_bytes: -1 }, { size_bytes: 1.5 }, { size_bytes: "10" }, { mime_type: 7 }]) {
      expect(bodyOf(await errorOf(request(body(bad)))).details.rule).toBe("attachment.invalid_input");
    }
    const big = bodyOf(await errorOf(request(body({ size_bytes: 10 * 1024 * 1024 + 1 }))));
    expect(big).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "attachment_size" } });
    expect(await errorOf(request(body({ mime_type: "application/pdf", size_bytes: 25 * 1024 * 1024 })))).toBeNull();
    expect(bodyOf(await errorOf(request(body({ mime_type: "application/pdf", size_bytes: 25 * 1024 * 1024 + 1 })))).details.limit).toBe("attachment_size");
    expect([...repo.rows.values()].filter((r) => r.mimeType !== "application/pdf")).toHaveLength(0);
    expect(storage.signed).toHaveLength(1);
  });

  it("error bodies never echo the filename or the declared values", async () => {
    const { request } = setup();
    const e = await errorOf(request(body({ filename: "secret-plan.png", mime_type: "text/x-secret" })));
    expect(JSON.stringify(bodyOf(e))).not.toMatch(/secret/);
  });

  it("tenant quota: the declared size that would exceed 5 GiB is refused, one that fits is accepted (pending and ready both count)", async () => {
    const { request, repo } = setup();
    const cap = TENANT_CAP;
    repo.bytesOutsideRows = cap - 100; // other pages, personal spaces included
    expect(await errorOf(request(body({ size_bytes: 100, mime_type: "text/plain" })))).toBeNull(); // exactly the cap
    const e = bodyOf(await errorOf(request(body({ size_bytes: 1, mime_type: "text/plain" }))));
    expect(e).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "tenant_attachment_storage" } });
  });

  it("personal cap applies only to personal pages, to the owner's bytes", async () => {
    const personal: PageSpec = { id: PAGE, deletedAt: null, write: true, read: true, kind: "personal", owner: USER };
    const { request, repo } = setup([personal, { id: OTHER_PAGE, deletedAt: null, write: true, read: true, kind: "company" }]);
    const cap = PERSONAL_CAP;
    // fill the personal space with ready rows of another page of the same personal space
    repo.rows.set("old", {
      id: "old", tenantId: TENANT, pageId: PAGE, status: "ready", mimeType: "text/plain", sizeBytes: cap - 10, width: null, height: null,
      sha256: "a".repeat(64), stagingKey: null, storageKey: "k", tokenExpiresAt: null, expired: false, createdBy: USER, filename: "f",
    });
    const e = bodyOf(await errorOf(request(body({ size_bytes: 11, mime_type: "text/plain" }), PAGE)));
    expect(e).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "personal_attachment_storage" } });
    expect(await errorOf(request(body({ size_bytes: 10, mime_type: "text/plain" }), PAGE))).toBeNull();
    // the same bytes in the company space are fine under the personal cap
    expect(await errorOf(request(body({ size_bytes: 11, mime_type: "text/plain" }), OTHER_PAGE))).toBeNull();
  });

  it("attachments per page: the 51st is refused", async () => {
    const { request, repo } = setup();
    for (let i = 0; i < 50; i++) {
      repo.rows.set(`r${i}`, {
        id: `r${i}`, tenantId: TENANT, pageId: PAGE, status: "ready", mimeType: "text/plain", sizeBytes: 1, width: null, height: null,
        sha256: "a".repeat(64), stagingKey: null, storageKey: "k", tokenExpiresAt: null, expired: false, createdBy: USER, filename: "f",
      });
    }
    expect(bodyOf(await errorOf(request(body()))).details.limit).toBe("attachments_per_page");
  });

  it("lock discipline: lock_timeout, then the tenant lock, then sums and insert; no storage call inside the transaction", async () => {
    const { request, trace } = setup();
    await request(body());
    const events = trace.events;
    expect(events.slice(0, 8)).toEqual(["tx:begin", "lock_timeout", `lock:${TENANT}`, "cleanup", "sum:tenant", "sum:creator", "insert", "tx:end"]);
    expect(events.some((e) => e.endsWith(":IN_TX"))).toBe(false);
    expect(events).toContain("storage:sign");
    expect(events.indexOf("storage:sign")).toBeGreaterThan(events.indexOf("tx:end"));
  });

  it("a lock timeout is 429 contention and nothing is issued", async () => {
    const { request, repo, storage } = setup();
    repo.failLockTimeout = true;
    const e: any = await errorOf(request(body()));
    expect(e.getStatus()).toBe(429);
    expect(bodyOf(e).details.limit).toBe("space_write_contention");
    expect(storage.signed).toEqual([]);
  });

  it("a signing failure removes the reservation (the quota is not held) and answers 503", async () => {
    const { request, repo, storage } = setup();
    storage.failSign = true;
    const e: any = await errorOf(request(body()));
    expect(e.getStatus()).toBe(503);
    expect(repo.rows.size).toBe(0);
  });

  it("rate: the 31st request in a minute is 429 before anything is issued", async () => {
    const { request, repo } = setup();
    for (let i = 0; i < 30; i++) await request(body({ mime_type: "text/plain", size_bytes: 1 }));
    const e: any = await errorOf(request(body({ mime_type: "text/plain", size_bytes: 1 })));
    expect(e.getStatus()).toBe(429);
    expect(bodyOf(e).details.limit).toBe("uploads_per_minute");
    expect(repo.rows.size).toBe(30);
  });

  it("in flight cap per user answers 429", async () => {
    const { service, storage } = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = async () => {
      await gate;
      return principal;
    };
    const first = service.requestUpload(caller, slow, PAGE, body());
    const second = service.requestUpload(caller, slow, PAGE, body());
    const third: any = await errorOf(service.requestUpload(caller, slow, PAGE, body()));
    expect(third.getStatus()).toBe(429);
    release();
    await Promise.all([first, second]);
    expect(storage.signed).toHaveLength(2);
  });
});

describe("validateUploadRequest", () => {
  it("accepts the allowlist at its cap", () => {
    expect(validateUploadRequest({ filename: "x", mime_type: "text/csv", size_bytes: 25 * 1024 * 1024 })).toMatchObject({ mime: "text/csv" });
  });
});

describe("attachments complete (AC-31)", () => {
  async function reserved(content: Uint8Array, over: Record<string, unknown> = {}, s = setup()) {
    const res = await s.request(body({ size_bytes: content.length, ...over }));
    const row = s.repo.rows.get(res.attachment_id)!;
    s.storage.put(row.stagingKey!, content);
    return { ...s, id: res.attachment_id, row };
  }

  it("verifies, writes the verified bytes to the ready key, deletes the staging object and returns the ready attachment", async () => {
    const s = await reserved(png(30, 40));
    const out = await s.complete(s.id);
    expect(out).toMatchObject({ id: s.id, page_id: PAGE, status: "ready", mime_type: "image/png", size_bytes: png(30, 40).length, width: 30, height: 40 });
    expect(out.sha256).toMatch(/^[0-9a-f]{64}$/);
    const ready = `kb/${TENANT}/${PAGE}/ready/${s.id}`;
    expect(s.storage.objects.has(ready)).toBe(true);
    expect(s.storage.objects.has(s.row.stagingKey!)).toBe(false);
    expect(s.repo.rows.get(s.id)).toMatchObject({ status: "ready", storageKey: ready });
    // bounded to the declared size
    expect(s.storage.readLimits).toEqual([png(30, 40).length]);
    // transitions guarded: read, put, conditional update, then staging delete; no storage inside a tx
    expect(s.trace.events.filter((e) => !e.startsWith("tx") && !e.startsWith("lock") && !e.startsWith("sum") && e !== "cleanup" && e !== "insert" && e !== "storage:sign"))
      .toEqual(["storage:read", "storage:put", "markReady", "storage:remove"]);
  });

  describe("ready object content type (AC-32)", () => {
    const typed: Array<[string, () => Uint8Array]> = [
      ["image/png", () => png(5, 6)],
      ["image/jpeg", () => jpeg(5, 6)],
      ["image/webp", () => webp(5, 6)],
      ["image/gif", () => gif(5, 6)],
      ["application/pdf", () => pdf()],
      ["text/plain", () => new TextEncoder().encode("hello")],
      ["text/csv", () => new TextEncoder().encode("a,b\n1,2\n")],
    ];
    it.each(typed)("%s: the ready object carries exactly the verified type, whatever the uploader declared", async (mime, bytes) => {
      const s = await reserved(bytes(), { mime_type: mime });
      // the uploader chose a hostile type for the staging object
      s.storage.put(s.repo.rows.get(s.id)!.stagingKey!, bytes(), "text/html");
      await s.complete(s.id);
      const ready = `kb/${TENANT}/${PAGE}/ready/${s.id}`;
      expect(s.storage.contentTypes.get(ready)).toBe(mime);
      expect(s.storage.putCalls).toEqual([{ key: ready, contentType: mime, cacheControl: "60", length: bytes().length }]);
      expect(s.storage.copiedTo).toEqual([]); // copy() is never used for ready keys
    });

    it("the bytes written are the bytes that were verified (not a re-read of the staging object)", async () => {
      const s = await reserved(png(9, 9));
      await s.complete(s.id);
      const ready = `kb/${TENANT}/${PAGE}/ready/${s.id}`;
      expect(Buffer.from(s.storage.objects.get(ready)!).equals(png(9, 9))).toBe(true);
      expect(s.storage.readLimits).toHaveLength(1);
    });
  });

  it("the verified type comes from the bytes: a PDF is stored as application/pdf with no dimensions", async () => {
    const s = await reserved(pdf(), { mime_type: "application/pdf" });
    expect(await s.complete(s.id)).toMatchObject({ mime_type: "application/pdf", width: null, height: null });
  });

  it.each([
    ["size mismatch (object larger than declared)", () => Buffer.concat([png(), Buffer.alloc(5)]), "png-short", "attachment.size_mismatch"],
    ["size mismatch (object smaller)", () => png().subarray(0, png().length - 3), "png-full", "attachment.size_mismatch"],
    ["type mismatch", () => pdf(), "png-as-pdf", "attachment.type_mismatch"],
    ["SVG disguised as PNG", () => SVG, "svg", "attachment.markup_content"],
    ["HTML disguised as PNG", () => HTML, "html", "attachment.markup_content"],
    ["huge dimensions", () => png(20_000, 20_000), "huge", "attachment.dimensions_exceeded"],
  ])("%s: deletes the object, tombstones the row (kept, counting), KB_INVALID_CONTENT naming the rule", async (_name, make, kind, rule) => {
    const s = setup();
    const content = make();
    // declared size: for the size mismatches the declaration differs from the object
    const declared = kind === "png-short" ? png().length : kind === "png-full" ? png().length : content.length;
    const res = await s.request(body({ size_bytes: declared, mime_type: kind === "png-as-pdf" ? "image/png" : "image/png" }));
    const row = s.repo.rows.get(res.attachment_id)!;
    s.storage.put(row.stagingKey!, content);
    const e: any = await errorOf(s.complete(res.attachment_id));
    expect(bodyOf(e)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule } });
    expect(e.getStatus()).toBe(422);
    // tombstone: the row stays pending with an expired token so it keeps counting for the token lifetime
    expect(s.repo.rows.get(res.attachment_id)).toMatchObject({ status: "pending", expired: true, sizeBytes: declared });
    expect(s.storage.objects.has(row.stagingKey!)).toBe(false);
    expect(s.storage.objects.size).toBe(0);
    // and a second complete never accepts it, even when a stray object reappears
    s.storage.put(row.stagingKey!, png());
    expect(bodyOf(await errorOf(s.complete(res.attachment_id))).details.rule).toBe("attachment.upload_expired");
    expect(s.storage.objects.size).toBe(0);
  });

  it("text with NUL or invalid UTF-8 is deleted; a CSV is accepted", async () => {
    const bad = await reserved(Buffer.from([0x61, 0x00]), { mime_type: "text/plain" });
    expect(bodyOf(await errorOf(bad.complete(bad.id))).details.rule).toBe("attachment.text_encoding");
    expect(bad.repo.rows.get(bad.id)).toMatchObject({ status: "pending", expired: true });
    const good = await reserved(Buffer.from("a,b\n1,2\n"), { mime_type: "text/csv" });
    expect(await good.complete(good.id)).toMatchObject({ status: "ready", mime_type: "text/csv" });
  });

  it("not uploaded yet: KB_INVALID_CONTENT and the row stays so the client can upload and complete", async () => {
    const s = setup();
    const res = await s.request(body());
    const e = await errorOf(s.complete(res.attachment_id));
    expect(bodyOf(e).details.rule).toBe("attachment.not_uploaded");
    expect(s.repo.rows.has(res.attachment_id)).toBe(true);
    s.storage.put(s.repo.rows.get(res.attachment_id)!.stagingKey!, png());
    expect(await s.complete(res.attachment_id)).toMatchObject({ status: "ready" });
  });

  it("re-upload after complete does not change the ready object, and a second complete is idempotent without storage calls", async () => {
    const s = await reserved(png(5, 5));
    const first = await s.complete(s.id);
    const ready = `kb/${TENANT}/${PAGE}/ready/${s.id}`;
    const before = s.storage.objects.get(ready);
    s.storage.put(s.row.stagingKey!, pdf()); // the token is used again (upsert is off in the real adapter; worst case here)
    const calls = s.trace.events.length;
    const second = await s.complete(s.id);
    expect(second).toEqual(first);
    expect(s.storage.objects.get(ready)).toBe(before);
    expect(s.trace.events.length).toBe(calls); // no read, copy or delete
  });

  it("expired token: the objects are deleted, the row stays as a tombstone and a new upload is requested", async () => {
    const s = await reserved(png());
    s.repo.rows.get(s.id)!.expired = true;
    const e = await errorOf(s.complete(s.id));
    expect(bodyOf(e).details.rule).toBe("attachment.upload_expired");
    expect(s.repo.rows.get(s.id)).toMatchObject({ status: "pending", expired: true });
    expect(s.storage.objects.size).toBe(0);
  });

  it("losing the pending -> ready race returns the winner's row and leaves its ready object alone", async () => {
    const s = await reserved(png(5, 5));
    const realMark = s.repo.markReady.bind(s.repo);
    s.repo.markReady = (async (...args: Parameters<typeof realMark>) => {
      await realMark(...args); // the "other" complete wins
      return null; // ours finds the row no longer pending
    }) as never;
    const out = await s.complete(s.id);
    expect(out.status).toBe("ready");
    expect(s.storage.objects.has(`kb/${TENANT}/${PAGE}/ready/${s.id}`)).toBe(true);
  });

  it("the row vanished during verification: the copy is removed and the answer is KB_NOT_FOUND", async () => {
    const s = await reserved(png());
    s.repo.markReady = (async () => {
      s.repo.rows.delete(s.id);
      return null;
    }) as never;
    const e = await errorOf(s.complete(s.id));
    expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
    expect(s.storage.objects.has(`kb/${TENANT}/${PAGE}/ready/${s.id}`)).toBe(false);
  });

  it("a token that expires while the object is verified never becomes ready: the written object is removed and the answer is upload_expired", async () => {
    const s = await reserved(png());
    const realPut = (s.storage as any).doPutVerified.bind(s.storage);
    (s.storage as any).doPutVerified = async (key: string, bytes: Uint8Array, options: unknown) => {
      await realPut(key, bytes, options);
      s.repo.rows.get(s.id)!.expired = true; // the token expired between the check and the update
    };
    const e: any = await errorOf(s.complete(s.id));
    expect(bodyOf(e).details.rule).toBe("attachment.upload_expired");
    expect(s.repo.rows.get(s.id)).toMatchObject({ status: "pending", expired: true });
    expect(s.storage.objects.size).toBe(0); // staging and the just-written ready object
  });

  it("when the staged object cannot be deleted on mismatch the row stays pending as a tombstone (no object without a row)", async () => {
    const s = await reserved(SVG, {});
    s.storage.failRemove = true;
    const e = await errorOf(s.complete(s.id));
    expect(bodyOf(e).details.rule).toBe("attachment.markup_content");
    expect(s.repo.rows.get(s.id)).toMatchObject({ status: "pending", expired: true });
  });

  it("authorization of complete: unknown or malformed id and unreadable page -> KB_NOT_FOUND; reader -> KB_FORBIDDEN; trashed -> KB_NOT_FOUND", async () => {
    const s = await reserved(png());
    expect(bodyOf(await errorOf(s.complete("nope"))).code).toBe("KB_NOT_FOUND");
    expect(bodyOf(await errorOf(s.complete("99999999-9999-4999-8999-999999999999"))).code).toBe("KB_NOT_FOUND");
    const other = { ...caller, tenantId: "other-tenant" };
    const wrongTenant = await errorOf(s.service.complete(other, async () => ({ ...(principal as object), tenantId: "other-tenant" }) as never, s.id));
    expect(bodyOf(wrongTenant).code).toBe("KB_NOT_FOUND");
    s.resolver.resolveReadable.mockResolvedValueOnce({
      page: { id: PAGE, deletedAt: null }, space: { descriptor: { kind: "company" } }, capabilities: { read: true, write: false, delete: false },
    });
    expect(bodyOf(await errorOf(s.complete(s.id))).code).toBe("KB_FORBIDDEN");
    s.resolver.resolveReadable.mockResolvedValueOnce({
      page: { id: PAGE, deletedAt: new Date() }, space: { descriptor: { kind: "company" } }, capabilities: { read: true, write: true, delete: true },
    });
    expect(bodyOf(await errorOf(s.complete(s.id))).code).toBe("KB_NOT_FOUND");
    expect(s.repo.rows.get(s.id)!.status).toBe("pending");
  });

  it("storage unavailable while reading is 503 and keeps the row", async () => {
    const s = await reserved(png());
    s.storage.failRead = true;
    const e: any = await errorOf(s.complete(s.id));
    expect(e.getStatus()).toBe(503);
    expect(s.repo.rows.has(s.id)).toBe(true);
  });

  it("zero-byte staged object is a size mismatch (discarded), not an outage", async () => {
    const s = setup();
    const res = await s.request(body({ size_bytes: 10 }));
    s.storage.put(s.repo.rows.get(res.attachment_id)!.stagingKey!, new Uint8Array(0));
    const e: any = await errorOf(s.complete(res.attachment_id));
    expect(e.getStatus()).toBe(422);
    expect(bodyOf(e).details.rule).toBe("attachment.size_mismatch");
    expect(s.repo.rows.get(res.attachment_id)).toMatchObject({ status: "pending", expired: true });
  });

  describe("retry-safe copy", () => {
    it("a ready object left by a crashed attempt, identical to the verified bytes, is accepted", async () => {
      const s = await reserved(png(7, 8));
      s.storage.put(`kb/${TENANT}/${PAGE}/ready/${s.id}`, png(7, 8)); // copy done, markReady never happened
      const out = await s.complete(s.id);
      expect(out).toMatchObject({ status: "ready", width: 7, height: 8 });
      expect(s.repo.rows.get(s.id)!.status).toBe("ready");
    });

    it("a leftover ready object that differs is removed and the verified copy is made again", async () => {
      const s = await reserved(png(7, 8));
      const readyKey = `kb/${TENANT}/${PAGE}/ready/${s.id}`;
      s.storage.put(readyKey, Buffer.alloc(png(7, 8).length, 7));
      expect(await s.complete(s.id)).toMatchObject({ status: "ready" });
      expect(Buffer.from(s.storage.objects.get(readyKey)!).equals(png(7, 8))).toBe(true);
    });

    it("a transient failure reading the leftover ready object is 503 and never removes it", async () => {
      const s = await reserved(png(7, 8));
      const readyKey = `kb/${TENANT}/${PAGE}/ready/${s.id}`;
      s.storage.put(readyKey, png(7, 8));
      s.storage.failReadKeys = ["/ready/"];
      const e: any = await errorOf(s.complete(s.id));
      expect(e.getStatus()).toBe(503);
      expect(s.storage.objects.has(readyKey)).toBe(true);
      expect(s.repo.rows.get(s.id)!.status).toBe("pending");
    });

    it("a write that keeps failing is 503 and the row stays pending", async () => {
      const s = await reserved(png());
      s.storage.failPut = true;
      const e: any = await errorOf(s.complete(s.id));
      expect(e.getStatus()).toBe(503);
      expect(s.repo.rows.get(s.id)!.status).toBe("pending");
    });

    it("discard removes the derived ready key as well", async () => {
      const s = await reserved(SVG);
      const readyKey = `kb/${TENANT}/${PAGE}/ready/${s.id}`;
      s.storage.put(readyKey, new Uint8Array([1, 2, 3]));
      await errorOf(s.complete(s.id));
      expect(s.storage.objects.has(readyKey)).toBe(false);
    });
  });

  describe("who may complete", () => {
    const asUser = (s: ReturnType<typeof setup>, userId: string, id: string) =>
      s.service.complete({ tenantId: TENANT, userId }, async () => ({ ...(principal as object), userId }) as never, id);
    const caps = (write: boolean, del: boolean) => ({
      page: { id: PAGE, tenantId: TENANT, deletedAt: null }, space: { descriptor: { kind: "company", ownerUserId: null } },
      capabilities: { read: true, write, delete: del },
    });

    it("another writer without manage is KB_FORBIDDEN and nothing is read or changed", async () => {
      const s = await reserved(png());
      s.resolver.resolveReadable.mockResolvedValueOnce(caps(true, false));
      const before = s.trace.events.length;
      expect(bodyOf(await errorOf(asUser(s, "user-2", s.id))).code).toBe("KB_FORBIDDEN");
      expect(s.trace.events.length).toBe(before);
      expect(s.repo.rows.get(s.id)!.status).toBe("pending");
    });

    it("a manager of the space may complete another member's upload; the creator always may", async () => {
      const s = await reserved(png());
      s.resolver.resolveReadable.mockResolvedValueOnce(caps(true, true));
      expect(await asUser(s, "user-2", s.id)).toMatchObject({ status: "ready" });
      const t = await reserved(png());
      expect(await asUser(t, USER, t.id)).toMatchObject({ status: "ready" });
    });

    it("an already ready attachment is returned to any writer (idempotent read of the result)", async () => {
      const s = await reserved(png());
      await s.complete(s.id);
      s.resolver.resolveReadable.mockResolvedValueOnce(caps(true, false));
      expect(await asUser(s, "user-2", s.id)).toMatchObject({ status: "ready" });
    });
  });

  describe("in-flight caps", () => {
    it("a tenant holds at most 2 of the instance slots; the instance holds 3", async () => {
      const s = setup();
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        const res = await s.service.requestUpload({ tenantId: TENANT, userId: `u${i}` }, async () => ({ ...(principal as object), userId: `u${i}` }) as never, PAGE, body());
        ids.push(res.attachment_id);
      }
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const slow = (u: string, tenantId = TENANT) => async () => {
        await gate;
        return { ...(principal as object), userId: u, tenantId } as never;
      };
      const run = (u: string, id: string, tenantId = TENANT) => s.service.complete({ tenantId, userId: u }, slow(u, tenantId), id);
      const first = run("u0", ids[0]);
      const second = run("u1", ids[1]);
      const third: any = await errorOf(run("u2", ids[2]));
      expect(third.getStatus()).toBe(429);
      expect(bodyOf(third).details.limit).toBe("attachment_completes_in_flight");
      // other tenants still get the remaining instance slot, then the instance cap answers
      const other1 = run("o1", ids[3], "tenant-b");
      const other2: any = await errorOf(run("o2", ids[3], "tenant-c"));
      expect(other2.getStatus()).toBe(429);
      release();
      await Promise.allSettled([first, second, other1]);
    });
  });
});

describe("self-cleaning reserve and per-creator pending cap", () => {
  const addRow = (repo: FakeAttachmentsRepo, id: string, over: Record<string, unknown> = {}) =>
    repo.rows.set(id, {
      id, tenantId: TENANT, pageId: PAGE, status: "pending", mimeType: "text/plain", sizeBytes: 10, width: null, height: null,
      sha256: null, stagingKey: `kb/${TENANT}/${PAGE}/staging/${id}`, storageKey: null, tokenExpiresAt: new Date(), expired: true,
      createdBy: USER, filename: "f", ...over,
    } as never);

  it("deletes stale pending rows of the page under the lock, BEFORE the sums, and removes their derived objects after commit", async () => {
    const s = setup();
    addRow(s.repo, "stale-1", { stale: true });
    addRow(s.repo, "stale-2", { stale: true });
    s.storage.put(`kb/${TENANT}/${PAGE}/staging/stale-1`, new Uint8Array([1]));
    s.storage.put(`kb/${TENANT}/${PAGE}/ready/stale-2`, new Uint8Array([1]));
    await s.request(body());
    expect(s.repo.rows.has("stale-1")).toBe(false);
    expect(s.repo.rows.has("stale-2")).toBe(false);
    expect(s.storage.objects.size).toBe(0);
    const e = s.trace.events;
    expect(e.indexOf("cleanup")).toBeGreaterThan(e.indexOf(`lock:${TENANT}`));
    expect(e.indexOf("cleanup")).toBeLessThan(e.indexOf("sum:tenant"));
    expect(e.indexOf("storage:remove")).toBeGreaterThan(e.indexOf("tx:end"));
    expect(e.some((x) => x.endsWith(":IN_TX"))).toBe(false);
  });

  it("the cleanup is tenant wide: a stale row on ANOTHER page of the tenant is cleaned, other tenants never", async () => {
    const OTHER = "66666666-6666-4666-8666-666666666666";
    const s = setup([
      { id: PAGE, deletedAt: null, write: true, read: true, kind: "company" },
      { id: OTHER, deletedAt: null, write: true, read: true, kind: "company" },
    ]);
    addRow(s.repo, "stale-other-page", { stale: true, pageId: OTHER, stagingKey: `kb/${TENANT}/${OTHER}/staging/stale-other-page` });
    addRow(s.repo, "stale-other-tenant", { stale: true, tenantId: "another-tenant" });
    s.storage.put(`kb/${TENANT}/${OTHER}/staging/stale-other-page`, new Uint8Array([1]));
    s.storage.put(`kb/${TENANT}/${OTHER}/ready/stale-other-page`, new Uint8Array([1]));
    await s.request(body());
    expect(s.repo.rows.has("stale-other-page")).toBe(false);
    expect(s.repo.rows.has("stale-other-tenant")).toBe(true);
    expect(s.storage.objects.size).toBe(0); // the derived keys came from the row's own page
  });

  it("the page's own stale rows go first when more than the bound exist", async () => {
    const OTHER = "66666666-6666-4666-8666-666666666666";
    const s = setup([{ id: PAGE, deletedAt: null, write: true, read: true, kind: "company" }]);
    for (let i = 0; i < 20; i++) addRow(s.repo, `o${i}`, { stale: true, pageId: OTHER });
    addRow(s.repo, "mine", { stale: true });
    await s.request(body());
    expect(s.repo.rows.has("mine")).toBe(false);
    expect([...s.repo.rows.keys()].filter((k) => k.startsWith("o"))).toHaveLength(1); // 20 cleaned in total
  });

  it("recent tombstones and live pending rows are NOT cleaned (they may still receive a stray upload)", async () => {
    const s = setup();
    addRow(s.repo, "tomb"); // expired token but younger than the token lifetime
    await s.request(body());
    expect(s.repo.rows.has("tomb")).toBe(true);
  });

  it("the stale rows' bytes are freed before the quota decision", async () => {
    const s = setup();
    s.repo.bytesOutsideRows = 5 * 1024 ** 3 - 5100;
    addRow(s.repo, "stale", { stale: true, sizeBytes: 5000, createdBy: "someone" });
    expect(await errorOf(s.request(body({ mime_type: "text/plain", size_bytes: 5100 })))).toBeNull();
  });

  it("one creator may hold at most 100 MiB of pending bytes (tombstones included); the 101st MiB is refused", async () => {
    const s = setup();
    addRow(s.repo, "t1", { sizeBytes: 60 * 1024 * 1024 });
    addRow(s.repo, "t2", { sizeBytes: 40 * 1024 * 1024 });
    const e = bodyOf(await errorOf(s.request(body({ mime_type: "text/plain", size_bytes: 1 }))));
    expect(e).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "pending_attachment_bytes" } });
    // another member is not affected
    const other = await s.service.requestUpload({ tenantId: TENANT, userId: "u9" }, async () => ({ ...(principal as object), userId: "u9" }) as never, PAGE, body());
    expect(other.attachment_id).toBeTruthy();
  });
});
