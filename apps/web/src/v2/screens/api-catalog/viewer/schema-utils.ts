/**
 * Read-only model of the OpenAPI documents the viewer shows. Everything here only reads strings, arrays and
 * objects out of the spec; nothing from the spec is ever used as markup or as a link target.
 */
export const MAX_SCHEMA_DEPTH = 6;
const METHODS = ["get", "post", "put", "patch", "delete", "options", "head"] as const;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The text of a spec field; anything that is not a string is dropped. */
export const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** Resolves a local `#/a/b` JSON pointer in `spec`; anything else (remote refs included) is unresolved. */
export function resolvePointer(spec: unknown, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = spec;
  for (const raw of ref.slice(2).split("/")) {
    const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isRecord(node) || !Object.prototype.hasOwnProperty.call(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

/** Follows `$ref` chains of an object (parameters, request bodies, responses) with a hop limit. */
export function deref(spec: unknown, value: unknown): Record<string, unknown> | undefined {
  let current = value;
  for (let hop = 0; hop <= MAX_SCHEMA_DEPTH; hop += 1) {
    if (!isRecord(current)) return undefined;
    if (typeof current.$ref !== "string") return current;
    current = resolvePointer(spec, current.$ref);
  }
  return undefined;
}

export interface SchemaNode {
  /** `object`, `array`, `string`, ...; `[circular]` when the walk stopped. */
  type: string;
  format?: string;
  /** Name of the `$ref`d schema (last pointer segment). */
  ref?: string;
  description?: string;
  enum?: string[];
  circular?: boolean;
  properties?: { name: string; required: boolean; node: SchemaNode }[];
  items?: SchemaNode;
  variants?: { kind: "oneOf" | "anyOf"; nodes: SchemaNode[] };
}

const refName = (ref: string) => decodeURIComponent(ref.split("/").pop() ?? ref);

function typeOf(schema: Record<string, unknown>): string {
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.type)) return schema.type.filter((t): t is string => typeof t === "string").join(" | ") || "any";
  if (isRecord(schema.properties) || Array.isArray(schema.allOf)) return "object";
  if (schema.items !== undefined) return "array";
  return "any";
}

/** Compact tree of a schema: local refs resolved, a ref already on the path or past the depth limit is `[circular]`. */
export function buildSchema(schema: unknown, spec: unknown, seen: readonly string[] = [], depth = 0): SchemaNode {
  if (!isRecord(schema)) return { type: "any" };
  if (typeof schema.$ref === "string") {
    const name = refName(schema.$ref);
    if (seen.includes(schema.$ref) || depth > MAX_SCHEMA_DEPTH) return { type: "[circular]", ref: name, circular: true };
    const target = resolvePointer(spec, schema.$ref);
    if (!isRecord(target)) return { type: "any", ref: name };
    return { ...buildSchema(target, spec, [...seen, schema.$ref], depth + 1), ref: name };
  }
  if (depth > MAX_SCHEMA_DEPTH) return { type: "[circular]", circular: true };

  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []);
  const properties: NonNullable<SchemaNode["properties"]> = [];
  const addProperties = (source: Record<string, unknown>, req: ReadonlySet<string>) => {
    if (!isRecord(source.properties)) return;
    for (const [name, child] of Object.entries(source.properties)) {
      properties.push({ name, required: req.has(name), node: buildSchema(child, spec, seen, depth + 1) });
    }
  };
  addProperties(schema, required);
  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) {
      const sub = buildSchema(part, spec, seen, depth + 1);
      properties.push(...(sub.properties ?? []));
    }
  }

  const node: SchemaNode = { type: typeOf(schema) };
  const format = text(schema.format);
  if (format) node.format = format;
  const description = text(schema.description);
  if (description) node.description = description;
  if (Array.isArray(schema.enum)) {
    node.enum = schema.enum.filter((v) => ["string", "number", "boolean"].includes(typeof v)).map(String).slice(0, 20);
  }
  if (properties.length > 0) node.properties = properties;
  if (schema.items !== undefined) node.items = buildSchema(schema.items, spec, seen, depth + 1);
  for (const kind of ["oneOf", "anyOf"] as const) {
    const list = schema[kind];
    if (Array.isArray(list) && list.length > 0) node.variants = { kind, nodes: list.map((s) => buildSchema(s, spec, seen, depth + 1)) };
  }
  return node;
}

