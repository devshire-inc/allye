import { getClientIp } from "./client-ip.context.js";

export const SB_FORWARDED_FOR = "sb-forwarded-for";

/** Best-effort scan (no Headers constructor) for a client-supplied sb-forwarded-for. Throws if it cannot tell. */
function carriesForwardedHeader(input: RequestInfo | URL, init?: RequestInit): boolean {
  if (input instanceof Request && input.headers.has(SB_FORWARDED_FOR)) return true;
  const headers = init?.headers;
  if (!headers) return false;
  if (headers instanceof Headers) return headers.has(SB_FORWARDED_FOR);
  if (Array.isArray(headers)) {
    return headers.some((pair) => String(pair[0]).toLowerCase() === SB_FORWARDED_FOR);
  }
  return Object.keys(headers).some((key) => key.toLowerCase() === SB_FORWARDED_FOR);
}

/** Fallback when header merging failed: never forward a client-supplied header; original args only if none is found. */
function fallbackCall(
  target: typeof fetch,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  let safeInput = input;
  let safeInit = init;
  try {
    if (carriesForwardedHeader(input, init)) throw new Error("forwarded header present");
  } catch {
    safeInput = input instanceof Request ? input.url : input;
    safeInit = undefined;
    try {
      if (init) {
        const { headers: _dropped, ...rest } = init;
        safeInit = rest;
      }
    } catch {
      safeInit = undefined;
    }
  }
  return target(safeInput, safeInit);
}

/**
 * Wraps fetch so every call carries `sb-forwarded-for: <client ip>` while inside an HTTP request,
 * and never carries it otherwise. Any inbound value is dropped first. Never throws: if header
 * work fails the base fetch is still called without any client-supplied sb-forwarded-for, and a
 * synchronous failure of the base fetch becomes a rejected promise.
 */
export function withForwardedIp(baseFetch?: typeof fetch): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    try {
      const target = baseFetch ?? globalThis.fetch;
      let merged: RequestInit;
      try {
        const headers = new Headers(input instanceof Request ? input.headers : undefined);
        new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
        headers.delete(SB_FORWARDED_FOR);
        const ip = getClientIp();
        if (ip) headers.set(SB_FORWARDED_FOR, ip);
        merged = { ...init, headers };
      } catch {
        return fallbackCall(target, input, init);
      }
      return target(input, merged);
    } catch (error) {
      return Promise.reject(error);
    }
  };
}
