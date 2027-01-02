/** What the projects, epics, specs and tasks tools share: their fields and how they read the API. */
import { z } from 'zod';
import { isObject, type Json } from '../api/client.ts';
import { AllyeApiError } from '../api/errors.ts';
import type { RequestContext } from '../server.ts';
import { advertisedAs, field, isUuid, optional } from './action-tool.ts';

export const PERMISSIONS_NOTE =
  'Permissions: reading needs projects:select; creating needs projects:insert; ' +
  "editing and EVERY transition needs projects:update in the project's team. " +
  'There are no author/assignee rules: any member with projects:update can run ' +
  'any transition. Missing permission: MISSING_PERMISSION or MCP_FORBIDDEN.';

// References -------------------------------------------------------------------------------------

const KEY = '[A-Z][A-Z0-9]{1,9}';
export const PROJECT_KEY = new RegExp(`^${KEY}$`);
const ENTITY_KEY = new RegExp(`^${KEY}-\\d+$`);
const TASK_KEY = new RegExp(`^${KEY}-\\d+\\.\\d+$`);
const ANCHOR = /^(BR|AC|D|NFR|Q)-\d{2,}$/;

/** `isUuid` without its type guard, which would leave no type for a text that is not one. */
export const isId = (value: string): boolean => isUuid(value);

const normalized = (value: string): string => {
  const text = value.trim();
  return isId(text) ? text : text.toUpperCase();
};

function describeRef(value: string): string {
  if (TASK_KEY.test(value)) return 'a task key (tasks tool)';
  if (ENTITY_KEY.test(value)) return 'an epic/spec key';
  if (PROJECT_KEY.test(value)) return 'a project key';
  return 'not a valid key or UUID';
}

const ref = (label: string, pattern: RegExp, example: string, description: string) => () =>
  z
    .string()
    .overwrite(normalized)
    .superRefine((value, context) => {
      if (isUuid(value) || pattern.test(value)) return;
      const message = `${label} expects a ${label} key like ${example} or a UUID; '${value}' is ${describeRef(value)}`;
      context.addIssue({ code: 'custom', message });
    })
    .describe(description);

export const projectRef = ref('project', PROJECT_KEY, 'ALY', 'Project KEY (ALY) or UUID.');
export const epicRef = ref('epic', ENTITY_KEY, 'ALY-3', 'Epic key (ALY-3) or UUID.');
export const specRef = ref('spec', ENTITY_KEY, 'ALY-7', 'Spec key (ALY-7) or UUID.');
export const taskRef = ref('task', TASK_KEY, 'ALY-7.3', 'Task key (ALY-7.3) or UUID.');

export const anchorRef = () =>
  z
    .string()
    .overwrite(normalized)
    .superRefine((value, context) => {
      if (ANCHOR.test(value)) return;
      const message = `invalid anchor '${value}': use KIND-NN with KIND in BR, AC, D, NFR, Q (e.g. AC-03)`;
      context.addIssue({ code: 'custom', message });
    });

/** The `epic` filter of spec_list, which also takes `none`. */
export const epicFilter = () =>
  z
    .string()
    .overwrite((value) => {
      const text = value.trim();
      if (text.toLowerCase() === 'none') return 'none';
      return !isId(text) && ENTITY_KEY.test(text.toUpperCase()) ? text.toUpperCase() : text;
    })
    .superRefine((value, context) => {
      if (value === 'none' || isUuid(value) || ENTITY_KEY.test(value)) return;
      const message = `epic expects an epic key like ALY-3, a UUID or 'none'; got '${value}'`;
      context.addIssue({ code: 'custom', message });
    });

export const appRef = () => z.string().min(1).max(120).describe('App name or UUID.');

// Fields -----------------------------------------------------------------------------------------

export const PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;
export const SPEC_TYPES = ['functional', 'technical', 'bugfix'] as const;

