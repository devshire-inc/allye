import { AxiosError, type AxiosResponse } from "axios";

import type { TApiCatalogDetail, TApiCatalogListItem, TApiEnvironment, TApiVersion } from "@/types/api-catalog.types";

/** A coded API rejection: the envelope the server sends, with a code no copy maps. */
export function codedError(message: string, status = 422, code = "API_CATALOG_TEST_CODE"): AxiosError {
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

export function makeApi(overrides: Partial<TApiCatalogListItem> = {}): TApiCatalogListItem {
  return {
    id: "a1",
    slug: "petstore",
    title: "Petstore",
    description: "Pets and their owners",
    lifecycle_status: "published",
    tags: ["pets", "store"],
    current_version: { version: "1.0.0", openapi_version: "v3_0" },
    team: { id: "team-own", name: "Own team" },
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-02T00:00:00Z",
    ...overrides,
  };
}

export function makeVersion(overrides: Partial<TApiVersion> = {}): TApiVersion {
  return {
    id: "v1",
    specification_id: "a1",
    version: "1.0.0",
    openapi_version: "v3_0",
    created_by: "u1",
    created_at: "2026-10-01T00:00:00Z",
    is_current: true,
    ...overrides,
  };
}

export function makeEnvironment(overrides: Partial<TApiEnvironment> = {}): TApiEnvironment {
  return {
    id: "e1",
    specification_id: "a1",
    name: "Production",
    base_url: "https://api.example.com",
    variables: {},
    position: 0,
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
    ...overrides,
  };
}

export function makeDetail(overrides: Partial<TApiCatalogDetail> = {}): TApiCatalogDetail {
  return {
    ...makeApi(),
    tenant_id: "tn1",
    team_id: "team-own",
    original_title: "Petstore",
    created_by: "u1",
    current_version: { ...makeVersion(), openapi_spec: {} },
    versions: [makeVersion()],
    environments: [],
    endpointsCount: 2,
    ...overrides,
  } as TApiCatalogDetail;
}

export const PETSTORE_SPEC = {
  openapi: "3.0.3",
  info: { title: "Petstore API", description: "A sample pet store", version: "1.0.0" },
  servers: [{ url: "https://api.example.com/v1" }],
  paths: {
    "/pets": {
      get: { summary: "List pets", tags: ["pets"] },
      post: { summary: "Add a pet", tags: ["pets"] },
    },
    "/store/order": { delete: { summary: "Cancel order", tags: ["store"], deprecated: true } },
  },
};

import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

/** jsdom has no layout: answer the md breakpoint query the FilterBar reads (desktop = md and up). */
export function setViewport(desktop: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? desktop : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

/** A document with refs: a tree that refers to itself, shared parameters/bodies/responses, and an XSS payload. */
export const DETAIL_SPEC = {
  openapi: "3.0.3",
  info: { title: "Detail API", version: "1.0.0" },
  paths: {
    "/nodes/{id}": {
      parameters: [{ $ref: "#/components/parameters/NodeId" }],
      put: {
        summary: "Update a node",
        description: "Replaces <img src=x onerror=alert(1)> the node",
        operationId: "updateNode",
        tags: ["nodes"],
        parameters: [{ name: "dry", in: "query", required: false, description: "Only validate", schema: { type: "boolean" } }],
        requestBody: {
          required: true,
          description: "The new node",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } },
        },
        responses: {
          "200": { description: "The node", content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
  },
  components: {
    parameters: { NodeId: { name: "id", in: "path", required: true, description: "Node id", schema: { type: "string", format: "uuid" } } },
    responses: { NotFound: { description: "No such node" } },
    schemas: {
      Node: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", description: "Display name" },
          kind: { type: "string", enum: ["leaf", "branch"] },
          children: { type: "array", items: { $ref: "#/components/schemas/Node" } },
        },
      },
    },
  },
};
