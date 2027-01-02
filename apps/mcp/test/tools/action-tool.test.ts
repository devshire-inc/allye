import { expect, it, describe } from 'vitest';
import { z } from 'zod';
import { AllyeApi } from '../../src/api/client.ts';
import { McpHttpError } from '../../src/api/errors.ts';
import type { RequestContext, Tool } from '../../src/server.ts';
import { action, advertisedAs, defineActionTool, defineTool, field, optional } from '../../src/tools/action-tool.ts';
import { AllyeApiError } from '../../src/api/errors.ts';
import { explained, FIX_URL, SENTENCE, withoutAddress } from '../support/read-only.ts';

const caller = { kind: 'token', token: undefined } as const;
const context: RequestContext = {
  api: new AllyeApi({ apiUrl: 'http://127.0.0.1:1', timeoutMs: 1, credential: undefined }, caller),
  caller,
  kbBaseUrl: '',
};
const run = async (tool: Tool, args: Record<string, unknown>) => tool.run(args, context);
const TEAM = '11111111-1111-1111-1111-111111111111';

const notes = defineActionTool({
  name: 'notes',
  description: 'Notes.',
  actions: {
    note_list: action({
      fields: {
        limit: z.int().min(1).max(20).default(20).describe('How many.'),
        score: optional(z.number()),
        done: optional(z.boolean()),
        query: optional(z.string()),
        positions: optional(z.array(z.int())),
        team_id: advertisedAs(field.uuid().nullable(), { type: 'string', format: 'uuid', description: 'Ignored.' }).default(null),
      },
      run: async (args) => JSON.stringify(args),
    }),
    note_update: action({
      fields: { note: z.string().min(1), title: optional(field.title()), steps: z.array(z.strictObject({ text: z.string() })).default([]) },
      check: ({ title, steps }, refuse) => {
        if (title === null && steps.length === 0) refuse('note_update requires at least one of: title, steps');
      },
      run: async ({ note }) => {
        if (note === 'grant') throw new McpHttpError(401, 'MCP_GRANT_INVALID', 'No grant.');
        throw new Error(`no note ${note}`);
      },
    }),
  },
  explain: (error, args) => ({ text: `${args.action as string}: ${(error as Error).message}`, isError: true }),
});

describe('a tool with one list of fields per action', () => {
  it('shows clients one branch per action', () => {
    const [list, update] = notes.inputSchema.oneOf as Record<string, unknown>[];
    expect(list).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', const: 'note_list' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 20, description: 'How many.' },
        score: { anyOf: [{ type: 'number' }, { type: 'null' }], default: null },
        done: { anyOf: [{ type: 'boolean' }, { type: 'null' }], default: null },
        query: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null },
        positions: { anyOf: [{ type: 'array', items: { type: 'integer' } }, { type: 'null' }], default: null },
        team_id: { type: 'string', format: 'uuid', description: 'Ignored.', default: null },
      },
    });
    expect(update?.required).toEqual(['action', 'note']);
  });

  it('fills the defaults, and accepts null for what may be left out', async () => {
    const defaults = { action: 'note_list', limit: 20, score: null, done: null, query: null, positions: null, team_id: null };
    expect(JSON.parse((await run(notes, { action: 'note_list' })).text)).toEqual(defaults);
    expect(JSON.parse((await run(notes, { ...defaults, team_id: null })).text)).toEqual(defaults);
    await expect(run(notes, { action: 'note_list', limit: null })).rejects.toThrow('limit: ');
  });

  it('reads numbers and booleans from texts, as agents send them, and never changes a text', async () => {
    const sent = { action: 'note_list', limit: '5', score: '0.5', done: 'True', query: '7', positions: ['1', 2], team_id: TEAM };
    const { text } = await run(notes, sent);
    expect(JSON.parse(text)).toMatchObject({ limit: 5, score: 0.5, done: true, query: '7', positions: [1, 2], team_id: TEAM });
    expect(JSON.parse((await run(notes, { action: 'note_list', done: 0 })).text)).toMatchObject({ done: false });
  });

  it.each([
    [{ limit: '5.5' }, 'limit'],
    [{ limit: '' }, 'limit'],
    [{ limit: 'canary' }, 'limit'],
    [{ limit: 21 }, 'limit'],
    [{ limit: [5] }, 'limit'],
    [{ score: 'canary' }, 'score'],
    [{ done: 'canary' }, 'done'],
    [{ done: 2 }, 'done'],
    [{ query: 7 }, 'query'],
    [{ positions: ['canary'] }, 'positions.0'],
    [{ team_id: 'canary' }, 'team_id'],
    [{ other: 'canary' }, 'other'],
    // A name that every object has is a wrong field like any other.
    [JSON.parse('{"__proto__": 1}') as object, '__proto__'],
  ])('names the wrong field of %j and never repeats its value', async (args, name) => {
    const message = await run(notes, { ...args, action: 'note_list' }).then(() => '', (error: Error) => error.message);
    expect(message).toMatch(new RegExp(`^Invalid arguments for note_list: ${name.replace('.', '\\.')}: `));
    expect(message).not.toContain('canary');
  });

  it('refuses with our own sentence, and with the place inside a list', async () => {
    await expect(run(notes, { action: 'note_update', note: 'a' })).rejects.toThrow(
      /^Invalid arguments for note_update: note_update requires at least one of: title, steps$/,
    );
    await expect(run(notes, { action: 'note_update', note: 'a', steps: [{ text: 'a', more: 1 }] })).rejects.toThrow('steps.0.more: ');
  });

  it.each([[{}, ''], [{ action: 'note_delete' }, " 'note_delete'"], [{ action: 'constructor' }, " 'constructor'"]])(
    'lists the actions for %j',
    async (args, received) => {
      await expect(run(notes, args)).rejects.toThrow(`Unsupported notes action${received}. Use one of: note_list, note_update`);
    },
  );

  it('explains its errors, but never one of the sign-in', async () => {
    const change = { action: 'note_update', title: 'x' };
    expect(await run(notes, { ...change, note: 'a' })).toEqual({ text: 'note_update: no note a', isError: true });
    await expect(run(notes, { ...change, note: 'grant' })).rejects.toBeInstanceOf(McpHttpError);
  });
});

