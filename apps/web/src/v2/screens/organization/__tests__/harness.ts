import { AxiosError, type AxiosResponse } from "axios";

import type { TenantInfo } from "@/types/organization.types";

/** A coded API rejection: the envelope the server sends, with a code no Projects copy maps. */
export function codedError(message: string, status = 422, code = "ORG_TEST_CODE", details?: unknown): AxiosError {
  const config = { url: "/api/organization/tenant", method: "patch" } as never;
  const response = {
    status,
    data: { requestId: "req-1", error: { statusCode: status, message: { code, message, ...(details ? { details } : {}) } } },
    headers: {},
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

export function makeTenant(overrides: Partial<TenantInfo> = {}): TenantInfo {
  return {
    id: "tn1",
    name: "Acme Dev",
    description: "Organization teste",
    type: "company",
    status: "active",
    mfaRequired: false,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    ...overrides,
  };
}
