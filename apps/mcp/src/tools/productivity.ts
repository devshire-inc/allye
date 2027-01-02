import { z } from 'zod';
import { isObject, type Json } from '../api/client.ts';
import { AllyeApiError, explainPlanLimit, explainReadOnly, isReadOnly, PLAN_LIMIT_CODE } from '../api/errors.ts';
import { MERMAID_HINT, shown } from '../format/intelligence.ts';
import {
  formatBuckets,
  formatItem,
  formatPartialChecklist,
  formatTodos,
  formatViewPage,
  isDay,
  TODO_HELP,
  withHeader,
} from '../format/productivity.ts';
import { errorResult, withLineBreaks } from '../format/text.ts';
import type { RequestContext, ToolResult } from '../server.ts';
import { defineTool, field, optional } from './action-tool.ts';

const PRIORITIES = ['high', 'low', 'medium', 'urgent'];
const STATUSES = ['cancelled', 'completed', 'in_progress', 'pending'];

const shortText = () => z.string().min(1).max(200);

const fields = {
  action: z
    .enum([
      'todo_create',
      'todo_list',
      'todo_get',
      'todo_update',
      'todo_delete',
      'todo_stats',
      'todo_search',
      'todo_overdue',
      'todo_upcoming',
      'todo_categories',
      'todo_tags',
      'todo_buckets',
      'todo_move',
      'todo_checklist_add',
      'todo_checklist_update',
      'todo_checklist_remove',
      'todo_help',
    ])
    .describe(
      'Productivity action (TODO). TODOs are personal, never shared. ' +
        'Use `todo_help` for what each action does and which parameters it takes.',
    ),
  id: optional(field.uuid()).describe('TODO item ID (UUID).'),
  title: optional(field.title()).describe('TODO title (required for create).'),
  content: optional(field.markdown()).describe(`Markdown content (required for create).${MERMAID_HINT}`),
  status: optional(z.string()).describe("TODO status. Values: pending (shown as 'backlog' in UI), in_progress, completed, cancelled."),
  priority: optional(z.string()).describe('TODO priority (low, medium, high, urgent).'),
  category: optional(z.string().max(100)).describe('Optional category.'),
  tags: optional(z.array(field.tag())).describe('Tag list.'),
  due_date: optional(field.dateTime()).describe('TODO due date (ISO 8601).'),
  limit: z.int().min(1).max(100).default(20).describe('Result limit for list/search.'),
  offset: z.int().min(0).default(0).describe('Pagination offset.'),
  query: optional(z.string()).describe('Search term.'),
  days: optional(z.int().min(1).max(30)).describe('Day window for upcoming.'),
  scheduled_for: optional(field.date()).describe('Planned day (YYYY-MM-DD) for create/update.'),
  spec_key: optional(z.string().min(1).max(50)).describe('Spec key (e.g. ALY-146) to link (create/update) or filter (list).'),
  clear: optional(z.array(z.enum(['scheduled_for', 'spec'])).max(2)).describe('Fields to unset on update: scheduled_for and/or spec.'),
  bucket: optional(z.enum(['today', 'upcoming', 'someday', 'logbook'])).describe('Planning view for todo_list.'),
  timezone: z.string().max(64).default('UTC').describe('IANA timezone (e.g. America/Sao_Paulo) used to compute today.'),
  cursor: optional(z.string().max(500)).describe('Next-page cursor returned by a bucket listing (pass unchanged).'),
  before_id: optional(field.uuid()).describe('Place the TODO before this TODO ID.'),
  after_id: optional(field.uuid()).describe('Place the TODO after this TODO ID.'),
  item_id: optional(field.uuid()).describe('Checklist item ID.'),
  text: optional(shortText()).describe('Checklist item text (max 200 chars).'),
  done: optional(z.boolean()).describe('Checklist item done flag.'),
  checklist: optional(z.array(shortText()).max(50)).describe('Checklist item texts to add when creating a TODO (max 50).'),
  team_id: optional(field.uuid()).describe('Deprecated, ignored: TODOs are personal, never shared.'),
};

type Args = z.output<z.ZodObject<typeof fields>>;

/** A value that this tool refuses before it calls the API. */
class InputError extends Error {}

// Days and times ---------------------------------------------------------------------------------

/** Minutes east of UTC and the calendar parts of `instant` in `zone`. */
function wallClock(zone: Intl.DateTimeFormat, instant: number): { day: string; offset: number } {
  const parts = Object.fromEntries(zone.formatToParts(instant).map(({ type, value }) => [type, value]));
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  const local = Date.parse(`${day}T${parts.hour}:${parts.minute}:${parts.second}Z`);
  return { day, offset: Math.floor((local - Math.floor(instant / 1000) * 1000) / 60_000) };
}

