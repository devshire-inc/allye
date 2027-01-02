import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AllyeApi } from '../../src/api/client.ts';
import { McpHttpError } from '../../src/api/errors.ts';
import type { RequestContext, Tool } from '../../src/server.ts';
import { epics } from '../../src/tools/epics.ts';
import { projects, stripRepositoryUrl } from '../../src/tools/projects.ts';
import { specs } from '../../src/tools/specs.ts';
import { tasks } from '../../src/tools/tasks.ts';
import { FakeApi, type Reply } from '../support/fake-api.ts';
import { meaningOf } from '../support/schema.ts';
import { explained, readOnlyReply } from '../support/read-only.ts';

// What the recorded calls of the contract do not show.

let api: FakeApi;
beforeAll(async () => {
  api = await FakeApi.start();
});
afterAll(() => api.stop());
beforeEach(() => api.use(() => ({ status: 404 })));

const run = async (tool: Tool, args: Record<string, unknown>) => {
  const caller = { kind: 'token', token: 'invented-token' } as const;
  const connection = { apiUrl: api.url, timeoutMs: 5000, credential: undefined };
  const context: RequestContext = { api: new AllyeApi(connection, caller), caller, kbBaseUrl: '' };
  return tool.run(args, context);
};
const answers = (...replies: Reply[]) => api.use(() => replies.shift() ?? { status: 404 });
const data = (value: unknown): Reply => ({ body: { data: value } });

describe('the schemas with a shared definition', () => {
  type Branch = { $defs?: unknown; properties: { action: { const: string } } };
  const recorded: { tools: { name: string; inputSchema: { oneOf: Branch[] } }[] } = JSON.parse(
    readFileSync(new URL('../../contract/definitions.json', import.meta.url), 'utf8'),
  );

  // The recorded schema keeps `$defs` inside a branch, so each branch is its own root here.
  it.each([specs, tasks])('means the same as the recorded one, branch by branch: $name', (tool) => {
    const wanted = recorded.tools.find(({ name }) => name === tool.name)?.inputSchema.oneOf ?? [];
    const offered = tool.inputSchema.oneOf as Branch[];
    expect(offered.map((branch) => meaningOf(branch))).toEqual(wanted.map((branch) => meaningOf(branch)));
  });
});

describe('approval', () => {
  it.each(['true', 1, 'yes', false])('takes only the boolean true, not %j', async (user_requested) => {
    await expect(run(specs, { action: 'spec_approve', spec: 'ALY-7', user_requested })).rejects.toThrow(
      'spec_approve requires user_requested=true',
    );
    expect(api.calls).toEqual([]);
  });
});

describe('a repository address', () => {
  it.each([
    ['https://user:p@ss/w?rd@host.test/org/repo.git?token=x#y', 'https://host.test/org/repo.git'],
    ['git@host.test:org/repo', 'host.test:org/repo'],
    ['https:/user:secret%40host.test/org/repo;a=b', 'https:/host.test/org/repo'],
  ])('leaves no user information, query or fragment: %s', (url, stripped) => {
    expect(stripRepositoryUrl(url)).toBe(stripped);
  });

  it('is stripped before it goes to the API', async () => {
    answers(data({ status: 'not_found', repository_url: 'host.test/org/repo' }));
    await run(projects, { action: 'project_resolve', repository_url: 'https://me:secret@host.test/org/repo' });
    expect(api.calls[0]?.body).toEqual({ repository_url: 'https://host.test/org/repo' });
  });
});

describe('a refusal of the API', () => {
  const refuse = (status: number, code: string, details: Record<string, unknown> = {}) =>
    answers({ status, body: { code, message: 'Refused.', details } });

  it('is a tool error with the next step', async () => {
    refuse(409, 'EPIC_INVALID_TRANSITION', { from: 'done', allowed_actions: [] });
    expect(await run(epics, { action: 'epic_cancel', epic: 'ALY-3' })).toEqual({
      isError: true,
      text: 'Error (EPIC_INVALID_TRANSITION): Refused.\nepic_cancel is not allowed from done.\nAllowed from done: none.',
    });
  });

  it('keeps a failure of the permission out of the tool result', async () => {
    refuse(403, 'MCP_FORBIDDEN');
    await expect(run(tasks, { action: 'task_get', task: 'ALY-7.1' })).rejects.toThrow(McpHttpError);
  });
});

describe('me', () => {
  it('is the user of the profile with a personal access token', async () => {
    const userId = '33333333-3333-3333-3333-333333333333';
    answers(data({ user: { id: userId } }), data({ key: 'ALY-7.1', status: 'todo' }));
    await run(tasks, { action: 'task_create', spec: 'ALY-7', title: 'Do it', assignee_id: ' ME ' });
    expect(api.calls[1]?.body).toMatchObject({ assignee_id: userId });
  });

  it('is refused when no user is known', async () => {
    answers(data({}));
    await expect(run(tasks, { action: 'task_create', spec: 'ALY-7', title: 'x', assignee_id: 'me' })).rejects.toThrow(
      "could not resolve 'me' to your user id",
    );
  });
});

describe('a read-only organization', () => {
  it.each([
    [projects, { action: 'project_create', name: 'Site', key: 'SITE' }],
    [epics, { action: 'epic_cancel', epic: 'ALY-3' }],
    [specs, { action: 'spec_submit', spec: 'ALY-7' }],
    [tasks, { action: 'task_start', task: 'ALY-7.1' }],
  ])('is explained by a write of $name', async (tool, args) => {
    api.use(({ method }) => (method === 'GET' ? data({ teams: [{ id: '11111111-1111-1111-1111-111111111111' }] }) : readOnlyReply()));

    expect(await run(tool, args)).toEqual(explained());
    expect(api.calls.some(({ method }) => method !== 'GET')).toBe(true);
  });

  it('still answers a read', async () => {
    api.use(({ method }) => (method === 'GET' ? data([{ key: 'ALY-7', title: 'Queue' }]) : readOnlyReply()));

    const result = await run(specs, { action: 'spec_list' });

    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('ALY-7');
  });
});
