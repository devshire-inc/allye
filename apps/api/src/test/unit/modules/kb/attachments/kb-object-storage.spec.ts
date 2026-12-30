import { ConfigService } from "@nestjs/config";
import { KbStorageKeyError, assertKbKey, kbObjectKey, kbPagePrefix } from "../../../../../modules/kb/attachments/kb-object-storage.js";
import { SupabaseKbObjectStorage } from "../../../../../modules/kb/attachments/supabase-kb-object-storage.js";
import { parseBucketName } from "../../../../../modules/kb/attachments/attachment-config.js";
import { FakeStorage, Trace } from "./fakes.js";

const T = "11111111-1111-4111-8111-111111111111";
const P = "22222222-2222-4222-8222-222222222222";
const P2 = "33333333-3333-4333-8333-333333333333";
const A = "44444444-4444-4444-8444-444444444444";
const scope = { tenantId: T, pageId: P };

describe("KbObjectStorage port: prefix asserted before every remove, copy, sign and read (AC-33, D-14)", () => {
  const trace = (): Trace => ({ events: [], inTx: false });

  it("builds keys from ids only, under kb/{tenant}/{page}/", () => {
    expect(kbPagePrefix(scope)).toBe(`kb/${T}/${P}/`);
    expect(kbObjectKey(scope, "staging", A)).toBe(`kb/${T}/${P}/staging/${A}`);
    expect(kbObjectKey(scope, "ready", A)).toBe(`kb/${T}/${P}/ready/${A}`);
    expect(() => kbObjectKey(scope, "ready", "../x")).toThrow(KbStorageKeyError);
    expect(() => kbPagePrefix({ tenantId: "a/b", pageId: P })).toThrow(KbStorageKeyError);
  });

  it.each([
    ["another page of the same tenant", `kb/${T}/${P2}/ready/${A}`],
    ["another tenant", `kb/other/${P}/ready/${A}`],
    ["the legacy bucket layout", `${T}/pages/${P}/${A}.png`],
    ["a traversal", `kb/${T}/${P}/ready/../../${P2}/ready/${A}`],
    ["an unknown area", `kb/${T}/${P}/export/${A}`],
    ["the bare prefix", `kb/${T}/${P}/`],
    ["a nested key", `kb/${T}/${P}/ready/x/${A}`],
    ["empty", ""],
  ])("rejects %s on every operation before touching storage", async (_n, key) => {
    const t = trace();
    const storage = new FakeStorage(t);
    await expect(storage.remove(scope, [kbObjectKey(scope, "ready", A), key])).rejects.toThrow(KbStorageKeyError);
    await expect(storage.createStagingUpload(scope, key)).rejects.toThrow(KbStorageKeyError);
    await expect(storage.readBounded(scope, key, 10)).rejects.toThrow(KbStorageKeyError);
    await expect(storage.createSignedReadUrl(scope, key, 60)).rejects.toThrow(KbStorageKeyError);
    await expect(storage.putVerified(scope, key, new Uint8Array(1), { contentType: "image/png", cacheControl: "60" })).rejects.toThrow(KbStorageKeyError);
    await expect(storage.copy({ scope, key: kbObjectKey(scope, "staging", A) }, { scope, key })).rejects.toThrow(KbStorageKeyError);
    await expect(storage.copy({ scope, key }, { scope, key: kbObjectKey(scope, "ready", A) })).rejects.toThrow(KbStorageKeyError);
    await expect(storage.contentTypeOf(scope, key)).rejects.toThrow(KbStorageKeyError);
    expect(t.events).toEqual([]); // not even the earlier valid key of remove reached storage
  });

  // ALY-97 AC-03 / D-03: the kb-attachments bucket only ever sees server-built, tenant-prefixed keys.
  describe("tenant prefix pinning (ALY-97 D-03)", () => {
    const keyOf = (tenant: string, page: string, tail: string) => `kb/${tenant}/${page}/${tail}`;

    it("a tenant whose id is a prefix of another (abc vs abcd) never matches the other tenant's keys", async () => {
      const abc = { tenantId: "abc", pageId: P };
      const abcd = { tenantId: "abcd", pageId: P };
      const t = trace();
      const storage = new FakeStorage(t);
      expect(kbPagePrefix(abc)).toBe(`kb/abc/${P}/`);
      for (const key of [kbObjectKey(abcd, "ready", A), kbObjectKey(abcd, "staging", A)]) {
        expect(() => assertKbKey(abc, key)).toThrow(KbStorageKeyError);
        await expect(storage.remove(abc, [key])).rejects.toThrow(KbStorageKeyError);
        await expect(storage.createSignedReadUrl(abc, key, 60)).rejects.toThrow(KbStorageKeyError);
      }
      expect(() => assertKbKey(abcd, kbObjectKey(abc, "ready", A))).toThrow(KbStorageKeyError);
      // page id collision inside one tenant (page `p` vs `p1`)
      const p = { tenantId: T, pageId: "p" };
      expect(() => assertKbKey(p, kbObjectKey({ tenantId: T, pageId: "p1" }, "ready", A))).toThrow(KbStorageKeyError);
      expect(t.events).toEqual([]);
    });

    it.each([
      ["a doubled slash after the prefix", keyOf(T, P, `/ready/${A}`)],
      ["a doubled slash between area and id", keyOf(T, P, `ready//${A}`)],
      ["a doubled slash inside the prefix", `kb/${T}//${P}/ready/${A}`],
      ["a doubled leading slash", `//kb/${T}/${P}/ready/${A}`],
      ["a leading slash", `/kb/${T}/${P}/ready/${A}`],
      ["a dot-dot id", keyOf(T, P, "ready/..")],
      ["a dot-dot area", keyOf(T, P, `../ready/${A}`)],
      ["a dot-dot in the tenant segment", `kb/../${T}/${P}/ready/${A}`],
      ["an encoded traversal %2e%2e", keyOf(T, P, "ready/%2e%2e")],
      ["an upper-case encoded traversal %2E%2E", keyOf(T, P, "ready/%2E%2E")],
      ["an encoded slash %2f in the id", keyOf(T, P, `ready%2f${A}`)],
      ["an encoded slash %2F before the id", keyOf(T, P, `ready/%2F${A}`)],
      ["a double-encoded traversal", keyOf(T, P, "ready/%252e%252e")],
      ["a backslash separator", keyOf(T, P, `ready\\${A}`)],
      ["a trailing slash", keyOf(T, P, `ready/${A}/`)],
      ["a query string", keyOf(T, P, `ready/${A}?x=1`)],
      ["a NUL byte", keyOf(T, P, `ready/${A}\u0000`)],
      ["an upper-case area", keyOf(T, P, `READY/${A}`)],
      ["an id longer than 64 chars", keyOf(T, P, `ready/${"a".repeat(65)}`)],
      ["only the kb marker", "kb/"],
      ["a bare slash", "/"],
    ])("assertKbKey rejects %s", (_n, key) => {
      expect(() => assertKbKey(scope, key)).toThrow(KbStorageKeyError);
    });

    it.each([[undefined], [null], [42], [{}], [["a"]]])("assertKbKey rejects the non-string key %j", (key) => {
      expect(() => assertKbKey(scope, key)).toThrow(KbStorageKeyError);
    });

    it("assertKbKey accepts exactly the two server-built shapes of the scope", () => {
      expect(assertKbKey(scope, kbObjectKey(scope, "staging", A))).toBe(`kb/${T}/${P}/staging/${A}`);
      expect(assertKbKey(scope, kbObjectKey(scope, "ready", A))).toBe(`kb/${T}/${P}/ready/${A}`);
    });

    it.each([
      ["empty", ""],
      ["dot-dot", ".."],
      ["dot", "."],
      ["a slash", "a/b"],
      ["a leading slash", "/a"],
      ["a doubled slash", "a//b"],
      ["an encoded traversal", "%2e%2e"],
      ["an encoded slash", "a%2fb"],
      ["a backslash", "a\\b"],
      ["a space", "a b"],
      ["a NUL byte", "a\u0000"],
      ["more than 64 chars", "a".repeat(65)],
    ])("the key builders refuse a tenant, page or attachment id that is %s", (_n, id) => {
      expect(() => kbPagePrefix({ tenantId: id, pageId: P })).toThrow(KbStorageKeyError);
      expect(() => kbPagePrefix({ tenantId: T, pageId: id })).toThrow(KbStorageKeyError);
      expect(() => kbObjectKey(scope, "ready", id)).toThrow(KbStorageKeyError);
      expect(() => kbObjectKey(scope, "staging", id)).toThrow(KbStorageKeyError);
    });

    it("a key built from a hostile filename-like id never reaches the bucket through the adapter", async () => {
      const t = trace();
      const storage = new FakeStorage(t);
      for (const hostile of ["../../x.png", "a/b.png", "%2e%2e%2fx"]) {
        expect(() => kbObjectKey(scope, "staging", hostile)).toThrow(KbStorageKeyError);
      }
      await expect(storage.createStagingUpload(scope, keyOf(T, P, "staging/../ready/x"))).rejects.toThrow(KbStorageKeyError);
      expect(t.events).toEqual([]);
    });
  });

  it("copy asserts each side against its own scope (copy to another page)", async () => {
    const t = trace();
    const storage = new FakeStorage(t);
    storage.put(kbObjectKey(scope, "ready", A), new Uint8Array([1]));
    const target = { tenantId: T, pageId: P2 };
    await storage.copy({ scope, key: kbObjectKey(scope, "ready", A) }, { scope: target, key: kbObjectKey(target, "ready", A) });
    expect(storage.objects.has(kbObjectKey(target, "ready", A))).toBe(true);
    await expect(storage.copy({ scope, key: kbObjectKey(scope, "ready", A) }, { scope: target, key: kbObjectKey(scope, "ready", A) })).rejects.toThrow(
      KbStorageKeyError,
    );
  });

  it("remove of nothing does not call the adapter", async () => {
    const t = trace();
    await new FakeStorage(t).remove(scope, []);
    expect(t.events).toEqual([]);
  });
});

