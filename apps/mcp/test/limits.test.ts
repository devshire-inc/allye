import { describe, expect, it } from 'vitest';
import { AllyeApi } from '../src/api/client.ts';
import type { RequestContext, Tool } from '../src/server.ts';
import { TOOLS } from '../src/tools/index.ts';

// A limit of a text counts characters as Python does: an emoji is one, although JavaScript counts two units.

const caller = { kind: 'token', token: 'invented-token' } as const;
const context: RequestContext = {
  api: new AllyeApi({ apiUrl: 'http://127.0.0.1:1', timeoutMs: 1, credential: undefined }, caller),
  caller,
  kbBaseUrl: '',
};

type Schema = { properties?: Record<string, Schema>; anyOf?: Schema[]; oneOf?: Schema[]; maxLength?: number; const?: string };

/** Each text field of a tool that shows clients a limit. */
const limited = (tool: Tool) =>
  ((tool.inputSchema as Schema).oneOf ?? [tool.inputSchema as Schema]).flatMap((branch) =>
    Object.entries(branch.properties ?? {}).flatMap(([field, schema]) => {
      const max = [schema, ...(schema.anyOf ?? [])].find((option) => option.maxLength !== undefined)?.maxLength;
      return max === undefined ? [] : [{ tool, action: branch.properties?.action?.const, field, max }];
    }),
  );

const refusal = async (tool: Tool, args: Record<string, unknown>): Promise<string> => {
  try {
    return (await tool.run(args, context)).text;
  } catch (error) {
    return (error as Error).message;
  }
};

describe('the text limits of all tools', () => {
  const cases = TOOLS.flatMap(limited).map((entry) => [`${entry.tool.name} ${entry.action ?? ''} ${entry.field}`, entry] as const);

  it('are found in the published schemas', () => {
    expect(cases.length).toBeGreaterThan(20);
  });

  it.each(cases)('%s takes an emoji as one character', async (_label, { tool, action, field, max }) => {
    const about = new RegExp(`\\b${field}: (Too big|String should have at most)`);
    const args = (count: number) => ({ ...(action ? { action } : {}), [field]: '😀'.repeat(count) });
    expect(await refusal(tool, args(max))).not.toMatch(about);
    expect(await refusal(tool, args(max + 1))).toMatch(about);
  });
});