function zoneOf(name: string): Intl.DateTimeFormat {
  const unknown = new InputError(`Unknown timezone '${name}'. Use an IANA name like America/Sao_Paulo.`);
  // Intl also takes offsets and any spelling of capitals. Only the names of the IANA list are accepted.
  if (!/^[A-Z][\w+-]*(\/[A-Z][\w+-]*)*$/.test(name)) throw unknown;
  let zone: Intl.DateTimeFormat;
  try {
    zone = new Intl.DateTimeFormat('en-US', {
      timeZone: name,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    throw unknown;
  }
  const resolved = zone.resolvedOptions().timeZone;
  if (resolved !== name && resolved.toLowerCase() === name.toLowerCase()) throw unknown;
  return zone;
}

/** The day of the person, and the offset at noon of that day, which is how the API counts a day. */
function todayIn(timezone: string): { today: string; offset: number } {
  const zone = zoneOf(timezone);
  const { day } = wallClock(zone, Date.now());
  const noon = Date.parse(`${day}T12:00:00Z`);
  const guess = wallClock(zone, noon).offset;
  return { today: day, offset: wallClock(zone, noon - guess * 60_000).offset };
}

const BAD_DATE = 'Invalid date format. Use YYYY-MM-DD or a full ISO date (e.g. 2024-12-31T23:59:59Z).';

/** A date or time as the API gets it: `YYYY-MM-DDTHH:MM:SS`, with microseconds and offset when given. */
function isoDateTime(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-](\d{2}):(\d{2}))?)?$/.exec(value.trim());
  const [, date = '', hour = '00', minute = '00', second = '00', fraction, zone, offsetHour = '0', offsetMinute = '0'] = match ?? [];
  const inRange = Number(hour) < 24 && Number(minute) < 60 && Number(second) < 60;
  if (!match || !isDay(date) || !inRange || Number(offsetHour) * 60 + Number(offsetMinute) >= 1440) throw new InputError(BAD_DATE);
  const micro = fraction ? fraction.slice(1, 7).padEnd(6, '0') : '';
  const offset = zone === 'Z' || zone === '-00:00' ? '+00:00' : (zone ?? '');
  return `${date}T${hour}:${minute}:${second}${Number(micro) ? `.${micro}` : ''}${offset}`;
}

function dayOf(value: string, name: string): string {
  const day = value.trim().slice(0, 10);
  if (!isDay(day)) throw new InputError(`${name} must be YYYY-MM-DD.`);
  return day;
}

const plannedDay = (value: string): string => dayOf(value, 'scheduled_for');

function checkOneDay(dueDate: string | null, scheduledFor: string | null): void {
  if (!dueDate || !scheduledFor) return;
  if (dayOf(dueDate, 'due_date') !== plannedDay(scheduledFor)) {
    throw new InputError('due_date and scheduled_for must be the same day; use scheduled_for alone to plan the todo.');
  }
}

// Answers of the API -----------------------------------------------------------------------------

const LIST_KEYS = ['todo_items', 'items', 'todos'];

/** The list of an answer, which the routes put at different depths. */
function listIn(answer: unknown, keys: readonly string[] = LIST_KEYS): Json[] {
  const found = (value: unknown): unknown[] | undefined => {
    if (!isObject(value)) return undefined;
    return keys.map((key) => value[key]).find(Array.isArray);
  };
  const data = isObject(answer) ? answer.data : undefined;
  const list = Array.isArray(answer) ? answer : (found(answer) ?? (Array.isArray(data) ? data : found(data)));
  return (list ?? []) as Json[];
}

function textsIn(answer: unknown, key: string): string[] {
  const list = isObject(answer) ? answer[key] || answer.data : answer;
  return Array.isArray(list) ? list.map((entry) => shown(entry)) : [];
}

const asTodo = (answer: unknown): Json => (isObject(answer) ? answer : {});

const getTodo = (context: RequestContext, item: string): Promise<unknown> =>
  context.api.call('GET /api/todo-items/:item', { path: { item }, query: { returnContent: false } });

/** The counts of a checklist after a write. A failed read must not fail an action that already happened. */
async function progress(context: RequestContext, item: string): Promise<string> {
  try {
    const todo = asTodo(await getTodo(context, item));
    const { checklist_total: total, checklist_done: done } = todo;
    if (Number.isInteger(total) && Number.isInteger(done)) return `Checklist: ${shown(done)}/${shown(total)} done`;
  } catch {
    // The same text as for an answer without counts.
  }
  return 'Checklist counts could not be fetched.';
}

