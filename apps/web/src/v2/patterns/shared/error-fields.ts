import type { UserError } from "@v2/ui";
import { sanitizeUserError } from "@v2/ui/errors/to-user-error";

import { ownString } from "./own";

// Field-message split of a caller's UserError (ALY-70.7, AC-13, BR-08; moved from
// property-panel/ to shared/ by ALY-70.6, unchanged, for PropertyPanel and the Composer). Internal. The
// error is sanitized once (strings only, control characters removed, lengths capped, as ErrorState does)
// and fields are read as own keys. Messages keyed by a shown property id render under that property;
// ErrorState gets the error without them, so nothing shows twice.

/** The caller's error, sanitized once; undefined stays undefined. */
export function sanitizedError(error: UserError | undefined): UserError | undefined {
  return error ? sanitizeUserError(error) : undefined;
}

/** The field message of property `id` in a sanitized error. */
export function fieldMessage(error: UserError | undefined, id: string): string | undefined {
  return ownString(error?.fields, id);
}

/** `error` without the `fields` entries of `ids` (`fields` dropped when none is left). */
export function withoutFields(error: UserError, ids: readonly string[]): UserError {
  if (!error.fields) return error;
  const rest = Object.fromEntries(Object.entries(error.fields).filter(([key]) => !ids.includes(key)));
  return { ...error, fields: Object.keys(rest).length > 0 ? rest : undefined };
}
