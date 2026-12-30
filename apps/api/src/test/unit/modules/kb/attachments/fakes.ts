import { randomUUID } from "node:crypto";
import type { KbAttachmentRecord } from "../../../../../modules/kb/attachments/attachments.repository.js";
import { KbBoundedRead, KbObjectStorage, KbSignedUpload, KbStorageObjectMissing } from "../../../../../modules/kb/attachments/kb-object-storage.js";

export interface Trace {
  events: string[];
  inTx: boolean;
}

/** In-memory attachments repository; records lock and storage ordering in `trace`. */
export class FakeAttachmentsRepo {
  rows = new Map<string, KbAttachmentRecord & { filename: string; stale?: boolean }>();
  personalOwnerOf = new Map<string, string>(); // pageId -> owner
  bytesOutsideRows = 0;
  failLockTimeout = false;
  constructor(readonly trace: Trace) {}

  async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    this.trace.inTx = true;
    this.trace.events.push("tx:begin");
    try {
      return await fn({});
    } finally {
      this.trace.inTx = false;
      this.trace.events.push("tx:end");
    }
  }
  async setLockTimeout(): Promise<void> {
    this.trace.events.push("lock_timeout");
  }
  async lockTenantQuota(_tx: unknown, tenantId: string): Promise<void> {
    if (this.failLockTimeout) throw Object.assign(new Error("lock timeout"), { meta: { code: "55P03" } });
    this.trace.events.push(`lock:${tenantId}`);
  }
  async sumTenantBytes(_tx: unknown, tenantId: string): Promise<number> {
    this.trace.events.push("sum:tenant");
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId).reduce((n, r) => n + r.sizeBytes, 0) + this.bytesOutsideRows;
  }
  async sumPersonalBytes(_tx: unknown, tenantId: string, owner: string): Promise<number> {
    this.trace.events.push("sum:personal");
    return [...this.rows.values()]
      .filter((r) => r.tenantId === tenantId && this.personalOwnerOf.get(r.pageId) === owner)
      .reduce((n, r) => n + r.sizeBytes, 0);
  }
  async countPageAttachments(_tx: unknown, tenantId: string, pageId: string): Promise<number> {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId && r.pageId === pageId && (r.status === "ready" || !r.expired)).length;
  }
  async sumCreatorPendingBytes(_tx: unknown, tenantId: string, createdBy: string): Promise<number> {
    this.trace.events.push("sum:creator");
    return [...this.rows.values()]
      .filter((r) => r.tenantId === tenantId && r.createdBy === createdBy && r.status === "pending" && !r.stale)
      .reduce((n, r) => n + r.sizeBytes, 0);
  }
  async deleteStalePending(_tx: unknown, i: { tenantId: string; pageId: string; limit: number }): Promise<Array<{ id: string; pageId: string }>> {
    this.trace.events.push("cleanup");
    const rows = [...this.rows.values()]
      .filter((r) => r.tenantId === i.tenantId && r.status === "pending" && r.stale)
      .sort((a, b) => Number(b.pageId === i.pageId) - Number(a.pageId === i.pageId))
      .slice(0, i.limit);
    for (const r of rows) this.rows.delete(r.id);
    return rows.map((r) => ({ id: r.id, pageId: r.pageId }));
  }
  async tombstonePending(tenantId: string, id: string): Promise<boolean> {
    const r = this.rows.get(id);
    if (!r || r.tenantId !== tenantId || r.status !== "pending") return false;
    r.expired = true;
    this.trace.events.push("tombstone");
    return true;
  }
  async insertPending(_tx: unknown, i: Record<string, any>): Promise<KbAttachmentRecord> {
    this.trace.events.push("insert");
    const row = {
      id: i.id, tenantId: i.tenantId, pageId: i.pageId, status: "pending" as const, mimeType: i.mimeType, sizeBytes: i.sizeBytes,
      width: null, height: null, sha256: null, stagingKey: i.stagingKey, storageKey: null,
      tokenExpiresAt: new Date(Date.now() + i.tokenTtlSeconds * 1000), expired: false, createdBy: i.createdBy, filename: i.filename,
    };
    this.rows.set(row.id, row);
    return row;
  }
  async findById(tenantId: string, id: string): Promise<KbAttachmentRecord | null> {
    const r = this.rows.get(id);
    return r && r.tenantId === tenantId ? { ...r } : null;
  }
  async markReady(tenantId: string, id: string, i: { storageKey: string; sha256: string; width: number | null; height: number | null }) {
    const r = this.rows.get(id);
    if (!r || r.tenantId !== tenantId || r.status !== "pending" || r.expired) return null;
    Object.assign(r, { status: "ready", storageKey: i.storageKey, sha256: i.sha256, width: i.width, height: i.height, tokenExpiresAt: null, expired: false });
    this.trace.events.push("markReady");
    return { ...r };
  }
  async findOfPage(tenantId: string, pageId: string, ids: readonly string[]): Promise<KbAttachmentRecord[]> {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId && r.pageId === pageId && ids.includes(r.id)).map((r) => ({ ...r }));
  }
  async deleteReady(tenantId: string, id: string): Promise<KbAttachmentRecord | null> {
    const r = this.rows.get(id);
    if (!r || r.tenantId !== tenantId || r.status !== "ready") return null;
    this.rows.delete(id);
    this.trace.events.push("deleteReady");
    return { ...r };
  }
  async deletePending(tenantId: string, id: string): Promise<boolean> {
    const r = this.rows.get(id);
    if (!r || r.tenantId !== tenantId || r.status !== "pending") return false;
    this.rows.delete(id);
    this.trace.events.push("deleteRow");
    return true;
  }
}

