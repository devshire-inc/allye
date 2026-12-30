import { runWithClientIp } from "../../../../common/client-ip/client-ip.context.js";
import {
  SB_FORWARDED_FOR,
  withForwardedIp,
} from "../../../../common/client-ip/with-forwarded-ip.js";

const IP = "203.0.113.7";

function setup() {
  const base = jest.fn().mockResolvedValue(new Response("ok"));
  const wrapped = withForwardedIp(base as unknown as typeof fetch);
  const sentHeaders = (): Headers => {
    const init = base.mock.calls[0][1] as RequestInit | undefined;
    return new Headers(init?.headers);
  };
  return { base, wrapped, sentHeaders };
}

function inRequest(ip: string | undefined, fn: () => Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    runWithClientIp(ip, () => {
      fn().then(resolve, reject);
    });
  });
}

describe("withForwardedIp", () => {
  it("exposes the header name", () => {
    expect(SB_FORWARDED_FOR).toBe("sb-forwarded-for");
  });

  it("sends the ip for a string input", async () => {
    const { wrapped, sentHeaders } = setup();
    await inRequest(IP, async () => {
      await wrapped("https://x.test/a");
    });
    expect(sentHeaders().get(SB_FORWARDED_FOR)).toBe(IP);
  });

  it("sends the ip for a URL input", async () => {
    const { wrapped, sentHeaders } = setup();
    await inRequest(IP, async () => {
      await wrapped(new URL("https://x.test/a"));
    });
    expect(sentHeaders().get(SB_FORWARDED_FOR)).toBe(IP);
  });

  it("sends the ip for a Request input and keeps its headers", async () => {
    const { wrapped, sentHeaders } = setup();
    await inRequest(IP, async () => {
      await wrapped(new Request("https://x.test/a", { headers: { apikey: "k" } }));
    });
    expect(sentHeaders().get(SB_FORWARDED_FOR)).toBe(IP);
    expect(sentHeaders().get("apikey")).toBe("k");
  });

  it.each([
    ["Headers", () => new Headers({ apikey: "k" })],
    ["array", () => [["apikey", "k"]] as [string, string][]],
    ["object", () => ({ apikey: "k" })],
  ])("merges a %s init and preserves other fields", async (_n, make) => {
    const { wrapped, base, sentHeaders } = setup();
    await inRequest(IP, async () => {
      await wrapped("https://x.test/a", { method: "POST", body: "b", headers: make() });
    });
    expect(sentHeaders().get(SB_FORWARDED_FOR)).toBe(IP);
    expect(sentHeaders().get("apikey")).toBe("k");
    const init = base.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.body).toBe("b");
  });

  it("sends no header outside a request", async () => {
    const { wrapped, sentHeaders } = setup();
    await wrapped("https://x.test/a", { headers: { apikey: "k" } });
    expect(sentHeaders().has(SB_FORWARDED_FOR)).toBe(false);
    expect(sentHeaders().get("apikey")).toBe("k");
  });

  it("overwrites a client-supplied header with the real ip", async () => {
    const { wrapped, sentHeaders } = setup();
    await inRequest(IP, async () => {
      await wrapped("https://x.test/a", { headers: { [SB_FORWARDED_FOR]: "198.51.100.9" } });
    });
    expect(sentHeaders().get(SB_FORWARDED_FOR)).toBe(IP);
  });

  it("removes a client-supplied header when there is no ip", async () => {
    const { wrapped, sentHeaders } = setup();
    await inRequest(undefined, async () => {
      await wrapped("https://x.test/a", { headers: { [SB_FORWARDED_FOR]: "198.51.100.9" } });
    });
    expect(sentHeaders().has(SB_FORWARDED_FOR)).toBe(false);
  });

  it("removes a header carried by a Request input when there is no ip", async () => {
    const { wrapped, sentHeaders } = setup();
    await wrapped(new Request("https://x.test/a", { headers: { [SB_FORWARDED_FOR]: "198.51.100.9" } }));
    expect(sentHeaders().has(SB_FORWARDED_FOR)).toBe(false);
  });

  it("falls back to the original args when header building fails and no forwarded header is present", async () => {
    const { wrapped, base } = setup();
    const badInit = { headers: { "bad name": "v" } } as RequestInit;
    await inRequest(IP, async () => {
      await wrapped("https://x.test/a", badInit);
    });
    expect(base).toHaveBeenCalledTimes(1);
    expect(base.mock.calls[0][0]).toBe("https://x.test/a");
    expect(base.mock.calls[0][1]).toBe(badInit);
  });

  it("never forwards a client-supplied header when header building fails", async () => {
    const { wrapped, base } = setup();
    const badInit = {
      method: "POST",
      headers: { "bad name": "v", [SB_FORWARDED_FOR]: "198.51.100.9" },
    } as RequestInit;
    await inRequest(IP, async () => {
      await wrapped("https://x.test/a", badInit);
    });
    const init = base.mock.calls[0][1] as RequestInit;
    expect(init.headers).toBeUndefined();
    expect(init.method).toBe("POST");
  });

  it("still calls base without headers when header access itself throws", async () => {
    const { wrapped, base } = setup();
    const badInit = {
      get headers(): HeadersInit {
        throw new Error("boom");
      },
    } as RequestInit;
    await wrapped("https://x.test/a", badInit);
    expect(base).toHaveBeenCalledTimes(1);
    expect((base.mock.calls[0][1] as RequestInit | undefined)?.headers).toBeUndefined();
  });

  it("returns a rejected promise when the base fetch throws synchronously", async () => {
    const base = jest.fn(() => {
      throw new Error("sync");
    });
    const wrapped = withForwardedIp(base as unknown as typeof fetch);
    let result: Promise<Response> | undefined;
    expect(() => {
      result = wrapped("https://x.test/a");
    }).not.toThrow();
    await expect(result).rejects.toThrow("sync");
  });

  it("propagates the base fetch rejection without the wrapper throwing earlier", async () => {
    const base = jest.fn().mockRejectedValue(new Error("net"));
    const wrapped = withForwardedIp(base as unknown as typeof fetch);
    await expect(wrapped("https://x.test/a")).rejects.toThrow("net");
    expect(base).toHaveBeenCalledTimes(1);
  });

  it("resolves globalThis.fetch at call time when no base is given", async () => {
    const original = globalThis.fetch;
    const wrapped = withForwardedIp();
    const late = jest.fn().mockResolvedValue(new Response("ok"));
    globalThis.fetch = late as unknown as typeof fetch;
    try {
      await inRequest(IP, async () => {
        await wrapped("https://x.test/a");
      });
    } finally {
      globalThis.fetch = original;
    }
    expect(late).toHaveBeenCalledTimes(1);
    expect(new Headers((late.mock.calls[0][1] as RequestInit).headers).get(SB_FORWARDED_FOR)).toBe(IP);
  });
});
