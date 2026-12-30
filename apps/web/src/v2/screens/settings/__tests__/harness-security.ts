import { isValidElement } from "react";

import type { OAuthGrant } from "@/services/oauth.service";

import { codedError } from "./harness";

export const SECRET = "JBSWY3DPEHPK3PXPSECRET";
export const OTP_URI = "otpauth://totp/Allye:me@example.com?secret=JBSWY3DPEHPK3PXPSECRET&issuer=Allye";
export const PASSWORD = "Hunter2-correct-horse";

export function makeGrant(overrides: Partial<OAuthGrant> = {}): OAuthGrant {
  return {
    id: "grant-1",
    clientId: "client-1",
    clientName: "Claude Desktop",
    tenantId: "t1",
    tenantName: "Acme Dev",
    resource: "https://mcp.example.com/mcp",
    scopes: ["tasks:read", "specs:read"],
    createdAt: "2026-09-01T10:00:00.000Z",
    expiresAt: "2099-09-01T10:00:00.000Z",
    revokedAt: null,
    ...overrides,
  };
}

/** A coded API error with a server message (what the MFA bridge calls reject with). */
export function authError(message: string, status = 422) {
  return codedError(message, status);
}

/** JSON with Errors and React elements rendered, so a secret hidden in an element's props or an error is found. */
export function dump(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
    if (isValidElement(v)) return { type: typeof v.type === "string" ? v.type : "component", props: v.props };
    return v;
  });
}

type Caches = {
  getQueryCache: () => { getAll: () => { queryKey: unknown; state: unknown }[] };
  getMutationCache: () => { getAll: () => { options: unknown; state: unknown }[] };
};

export function cachesDump(client: Caches): string {
  return dump([
    client.getQueryCache().getAll().map((q) => [q.queryKey, q.state]),
    client.getMutationCache().getAll().map((m) => [m.options, m.state]),
  ]);
}
