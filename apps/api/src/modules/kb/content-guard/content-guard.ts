import { checkContentCharacters, checkContentStructure, checkTitleCharacters } from "./content-rules.js";
import { COMPLEXITY_RULE, CpuBudget, MAX_DOCUMENT_CHARS, MarkdownComplexityError, SIZE_RULE } from "./markdown.js";
import { scanSecrets } from "./secret-rules.js";
import type { KbContentViolation } from "./types.js";

const INVALID_INPUT: KbContentViolation = { rule: "content.invalid_input" };

export interface ContentGuardOptions {
  /** Cooperative deadline in milliseconds for the structure pass (tests, backstop). */
  maxCpuMs?: number;
  /** Deadline clock: "wall" (default) or "cpu" (process-wide CPU time, counts worker threads). */
  clock?: "cpu" | "wall";
}

/**
 * Content guard (BR-11, D-08, D-23): pure, rejects and never rewrites.
 * Returns the first violated rule NAME, or null when the content is accepted.
 * Never throws: non-string input and any lexer failure fail closed.
 */
export function validateContent(md: string, options: ContentGuardOptions = {}): KbContentViolation | null {
  if (typeof md !== "string") return INVALID_INPUT;
  if (md.length > MAX_DOCUMENT_CHARS) return { rule: SIZE_RULE };
  // options may be null, a non-object or hostile (throwing getters): normalise, never throw
  let maxCpuMs: unknown;
  let wall = true;
  try {
    if (options !== null && typeof options === "object") {
      maxCpuMs = options.maxCpuMs;
      wall = options.clock !== "cpu";
    }
  } catch {
    maxCpuMs = undefined;
  }
  try {
    // one deadline covers the secret scans, the lexing and the walk
    const budget = new CpuBudget(maxCpuMs as number, wall);
    const early = scanSecrets(md) ?? checkContentCharacters(md);
    if (early) return early;
    budget.check(true);
    return checkContentStructure(md, { budget });
  } catch (error) {
    // Complexity bound or any lexer failure: fail closed, never throw.
    if (error instanceof MarkdownComplexityError) return { rule: error.rule };
    return { rule: COMPLEXITY_RULE };
  }
}

/** Title: secret scan plus every zero-width, bidi, invisible, variation and tag character. */
/** Titles are capped here before any scan; the service enforces the real limit (200 by default). */
export const MAX_TITLE_CHARS = 10_000;

export function validateTitle(title: string): KbContentViolation | null {
  if (typeof title !== "string") return INVALID_INPUT;
  if (title.length > MAX_TITLE_CHARS) return { rule: SIZE_RULE };
  return scanSecrets(title) ?? checkTitleCharacters(title);
}
