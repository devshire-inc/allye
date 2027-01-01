type Schema = Record<string, unknown>;
const isSchema = (value: unknown): value is Schema => typeof value === 'object' && value !== null && !Array.isArray(value);
const byText = (a: unknown, b: unknown): number => JSON.stringify(a).localeCompare(JSON.stringify(b));

/**
 * What a JSON Schema means: two libraries write one rule in different ways. Out go titles made from names,
 * references, the order of a set, and a list of one value. Everything else must be the same.
 */
export function meaningOf(schema: unknown, root: unknown = schema): unknown {
  if (!isSchema(schema)) return schema;
  const { title: _title, $schema: _dialect, $defs: _definitions, $ref, ...rest } = schema;
  if (typeof $ref === 'string') {
    const target = $ref.split('/').slice(1).reduce<unknown>((place, name) => (place as Schema)[name], root);
    return meaningOf({ ...(target as Schema), ...rest }, root);
  }
  const meaning: Schema = {};
  for (const [key, value] of Object.entries(rest)) {
    if (key === 'properties') {
      meaning.properties = Object.fromEntries(Object.entries(value as Schema).map(([name, property]) => [name, meaningOf(property, root)]));
    } else if (key === 'anyOf') {
      meaning.anyOf = (value as unknown[]).map((option) => meaningOf(option, root)).sort(byText);
    } else if (key === 'oneOf') {
      meaning.oneOf = (value as unknown[]).map((option) => meaningOf(option, root));
    } else if (key === 'items') {
      meaning.items = meaningOf(value, root);
    } else if (key === 'enum' && (value as unknown[]).length === 1) {
      [meaning.const] = value as unknown[];
    } else if (key === 'enum' || key === 'required') {
      if ((value as unknown[]).length > 0) meaning[key] = [...(value as unknown[])].sort(byText);
    } else {
      meaning[key] = value;
    }
  }
  return meaning;
}