describe("bucket configuration", () => {
  it("defaults to kb-attachments and ignores an invalid name", () => {
    expect(parseBucketName(undefined)).toBe("kb-attachments");
    expect(parseBucketName("my-kb-bucket")).toBe("my-kb-bucket");
    expect(parseBucketName("../x")).toBe("kb-attachments");
    expect(parseBucketName("A")).toBe("kb-attachments");
  });
});

jest.mock("@supabase/supabase-js", () => ({ createClient: jest.fn() }));
import { createClient } from "@supabase/supabase-js";

describe("SupabaseKbObjectStorage adapter", () => {
  const api = {
    createSignedUploadUrl: jest.fn(),
    createSignedUrl: jest.fn(),
    copy: jest.fn(),
    remove: jest.fn(),
    upload: jest.fn(),
  };
  const from = jest.fn(() => api);
  const make = (env: Record<string, string | undefined> = { SUPABASE_URL: "https://s.test", SUPABASE_SERVICE_ROLE_KEY: "k" }) => {
    (createClient as jest.Mock).mockReturnValue({ storage: { from } });
    return new SupabaseKbObjectStorage({ get: (k: string) => env[k] } as unknown as ConfigService);
  };
  const KEY = kbObjectKey(scope, "staging", A);

  beforeEach(() => {
    jest.clearAllMocks();
    from.mockReturnValue(api);
  });

  it("uses the configured bucket, signs the upload WITHOUT upsert and returns url and token", async () => {
    api.createSignedUploadUrl.mockResolvedValue({ data: { signedUrl: "https://s.test/u?token=t", token: "t", path: KEY }, error: null });
    const storage = make({ SUPABASE_URL: "https://s.test", SUPABASE_SERVICE_ROLE_KEY: "k", KB_ATTACHMENTS_BUCKET: "kb-private" });
    await expect(storage.createStagingUpload(scope, KEY)).resolves.toEqual({ url: "https://s.test/u?token=t", token: "t" });
    expect(from).toHaveBeenCalledWith("kb-private");
    expect(api.createSignedUploadUrl).toHaveBeenCalledWith(KEY, { upsert: false });
  });

  it("falls back to the default bucket and fails closed without credentials", async () => {
    api.createSignedUploadUrl.mockResolvedValue({ data: { signedUrl: "u", token: "t" }, error: null });
    await make().createStagingUpload(scope, KEY);
    expect(from).toHaveBeenCalledWith("kb-attachments");
    await expect(make({}).createStagingUpload(scope, KEY)).rejects.toThrow("attachment storage unavailable");
  });

  it("copy and remove pass only asserted keys; errors become an opaque unavailable error", async () => {
    api.copy.mockResolvedValue({ data: {}, error: null });
    api.remove.mockResolvedValue({ data: [], error: null });
    const storage = make();
    const ready = kbObjectKey(scope, "ready", A);
    await storage.copy({ scope, key: KEY }, { scope, key: ready });
    expect(api.copy).toHaveBeenCalledWith(KEY, ready);
    await storage.remove(scope, [KEY, ready]);
    expect(api.remove).toHaveBeenCalledWith([KEY, ready]);
    api.remove.mockResolvedValue({ data: null, error: { message: `failed ${KEY}` } });
    await expect(storage.remove(scope, [KEY])).rejects.toThrow(/^attachment storage unavailable$/);
    await expect(storage.remove(scope, [`kb/${T}/${P2}/ready/${A}`])).rejects.toThrow(KbStorageKeyError);
    expect(api.remove).toHaveBeenCalledTimes(2);
  });

  it("contentTypeOf: asserts the prefix, reads the object info and returns the bare lower case type", async () => {
    const storage = make();
    const ready = kbObjectKey(scope, "ready", A);
    (api as Record<string, jest.Mock>).info = jest.fn().mockResolvedValue({ data: { contentType: "Image/PNG; charset=binary" }, error: null });
    await expect(storage.contentTypeOf(scope, ready)).resolves.toBe("image/png");
    expect((api as Record<string, jest.Mock>).info).toHaveBeenCalledWith(ready);
    await expect(storage.contentTypeOf(scope, `kb/${T}/${P2}/ready/${A}`)).rejects.toThrow(KbStorageKeyError);
    (api as Record<string, jest.Mock>).info.mockResolvedValue({ data: {}, error: null });
    await expect(storage.contentTypeOf(scope, ready)).resolves.toBeNull();
    (api as Record<string, jest.Mock>).info.mockResolvedValue({ data: null, error: { statusCode: "404", message: "Object not found" } });
    await expect(storage.contentTypeOf(scope, ready)).resolves.toBeNull();
    (api as Record<string, jest.Mock>).info.mockResolvedValue({ data: null, error: { statusCode: "500", message: `boom ${ready}` } });
    await expect(storage.contentTypeOf(scope, ready)).rejects.toThrow(/^attachment storage unavailable$/);
  });

  it("putVerified: asserts the prefix, refuses staging keys, writes with the verified type and no upsert", async () => {
    api.upload.mockResolvedValue({ data: { path: "x" }, error: null });
    const storage = make();
    const ready = kbObjectKey(scope, "ready", A);
    const bytes = new Uint8Array([1, 2, 3]);
    await storage.putVerified(scope, ready, bytes, { contentType: "application/pdf", cacheControl: "60" });
    expect(api.upload).toHaveBeenCalledWith(ready, bytes, { contentType: "application/pdf", cacheControl: "60", upsert: false });
    await expect(storage.putVerified(scope, KEY, bytes, { contentType: "image/png", cacheControl: "60" })).rejects.toThrow(KbStorageKeyError);
    await expect(
      storage.putVerified(scope, `kb/${T}/${P2}/ready/${A}`, bytes, { contentType: "image/png", cacheControl: "60" }),
    ).rejects.toThrow(KbStorageKeyError);
    expect(api.upload).toHaveBeenCalledTimes(1);
    api.upload.mockResolvedValue({ data: null, error: { message: `exists ${ready}` } });
    await expect(storage.putVerified(scope, ready, bytes, { contentType: "image/png", cacheControl: "60" })).rejects.toThrow(
      /^attachment storage unavailable$/,
    );
  });

  it("signed read URLs are capped at 60 seconds", async () => {
    api.createSignedUrl.mockResolvedValue({ data: { signedUrl: "https://s.test/r" }, error: null });
    const storage = make();
    await storage.createSignedReadUrl(scope, kbObjectKey(scope, "ready", A), 3600);
    expect(api.createSignedUrl).toHaveBeenCalledWith(kbObjectKey(scope, "ready", A), 60);
  });

  it("signed reads: staging keys are refused, downloadAs reaches the storage as the download name", async () => {
    api.createSignedUrl.mockResolvedValue({ data: { signedUrl: "https://s.test/r" }, error: null });
    const storage = make();
    await expect(storage.createSignedReadUrl(scope, kbObjectKey(scope, "staging", A), 60)).rejects.toThrow(KbStorageKeyError);
    expect(api.createSignedUrl).not.toHaveBeenCalled();
    await storage.createSignedReadUrl(scope, kbObjectKey(scope, "ready", A), 60, { downloadAs: "report.pdf" });
    expect(api.createSignedUrl).toHaveBeenCalledWith(kbObjectKey(scope, "ready", A), 60, { download: "report.pdf" });
  });

  it("signed reads: a non-positive or non-finite lifetime is clamped to 1 (never above 60)", async () => {
    api.createSignedUrl.mockResolvedValue({ data: { signedUrl: "https://s.test/r" }, error: null });
    const storage = make();
    const key = kbObjectKey(scope, "ready", A);
    await storage.createSignedReadUrl(scope, key, 0);
    await storage.createSignedReadUrl(scope, key, Number.NaN);
    await storage.createSignedReadUrl(scope, key, Number.POSITIVE_INFINITY);
    expect(api.createSignedUrl.mock.calls.map((c: unknown[]) => c[1])).toEqual([1, 1, 1]);
  });

  describe("bounded read: never more than declared + 1 byte", () => {
    const realFetch = global.fetch;
    afterEach(() => {
      global.fetch = realFetch;
    });

    function streamOf(chunks: Uint8Array[], onCancel: () => void) {
      let i = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (i >= chunks.length) controller.close();
          else controller.enqueue(chunks[i++]);
        },
        cancel() {
          onCancel();
        },
      });
    }

    it("stops at max + 1, cancels the stream and reports truncated", async () => {
      api.createSignedUrl.mockResolvedValue({ data: { signedUrl: "https://s.test/r" }, error: null });
      let cancelled = false;
      let pulled = 0;
      const chunks = Array.from({ length: 1000 }, () => {
        pulled++;
        return new Uint8Array(1024);
      });
      global.fetch = jest.fn(async () => new Response(streamOf(chunks, () => (cancelled = true)), { status: 200 })) as never;
      const out = await make().readBounded(scope, KEY, 2500);
      expect(out).not.toBeNull();
      expect(out!.truncated).toBe(true);
      expect(out!.bytes.length).toBe(2500);
      expect(cancelled).toBe(true);
      expect(pulled).toBe(1000); // chunks are pre-built; the read stopped long before consuming them
      const init = (global.fetch as jest.Mock).mock.calls[0][1];
      expect(init.headers.Range).toBe("bytes=0-2500"); // max + 1 bytes asked for
      expect(init.redirect).toBe("error");
    });

    it("a zero-byte object (HTTP 416 on the range) is an empty read, not an outage", async () => {
      api.createSignedUrl.mockResolvedValue({ data: { signedUrl: "https://s.test/r" }, error: null });
      global.fetch = jest.fn(async () => new Response("", { status: 416 })) as never;
      const out = await make().readBounded(scope, KEY, 10);
      expect(out).toEqual({ bytes: new Uint8Array(0), truncated: false });
    });

    it("returns the exact bytes when the object has the declared size, and null when missing", async () => {
      api.createSignedUrl.mockResolvedValue({ data: { signedUrl: "https://s.test/r" }, error: null });
      global.fetch = jest.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 206 })) as never;
      const out = await make().readBounded(scope, KEY, 3);
      expect(Array.from(out!.bytes)).toEqual([1, 2, 3]);
      expect(out!.truncated).toBe(false);
      global.fetch = jest.fn(async () => new Response("nf", { status: 404 })) as never;
      await expect(make().readBounded(scope, KEY, 3)).resolves.toBeNull();
      api.createSignedUrl.mockResolvedValue({ data: null, error: { message: "Object not found", statusCode: "404" } });
      await expect(make().readBounded(scope, KEY, 3)).resolves.toBeNull();
    });
  });
});