// Actions ----------------------------------------------------------------------------------------

/** The texts that refuse a priority or a status, in the order of the checks. */
function invalidChoice({ priority, status }: { priority?: string | null; status: string | null }): string | undefined {
  for (const [name, value, valid] of [
    ['priority', priority, PRIORITIES],
    ['status', status, STATUSES],
  ] as const) {
    if (value && !valid.includes(value)) return `❌ Invalid ${name}: '${value}'\n\nValid values are: ${valid.join(', ')}`;
  }
  return undefined;
}

/** The fields without those that are `null` or an empty text. */
const filled = (values: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null && value !== undefined && value !== ''));

async function create(args: Args, context: RequestContext): Promise<string | ToolResult> {
  const { title, content, due_date: dueDate, scheduled_for: scheduledFor, checklist } = args;
  if (!title || !content) return '❌ Provide title and content to create a TODO.';
  const refused = invalidChoice(args);
  if (refused) return refused;
  checkOneDay(dueDate, scheduledFor);
  const items = checklist ?? [];
  if (items.some((item) => !item.trim())) throw new InputError('checklist must be a list of non-empty strings.');

  const body = filled({
    title,
    content: withLineBreaks(content),
    status: args.status || 'pending',
    priority: args.priority || 'medium',
    category: args.category,
    tags: args.tags ?? [],
    dueDate: dueDate ? isoDateTime(dueDate) : null,
    scheduledFor: scheduledFor ? plannedDay(scheduledFor) : null,
    specKey: args.spec_key,
  });
  const created = asTodo(await context.api.call('POST /api/todo-items', { body }));
  const done = '✅ TODO created successfully!';
  if (items.length === 0) return withHeader(done, created);

  const added: unknown[] = [];
  const todo = { ...created, checklist: added };
  const id = created.id;
  if (!id) {
    const failure = { index: 0, message: 'the API response had no todo id to attach items to.' };
    return formatPartialChecklist(todo, failure, items);
  }
  // One by one, after the todo exists. The first failure stops: the created todo must never be lost.
  for (const [index, text] of items.entries()) {
    try {
      added.push(await context.api.call('POST /api/todo-items/:item/checklist', { path: { item: String(id) }, body: { text } }));
    } catch (error) {
      if (isReadOnly(error)) {
        return errorResult(formatPartialChecklist(todo, { index, message: explainReadOnly(error), final: true }, items));
      }
      const message = error instanceof Error ? error.message : String(error);
      return formatPartialChecklist(todo, { index, message }, items);
    }
  }
  return withHeader(done, todo);
}

async function listTodos(args: Args, context: RequestContext): Promise<string> {
  const { status, bucket, tags, limit, offset, priority, category, spec_key: spec } = args;
  const refused = invalidChoice({ status });
  if (refused) return refused;
  if (bucket && status) throw new InputError('Use bucket or status, not both.');
  if (bucket && tags && tags.length > 1) throw new InputError('A bucket listing filters by one tag; pass a single tag.');

  if (bucket) {
    const { timezone } = args;
    const query = { limit, today: todayIn(timezone).today, cursor: args.cursor, q: args.query, priority, tag: tags?.[0], category, spec };
    const page = await context.api.call('GET /api/todo-items/views/:bucket', {
      path: { bucket },
      query: filled(query) as Record<string, string | number>,
    });
    return formatViewPage(listIn(page, ['items']), asTodo(page).next_cursor, { bucket, timezone });
  }

  const read = async (wanted: string | null, ofSpec: string | null): Promise<Json[]> => {
    const query = filled({ limit, offset, status: wanted, priority, category, spec: ofSpec }) as Record<string, string | number>;
    return listIn(await context.api.call('GET /api/todo-items', { query }));
  };
  // A status or a spec is one request: the spec filter already gives only open todos.
  const todos = status || spec ? await read(status, spec) : [...(await read('pending', null)), ...(await read('in_progress', null))];
  if (todos.length === 0) return '📋 No TODOs found.';
  return `📋 **TODOs (${todos.length}):**\n\n${formatTodos(todos)}`;
}

