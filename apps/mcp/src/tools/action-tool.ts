import { z } from 'zod';
import { isObject } from '../api/client.ts';
import { explainReadOnly, isReadOnly, McpHttpError } from '../api/errors.ts';
import { firstCharacters, quoted } from '../format/text.ts';
import type { RequestContext, Tool, ToolResult } from '../server.ts';

// Fields -----------------------------------------------------------------------------------------

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/** The field types that several tools share. Add a description with `.describe()` as the last step. */
export const field = {
  uuid: () => z.string().regex(UUID).meta({ format: 'uuid' }),
  /** `YYYY-MM-DD` */
  date: () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/).meta({ format: 'date', examples: ['2025-01-15'] }),
  dateTime: () =>
    z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$/)
      .meta({ format: 'date-time', examples: ['2025-01-15T10:30:00Z', '2025-01-15'] }),
  markdown: () => z.string().meta({ format: 'markdown', contentMediaType: 'text/markdown' }),
  title: () => z.string().min(1).max(300),
  tag: () =>
    z
      .string()
      .regex(/^[a-zA-ZÀ-ÿ0-9_-]+$/)
      .meta({ examples: ['bug', 'feature', 'high-priority', 'integration', 'action-plan'] }),
};

/** A field that may be left out or `null`; the tool then gets `null`. */
export const optional = <T extends z.ZodType>(type: T) => type.nullable().default(null as never);

const advertised = new WeakMap<object, Record<string, unknown>>();
/**
 * Checks with `type`, and shows clients `schema` instead. For a field that may be `null` without saying so:
 * `advertisedAs(field.uuid().nullable(), {...}).default(null)`.
 */
export function advertisedAs<T extends z.ZodType>(type: T, schema: Record<string, unknown>): T {
  advertised.set(type, schema);
  return type;
}

// Schemas ----------------------------------------------------------------------------------------

type JsonSchema = Record<string, unknown>;

function jsonSchemaOf(type: z.ZodType): Tool['inputSchema'] {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(type, {
    io: 'input',
    override: ({ zodSchema, jsonSchema }) => {
      const shown = advertised.get(zodSchema);
      if (!shown) return;
      for (const key of Object.keys(jsonSchema)) delete jsonSchema[key as keyof typeof jsonSchema];
      Object.assign(jsonSchema, shown);
    },
  });
  return { ...plain(schema), type: 'object' };
}

/** `schema` in the form that clients already know. */
function plain(schema: JsonSchema): JsonSchema {
  const { type, minimum, maximum, ...rest } = schema;
  const result: JsonSchema = { ...rest };
  // Zod writes `type: ['string', 'null']`, which some clients cannot read.
  if (Array.isArray(type)) result.anyOf = type.map((name: unknown) => ({ type: name }));
  else if (type !== undefined) result.type = type;
  // Zod writes the limits of JavaScript into each integer.
  if (minimum !== undefined && minimum !== Number.MIN_SAFE_INTEGER) result.minimum = minimum;
  if (maximum !== undefined && maximum !== Number.MAX_SAFE_INTEGER) result.maximum = maximum;
  if (isObject(rest.properties)) {
    result.properties = Object.fromEntries(Object.entries(rest.properties).map(([name, property]) => [name, plain(property as JsonSchema)]));
  }
  if (isObject(rest.items)) result.items = plain(rest.items);
  if (Array.isArray(rest.anyOf)) result.anyOf = rest.anyOf.map((option: JsonSchema) => plain(option));
  return result;
}

const TRUE = new Set(['1', 'true', 't', 'yes', 'y', 'on']);
const FALSE = new Set(['0', 'false', 'f', 'no', 'n', 'off']);

/**
 * `value` with numbers and booleans read from texts, where the schema wants no text: agents often send
 * `"20"` or `"true"`, and that is accepted. Anything unclear stays as it is and is refused.
 */
function lenient(value: unknown, schema: JsonSchema): unknown {
  const options = (Array.isArray(schema.anyOf) ? schema.anyOf : [schema]) as JsonSchema[];
  const accepts = (type: string): JsonSchema | undefined => options.find((option) => option.type === type);
  if (Array.isArray(value)) {
    const items = accepts('array')?.items;
    return isObject(items) ? value.map((entry) => lenient(entry, items)) : value;
  }
  if (isObject(value)) {
    const properties = accepts('object')?.properties;
    if (!isObject(properties)) return value;
    const entries = Object.entries(value).map(([name, entry]) => {
      const property = Object.hasOwn(properties, name) ? properties[name] : undefined;
      return [name, isObject(property) ? lenient(entry, property) : entry];
    });
    return Object.fromEntries(entries);
  }
  if (typeof value === 'string' && !accepts('string')) {
    const text = value.trim();
    if (accepts('boolean')) {
      const word = text.toLowerCase();
      return TRUE.has(word) ? true : FALSE.has(word) ? false : value;
    }
    const isNumber = accepts('integer') ? /^[+-]?\d+(\.0*)?$/.test(text) : accepts('number') && text !== '';
    return isNumber && Number.isFinite(Number(text)) ? Number(text) : value;
  }
  if ((value === 0 || value === 1) && accepts('boolean') && !accepts('integer') && !accepts('number')) return value === 1;
  return value;
}

// Tools ------------------------------------------------------------------------------------------

type Shape = z.ZodRawShape;
type Fields<S extends Shape> = z.output<z.ZodObject<S>>;
type Answer = Promise<ToolResult | string>;

