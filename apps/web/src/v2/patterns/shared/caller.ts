import { cleanUserText } from "@v2/ui/errors/to-user-error";

// The patterns' seam for caller callbacks and caller strings (ALY-70.4; moved from board/ to
// shared/ by ALY-70.6, unchanged, for the Board and the Composer). Internal. A caller callback
// that throws, or a label that is not a string, never breaks a render or a drag: the call falls back to a
// neutral value (a rejection without reason, a card that cannot move, the default label), and every
// caller string is cleaned like a UserError string (cleanUserText: invisible and bidi control characters
// removed, joiners and directional marks kept, each run of control characters and line breaks to one
// space, trimmed, 300 characters).

/** Runs a caller callback; a throw gives `fallback`. */
export function attempt<T>(run: () => T, fallback: T): T {
  try {
    return run();
  } catch {
    return fallback;
  }
}

/** A caller text (a string prop or a callback's result), cleaned; not a string, empty or a throw = `fallback`. */
export function callerText<F extends string | undefined>(run: () => unknown, fallback: F): string | F {
  return attempt(() => {
    const value = run();
    return (typeof value === "string" ? cleanUserText(value) : undefined) ?? fallback;
  }, fallback);
}