async function update(args: Args, context: RequestContext, item: string): Promise<string> {
  const refused = invalidChoice(args);
  if (refused) return refused;
  const { due_date: dueDate, scheduled_for: scheduledFor, spec_key: specKey } = args;
  checkOneDay(dueDate, scheduledFor);

  const clears: Record<string, null> = {};
  for (const name of args.clear ?? []) {
    if (name === 'spec' ? specKey : scheduledFor) throw new InputError(`${name} cannot be set and cleared in one call.`);
    if (name === 'scheduled_for' && dueDate) {
      throw new InputError('scheduled_for cannot be cleared while setting due_date; due_date plans the todo on its day.');
    }
    clears[name === 'spec' ? 'specKey' : 'scheduledFor'] = null;
  }
  const body = {
    ...filled({
      title: args.title,
      content: withLineBreaks(args.content),
      status: args.status,
      priority: args.priority,
      category: args.category,
      tags: args.tags,
      dueDate: dueDate ? isoDateTime(dueDate) : null,
      scheduledFor: scheduledFor ? plannedDay(scheduledFor) : null,
      specKey,
    }),
    ...clears,
  };
  if (Object.keys(body).length === 0) throw new InputError('No field was given to update.');
  const todo = await context.api.call('PATCH /api/todo-items/:item', { path: { item }, body });
  return withHeader('✅ TODO updated', asTodo(todo));
}

async function run(args: Args, context: RequestContext): Promise<string | ToolResult> {
  // TODOs belong to the person: no team is resolved or sent, and `team_id` is ignored.
  const { api } = context;
  const { id, item_id: checklistItem, text, done } = args;

  switch (args.action) {
    case 'todo_help':
      return TODO_HELP;
    case 'todo_create':
      return create(args, context);
    case 'todo_list':
      return listTodos(args, context);

    case 'todo_get':
      if (!id) return '❌ Provide the ID to get a TODO.';
      return withHeader('📋 TODO found', asTodo(await getTodo(context, id)), true);

    case 'todo_update':
      if (!id) return '❌ Provide the ID to update a TODO.';
      return update(args, context, id);

    case 'todo_delete':
      if (!id) return '❌ Provide the ID to delete a TODO.';
      await api.call('DELETE /api/todo-items/:item', { path: { item: id } });
      return `🗑️ TODO ${id} removed successfully.`;

    case 'todo_stats': {
      const stats = asTodo(await api.call('GET /api/todo-items/stats'));
      return ['📊 **TODO Statistics**', ...Object.entries(stats).map(([key, value]) => `- ${key}: ${shown(value)}`)].join('\n');
    }

    case 'todo_search': {
      if (!args.query) return '❌ Provide a search term (query).';
      // The API has no pages for a search.
      const todos = listIn(await api.call('GET /api/todo-items/search', { query: { q: args.query } }));
      if (todos.length === 0) return '🔍 No TODOs found for the search.';
      return `🔍 **Search results (${todos.length}):**\n\n${formatTodos(todos)}`;
    }

    case 'todo_overdue': {
      const todos = listIn(await api.call('GET /api/todo-items/overdue'));
      if (todos.length === 0) return '✅ No overdue TODOs at the moment.';
      return `⏰ **Overdue TODOs (${todos.length}):**\n\n${formatTodos(todos)}`;
    }

    case 'todo_upcoming': {
      const todos = listIn(await api.call('GET /api/todo-items/upcoming', { query: { days: args.days } }));
      if (todos.length === 0) return '📅 No TODOs scheduled for the specified period.';
      const period = args.days ? ` next ${args.days} days` : '';
      return `📅 Scheduled TODOs (${todos.length}):${period}\n\n${formatTodos(todos)}`;
    }

    case 'todo_categories': {
      const categories = textsIn(await api.call('GET /api/todo-items/categories'), 'categories');
      if (categories.length === 0) return '🌿 No categories registered yet.';
      return `🌿 **Categories in use:**\n${categories.map((category) => `- ${category}`).join('\n')}`;
    }

    case 'todo_tags': {
      const tags = textsIn(await api.call('GET /api/todo-items/tags'), 'tags');
      if (tags.length === 0) return '🔖 No tags registered yet.';
      return `🔖 **Tags in use:**\n${tags.map((tag) => `- ${tag}`).join('\n')}`;
    }

    case 'todo_buckets': {
      const { today, offset } = todayIn(args.timezone);
      return formatBuckets(asTodo(await api.call('GET /api/todo-items/views', { query: { utc_offset: offset, today } })));
    }

    case 'todo_move': {
      if (!id) return '❌ Provide the ID to move a TODO.';
      const { before_id: beforeId, after_id: afterId } = args;
      if (!beforeId && !afterId) throw new InputError('Provide before_id or after_id.');
      const result = asTodo(
        await api.call('POST /api/todo-items/:item/move', { path: { item: id }, body: filled({ beforeId, afterId }) }),
      );
      const todo = asTodo(result.todo);
      const lines = [withHeader('✅ TODO moved', todo), `Position: ${shown(todo.position, 'n/a')}`];
      if (result.renumbered) lines.push('The list was renumbered: many positions changed, refetch your views.');
      return lines.join('\n');
    }

    case 'todo_checklist_add': {
      if (!id || !text) return '❌ Provide the ID and text to add a checklist item.';
      const item = await api.call('POST /api/todo-items/:item/checklist', { path: { item: id }, body: { text } });
      return formatItem('✅ Checklist item added', item, await progress(context, id));
    }

    case 'todo_checklist_update': {
      if (!id || !checklistItem) return '❌ Provide the ID and item_id to update a checklist item.';
      if (text === null && done === null) throw new InputError('Provide text and/or done.');
      const item = await api.call('PATCH /api/todo-items/:item/checklist/:checklistItem', {
        path: { item: id, checklistItem },
        body: filled({ text, done }),
      });
      return formatItem('✅ Checklist item updated', item, await progress(context, id));
    }

    case 'todo_checklist_remove': {
      if (!id || !checklistItem) return '❌ Provide the ID and item_id to remove a checklist item.';
      await api.call('DELETE /api/todo-items/:item/checklist/:checklistItem', { path: { item: id, checklistItem } });
      return `🗑️ Checklist item ${checklistItem} removed from TODO ${id}.\n${await progress(context, id)}`;
    }
  }
}