describe('a tool with one list of fields', () => {
  const withFields = (unknownFields: 'ignore' | 'refuse' | 'explain') =>
    defineTool({
      name: 'flat',
      description: 'Flat.',
      unknownFields,
      fields: { action: z.enum(['one', 'two']).default('one'), team_query: optional(z.string()) },
      run: async (args) => JSON.stringify(args),
    });

  it('ignores, refuses or explains an unknown field', async () => {
    expect((await run(withFields('ignore'), { other: 1 })).text).toBe('{"action":"one","team_query":null}');
    expect(withFields('ignore').inputSchema).not.toHaveProperty('additionalProperties');
    await expect(run(withFields('refuse'), { other: 1 })).rejects.toThrow('Invalid arguments for flat: other: ');
    await expect(run(withFields('explain'), { teamQuery: 1, 'a\nb': 2 })).rejects.toThrow(
      "Unknown fields for flat: 'teamQuery' (did you mean `team_query`?), 'a\\nb'. Allowed fields: `action`, `team_query`. Next: remove or rename the field and retry.",
    );
  });

  it('keeps the explanation short', async () => {
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`${'x'.repeat(100)}${index}`, 1]));
    const message = await run(withFields('explain'), many).then(() => '', (error: Error) => error.message);
    expect(message).toContain('(+2 more)');
    expect(message.length).toBeLessThan(900);
  });

  it('lists the actions for a wrong one', async () => {
    await expect(run(withFields('refuse'), { action: 'three' })).rejects.toThrow(/Invalid arguments for flat: .*one.*two/);
  });
});

describe('the explanation of a read-only organization', () => {
  const refused = (apiMessage: string | undefined, fixUrl: unknown, reason = 'cancelled') => {
    const write = defineTool({
      name: 'write',
      description: 'Writes.',
      unknownFields: 'ignore',
      fields: {},
      run: async () => {
        throw new AllyeApiError('canary', 403, { code: 'ORGANIZATION_READ_ONLY', apiMessage, details: { reason, fixUrl } });
      },
      explain: () => ({ text: 'canary of the tool' }),
    });
    return run(write, {});
  };

  it.each([
    FIX_URL,
    'http://localhost:3000/hq/settings/plan',
    'http://127.0.0.1/hq/settings/plan',
    'http://[::1]:3000/hq/settings/plan',
  ])('keeps the sentence of the API with %s, before the explanation of the tool', async (fixUrl) => {
    expect(await refused(` ${SENTENCE} `, fixUrl)).toEqual(explained());
  });

  it('does not mind an unknown reason', async () => {
    expect(await refused(SENTENCE, FIX_URL, 'something_new')).toEqual(explained());
  });

  it.each<[string, string | undefined, unknown]>([
    ['no sentence', undefined, FIX_URL],
    ['an empty sentence', '  ', FIX_URL],
    ['no address', SENTENCE, undefined],
    ['http to another machine', SENTENCE, 'http://app.allye.app/plan'],
    ['http to a name like localhost', SENTENCE, 'http://localhost.evil.test/plan'],
    ['another scheme', SENTENCE, 'javascript:alert(1)'],
    ['a text that is no address', SENTENCE, '/hq/settings/plan'],
    ['an address that is no text', SENTENCE, [FIX_URL]],
  ])('has the fixed sentence and no address with %s', async (_name, apiMessage, fixUrl) => {
    expect(await refused(apiMessage, fixUrl)).toEqual(withoutAddress);
  });
});
