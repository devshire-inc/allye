/**
 * Link extraction (ALY-42 AC-28, AC-53, D-17): the page links and spec mentions of one document, from
 * the SAME bounded lexer the content guard uses (`lexForRules`), so code fences, indented code, inline
 * code and Mermaid fences (all `code` / `codespan` tokens), raw HTML and images are never scanned and
 * escaped brackets are not links.
 *
 *  - page link: a `link` token (inline, reference style or autolink) whose target is `kb-page:<short_id>`,
 *    judged like the guard judges it (`kbPageShortIdOfTarget`);
 *  - spec mention: `@KEY-NN` in the text of any non-code token (not preceded by a word character, `@`,
 *    `.`, `/`, `:`, `=`, `?`, `&`, `#` or `-` (URLs and query strings); not followed by a word character, `-` or `.<digit>`, so `@ALY-42.3`, a task key,
 *    is not a spec mention).
 *
 * Output is TARGETS ONLY (short ids and spec keys, deduplicated in document order, at most
 * `MAX_LINK_TARGETS` of each kind): never text. Runs in the isolated worker (`content-guard.worker.ts`);
 * the synchronous function is for that worker, tests and offline tooling, never the request thread.
 * Throws MarkdownComplexityError like the guard.
 */
import { kbPageShortIdOfTarget } from "./content-rules.js";
import { lexForRules } from "./markdown.js";
import type { GuardOptions } from "./markdown.js";

export const MAX_LINK_TARGETS = 200;
/** Wire shapes the isolated reply is validated against. */
export const LINK_SHORT_ID_PATTERN = /^[2-9A-HJ-NP-Za-km-np-z]{10}$/;
export const LINK_SPEC_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}-[0-9]{1,9}$/;

export interface KbExtractedLinks {
  /** Short ids of `kb-page:` targets, document order, deduplicated. */
  pageShortIds: string[];
  /** Spec keys (`KEY-NN`) of `@KEY-NN` mentions, document order, deduplicated. */
  specKeys: string[];
}

/** Linear pattern: one bounded character class prefix, no nested quantifiers. */
const MENTION = /(?<![A-Za-z0-9_@./:=?&#-])@([A-Z][A-Z0-9]{1,9}-[0-9]{1,9})(?![A-Za-z0-9_-]|\.[0-9])/g;

interface Node {
  type?: unknown;
  raw?: unknown;
  href?: unknown;
  tokens?: unknown;
  items?: unknown;
  header?: unknown;
  rows?: unknown;
}

const CHILD_KEYS = ["tokens", "items", "header", "rows"] as const;
const SKIPPED_TYPES: ReadonlySet<string> = new Set(["code", "codespan", "html", "image", "def"]);

export function extractLinks(md: string, options: GuardOptions = {}): KbExtractedLinks {
  const lexed = lexForRules(md, options);
  const pages = new Set<string>();
  const specs = new Set<string>();
  const stack: unknown[] = [lexed.tokens];
  let steps = 0;
  while (stack.length > 0) {
    if ((steps += 1) % 512 === 0) lexed.budget.check();
    const node = stack.pop();
    if (Array.isArray(node)) {
      // reversed so the document order of the targets is kept
      for (let i = node.length - 1; i >= 0; i -= 1) stack.push(node[i]);
      continue;
    }
    if (node === null || typeof node !== "object") continue;
    const token = node as Node;
    const type = typeof token.type === "string" ? token.type : "";
    if (SKIPPED_TYPES.has(type)) continue;
    if (type === "link" && typeof token.href === "string" && pages.size < MAX_LINK_TARGETS) {
      const id = kbPageShortIdOfTarget(token.href);
      if (id !== null) pages.add(id);
    }
    let hasChildren = false;
    for (let k = CHILD_KEYS.length - 1; k >= 0; k -= 1) {
      const key = CHILD_KEYS[k];
      if (token[key] !== undefined) {
        hasChildren = true;
        stack.push(token[key]);
      }
    }
    if (!hasChildren && typeof token.raw === "string" && token.raw.includes("@") && specs.size < MAX_LINK_TARGETS) {
      MENTION.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = MENTION.exec(token.raw)) !== null && specs.size < MAX_LINK_TARGETS) specs.add(match[1]);
    }
  }
  return { pageShortIds: [...pages], specKeys: [...specs] };
}
