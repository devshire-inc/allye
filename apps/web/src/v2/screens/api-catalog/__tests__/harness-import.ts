import { vi } from "vitest";

import type { TImportResult } from "@/types/api-catalog.types";

/** Import wizard test helpers (ALY-76.6); the area harness.ts stays untouched. */
export const PETSTORE_JSON = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "Petstore API", version: "2.1.0" },
  servers: [{ url: "https://api.example.com/v1", description: "Prod" }],
  tags: [{ name: "pets" }],
  paths: {
    "/pets": { get: { summary: "List pets" }, post: { summary: "Add a pet" } },
    "/pets/{id}": { delete: { summary: "Remove a pet", deprecated: true } },
  },
  components: { schemas: { Pet: { type: "object" } } },
});

export const PETSTORE_YAML = "openapi: 3.0.3\ninfo:\n  title: Yaml API\n  version: 1.0.0\npaths:\n  /a:\n    get:\n      summary: A\n";

export function makeSpecFile(content = PETSTORE_JSON, name = "petstore.json"): File {
  return new File([content], name, { type: "application/json" });
}

export function makeImportResult(overrides: Partial<TImportResult> = {}): TImportResult {
  return { id: "n1", slug: "petstore-api", title: "Petstore API", version: "2.1.0", endpointsCount: 3, ...overrides };
}

export function stubFetch(impl: (url: string, init?: RequestInit) => Promise<Partial<Response>>) {
  const fetchMock = vi.fn(impl as never);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

export const okText = (text: string): Promise<Partial<Response>> =>
  Promise.resolve({ ok: true, status: 200, statusText: "OK", text: () => Promise.resolve(text) });
