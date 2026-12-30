/**
 * Port of the private attachment bucket (ALY-42 D-14, BR-09). Keys are built by the server only,
 * from ids, never from a filename:
 *
 *   kb/{tenant}/{page}/staging/{attachment}   the object the client uploads with the staging token
 *   kb/{tenant}/{page}/ready/{attachment}     the verified copy (the only object ever signed for reads)
 *
 * The prefix `kb/{tenant}/{page}/` (AC-33) is asserted BEFORE every remove, copy and sign, in the
 * base class, so no adapter (and no test fake that extends it) can skip it. A key that is not
 * exactly `<prefix>(staging|ready)/<uuid>` of the given scope is a programming error and throws
 * before any storage call.
 */
export interface KbStorageScope {
  tenantId: string;
  pageId: string;
}

export type KbStorageArea = "staging" | "ready";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** A server-side copy found no source object (it vanished); distinct from an outage of the storage. */
export class KbStorageObjectMissing extends Error {
  constructor() {
    super("attachment storage object missing");
    this.name = "KbStorageObjectMissing";
  }
}

export class KbStorageKeyError extends Error {
  constructor() {
    super("storage key outside the page prefix");
    this.name = "KbStorageKeyError";
  }
}

function assertId(value: string): void {
  if (!ID_PATTERN.test(value)) throw new KbStorageKeyError();
}

export function kbPagePrefix(scope: KbStorageScope): string {
  assertId(scope.tenantId);
  assertId(scope.pageId);
  return `kb/${scope.tenantId}/${scope.pageId}/`;
}

export function kbObjectKey(scope: KbStorageScope, area: KbStorageArea, attachmentId: string): string {
  assertId(attachmentId);
  return `${kbPagePrefix(scope)}${area}/${attachmentId}`;
}

/** Throws unless `key` is exactly a staging or ready key of the scope's page. */
export function assertKbKey(scope: KbStorageScope, key: unknown): string {
  if (typeof key !== "string") throw new KbStorageKeyError();
  const prefix = kbPagePrefix(scope);
  if (!key.startsWith(prefix)) throw new KbStorageKeyError();
  const rest = key.slice(prefix.length).split("/");
  if (rest.length !== 2 || (rest[0] !== "staging" && rest[0] !== "ready") || !ID_PATTERN.test(rest[1] ?? "")) {
    throw new KbStorageKeyError();
  }
  return key;
}

export interface KbSignedUpload {
  url: string;
  token: string;
}

export interface KbBoundedRead {
  bytes: Uint8Array;
  /** The object holds more than `maxBytes` bytes; `bytes` then holds the first `maxBytes`. */
  truncated: boolean;
}

/** Longest life of a signed read URL handed to a client (AC-32). */
export const KB_SIGNED_READ_MAX_TTL_SECONDS = 60;

export interface KbSignedReadOptions {
  /** Serve with `Content-Disposition: attachment` under this sanitized name (non-images). */
  downloadAs?: string;
}

/**
 * Adapters implement the `do*` methods; callers use the public ones, which assert the prefix first.
 */
export abstract class KbObjectStorage {
  /** Single-use upload URL and token of one staging key; the object may not be overwritten (no upsert). */
  async createStagingUpload(scope: KbStorageScope, key: string): Promise<KbSignedUpload> {
    return this.doCreateStagingUpload(assertKbKey(scope, key));
  }

  /**
   * Reads at most `maxBytes` bytes plus ONE probe byte (never more, whatever the object holds);
   * `truncated` tells that the probe byte existed. `null` when the object does not exist.
   */
  async readBounded(scope: KbStorageScope, key: string, maxBytes: number): Promise<KbBoundedRead | null> {
    if (!Number.isInteger(maxBytes) || maxBytes < 0) throw new RangeError("maxBytes");
    return this.doReadBounded(assertKbKey(scope, key), maxBytes);
  }

