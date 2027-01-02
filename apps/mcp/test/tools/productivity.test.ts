import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AllyeApi } from '../../src/api/client.ts';
import type { RequestContext } from '../../src/server.ts';
import { productivity } from '../../src/tools/productivity.ts';
import { FakeApi } from '../support/fake-api.ts';
import { explained, readOnlyReply } from '../support/read-only.ts';

const TODO = 'cccccccc-0000-4000-8000-000000000001';
const caller = { kind: 'token', token: 'invented-token' } as const;

let api: FakeApi;
beforeAll(async () => {
  api = await FakeApi.start();
});
afterAll(() => api.stop());
afterEach(() => vi.useRealTimers());

const context = (): RequestContext => ({
  api: new AllyeApi({ apiUrl: api.url, timeoutMs: 2000, credential: undefined }, caller),
  caller,
  kbBaseUrl: '',
});
const run = (args: Record<string, unknown>) => productivity.run(args, context());

describe('the day of the person', () => {
  it.each([
    // 2027-03-14 02:00 is the change to summer time in New York: the offset of noon counts.
    ['2027-03-14T05:30:00Z', 'America/New_York', '2027-03-14', '-240'],
    ['2027-01-15T23:30:00Z', 'Asia/Kolkata', '2027-01-16', '330'],
    ['2027-01-15T01:00:00Z', 'America/Sao_Paulo', '2027-01-14', '-180'],
  ])('at %s in %s is %s', async (now, timezone, today, offset) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
    api.use(() => ({ body: { data: {} } }));
    await run({ action: 'todo_buckets', timezone });
    expect(Object.fromEntries(api.calls[0]!.query)).toEqual({ today, utc_offset: offset });
  });

  it.each(['america/sao_paulo', 'utc', '+03:00', ''])('refuses the zone "%s"', async (timezone) => {
    api.use(() => ({}));
    expect(await run({ action: 'todo_buckets', timezone })).toEqual({
      text: `Unknown timezone '${timezone}'. Use an IANA name like America/Sao_Paulo.`,
      isError: true,
    });
    expect(api.calls).toHaveLength(0);
  });
});

it.each([
  ['2027-01-20T09:00:00.5-03:00', '2027-01-20T09:00:00.500000-03:00'],
  ['2027-01-20T09:00:00.000Z', '2027-01-20T09:00:00+00:00'],
  ['2027-01-20T09:00:00', '2027-01-20T09:00:00'],
])('sends the due date %s as %s', async (due_date, dueDate) => {
  api.use(() => ({ body: { data: {} } }));
  await run({ action: 'todo_update', id: TODO, due_date });
  expect(api.calls[0]!.body).toEqual({ dueDate });
});

it('keeps the created todo when the next checklist item cannot be added', async () => {
  api.use(({ path }) => (path.endsWith('/checklist') ? { status: 503, body: {} } : { body: { data: { id: TODO } } }));
  const { text } = await run({ action: 'todo_create', title: 't', content: 'c', checklist: ['one', 'two'] });
  expect(text).toContain('Error: The Allye API is unavailable.');
  expect(text).toContain(`todo created: ${TODO}; do not recreate it`);
  expect(api.calls).toHaveLength(2);
});

it('explains a read-only organization for a write of a todo', async () => {
  api.use(() => readOnlyReply());

  expect(await run({ action: 'todo_create', title: 't', content: 'c' })).toEqual(explained());
});

it('keeps the created todo, without retry advice, when the organization turns read-only at a checklist item', async () => {
  api.use(({ path }) => (path.endsWith('/checklist') ? readOnlyReply() : { body: { data: { id: TODO } } }));
  const { text, isError } = await run({ action: 'todo_create', title: 't', content: 'c', checklist: ['one', 'two'] });
  expect(isError).toBe(true);
  expect(text).toContain(`\n${explained().text}\n`);
  expect(text).toContain(`todo created: ${TODO}; do not recreate it`);
  expect(text).not.toMatch(/retry only|HTTP 403/);
  expect(api.calls).toHaveLength(2);
});
