import type { PillTone, UserError } from "@v2/ui";
import { isUserError } from "@v2/ui/errors/to-user-error";
import { PILL_TONE_BG } from "@v2/ui/pill-tone";

import { attempt, callerText } from "../shared/caller";
import { sanitizedError } from "../shared/error-fields";
import type { ChoiceOptionView } from "./ChoiceGroup";

// The Composer's seam for caller props (ALY-70.6; shared/caller.ts, the seam of the Board). Internal.
// Every read of a caller object runs inside `attempt` (a throwing getter or a Proxy trap never breaks a
// render): a field or option whose read throws is dropped, a property whose read throws takes its
// fallback. Caller strings are cleaned like UserError strings (cleanUserText: control characters to a
// space, trimmed, 300 characters) with a neutral fallback; entries that are not objects, ids and option
// values that are not strings are dropped; values that are not strings read as ""; callbacks never throw
// out of an event. The typed text itself (title and text values) is the user's and is never cleaned.

/** A caller string read by `read`, cleaned; a throw, not a string or empty = `fallback`. */
export const text = <F extends string | undefined>(read: () => unknown, fallback: F) => callerText(read, fallback);

/** A caller value (what the user typed or picked) read by `read`: a string, else "". */
const valueOf = (read: () => unknown): string => {
  const value = attempt(read, undefined);
  return typeof value === "string" ? value : "";
};