interface Behaviour<S extends Shape> {
  fields: S;
  /** Rules about more than one field. `refuse` takes the whole sentence that the agent reads. */
  check?: (args: Fields<S>, refuse: (message: string) => void) => void;
  run: (args: Fields<S>, context: RequestContext) => Answer;
}

/** Turns an error of `run` into an answer. `undefined` leaves it to the server, which answers `Error: <message>`. */
type Explain<A> = (error: unknown, args: A, context: RequestContext) => ToolResult | undefined;

/** One action of a tool, with its own fields. */
export interface Action {
  build(name: string): { schema: z.ZodType<Readonly<Record<string, unknown>>>; run: (args: never, context: RequestContext) => Answer };
}

export function action<S extends Shape>({ fields, check, run }: Behaviour<S>): Action {
  return {
    build: (name) => ({
      schema: checked(z.strictObject({ action: z.literal(name), ...fields }), check as Check | undefined),
      run: run as (args: never, context: RequestContext) => Answer,
    }),
  };
}

type Check = (args: never, refuse: (message: string) => void) => void;
const checked = <T extends z.ZodType>(schema: T, check: Check | undefined): T =>
  check
    ? schema.superRefine((args, context) => check(args as never, (message) => context.addIssue({ code: 'custom', message })))
    : schema;

/** A tool where each action has its own fields. An agent reads only the fields of the action it wants. */
export function defineActionTool(options: {
  name: string;
  description: string;
  actions: Readonly<Record<string, Action>>;
  explain?: Explain<Readonly<Record<string, unknown>>>;
}): Tool {
  const { name, description, explain } = options;
  const actions = new Map(
    Object.entries(options.actions).map(([key, definition]) => {
      const { schema, run } = definition.build(key);
      return [key, { schema, run, json: jsonSchemaOf(schema) }];
    }),
  );
  return {
    name,
    description,
    inputSchema: { type: 'object', oneOf: [...actions.values()].map(({ json }) => json) },
    run: (raw, context) => {
      const wanted = actions.get(String(raw.action));
      if (!wanted || typeof raw.action !== 'string') {
        const received = raw.action ? ` '${String(raw.action)}'` : '';
        throw new Error(`Unsupported ${name} action${received}. Use one of: ${[...actions.keys()].join(', ')}`);
      }
      const args = parse(wanted.schema, wanted.json, raw, raw.action);
      return answer(() => wanted.run(args as never, context), explain && ((error) => explain(error, args, context)));
    },
  };
}

/** A tool with one list of fields for all its actions. */
export function defineTool<S extends Shape>(
  options: Behaviour<S> & {
    name: string;
    description: string;
    /** `explain`: refuse an unknown field, and list the allowed ones. */
    unknownFields: 'ignore' | 'refuse' | 'explain';
    explain?: Explain<Fields<S>>;
  },
): Tool {
  const { name, description, fields, unknownFields, run, explain } = options;
  const object = unknownFields === 'ignore' ? z.object(fields) : z.strictObject(fields);
  const schema = checked(object, options.check as Check | undefined);
  const json = jsonSchemaOf(schema);
  return {
    name,
    description,
    inputSchema: json,
    run: (raw, context) => {
      if (unknownFields === 'explain') explainUnknownFields(Object.keys(fields), Object.keys(raw), name);
      const args = parse(schema, json, raw, name) as Fields<S>;
      return answer(() => run(args, context), explain && ((error) => explain(error, args, context)));
    },
  };
}

async function answer(work: () => Answer, explain: ((error: unknown) => ToolResult | undefined) | undefined): Promise<ToolResult> {
  try {
    const result = await work();
    return typeof result === 'string' ? { text: result } : result;
  } catch (error) {
    // One text for every tool, before its own explanations.
    if (isReadOnly(error)) return { text: explainReadOnly(error), isError: true };
    // A failure of the sign-in, the grant or the availability is never a tool result.
    const explained = error instanceof McpHttpError ? undefined : explain?.(error);
    if (!explained) throw error;
    return explained;
  }
}

/** The arguments with their defaults, or an error that names each wrong field and never repeats its value. */
function parse<T>(schema: z.ZodType<T>, json: JsonSchema, raw: Readonly<Record<string, unknown>>, subject: string): T {
  const result = schema.safeParse(lenient(raw, json));
  if (result.success) return result.data;
  const problems = result.error.issues.flatMap((issue) => {
    const path = issue.path.filter((part) => part !== 'action');
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => `${[...path, key].join('.')}: Extra inputs are not permitted`);
    }
    return path.length > 0 ? `${path.join('.')}: ${issue.message}` : issue.message;
  });
  throw new Error(`Invalid arguments for ${subject}: ${problems.join('; ')}`);
}

const MAX_LISTED = 10;

function explainUnknownFields(allowed: readonly string[], received: readonly string[], tool: string): void {
  const unknown = received.filter((name) => !allowed.includes(name));
  if (unknown.length === 0) return;
  const described = unknown.slice(0, MAX_LISTED).map((name) => {
    const snake = name.replace(/(?<!^)(?=[A-Z])/g, '_').toLowerCase();
    const hint = snake !== name && allowed.includes(snake) ? ` (did you mean \`${snake}\`?)` : '';
    return `${firstCharacters(quoted(name), 64)}${hint}`;
  });
  if (unknown.length > MAX_LISTED) described.push(`(+${unknown.length - MAX_LISTED} more)`);
  throw new Error(
    `Unknown field${unknown.length === 1 ? '' : 's'} for ${tool}: ${described.join(', ')}. ` +
      `Allowed fields: ${[...allowed].sort().map((name) => `\`${name}\``).join(', ')}. Next: remove or rename the field and retry.`,
  );
}
