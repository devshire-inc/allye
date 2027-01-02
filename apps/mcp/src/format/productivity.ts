import { isObject, type Json } from '../api/client.ts';
import { shown } from './intelligence.ts';

/** The day of a date or time of the API, as it is written. Anything else stays as it is. */
function day(value: unknown): string {
  if (!value) return 'not set';
  const text = shown(value);
  const match = /^(\d{4}-\d{2}-\d{2})([T ]\d{2}(:?\d{2}(:?\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}(:?\d{2})?)?)?$/.exec(text);
  return match?.[1] && isDay(match[1]) ? match[1] : text;
}

/** Whether `YYYY-MM-DD` is a day that exists. */
export function isDay(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || text.startsWith('0000')) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

const checklistLine = (entry: Json): string =>
  `- [${entry.done ? 'x' : ' '}] ${shown(entry.text, '')} (id: ${shown(entry.id)})`;

export function formatTodo(todo: Json, showContent = false): string {
  const lines = [
    `📋 **${shown(todo.title, 'No title')}**`,
    `ID: ${shown(todo.id, 'N/A')}`,
    `Status: ${shown(todo.status, 'unknown')}`,
    `Priority: ${shown(todo.priority, 'unknown')}`,
    `Category: ${shown(todo.category || 'not set')}`,
    `Due date: ${day(todo.dueDate || todo.due_date)}`,
    `Created at: ${day(todo.createdAt || todo.created_at)}`,
  ];
  const scheduled = todo.scheduled_for || todo.scheduledFor;
  if (scheduled) lines.push(`Scheduled for: ${day(scheduled)}`);
  if (todo.status === 'completed') lines.push(`Completed at: ${day(todo.completedAt || todo.completed_at)}`);
  const closed = todo.closed_at || todo.closedAt;
  if (closed) lines.push(`Closed at: ${day(closed)}`);

  const entries = Array.isArray(todo.checklist) ? todo.checklist.filter(isObject) : [];
  let total = todo.checklist_total;
  let done = todo.checklist_done;
  if (!Number.isInteger(total)) {
    total = entries.length;
    done = entries.filter((entry) => entry.done).length;
  } else if (!Number.isInteger(done)) {
    done = 0;
  }
  if (total) lines.push(`Checklist: ${shown(done)}/${shown(total)} done`);
  lines.push(...entries.map(checklistLine));

  if (isObject(todo.spec)) {
    const key = todo.spec.state === 'ok' ? todo.spec.key : undefined;
    lines.push(key ? `Spec: ${shown(key)}` : 'Spec: spec unavailable');
  }
  if (showContent && todo.content) lines.push('', '**Content:**', shown(todo.content));
  return lines.join('\n');
}

export const formatTodos = (todos: readonly Json[]): string => todos.map((todo) => formatTodo(todo)).join('\n\n');

export const withHeader = (header: string, todo: Json, showContent = false): string =>
  `${header}\n\n${formatTodo(todo, showContent)}`;

/** The answer for a todo that was created when not all of its checklist was. */
export function formatPartialChecklist(
  todo: Json,
  failure: { index: number; message: string; final?: boolean },
  wanted: readonly string[],
): string {
  const added = wanted.slice(0, failure.index).map((item) => `- ${item}`);
  const remaining = wanted.slice(failure.index).map((item) => `- ${item}`);
  return [
    '⚠️ TODO created, but some checklist items were not added.',
    '',
    formatTodo(todo),
    '',
    `Checklist items added (${added.length}):`,
    ...(added.length > 0 ? added : ['- none']),
    `Checklist items NOT added (${remaining.length}):`,
    ...remaining,
    // A final refusal is already a whole error text, and nothing is to be sent again.
    failure.final ? failure.message : `Error: ${failure.message}`,
    '',
    `todo created: ${shown(todo.id)}; do not recreate it${failure.final ? '' : ', retry only the remaining items'}`,
  ].join('\n');
}

export const formatItem = (header: string, item: unknown, progress: string): string =>
  [header, checklistLine(isObject(item) ? item : {}), progress].join('\n');