// Errors -----------------------------------------------------------------------------------------

const NOT_FOUND = 'No todo with that id in your list.';

/** Fixed texts per code of the API. Another person's todo must read exactly as an unknown one. */
const ERROR_TEXTS: Readonly<Record<string, string>> = {
  TODO_NOT_FOUND: NOT_FOUND,
  CHECKLIST_ITEM_NOT_FOUND: 'No checklist item with that id in that todo.',
  TODO_CLOSED: 'Reopen the todo before moving it.',
  CHECKLIST_LIMIT_REACHED: 'The checklist is full (50 items per todo, 20000 per user). Remove an item first.',
  TODO_LIMIT_REACHED: 'You reached the limit of 10000 todos. Delete completed todos first.',
  TODO_DATE_IN_PAST: 'That date is in the past. Pick today or a later date.',
  TODO_DATE_CONFLICT: 'scheduled_for and due_date name different days. Send one of them or the same day.',
  INVALID_CURSOR: 'The cursor is not valid: request the first page again without a cursor.',
};

/** A text that says what to do, and nothing of the inside of the server. */
function apiErrorText(error: AllyeApiError, specKey: string | null): string {
  const { code = '', status, apiMessage } = error;
  if (code === 'SPEC_NOT_FOUND_OR_UNREADABLE') {
    return specKey
      ? `No spec '${specKey}' was found or you cannot read it. Check the key or drop spec_key.`
      : 'No spec was found or you cannot read it. Check the spec key.';
  }
  if (Object.hasOwn(ERROR_TEXTS, code)) return ERROR_TEXTS[code]!;
  if (code === 'VALIDATION_FAILED') {
    if (apiMessage?.toLowerCase().includes('id must be a uuid')) return 'That id is not a valid todo id (UUID).';
    const name = error.details.field;
    if (typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_.]{0,39}$/.test(name)) return `The API rejected the request: ${name}`;
    return 'The API rejected the request. Check the parameters and try again.';
  }
  if (status === 429) return 'Too many requests. Wait a moment and try again later.';
  if (status === 401) return 'Not authorised; reconnect the Allye MCP.';
  if (status === 403) return specKey ? 'You are not allowed to read that spec.' : 'You are not allowed to do that.';
  if (status === 404) {
    if (!specKey || !code) return NOT_FOUND;
    // With a spec key, the text of the API says which thing is missing.
    if (code === PLAN_LIMIT_CODE) return explainPlanLimit(apiMessage);
    const message = apiMessage?.trim() || error.message.replace(/^HTTP \d{3} calling \S+?:\s*/, '').trim();
    const next = code === 'SPEC_NOT_FOUND' ? '\nNext: check the key with specs.spec_list.' : '';
    return `Error (${code}): ${message}${next}`;
  }
  if (status >= 400 && status < 500) return 'The API refused the request.';
  return 'The Allye API could not complete the request. Try again later.';
}

function explain(error: unknown, args: Args): ToolResult | undefined {
  if (error instanceof InputError) return errorResult(error.message);
  if (error instanceof AllyeApiError) return errorResult(apiErrorText(error, args.spec_key));
  return undefined;
}

export const productivity = defineTool({
  name: 'productivity',
  description: 'Allye Cloud productivity operations (TODOs).',
  unknownFields: 'explain',
  fields,
  run,
  explain,
});
