import { load } from "js-yaml";

/** Client-side reading of an OpenAPI/Swagger document for the preview step (v1 `ImportWizard` helpers). */

export type AuthType = "none" | "bearer" | "basic" | "apiKey" | "custom";

export interface PreviewEndpoint {
  method: string;
  path: string;
  summary?: string;
  deprecated: boolean;
}

export interface SpecPreview {
  title: string;
  version: string;
  openapiVersion: string;
  endpointsCount: number;
  schemasCount: number;
  tags: string[];
  servers: { url: string; description?: string }[];
  endpoints: PreviewEndpoint[];
}

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "options", "head"] as const;

export const MESSAGES = {
  needUrl: "Please enter a URL",
  needFile: "Please select a file",
  needPaste: "Please paste your specification",
  missingField: 'Invalid specification: missing "openapi" or "swagger" field',
  readFailed: "Failed to read file",
  cors: ["Could not fetch the URL (likely blocked by CORS).", "Try downloading the file and using the Upload tab instead."],
} as const;

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON when the text starts with `{`, otherwise YAML (as v1). Throws the parser's message on bad syntax. */
export function parseSpecContent(content: string): unknown {
  return content.trim().startsWith("{") ? JSON.parse(content) : load(content);
}

/** Parses and checks the document; returns the preview or the validation messages to show. */
export function previewFromContent(content: string): { preview: SpecPreview } | { errors: string[] } {
  let spec: unknown;
  try {
    spec = parseSpecContent(content);
  } catch (error) {
    return { errors: [error instanceof Error ? error.message : "Failed to parse specification"] };
  }
  if (!isRecord(spec) || (!spec.openapi && !spec.swagger)) return { errors: [MESSAGES.missingField] };
  try {
    return { preview: extractPreview(spec) };
  } catch (error) {
    return { errors: [error instanceof Error ? error.message : "Failed to parse specification"] };
  }
}

function extractPreview(spec: Json): SpecPreview {
  const info = isRecord(spec.info) ? spec.info : {};
  const paths = isRecord(spec.paths) ? spec.paths : {};
  const components = isRecord(spec.components) ? spec.components : {};
  const schemas = isRecord(components.schemas) ? components.schemas : {};
  const tags = Array.isArray(spec.tags) ? (spec.tags as { name?: unknown }[]) : [];

  const endpoints: PreviewEndpoint[] = [];
  for (const [path, item] of Object.entries(paths)) {
    if (!isRecord(item)) continue;
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (!isRecord(operation)) continue;
      endpoints.push({
        method: method.toUpperCase(),
        path,
        summary: operation.summary ? String(operation.summary) : undefined,
        deprecated: Boolean(operation.deprecated),
      });
    }
  }

  let servers: SpecPreview["servers"] = [];
  if (spec.swagger === "2.0") {
    const schemes = Array.isArray(spec.schemes) ? (spec.schemes as unknown[]).map((scheme) => String(scheme)) : ["https"];
    const host = String(spec.host || "");
    const basePath = String(spec.basePath || "");
    if (host) servers = schemes.map((scheme) => ({ url: `${scheme}://${host}${basePath}`, description: `${scheme.toUpperCase()} Server` }));
  } else if (Array.isArray(spec.servers)) {
    servers = (spec.servers as { url?: unknown; description?: unknown }[]).map((s) => ({
      url: String(s?.url || ""),
      description: s?.description ? String(s.description) : undefined,
    }));
  }

  let openapiVersion = "Unknown";
  if (spec.swagger === "2.0") openapiVersion = "Swagger 2.0";
  else if (typeof spec.openapi === "string") openapiVersion = `OpenAPI ${spec.openapi}`;

  return {
    title: String(info.title || "Untitled API"),
    version: String(info.version || "1.0.0"),
    openapiVersion,
    endpointsCount: endpoints.length,
    schemasCount: Object.keys(schemas).length,
    tags: tags.map((t) => String(t?.name || "")).filter(Boolean),
    servers,
    endpoints,
  };
}

export interface Credentials {
  token: string;
  username: string;
  password: string;
  headerName: string;
  headerValue: string;
}

/** Request headers of the client-side spec fetch (v1 `buildAuthHeaders`). Never stored, never logged. */
export function buildAuthHeaders(authType: AuthType, c: Credentials): Record<string, string> {
  switch (authType) {
    case "bearer":
      return c.token ? { Authorization: `Bearer ${c.token}` } : {};
    case "basic":
      return c.username && c.password ? { Authorization: `Basic ${btoa(`${c.username}:${c.password}`)}` } : {};
    case "apiKey":
    case "custom":
      return c.headerName && c.headerValue ? { [c.headerName]: c.headerValue } : {};
    default:
      return {};
  }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The FormData the import endpoint takes: the uploaded file, or the fetched/pasted text as a file (as v1). */
export function buildImportForm(source: { type: "upload"; file: File } | { type: "url"; url: string; content: string } | { type: "paste"; content: string }): FormData {
  const form = new FormData();
  if (source.type === "upload") {
    form.append("file", source.file);
  } else if (source.type === "url") {
    const yaml = /\.ya?ml$/i.test(source.url.trim());
    const mime = yaml ? "application/x-yaml" : "application/json";
    form.append("file", new File([new Blob([source.content], { type: mime })], yaml ? "openapi-spec.yaml" : "openapi-spec.json", { type: mime }));
  } else {
    form.append("file", new File([new Blob([source.content], { type: "application/json" })], "openapi-spec.json", { type: "application/json" }));
  }
  return form;
}