export function formatBuckets(data: Json): string {
  const today = isObject(data.today) ? data.today : {};
  const count = (value: unknown) => shown(value, '0');
  return [
    '📅 **Todo views**',
    `Today: ${count(today.total)} (now ${count(today.now)}, overdue ${count(today.overdue)}, later ${count(today.later)}, ` +
      `closed today ${today.closed_today === null ? 'n/a' : shown(today.closed_today, 'n/a')})`,
    `Upcoming: ${count(data.upcoming)}`,
    `Someday: ${count(data.someday)}`,
    `Logbook: ${count(data.logbook)}`,
  ].join('\n');
}

export function formatViewPage(
  todos: readonly Json[],
  cursor: unknown,
  { bucket, timezone }: { bucket: string; timezone: string },
): string {
  const body = todos.length > 0 ? formatTodos(todos) : `No todos in ${bucket}.`;
  if (typeof cursor !== 'string' || !cursor) return body;
  const args = [`bucket=${bucket}`, `cursor=${cursor}`, ...(timezone ? [`timezone=${timezone}`] : [])];
  return (
    `${body}\n\nMore todos available. Call todo_list again with ${args.join(' ')} ` +
    '(same bucket, sort, timezone and filters; pass the cursor unchanged).'
  );
}

export const TODO_HELP = `📚 **Available actions for productivity**

| **Action** | **Description** |
| --- | --- |
| \`todo_create\` | Creates a new TODO. |
| \`todo_list\` | Lists TODOs. By default returns only pending and in_progress. To filter by status, use status parameter with values: pending (backlog), in_progress, completed, cancelled. Use bucket (today, upcoming, someday, logbook) with timezone for a planning view, or spec_key for the open TODOs of a spec; bucket and status are exclusive. |
| \`todo_get\` | Gets TODO details and content by ID. |
| \`todo_update\` | Updates fields of an existing TODO. |
| \`todo_delete\` | Removes a TODO by ID. |
| \`todo_stats\` | Returns aggregated TODO statistics. |
| \`todo_search\` | Searches TODOs by text term. |
| \`todo_overdue\` | Lists overdue TODOs. |
| \`todo_upcoming\` | Lists TODOs with upcoming due dates. |
| \`todo_categories\` | Lists registered categories. |
| \`todo_tags\` | Lists registered tags. |
| \`todo_buckets\` | Counts the Today (with now/overdue/later), Upcoming, Someday and Logbook views; use timezone (IANA) to compute today. |
| \`todo_move\` | Moves a TODO in your manual order: id plus before_id and/or after_id (neighbour TODO IDs); closed TODOs must be reopened first. |
| \`todo_checklist_add\` | Adds a checklist item (id, text) to a TODO. |
| \`todo_checklist_update\` | Edits or toggles a checklist item (id, item_id, text and/or done). |
| \`todo_checklist_remove\` | Removes a checklist item (id, item_id). |
| \`todo_help\` | Shows supported actions and their uses. |

**Rules**
- TODOs are personal, never shared: they belong to you, not to a team. \`team_id\` is deprecated and ignored on every todo action; no team is sent.
- Other users' TODO ids behave exactly like unknown ids.

**Parameters**
| **Parameter** | **Use** |
| --- | --- |
| \`scheduled_for\` | Planned day YYYY-MM-DD (create/update). \`due_date\` is the legacy alias: it sets the same planned day (its date part). |
| \`clear\` | Unset on update: \`scheduled_for\` and/or \`spec\`. |
| \`spec_key\` | Spec key (e.g. ALY-146): links on create/update, filters the open TODOs on \`todo_list\`. |
| \`bucket\` | \`todo_list\` view: today, upcoming, someday, logbook (exclusive with \`status\`). |
| \`timezone\` | IANA name (default UTC) to compute today; the offset is derived as minutes east of UTC. Unknown names are rejected. |
| \`cursor\` | Next-page cursor from a bucket listing; pass it back unchanged. |
| \`before_id\`, \`after_id\` | Neighbour TODO ids for \`todo_move\`. |
| \`item_id\`, \`text\`, \`done\` | Checklist item id, text (max 200) and done flag. |
| \`checklist\` | Item texts added on \`todo_create\` (max 50). |
| \`team_id\` | Deprecated, ignored. |

**Checklist progress**: \`todo_checklist_add\`, \`todo_checklist_update\` and \`todo_checklist_remove\` make a second read-only request to show the n/m progress.
`;