/** A caller callback that never throws out of an event handler. */
export function safe<A extends unknown[]>(run: unknown): (...args: A) => void {
  return (...args: A) => {
    attempt(() => (typeof run === "function" ? run(...args) : undefined), undefined);
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The caller's list mapped entry by entry: not an array (or a throw) = none; an entry whose map throws or
 *  gives undefined is dropped. */
function each<T>(list: unknown, map: (entry: Record<string, unknown>) => T | undefined): T[] {
  return attempt(() => {
    if (!Array.isArray(list)) return [];
    const out: T[] = [];
    for (const entry of list as unknown[]) {
      const mapped = attempt(() => (isRecord(entry) ? map(entry) : undefined), undefined);
      if (mapped !== undefined) out.push(mapped);
    }
    return out;
  }, []);
}

/** The entry's own string id, or undefined (the entry is then dropped). */
const idOf = (entry: Record<string, unknown>) => (typeof entry.id === "string" ? entry.id : undefined);

const toneOf = (tone: unknown): PillTone | undefined =>
  typeof tone === "string" && Object.prototype.hasOwnProperty.call(PILL_TONE_BG, tone) ? (tone as PillTone) : undefined;

export interface SafeChoice {
  id: string;
  label: string;
  options: ChoiceOptionView[];
  value: string;
  required: boolean;
  onChange: (next: string) => void;
}

export function choicesOf(fields: unknown): SafeChoice[] {
  return each(fields, (field) => {
    const id = idOf(field);
    if (id === undefined) return undefined;
    return {
      id,
      label: text(() => field.label, id),
      options: each(attempt(() => field.options, undefined), (option): ChoiceOptionView | undefined => {
        const value = option.value;
        if (typeof value !== "string") return undefined;
        return { value, label: text(() => option.label, value), tone: attempt(() => toneOf(option.tone), undefined) };
      }),
      value: valueOf(() => field.value),
      required: attempt(() => field.required === true, false),
      onChange: safe<[string]>(attempt(() => field.onChange, undefined)),
    };
  });
}

export interface SafeText {
  id: string;
  label: string;
  placeholder?: string;
  value: string;
  required: boolean;
  onChange: (next: string) => void;
}

export function textsOf(fields: unknown): SafeText[] {
  return each(fields, (field) => {
    const id = idOf(field);
    if (id === undefined) return undefined;
    return {
      id,
      label: text(() => field.label, id),
      placeholder: text(() => field.placeholder, undefined),
      value: valueOf(() => field.value),
      required: attempt(() => field.required === true, false),
      onChange: safe<[string]>(attempt(() => field.onChange, undefined)),
    };
  });
}

/** A caller list of strings (values the user picked or typed): non-strings dropped, a throw = none. */
const stringsOf = (read: () => unknown): string[] =>
  attempt(() => {
    const list = read();
    return Array.isArray(list) ? (list as unknown[]).filter((entry): entry is string => typeof entry === "string") : [];
  }, []);

export interface SafeInput extends SafeText {
  maxLength?: number;
  mono: boolean;
  hint?: string;
}

export function inputsOf(fields: unknown): SafeInput[] {
  return each(fields, (field) => {
    const id = idOf(field);
    if (id === undefined) return undefined;
    const max = attempt(() => field.maxLength, undefined);
    return {
      id,
      label: text(() => field.label, id),
      placeholder: text(() => field.placeholder, undefined),
      value: valueOf(() => field.value),
      required: attempt(() => field.required === true, false),
      onChange: safe<[string]>(attempt(() => field.onChange, undefined)),
      maxLength: typeof max === "number" && Number.isFinite(max) && max > 0 ? Math.floor(max) : undefined,
      mono: attempt(() => field.mono === true, false),
      hint: text(() => field.hint, undefined),
    };
  });
}

export interface SafeMulti {
  id: string;
  label: string;
  options: ChoiceOptionView[];
  value: string[];
  required: boolean;
  emptyLabel: string;
  onChange: (next: string[]) => void;
}

export function multisOf(fields: unknown): SafeMulti[] {
  return each(fields, (field) => {
    const id = idOf(field);
    if (id === undefined) return undefined;
    return {
      id,
      label: text(() => field.label, id),
      options: each(attempt(() => field.options, undefined), (option): ChoiceOptionView | undefined => {
        const value = option.value;
        if (typeof value !== "string") return undefined;
        return { value, label: text(() => option.label, value), tone: attempt(() => toneOf(option.tone), undefined) };
      }),
      value: stringsOf(() => field.value),
      required: attempt(() => field.required === true, false),
      emptyLabel: text(() => field.emptyLabel, "Nothing to pick"),
      onChange: safe<[string[]]>(attempt(() => field.onChange, undefined)),
    };
  });
}

export interface SafeTags {
  id: string;
  label: string;
  placeholder?: string;
  value: string[];
  suggestions: string[];
  required: boolean;
  mono: boolean;
  onChange: (next: string[]) => void;
}

export function tagsOf(fields: unknown): SafeTags[] {
  return each(fields, (field) => {
    const id = idOf(field);
    if (id === undefined) return undefined;
    return {
      id,
      label: text(() => field.label, id),
      placeholder: text(() => field.placeholder, undefined),
      value: stringsOf(() => field.value),
      suggestions: stringsOf(() => field.suggestions),
      required: attempt(() => field.required === true, false),
      mono: attempt(() => field.mono === true, false),
      onChange: safe<[string[]]>(attempt(() => field.onChange, undefined)),
    };
  });
}

export type SafeTitle = SafeText;

export function titleOf(title: unknown): SafeTitle {
  const source = isRecord(title) ? title : {};
  return {
    id: text(() => source.id, "title"),
    label: text(() => source.label, "Title"),
    placeholder: text(() => source.placeholder, undefined),
    value: valueOf(() => source.value),
    required: attempt(() => source.required === true, false),
    onChange: safe<[string]>(attempt(() => source.onChange, undefined)),
  };
}

/** Caller hints: strings only, cleaned, empties dropped; not an array = none. */
export function hintsOf(hints: unknown): string[] {
  return attempt(() => {
    if (!Array.isArray(hints)) return [];
    return (hints as unknown[]).map((hint) => text(() => hint, undefined)).filter((hint): hint is string => hint !== undefined);
  }, []);
}

/** The caller's error prop or rejection: a UserError, sanitized once; anything else (or a throw) = none. */
export const userErrorOf = (value: unknown): UserError | undefined =>
  attempt(() => (isUserError(value) ? sanitizedError(value) : undefined), undefined);
