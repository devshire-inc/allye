/**
 * Attachment reference extraction (ALY-42 AC-33, ALY-42.13): the `kb-attachment:<uuid>` targets of the
 * links and IMAGES of one document, from the same bounded lexer the content guard uses, judged with the
 * guard's own normalization (`kbAttachmentIdOfTarget`). Used by the orphan sweeper to decide that an
 * attachment is still referenced; it must never miss a reference the guard accepts.
 *
 * Code fences, code spans and raw HTML are not scanned (they are not references the client resolves).
 * Output is ids only, deduplicated. More than `MAX_ATTACHMENT_REFS` distinct ids THROWS (a truncated
 * answer would let the sweeper delete a referenced attachment); the isolated reply maps it to a
 * violation and the sweeper keeps the attachment (fail closed). Runs in the isolated worker.
 */
import { kbAttachmentIdOfTarget } from "./content-rules.js";
import { lexForRules, MarkdownComplexityError } from "./markdown.js";
import type { GuardOptions } from "./markdown.js";

export const MAX_ATTACHMENT_REFS = 2000;
export const ATTACHMENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Node {
  type?: unknown;
  href?: unknown;
  tokens?: unknown;
  items?: unknown;
  header?: unknown;
  rows?: unknown;
}

const CHILD_KEYS = ["tokens", "items", "header", "rows"] as const;
const SKIPPED_TYPES: ReadonlySet<string> = new Set(["code", "codespan", "html", "def"]);

export function extractAttachmentIds(md: string, options: GuardOptions = {}): string[] {
  const lexed = lexForRules(md, options);
  const ids = new Set<string>();
  const stack: unknown[] = [lexed.tokens];
  let steps = 0;
  while (stack.length > 0) {
    if ((steps += 1) % 512 === 0) lexed.budget.check();
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) stack.push(node[i]);
      continue;
    }
    if (node === null || typeof node !== "object") continue;
    const token = node as Node;
    const type = typeof token.type === "string" ? token.type : "";
    if (SKIPPED_TYPES.has(type)) continue;
    if ((type === "link" || type === "image") && typeof token.href === "string") {
      const id = kbAttachmentIdOfTarget(token.href);
      if (id !== null) {
        ids.add(id);
        if (ids.size > MAX_ATTACHMENT_REFS) throw new MarkdownComplexityError();
      }
    }
    for (const key of CHILD_KEYS) if (token[key] !== undefined) stack.push(token[key]);
  }
  return [...ids];
}
