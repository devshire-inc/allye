import http from "node:http";
import https from "node:https";
import { EventEmitter } from "node:events";
import { BlockList, type AddressInfo, type Socket } from "node:net";
import { gzipSync } from "node:zlib";
import {
  SAFE_FETCH_DENIED_IPV4,
  SAFE_FETCH_DENIED_IPV6,
  SafeFetchError,
  createPinnedLookup,
  createSafeFetch,
  isPublicAddress,
  type SafeFetchErrorKind,
} from "../../../../common/security/safe-fetch.js";

/** Production ranges minus 127/8, so the loopback fixtures are reachable. */
function loopbackFixtureBlockList(): BlockList {
  const list = new BlockList();
  for (const [net, prefix] of SAFE_FETCH_DENIED_IPV4) {
    if (net !== "127.0.0.0") list.addSubnet(net, prefix, "ipv4");
  }
  for (const [net, prefix] of SAFE_FETCH_DENIED_IPV6) {
    list.addSubnet(net, prefix, "ipv6");
  }
  // 127.0.0.1 is the fixture; every other loopback address stays denied.
  list.addSubnet("127.0.0.2", 31, "ipv4");
  list.addSubnet("127.0.0.4", 30, "ipv4");
  return list;
}

async function kindOf(promise: Promise<unknown>): Promise<SafeFetchErrorKind> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(SafeFetchError);
    return (err as SafeFetchError).kind;
  }
  throw new Error("expected the fetch to fail");
}

