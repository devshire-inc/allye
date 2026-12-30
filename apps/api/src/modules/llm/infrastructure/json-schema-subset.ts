/**
 * Minimal, fail-CLOSED JSON-schema subset validator for LLM output (ALY-37
 * AC-08). It only enforces this subset and nothing else:
 *
 *   type (a single string), enum, required, properties,
 *   additionalProperties: false, items, minimum, maximum, anyOf
 *
 * plus the annotation keywords description/title/default/examples/$schema,
 * which are ignored. Any other keyword, a non-record sub-schema or a schema
 * deeper than MAX_DEPTH is "unsupported": isSupportedSchema() is false and
 * conformsToSchema() is false (never fail-open). Strict structured outputs
 * forbid $ref recursion, so none is supported.
 *
 * Keys are looked up as OWN properties only (inherited names like toString
 * never count) and output objects carrying __proto__/constructor/prototype
 * keys anywhere are rejected.
 */
const MAX_DEPTH = 16;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ANNOTATIONS = new Set(["description", "title", "default", "examples", "$schema"]);
const KEYWORDS = new Set([
  "type",
  "enum",
  "required",
  "properties",
  "additionalProperties",
  "items",
  "minimum",
  "maximum",
  "anyOf",
]);
const TYPES = new Set(["string", "number", "integer", "boolean", "null", "array", "object"]);

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function isSupportedSchema(schema: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || !isRecord(schema)) return false;
  for (const key of Object.keys(schema)) {
    if (ANNOTATIONS.has(key)) continue;
    if (!KEYWORDS.has(key)) return false;
  }
  if (own(schema, "type") && !(typeof schema.type === "string" && TYPES.has(schema.type))) return false;
  if (own(schema, "enum") && !Array.isArray(schema.enum)) return false;
  if (own(schema, "required")) {
    if (!Array.isArray(schema.required) || !schema.required.every((r) => typeof r === "string")) return false;
  }
  if (own(schema, "additionalProperties") && schema.additionalProperties !== false) return false;
  for (const k of ["minimum", "maximum"]) {
    if (own(schema, k) && typeof schema[k] !== "number") return false;
  }
  if (own(schema, "properties")) {
    const props = schema.properties;
    if (!isRecord(props)) return false;
    if (!Object.values(props).every((p) => isSupportedSchema(p, depth + 1))) return false;
  }
  if (own(schema, "items") && !isSupportedSchema(schema.items, depth + 1)) return false;
  if (own(schema, "anyOf")) {
    const alts = schema.anyOf;
    if (!Array.isArray(alts) || alts.length === 0) return false;
    if (!alts.every((a) => isSupportedSchema(a, depth + 1))) return false;
  }
  return true;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    default:
      return false;
  }
}

/** Iterative: payload depth can be hostile and must not overflow the stack. */
function hasForbiddenKey(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const v = stack.pop();
    if (Array.isArray(v)) {
      for (const item of v) stack.push(item);
    } else if (isRecord(v)) {
      for (const k of Object.keys(v)) {
        if (FORBIDDEN_KEYS.has(k)) return true;
        stack.push(v[k]);
      }
    }
  }
  return false;
}

function check(value: unknown, schema: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH || !isRecord(schema)) return false;
  const s = schema;
  if (own(s, "type") && !(typeof s.type === "string" && matchesType(value, s.type))) return false;
  if (own(s, "enum")) {
    const allowed = s.enum;
    if (!Array.isArray(allowed)) return false;
    if (!allowed.some((e) => JSON.stringify(e) === JSON.stringify(value))) return false;
  }
  if (own(s, "anyOf")) {
    const alts = s.anyOf;
    if (!Array.isArray(alts) || !alts.some((a) => check(value, a, depth + 1))) return false;
  }
  if (isRecord(value)) {
    const props = own(s, "properties") && isRecord(s.properties) ? s.properties : {};
    if (own(s, "required")) {
      if (!Array.isArray(s.required)) return false;
      for (const r of s.required) {
        if (typeof r !== "string" || !own(value, r)) return false;
      }
    }
    for (const k of Object.keys(value)) {
      if (own(props, k)) {
        if (!check(value[k], props[k], depth + 1)) return false;
      } else if (own(s, "additionalProperties") && s.additionalProperties === false) {
        return false;
      }
    }
  }
  if (Array.isArray(value) && own(s, "items")) {
    for (const item of value) {
      if (!check(item, s.items, depth + 1)) return false;
    }
  }
  if (typeof value === "number") {
    if (own(s, "minimum") && (typeof s.minimum !== "number" || value < s.minimum)) return false;
    if (own(s, "maximum") && (typeof s.maximum !== "number" || value > s.maximum)) return false;
  }
  return true;
}

export function conformsToSchema(value: unknown, schema: unknown): boolean {
  if (!isSupportedSchema(schema)) return false;
  if (hasForbiddenKey(value)) return false;
  return check(value, schema, 0);
}
