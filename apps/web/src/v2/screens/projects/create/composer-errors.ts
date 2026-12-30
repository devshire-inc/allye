// Errors of the create flows (ALY-72.11, AC-11, AC-16, BR-08): validation issues and API failures become
// the one `UserError` the Composer shows (fields under their field, the rest in its inline ErrorState).
import { toUserError, type UserError, type UserErrorContext } from "@v2/ui";

interface Issue {
  path: readonly PropertyKey[];
  message: string;
}

const VALIDATION_TITLE = "Fix the highlighted fields.";

/**
 * A schema failure as a UserError: the first message of each field keyed by the Composer field id (the
 * schema keys); a message for a field the form does not show goes to the summary.
 */
export function validationError(issues: readonly Issue[], shown: readonly string[]): UserError {
  const fields: Record<string, string> = {};
  const rest: string[] = [];
  for (const issue of issues) {
    const id = String(issue.path[0] ?? "");
    if (shown.includes(id)) {
      if (!fields[id]) fields[id] = issue.message;
    } else if (!rest.includes(issue.message)) {
      rest.push(issue.message);
    }
  }
  return {
    title: VALIDATION_TITLE,
    ...(rest.length > 0 ? { message: rest.join(" ") } : {}),
    fields,
    isUnexpected: false,
  };
}

/** A caught API failure as the UserError to reject with; a cancelled request has none: rethrown as is. */
export function failure(error: unknown, ctx: UserErrorContext = {}): UserError {
  const mapped = toUserError(error, ctx);
  if (mapped === null) throw error;
  return mapped;
}