describe("safe-fetch address and host classification (ALY-96.1)", () => {
  const noLookup = jest.fn();
  const defaultFetch = createSafeFetch({ lookup: noLookup });

  beforeEach(() => noLookup.mockReset());

  it.each([
    ["dotted loopback", "http://127.0.0.1/"],
    ["decimal 2130706433", "http://2130706433/"],
    ["hex 0x7f.1", "http://0x7f.1/"],
    ["octal 0177.0.0.1", "http://0177.0.0.1/"],
    ["short 127.1", "http://127.1/"],
    ["0.0.0.0", "http://0.0.0.0/"],
    ["[::1]", "http://[::1]/"],
    ["mapped dotted", "http://[::ffff:127.0.0.1]/"],
    ["mapped hex", "http://[::ffff:7f00:1]/"],
    ["unique local", "http://[fd00::1]/"],
    ["link local v6", "http://[fe80::1]/"],
    ["NAT64", "http://[64:ff9b::a00:1]/"],
    ["NAT64 local-use", "http://[64:ff9b:1::a00:1]/"],
    ["6to4", "http://[2002:a00:1::]/"],
    ["Teredo / protocol assignments", "http://[2001::1]/"],
    ["documentation v6", "http://[2001:db8::1]/"],
    ["unspecified v6", "http://[::]/"],
    ["multicast v6", "http://[ff02::1]/"],
    ["carrier-grade NAT", "http://100.64.0.1/"],
    ["cloud metadata", "http://169.254.169.254/"],
    ["private 10/8", "http://10.1.2.3/"],
    ["private 172.16/12", "http://172.31.255.255/"],
    ["private 192.168/16", "http://192.168.0.1/"],
    ["benchmark 198.18/15", "http://198.19.0.1/"],
    ["multicast v4", "http://224.0.0.1/"],
    ["broadcast", "http://255.255.255.255/"],
  ])("blocks %s before any lookup or connection", async (_label, url) => {
    expect(await kindOf(defaultFetch(url))).toBe("blocked");
    expect(noLookup).not.toHaveBeenCalled();
  });

  it.each([
    ["ftp scheme", "ftp://example.com/"],
    ["file scheme", "file:///etc/passwd"],
    ["userinfo", "http://user:pw@example.com/"],
    ["percent in host", "http://exa%25mple.com/"],
    ["not a URL", "not a url"],
  ])("rejects %s", async (_label, url) => {
    expect(await kindOf(defaultFetch(url))).toBe("blocked");
    expect(noLookup).not.toHaveBeenCalled();
  });

  it.each(["localhost", "localhost."])(
    "sends %s through DNS and blocks the resolved loopback",
    async (host) => {
      noLookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
      expect(await kindOf(defaultFetch(`http://${host}/`))).toBe("blocked");
      expect(noLookup).toHaveBeenCalledWith(host);
    },
  );

  it("blocks a hostname that resolves to a private address", async () => {
    noLookup.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
    expect(await kindOf(defaultFetch("http://internal.example/"))).toBe("blocked");
  });

  it("blocks a hostname returning one public and one private address", async () => {
    noLookup.mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
      { address: "192.168.1.10", family: 4 },
    ]);
    expect(await kindOf(defaultFetch("http://mixed.example/"))).toBe("blocked");
  });

  it("fails with dns when the resolver returns no address or throws", async () => {
    noLookup.mockResolvedValueOnce([]);
    expect(await kindOf(defaultFetch("http://empty.example/"))).toBe("dns");
    noLookup.mockRejectedValueOnce(new Error("ENOTFOUND"));
    expect(await kindOf(defaultFetch("http://gone.example/"))).toBe("dns");
  });

  it("never puts the URL, address or status in the error message", async () => {
    noLookup.mockResolvedValue([{ address: "10.9.9.9", family: 4 }]);
    const err = await defaultFetch("http://secret-host.example/x?y=1").catch((e) => e);
    expect(err.message).toBe("safe_fetch.blocked");
    expect(err.message).not.toMatch(/secret-host|10\.9\.9\.9/);
  });

  describe("isPublicAddress with the production list", () => {
    it.each([
      "93.184.216.34",
      "8.8.8.8",
      "100.63.255.255",
      "172.32.0.1",
      "2606:4700:4700::1111",
      "2a00:1450:4001::200e",
      "::ffff:8.8.8.8",
      "::ffff:808:808",
    ])("allows public %s", (address) => {
      expect(isPublicAddress(address)).toBe(true);
    });

    it.each([
      "127.0.0.1",
      "0.0.0.1",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "198.51.100.1",
      "203.0.113.1",
      "240.0.0.1",
      "::",
      "::1",
      "::7f00:1",
      "fec0::1",
      "3fff::1",
      "2001:1::1",
      "::ffff:10.0.0.1",
      "::ffff:a00:1",
      "fe80::1%eth0",
      "garbage",
    ])("denies %s", (address) => {
      expect(isPublicAddress(address)).toBe(false);
    });
  });

  describe("pinned lookup hook", () => {
    const set = [
      { address: "93.184.216.34", family: 4 as const },
      { address: "2606:4700:4700::1111", family: 6 as const },
    ];

    it("returns every validated address when options.all is set", () => {
      const cb = jest.fn();
      createPinnedLookup(set)("ignored.example", { all: true }, cb);
      expect(cb).toHaveBeenCalledWith(null, set);
    });

    it("returns one validated address without options.all", () => {
      const cb = jest.fn();
      createPinnedLookup(set)("ignored.example", {}, cb);
      expect(cb).toHaveBeenCalledWith(null, "93.184.216.34", 4);
    });

    it("honors a family filter and errors when nothing matches", () => {
      const cb = jest.fn();
      createPinnedLookup(set)("x", { family: 6, all: true }, cb);
      expect(cb).toHaveBeenCalledWith(null, [set[1]]);
      const miss = jest.fn();
      createPinnedLookup([set[0]])("x", { family: 6, all: true }, miss);
      expect(miss.mock.calls[0][0]).toMatchObject({ code: "ENOTFOUND" });
    });
  });
});

