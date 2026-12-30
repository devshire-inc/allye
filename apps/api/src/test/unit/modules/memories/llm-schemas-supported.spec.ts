/**
 * Guard: every JSON schema the memories module passes to LlmPort.generateJson
 * must be accepted by the port's fail-closed subset validator. The OpenRouter
 * adapter throws ConfigError(invalid_config) BEFORE any request for an
 * unsupported schema, which silently degraded every legacy resolver call to
 * the deterministic fallback in PROD.
 */
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { isSupportedSchema, conformsToSchema } from "../../../../modules/llm/infrastructure/json-schema-subset";
import { RESOLVER_JSON_SCHEMA } from "../../../../modules/memories/conflict-resolver.service";
import { MERGED_DECISION_JSON_SCHEMA } from "../../../../modules/memories/domain/merged-decision.schema";
import { SECTOR_JSON_SCHEMA } from "../../../../modules/memories/sector-classifier.service";
import { RELATION_JSON_SCHEMA } from "../../../../modules/memories/relation-classifier.service";

const SCHEMAS: Array<[string, object]> = [
  ["sector_classification", SECTOR_JSON_SCHEMA],
  ["conflict_resolution (legacy resolver)", RESOLVER_JSON_SCHEMA],
  ["merged_decision", MERGED_DECISION_JSON_SCHEMA],
  ["relation_classification", RELATION_JSON_SCHEMA],
];

describe("memories LLM schemas are supported by the port subset", () => {
  it.each(SCHEMAS)("%s", (_name, schema) => {
    expect(isSupportedSchema(schema)).toBe(true);
  });

  it("covers every jsonSchema passed to generateJson in src/modules/memories", () => {
    const root = join(__dirname, "../../../../modules/memories");
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
      );
    const used = new Set<string>();
    for (const f of walk(root)) {
      for (const m of readFileSync(f, "utf8").matchAll(/jsonSchema:\s*([A-Za-z_]+)/g)) used.add(m[1]);
    }
    expect([...used].sort()).toEqual(
      ["MERGED_DECISION_JSON_SCHEMA", "RELATION_JSON_SCHEMA", "RESOLVER_JSON_SCHEMA", "SECTOR_JSON_SCHEMA"],
    );
  });

  it("the legacy resolver schema validates null and string targets and rejects the rest", () => {
    const base = { action: "ADD", confidence: 0.9 };
    expect(conformsToSchema({ ...base, targetMemoryId: null }, RESOLVER_JSON_SCHEMA)).toBe(true);
    expect(conformsToSchema({ ...base, targetMemoryId: "abc" }, RESOLVER_JSON_SCHEMA)).toBe(true);
    expect(conformsToSchema({ ...base, targetMemoryId: 3 }, RESOLVER_JSON_SCHEMA)).toBe(false);
    expect(conformsToSchema({ ...base, extra: 1 }, RESOLVER_JSON_SCHEMA)).toBe(false);
  });
});