  /**
   * Server-side copy inside the bucket; the destination must not exist (no overwrite). It keeps the
   * source's metadata (Content-Type included), so the upload completion never uses it (see
   * `putVerified`). It is used ONLY to duplicate verified READY objects (copy to another space,
   * ALY-42.21), whose Content-Type the server wrote with `putVerified`; the caller asserts the
   * copy's type with `contentTypeOf`.
   */
  async copy(from: { scope: KbStorageScope; key: string }, to: { scope: KbStorageScope; key: string }): Promise<void> {
    return this.doCopy(assertKbKey(from.scope, from.key), assertKbKey(to.scope, to.key));
  }

  /**
   * Content-Type metadata of an object (parameters stripped, lower case), `null` when the object does
   * not exist or the adapter cannot tell. Used by the copy to another space to assert that a
   * server-side copy kept the verified type of the ready object it duplicated (ALY-42.21).
   */
  async contentTypeOf(scope: KbStorageScope, key: string): Promise<string | null> {
    const type = await this.doContentTypeOf(assertKbKey(scope, key));
    if (typeof type !== "string") return null;
    const bare = (type.split(";", 1)[0] ?? "").trim().toLowerCase();
    return bare.length > 0 ? bare : null;
  }

  /**
   * Writes the bytes the server VERIFIED to a READY key with the verified Content-Type (AC-32): the
   * ready object never inherits the uploader-controlled type of the staging object (a server-side copy
   * keeps the source metadata and the storage API has no override). The destination must not exist (no
   * overwrite). A staging key is refused. `bytes` are the bytes that passed verification.
   */
  async putVerified(
    scope: KbStorageScope,
    key: string,
    bytes: Uint8Array,
    options: { contentType: string; cacheControl: string },
  ): Promise<void> {
    const checked = assertKbKey(scope, key);
    if (!checked.startsWith(`${kbPagePrefix(scope)}ready/`)) throw new KbStorageKeyError();
    return this.doPutVerified(checked, bytes, options);
  }

  /** Removes the keys (a missing object is not an error). */
  async remove(scope: KbStorageScope, keys: readonly string[]): Promise<void> {
    const checked = keys.map((key) => assertKbKey(scope, key));
    if (checked.length === 0) return;
    await this.doRemove(checked);
  }

  /**
   * Short-lived signed read URL of one READY key (AC-32): the lifetime is capped at
   * `KB_SIGNED_READ_MAX_TTL_SECONDS` whatever the caller asks, and a staging key is refused. With
   * `downloadAs` the storage serves the object as an attachment under that (already sanitized) name.
   */
  async createSignedReadUrl(
    scope: KbStorageScope,
    key: string,
    ttlSeconds: number,
    options: KbSignedReadOptions = {},
  ): Promise<string> {
    const checked = assertKbKey(scope, key);
    if (!checked.startsWith(`${kbPagePrefix(scope)}ready/`)) throw new KbStorageKeyError();
    const ttl = Math.max(1, Math.min(KB_SIGNED_READ_MAX_TTL_SECONDS, Math.floor(Number.isFinite(ttlSeconds) ? ttlSeconds : 1)));
    return this.doCreateSignedReadUrl(checked, ttl, options);
  }

  protected abstract doCreateStagingUpload(key: string): Promise<KbSignedUpload>;
  protected abstract doReadBounded(key: string, maxBytes: number): Promise<KbBoundedRead | null>;
  protected abstract doPutVerified(
    key: string,
    bytes: Uint8Array,
    options: { contentType: string; cacheControl: string },
  ): Promise<void>;
  protected abstract doCopy(from: string, to: string): Promise<void>;
  protected abstract doContentTypeOf(key: string): Promise<string | null>;
  protected abstract doRemove(keys: readonly string[]): Promise<void>;
  protected abstract doCreateSignedReadUrl(key: string, ttlSeconds: number, options: KbSignedReadOptions): Promise<string>;
}