/** Ignored, except where the description says otherwise. Shown short: it repeats in every action. */
export const teamId = (description = 'Ignored.') =>
  advertisedAs(field.uuid().nullable(), { type: 'string', format: 'uuid', description }).default(null);

export const page = {
  limit: z.int().min(1).max(100).default(20),
  offset: z.int().min(0).default(0),
};

/** A user UUID or `me`, which the tool replaces before it calls the API. */
export const userRef = () =>
  advertisedAs(
    z
      .string()
      .overwrite((value) => (value.trim().toLowerCase() === 'me' ? 'me' : value))
      .refine((value) => value === 'me' || isUuid(value), "expects a user UUID or 'me'"),
    { type: 'string', description: "User UUID or 'me' (you)." },
  );

const NOTE_MAX = 2000;
export const noteFields = {
  reason: optional(z.string().max(NOTE_MAX)).describe(
    'Optional note recorded in the activity. `reason` and `comment` are aliases (both accepted on every transition).',
  ),
  comment: optional(z.string().max(NOTE_MAX)).describe('Alias of reason.'),
};

export interface Notes {
  reason: string | null;
  comment: string | null;
}

/** `reason` and `comment` as one note. The same text is not repeated. */
export function noteOf({ reason, comment }: Notes): string | undefined {
  const parts = [reason, comment].map((value) => (value ?? '').trim()).filter(Boolean);
  return [...new Set(parts)].join('\n\n') || undefined;
}

type Refuse = (message: string) => void;

export function checkNote(args: Notes, refuse: Refuse): void {
  if ([...(noteOf(args) ?? '')].length > NOTE_MAX) refuse(`reason + comment together exceed ${NOTE_MAX} characters`);
}

export function requireAnyField(args: Json, names: readonly string[], action: string, refuse: Refuse): void {
  if (names.every((name) => args[name] == null)) refuse(`${action} requires at least one of: ${names.join(', ')}`);
}

/** Refuses a field that is both set and listed in `clear`. */
export function checkClear(args: Json, refuse: Refuse): void {
  const names = Array.isArray(args.clear) ? (args.clear as string[]) : [];
  const both = names.filter((name) => args[name]);
  if (both.length > 0) refuse(`cannot set and clear ${both.join(', ')} at once`);
}

// The API ----------------------------------------------------------------------------------------

/** Only the fields of `names` that have a value. */
export const present = (args: Json, names: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(names.filter((name) => args[name] != null).map((name) => [name, args[name]]));

/** The fields of `clear`, sent as `null`. */
export const cleared = (names: readonly string[] | null): Record<string, null> =>
  Object.fromEntries((names ?? []).map((name) => [name, null]));

/** The record of an answer. These routes put it one level deeper than the others. */
export function record(answer: unknown): Json {
  if (!isObject(answer)) return {};
  return isObject(answer.data) ? answer.data : answer;
}

export function list(answer: unknown): Json[] {
  const entries = isObject(answer) ? answer.data : answer;
  return Array.isArray(entries) ? entries.filter(isObject) : [];
}

/** One page of a list, with the total of all pages. */
export function paged(answer: unknown): { items: Json[]; total: number } {
  const items = list(answer);
  const pagination = isObject(answer) && isObject(answer.pagination) ? answer.pagination : {};
  return { items, total: Number.isInteger(pagination.total) ? (pagination.total as number) : items.length };
}

/** `value`, with `me` replaced by the UUID of the caller. */
export async function resolveMe(value: string, { api, caller }: RequestContext): Promise<string> {
  if (value !== 'me') return value;
  if (caller.kind === 'grant' && isUuid(caller.userId)) return caller.userId;
  let profile: unknown;
  try {
    profile = await api.call('GET /api/auth/profile');
  } catch (error) {
    if (!(error instanceof AllyeApiError)) throw error;
  }
  const { user } = record(profile);
  if (isObject(user) && isUuid(user.id)) return user.id;
  throw new Error("could not resolve 'me' to your user id; pass your user UUID (shown by the initialize tool) instead.");
}
