import { isObject, type Json } from '../api/client.ts';
import type { ToolResult } from '../server.ts';

/** A refusal that the tool explains itself: the client shows it as an error. */
export const errorResult = (text: string): ToolResult => ({ text, isError: true });

/** `value` as Python shows a text, such as `'a\nb'` on one line. The recorded answers quote people's input this way. */
export function quoted(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const named: Readonly<Record<string, string>> = { '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t', [quote]: `\\${quote}` };
  const escape = (char: string): string => {
    const code = char.codePointAt(0) ?? 0;
    const hex = code.toString(16);
    if (code < 0x100) return `\\x${hex.padStart(2, '0')}`;
    return code < 0x10000 ? `\\u${hex.padStart(4, '0')}` : `\\U${hex.padStart(8, '0')}`;
  };
  const inner = [...value].map((char) => named[char] ?? (/[\p{C}\p{Z}]/u.test(char) && char !== ' ' ? escape(char) : char));
  return `${quote}${inner.join('')}${quote}`;
}

/** The first `count` characters. An emoji is one character, as in the Python server. */
export const firstCharacters = (text: string, count: number): string => [...text].slice(0, count).join('');

/**
 * Some clients send the two characters `\n` instead of a line break, which flattens Markdown. They become
 * line breaks only when the text has no real one: otherwise they are meant, as in a code sample.
 */
export function withLineBreaks<T extends string | null | undefined>(text: T): T | string {
  return text && !text.includes('\n') ? text.replaceAll('\\n', '\n') : text;
}

// Teams ------------------------------------------------------------------------------------------

/** A team from the API, whole or only some of its fields. */
export type Team = Json | null | undefined;

/** The line that formatters put before the text of a person. Nothing after it is ever changed. */
export const CONTENT_MARKER = '**Content:**';

const part = (team: Team, name: 'id' | 'name' | 'prefix'): string | undefined => (team?.[name] ? String(team[name]) : undefined);

/** `<name> [<prefix>]` with the parts that the team has. */
export function teamLabel(team: Team): string | undefined {
  const prefix = part(team, 'prefix');
  return [part(team, 'name'), prefix && `[${prefix}]`].filter(Boolean).join(' ') || undefined;
}

/** `Team: <name> [<prefix>] (<id>)`, or `undefined` for a team without an id. */
export function teamLine(team: Team): string | undefined {
  const id = part(team, 'id');
  if (!id) return undefined;
  const label = teamLabel(team);
  return label ? `Team: ${label} (${id})` : `Team: ${id}`;
}

/** `[<prefix>] <line>` in a list that holds items of several teams. */
export function withTeamPrefix(line: string, item: Json, showTeam: boolean): string {
  const team = isObject(item.team) ? item.team : undefined;
  const prefix = part(team, 'prefix') ?? part(team, 'name');
  return showTeam && prefix ? `[${prefix}] ${line}` : line;
}

/** The team of a record: its `team`, or else its `team_id`. */
export function teamOf(record: Json): Team {
  const id = record.team_id;
  if (isObject(record.team)) return { ...record.team, id: record.team.id || id };
  return id ? { id } : undefined;
}

/**
 * The team where a write landed. The team of the record wins over the one that was sent. A record that
 * belongs to no team (`scope` other than `team`) has none. `members` are the known teams of the person,
 * which complete a team that has only an id.
 */
export function landingTeam(record: unknown, sent: Team, members: readonly Json[] = []): Team {
  if (!isObject(record)) return sent;
  if (record.scope && record.scope !== 'team') return undefined;
  const own = teamOf(record);
  const id = part(own, 'id');
  if (!id || id === part(sent, 'id')) return sent;
  if (part(own, 'name') && part(own, 'prefix')) return own;
  const known = members.find((member) => String(member.id ?? '').toLowerCase() === id.toLowerCase());
  return known ? { ...known, id } : own;
}

/**
 * `body` with the team line after its first line. When the formatter already wrote one (`rendered`) in the
 * part above the text of a person, that line is replaced instead.
 */
export function withTeamLine(body: string, team: Team, rendered?: string): string {
  const line = teamLine(team);
  if (!line) return body;
  const lines = body.split('\n');
  const marker = lines.indexOf(CONTENT_MARKER);
  const index = rendered ? (marker < 0 ? lines : lines.slice(0, marker)).indexOf(rendered) : -1;
  if (index >= 0) lines[index] = line;
  else lines.splice(1, 0, line);
  return lines.join('\n');
}