/** Short type label: `string`, `Pet`, `array<Pet>`. */
export function typeLabel(node: SchemaNode): string {
  if (node.circular) return `${node.ref ?? ""} [circular]`.trim();
  if (node.type === "array" && node.items) return `array<${typeLabel(node.items)}>`;
  return node.ref ?? node.type;
}

export interface ParameterRow {
  name: string;
  in: string;
  required: boolean;
  type: string;
  description?: string;
}
export interface BodyRow {
  contentType: string;
  schema: SchemaNode | null;
}
export interface ResponseRow {
  status: string;
  description?: string;
  bodies: BodyRow[];
}
export interface OperationDetail {
  operationId?: string;
  description?: string;
  parameters: ParameterRow[];
  requestBody?: { description?: string; required: boolean; bodies: BodyRow[] };
  responses: ResponseRow[];
}

function bodiesOf(content: unknown, spec: unknown): BodyRow[] {
  if (!isRecord(content)) return [];
  return Object.entries(content).map(([contentType, media]) => ({
    contentType,
    schema: isRecord(media) && media.schema !== undefined ? buildSchema(media.schema, spec) : null,
  }));
}

const mimes = (...lists: unknown[]): string[] => {
  for (const list of lists) {
    if (Array.isArray(list)) {
      const found = list.filter((m): m is string => typeof m === "string");
      if (found.length > 0) return found;
    }
  }
  return ["application/json"];
};

/** Parameters, request body and responses of one operation (OpenAPI 3.x and 2.0). */
export function operationDetail(spec: unknown, path: string, method: string): OperationDetail {
  const root = isRecord(spec) ? spec : {};
  const item = isRecord(root.paths) && isRecord(root.paths[path]) ? (root.paths[path] as Record<string, unknown>) : {};
  const operation = METHODS.includes(method.toLowerCase() as (typeof METHODS)[number]) && isRecord(item[method.toLowerCase()])
    ? (item[method.toLowerCase()] as Record<string, unknown>)
    : {};

  const parameters: ParameterRow[] = [];
  let requestBody: OperationDetail["requestBody"];
  const rawParams = [
    ...(Array.isArray(item.parameters) ? item.parameters : []),
    ...(Array.isArray(operation.parameters) ? operation.parameters : []),
  ];
  for (const raw of rawParams) {
    const param = deref(spec, raw);
    const name = param ? text(param.name) : undefined;
    if (!param || !name) continue;
    const location = text(param.in) ?? "query";
    if (location === "body") {
      // Swagger 2.0 body parameter.
      requestBody = {
        description: text(param.description),
        required: param.required === true,
        bodies: [{ contentType: mimes(operation.consumes, root.consumes)[0]!, schema: param.schema !== undefined ? buildSchema(param.schema, spec) : null }],
      };
      continue;
    }
    const node = buildSchema(param.schema ?? { type: param.type, items: param.items, enum: param.enum, format: param.format }, spec);
    parameters.push({ name, in: location, required: param.required === true, type: typeLabel(node), description: text(param.description) });
  }

  const body = deref(spec, operation.requestBody);
  if (body) {
    requestBody = { description: text(body.description), required: body.required === true, bodies: bodiesOf(body.content, spec) };
  }

  const responses: ResponseRow[] = [];
  if (isRecord(operation.responses)) {
    for (const [status, raw] of Object.entries(operation.responses)) {
      const response = deref(spec, raw);
      if (!response) continue;
      const bodies = response.content !== undefined
        ? bodiesOf(response.content, spec)
        : response.schema !== undefined
          ? [{ contentType: mimes(operation.produces, root.produces)[0]!, schema: buildSchema(response.schema, spec) }]
          : [];
      responses.push({ status, description: text(response.description), bodies });
    }
  }

  return { operationId: text(operation.operationId), description: text(operation.description), parameters, requestBody, responses };
}

/** Named schemas of the document (`components.schemas`, or `definitions` in 2.0). */
export function schemaNames(spec: unknown): string[] {
  if (!isRecord(spec)) return [];
  const components = isRecord(spec.components) && isRecord(spec.components.schemas) ? spec.components.schemas : undefined;
  const source = components ?? (isRecord(spec.definitions) ? spec.definitions : {});
  return Object.keys(source);
}

export function namedSchema(spec: unknown, name: string): SchemaNode {
  const pointerName = name.replace(/~/g, "~0").replace(/\//g, "~1");
  const base = isRecord(spec) && isRecord(spec.components) && isRecord(spec.components.schemas) ? "#/components/schemas/" : "#/definitions/";
  return buildSchema({ $ref: `${base}${pointerName}` }, spec);
}