/** In-memory storage; extends the port so the prefix assertions of the base class are exercised. */
export class FakeStorage extends KbObjectStorage {
  objects = new Map<string, Uint8Array>();
  signed: string[] = [];
  failSign = false;
  failRemove = false;
  failCopy = false;
  failRead = false;
  /** Reads of keys containing one of these fragments throw (e.g. only the ready key). */
  failReadKeys: string[] = [];
  readLimits: number[] = [];
  constructor(private readonly trace: Trace) {
    super();
  }
  /** Content-Type of every object: what the uploader sent for staging objects, what the server wrote for ready ones. */
  contentTypes = new Map<string, string>();
  putCalls: Array<{ key: string; contentType: string; cacheControl: string; length: number }> = [];
  failPut = false;
  copiedTo: string[] = [];
  /** Simulates the client's upload with the staging token (the uploader chooses the Content-Type). */
  put(key: string, bytes: Uint8Array, contentType = "application/octet-stream"): void {
    this.objects.set(key, bytes);
    this.contentTypes.set(key, contentType);
  }
  private note(name: string): void {
    this.trace.events.push(`storage:${name}${this.trace.inTx ? ":IN_TX" : ""}`);
  }
  protected async doCreateStagingUpload(key: string): Promise<KbSignedUpload> {
    this.note("sign");
    if (this.failSign) throw new Error("boom");
    this.signed.push(key);
    return { url: `https://storage.test/upload/${randomUUID()}`, token: `tok-${randomUUID()}` };
  }
  protected async doReadBounded(key: string, maxBytes: number): Promise<KbBoundedRead | null> {
    this.note("read");
    this.readLimits.push(maxBytes);
    if (this.failRead || this.failReadKeys.some((fragment) => key.includes(fragment))) throw new Error("boom");
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    return bytes.length > maxBytes ? { bytes: bytes.subarray(0, maxBytes), truncated: true } : { bytes, truncated: false };
  }
  protected async doPutVerified(key: string, bytes: Uint8Array, options: { contentType: string; cacheControl: string }): Promise<void> {
    this.note("put");
    if (this.failPut) throw new Error("boom");
    if (this.objects.has(key)) throw new Error("exists");
    this.objects.set(key, bytes);
    this.contentTypes.set(key, options.contentType);
    this.putCalls.push({ key, contentType: options.contentType, cacheControl: options.cacheControl, length: bytes.length });
  }
  protected async doCopy(from: string, to: string): Promise<void> {
    this.note("copy");
    if (this.failCopy) throw new Error("boom");
    if (this.objects.has(to)) throw new Error("exists");
    const bytes = this.objects.get(from);
    if (!bytes) throw new KbStorageObjectMissing();
    this.objects.set(to, bytes);
    // like the storage API: a copy keeps the source's metadata
    this.contentTypes.set(to, this.contentTypes.get(from) ?? "application/octet-stream");
    this.copiedTo.push(to);
  }
  /** Test switch: the adapter reports this type for every copied object (simulates a metadata drift). */
  contentTypeOverride: string | null | undefined = undefined;
  protected async doContentTypeOf(key: string): Promise<string | null> {
    this.note("contenttype");
    if (this.contentTypeOverride !== undefined) return this.contentTypeOverride;
    return this.contentTypes.get(key) ?? null;
  }
  protected async doRemove(keys: readonly string[]): Promise<void> {
    this.note("remove");
    if (this.failRemove) throw new Error("boom");
    for (const key of keys) {
      this.objects.delete(key);
      this.contentTypes.delete(key);
    }
  }
  readSigned: Array<{ key: string; ttl: number; downloadAs?: string }> = [];
  failSignRead = false;
  protected async doCreateSignedReadUrl(key: string, ttl: number, options: { downloadAs?: string } = {}): Promise<string> {
    this.note("signread");
    if (this.failSignRead) throw new Error("boom");
    this.readSigned.push({ key, ttl, ...(options.downloadAs !== undefined ? { downloadAs: options.downloadAs } : {}) });
    return `https://storage.test/read/${key}`;
  }
}