describe("safe-fetch pinned connect (ALY-96.1, loopback fixture)", () => {
  let server: http.Server;
  let port: number;
  let hostHeaders: (string | undefined)[];

  beforeEach(async () => {
    hostHeaders = [];
    server = http.createServer((req, res) => {
      hostHeaders.push(req.headers.host);
      res.end("pinned-ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  it.each([true, false])(
    "resolves once per hop and connects to the validated address (autoSelectFamily=%s)",
    async (autoSelectFamily) => {
      const lookup = jest
        .fn()
        .mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
      const fetchText = createSafeFetch({
        lookup,
        blockList: loopbackFixtureBlockList(),
        httpAgent: new http.Agent({ autoSelectFamily }),
      });
      await expect(fetchText(`http://pin.test:${port}/`)).resolves.toBe("pinned-ok");
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(hostHeaders).toEqual([`pin.test:${port}`]);
    },
  );

  it("sends its requests through the dedicated agents", async () => {
    const agent = new http.Agent();
    const addRequest = jest.spyOn(agent, "createConnection");
    const fetchText = createSafeFetch({
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      blockList: loopbackFixtureBlockList(),
      httpAgent: agent,
    });
    await fetchText(`http://agent.test:${port}/`);
    expect(addRequest).toHaveBeenCalledTimes(1);
  });
});

describe("safe-fetch redirects, size and time caps (ALY-96.2, loopback fixtures)", () => {
  let server: http.Server;
  let base: string;
  let hits: string[];
  let sockets: Set<Socket>;
  let socketCloses: Promise<void>[];
  let routes: Record<string, http.RequestListener>;

  const fixtureFetch = (overrides = {}) =>
    createSafeFetch({
      blockList: loopbackFixtureBlockList(),
      deadlineMs: 2000,
      maxBytes: 1024,
      ...overrides,
    });

  const allSocketsClosed = () => Promise.all(socketCloses);

  beforeEach(async () => {
    hits = [];
    sockets = new Set();
    socketCloses = [];
    routes = {};
    server = http.createServer((req, res) => {
      hits.push(req.url ?? "");
      const handler = routes[(req.url ?? "").split("?")[0]];
      if (handler) return handler(req, res);
      res.statusCode = 404;
      res.end();
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socketCloses.push(new Promise<void>((r) => socket.once("close", () => r())));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    jest.restoreAllMocks();
  });

  const redirectTo = (location: string | undefined, status = 302): http.RequestListener =>
    (_req, res) => {
      res.statusCode = status;
      if (location !== undefined) res.setHeader("Location", location);
      res.end("redirect body that must not be read");
    };

  it("returns the body of a 2xx response decoded as UTF-8", async () => {
    routes["/ok"] = (_req, res) => res.end("olá ✓");
    await expect(fixtureFetch()(`${base}/ok`)).resolves.toBe("olá ✓");
  });

  it("sends GET with fixed headers and no cookies or caller headers", async () => {
    let seen: http.IncomingHttpHeaders = {};
    let method = "";
    routes["/h"] = (req, res) => {
      seen = req.headers;
      method = req.method ?? "";
      res.end("x");
    };
    await fixtureFetch()(`${base}/h`);
    expect(method).toBe("GET");
    expect(seen["accept-encoding"]).toBe("identity");
    expect(seen["user-agent"]).toMatch(/^Allye-SafeFetch/);
    expect(seen.cookie).toBeUndefined();
    expect(seen.authorization).toBeUndefined();
  });

  it("sends per-call headers on the first hop only and never on a redirect hop", async () => {
    const seen: Record<string, http.IncomingHttpHeaders> = {};
    routes["/start"] = (req, res) => {
      seen.start = req.headers;
      redirectTo("/end")(req, res);
    };
    routes["/end"] = (req, res) => {
      seen.end = req.headers;
      res.end("ok");
    };
    await fixtureFetch()(`${base}/start`, {
      headers: { Authorization: "Bearer secret-token", Accept: "application/vnd.github+json" },
    });
    expect(seen.start.authorization).toBe("Bearer secret-token");
    expect(seen.start.accept).toBe("application/vnd.github+json");
    expect(seen.end.authorization).toBeUndefined();
    expect(seen.end.accept).toBe("*/*");
  });

  it("does not let per-call headers override the pinned transport headers", async () => {
    let seen: http.IncomingHttpHeaders = {};
    routes["/h"] = (req, res) => {
      seen = req.headers;
      res.end("x");
    };
    await fixtureFetch()(`${base}/h`, {
      headers: { "Accept-Encoding": "gzip", "User-Agent": "evil", Host: "evil.example", Cookie: "a=b" } as never,
    });
    expect(seen["accept-encoding"]).toBe("identity");
    expect(seen["user-agent"]).toMatch(/^Allye-SafeFetch/);
    expect(seen.cookie).toBeUndefined();
  });

  it.each([301, 302, 303, 307, 308])("follows a %i redirect", async (status) => {
    routes["/start"] = redirectTo("/end", status);
    routes["/end"] = (_req, res) => res.end("landed");
    await expect(fixtureFetch()(`${base}/start`)).resolves.toBe("landed");
  });

  it("resolves a relative Location against the current URL", async () => {
    routes["/dir/start"] = redirectTo("sibling");
    routes["/dir/sibling"] = (_req, res) => res.end("rel-ok");
    await expect(fixtureFetch()(`${base}/dir/start`)).resolves.toBe("rel-ok");
  });

  it.each([
    "http://127.0.0.2/",
    "http://10.0.0.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://100.64.0.1/",
    "http://0.0.0.0/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[64:ff9b::a00:1]/",
    "http://user:pw@example.com/",
    "ftp://example.com/",
    "file:///etc/passwd",
  ])("re-validates redirect target %s on hop 1", async (target) => {
    routes["/r"] = redirectTo(target);
    expect(await kindOf(fixtureFetch()(`${base}/r`))).toBe("blocked");
    expect(hits).toEqual(["/r"]);
  });

  it("re-validates a hostname redirect target through the resolver on every hop", async () => {
    const lookup = jest.fn(async (host: string) =>
      host === "internal.test"
        ? [{ address: "10.0.0.9", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }],
    );
    routes["/r"] = redirectTo(`http://internal.test:${base.split(":")[2]}/`);
    expect(await kindOf(fixtureFetch({ lookup })(`http://pub.test:${base.split(":")[2]}/r`))).toBe(
      "blocked",
    );
    expect(lookup.mock.calls.map((c) => c[0])).toEqual(["pub.test", "internal.test"]);
    expect(hits).toEqual(["/r"]);
  });

  it.each([
    ["hop 2", ["/r0", "/r1"]],
    ["hop 3", ["/r0", "/r1", "/r2"]],
  ])("blocks a private target reached on %s", async (_label, all) => {
    all.forEach((path, i) => {
      routes[path] =
        i < all.length - 1 ? redirectTo(all[i + 1]) : redirectTo("http://10.0.0.1/");
    });
    expect(await kindOf(fixtureFetch()(`${base}/r0`))).toBe("blocked");
    expect(hits).toEqual(all);
  });

  it("follows exactly three hops and fails on a fourth", async () => {
    routes["/r0"] = redirectTo("/r1");
    routes["/r1"] = redirectTo("/r2");
    routes["/r2"] = redirectTo("/r3");
    routes["/r3"] = (_req, res) => res.end("three-hops");
    await expect(fixtureFetch()(`${base}/r0`)).resolves.toBe("three-hops");

    hits.length = 0;
    routes["/r3"] = redirectTo("/r4");
    routes["/r4"] = (_req, res) => res.end("never");
    expect(await kindOf(fixtureFetch()(`${base}/r0`))).toBe("redirect");
    expect(hits).toEqual(["/r0", "/r1", "/r2", "/r3"]);
  });

  it("fails any redirect when redirects are disabled", async () => {
    routes["/r"] = redirectTo("/ok");
    routes["/ok"] = (_req, res) => res.end("ok");
    expect(await kindOf(fixtureFetch()(`${base}/r`, { followRedirects: false }))).toBe(
      "redirect",
    );
    expect(hits).toEqual(["/r"]);
  });

  it.each([
    ["missing Location", undefined],
    ["empty Location", ""],
    ["invalid Location", "http://"],
  ])("rejects a redirect with a %s", async (_label, location) => {
    routes["/r"] = redirectTo(location);
    expect(await kindOf(fixtureFetch()(`${base}/r`))).toBe("redirect");
  });

  it("refuses an https to http downgrade", async () => {
    const fakeRequest = jest.spyOn(https, "request").mockImplementation(((
      _opts: unknown,
    ) => {
      const req = new EventEmitter() as EventEmitter & {
        end: () => void;
        destroy: () => void;
      };
      req.destroy = jest.fn();
      req.end = () => {
        const res = new EventEmitter() as EventEmitter & {
          statusCode: number;
          headers: Record<string, string>;
          destroy: () => void;
        };
        res.statusCode = 302;
        res.headers = { location: "http://93.184.216.34/downgraded" };
        res.destroy = jest.fn();
        setImmediate(() => req.emit("response", res));
      };
      return req;
    }) as unknown as typeof https.request);
    const httpRequest = jest.spyOn(http, "request");
    expect(await kindOf(createSafeFetch()("https://93.184.216.34/start"))).toBe("redirect");
    expect(fakeRequest).toHaveBeenCalledTimes(1);
    expect(httpRequest).not.toHaveBeenCalled();
  });

  it("maps a non-2xx status to the status kind", async () => {
    routes["/missing"] = (_req, res) => {
      res.statusCode = 500;
      res.end("secret upstream body");
    };
    const err = await fixtureFetch()(`${base}/missing`).catch((e) => e);
    expect(err.kind).toBe("status");
    expect(err.message).not.toMatch(/500|secret/);
  });

  it("aborts a chunked body over the cap with no Content-Length and releases the socket", async () => {
    routes["/big"] = (_req, res) => {
      res.write("a".repeat(600));
      res.write("b".repeat(600));
      res.write("c".repeat(600));
    };
    expect(await kindOf(fixtureFetch()(`${base}/big`))).toBe("size");
    await allSocketsClosed();
  });

  it("rejects a declared Content-Length over the cap without reading the body", async () => {
    routes["/declared"] = (_req, res) => {
      res.setHeader("Content-Length", "999999");
      res.write("a");
    };
    expect(await kindOf(fixtureFetch()(`${base}/declared`))).toBe("size");
    await allSocketsClosed();
  });

  it("aborts an endless body once the cap is exceeded", async () => {
    let timer: NodeJS.Timeout;
    routes["/endless"] = (_req, res) => {
      timer = setInterval(() => res.write("x".repeat(512)), 5);
      res.on("close", () => clearInterval(timer));
    };
    expect(await kindOf(fixtureFetch()(`${base}/endless`))).toBe("size");
    await allSocketsClosed();
  });

  it("rejects a gzip Content-Encoding without decompressing", async () => {
    routes["/gz"] = (_req, res) => {
      res.setHeader("Content-Encoding", "gzip");
      res.end(gzipSync("compressed"));
    };
    expect(await kindOf(fixtureFetch()(`${base}/gz`))).toBe("encoding");
    await allSocketsClosed();
  });

  it("accepts an explicit identity Content-Encoding", async () => {
    routes["/id"] = (_req, res) => {
      res.setHeader("Content-Encoding", "identity");
      res.end("plain");
    };
    await expect(fixtureFetch()(`${base}/id`)).resolves.toBe("plain");
  });

  it("times out a slow-drip body against one deadline and releases the socket", async () => {
    routes["/drip"] = (_req, res) => {
      const t = setInterval(() => res.write("."), 20);
      res.on("close", () => clearInterval(t));
    };
    // The drip never ends: reaching "timeout" at all proves the single deadline cut it (the test timeout bounds a miss).
    expect(await kindOf(fixtureFetch({ deadlineMs: 150 })(`${base}/drip`))).toBe("timeout");
    await allSocketsClosed();
  }, 10_000);

  it("counts redirect hops against the same deadline", async () => {
    routes["/slow1"] = (_req, res) => setTimeout(() => redirectTo("/slow2")(_req, res), 80);
    routes["/slow2"] = (_req, res) => setTimeout(() => redirectTo("/slow3")(_req, res), 80);
    routes["/slow3"] = (_req, res) => res.end("too late");
    expect(await kindOf(fixtureFetch({ deadlineMs: 150 })(`${base}/slow1`))).toBe("timeout");
    await allSocketsClosed();
  });

  it("times out while resolving and opens no connection", async () => {
    const lookup = jest.fn(() => new Promise<never>(() => undefined));
    expect(await kindOf(fixtureFetch({ lookup, deadlineMs: 100 })("http://slow-dns.test/"))).toBe(
      "timeout",
    );
    expect(hits).toEqual([]);
  });

  it("caps a per-call timeout at the factory deadline", async () => {
    routes["/hang"] = () => undefined;
    // Uncapped, the 60 s per-call timeout would outlive this test's 10 s timeout.
    expect(
      await kindOf(fixtureFetch({ deadlineMs: 120 })(`${base}/hang`, { timeoutMs: 60_000 })),
    ).toBe("timeout");
  }, 10_000);

  it("honors a shorter per-call timeout", async () => {
    routes["/hang"] = () => undefined;
    // Ignored, the per-call 100 ms would leave the 60 s factory deadline, past this test's 10 s timeout.
    expect(
      await kindOf(fixtureFetch({ deadlineMs: 60_000 })(`${base}/hang`, { timeoutMs: 100 })),
    ).toBe("timeout");
  }, 10_000);

  it("reports a refused connection as a network failure", async () => {
    const closed = http.createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const deadPort = (closed.address() as AddressInfo).port;
    await new Promise((r) => closed.close(r));
    expect(await kindOf(fixtureFetch()(`http://127.0.0.1:${deadPort}/`))).toBe("network");
  });
});
