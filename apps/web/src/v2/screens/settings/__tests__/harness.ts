import { AxiosError, type AxiosResponse } from "axios";

import type { TPat } from "@/types/pat.types";

/** A coded API rejection: the envelope the server sends, with a code no Projects copy maps. */
export function codedError(message: string, status = 422, code = "SETTINGS_TEST_CODE"): AxiosError {
  const config = { url: "/api/x", method: "get" } as never;
  const response = {
    status,
    data: { requestId: "req-1", error: { statusCode: status, message: { code, message } } },
    headers: {},
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

export function sudoRequiredError(): AxiosError {
  return codedError("Re-verify your identity", 403, "SUDO_REQUIRED");
}

/** A 403 REAUTH_REQUIRED (ALY-246): the API asks for a fresh password or MFA confirmation. */
export function reauthRequiredError(): AxiosError {
  return codedError("Re-authentication required", 403, "REAUTH_REQUIRED");
}

/** A request that never got an answer (dropped connection): an AxiosError without a response. */
export function networkError(): AxiosError {
  return new AxiosError("Network Error", "ERR_NETWORK", { url: "/api/x", method: "get" } as never, {});
}

export function makePat(overrides: Partial<TPat> = {}): TPat {
  return {
    id: "pat1",
    name: "CLI token",
    prefix: "6e4a",
    scopes: [],
    source: "Terminal",
    created_at: "2026-09-01T00:00:00Z",
    isActive: true,
    ...overrides,
  };
}

/** The auth context shape `useProfile` reads. */
export function makeAuth(userOverrides: Record<string, unknown> = {}) {
  return {
    isLoading: false,
    refreshUser: () => Promise.resolve(),
    user: {
      id: "u1",
      name: "Bento Ferreira",
      email: "bento@example.com",
      type: "individual",
      status: "active",
      language: "en-US",
      metadata: "",
      created_at: "2025-08-30T12:00:00Z",
      updated_at: "2026-08-17T12:00:00Z",
      ...userOverrides,
    },
    tenant: { id: "t1", name: "Acme Dev", type: "individual", plan: { id: "p1", name: "Free", type: "free" } },
    team: { id: "tm1", name: "Development", description: "Default team" },
  };
}

/** md and up: the Sheet renders as a side drawer (it reads this media query). */
export function mockDesktopMedia(): void {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
