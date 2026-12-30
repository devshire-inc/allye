import type { TApiEndpoint } from "@/types/api-catalog";

import { isRecord, text } from "./schema-utils";

const METHODS = ["get", "post", "put", "patch", "delete", "options", "head"] as const;

/** Operations of an OpenAPI `paths` object (3.x and 2.0) as endpoints. */
export function endpointsOf(spec: unknown): TApiEndpoint[] {
  if (!isRecord(spec) || !isRecord(spec.paths)) return [];
  const endpoints: TApiEndpoint[] = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    if (!isRecord(item)) continue;
    for (const method of METHODS) {
      const operation = item[method];
      if (!isRecord(operation)) continue;
      endpoints.push({
        path,
        method: method.toUpperCase() as TApiEndpoint["method"],
        summary: text(operation.summary),
        description: text(operation.description),
        operation_id: text(operation.operationId),
        tags: Array.isArray(operation.tags) ? operation.tags.filter((t): t is string => typeof t === "string") : [],
        deprecated: operation.deprecated === true,
      });
    }
  }
  return endpoints;
}

export interface SpecInfo {
  title?: string;
  description?: string;
  openapi?: string;
  servers: string[];
}

export function specInfo(spec: unknown): SpecInfo {
  if (!isRecord(spec)) return { servers: [] };
  const info = isRecord(spec.info) ? spec.info : {};
  const servers = Array.isArray(spec.servers)
    ? spec.servers.flatMap((s) => (isRecord(s) && typeof s.url === "string" ? [s.url] : []))
    : [];
  return {
    title: text(info.title),
    description: text(info.description),
    openapi: text(spec.openapi) ?? text(spec.swagger),
    servers,
  };
}

function yamlValue(value: unknown, indent: string): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return " []";
    return (
      "\n" +
      value
        .map((item) => {
          const body = yamlValue(item, indent + "  ");
          return body.startsWith("\n") ? `${indent}-${body.replace(/^\n\s*/, " ")}` : `${indent}-${body}`;
        })
        .join("\n")
    );
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return " {}";
    return "\n" + keys.map((k) => `${indent}${JSON.stringify(k)}:${yamlValue(value[k], indent + "  ")}`).join("\n");
  }
  // JSON scalars are valid YAML scalars.
  return ` ${JSON.stringify(value ?? null)}`;
}

/** YAML for a JSON document: JSON scalars and keys are quoted, so the output is always valid YAML. */
export function toYaml(spec: unknown): string {
  return yamlValue(spec, "").replace(/^\n/, "") + "\n";
}

/** Saves `content` as a file through a temporary link. */
export function downloadText(filename: string, content: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
