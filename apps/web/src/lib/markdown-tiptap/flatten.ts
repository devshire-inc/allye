import { getExtensionField, Node as TiptapNode, type AnyExtension, type JSONContent } from "@tiptap/core";
import { DOMParser as ProseDOMParser, type Schema } from "@tiptap/pm/model";
import type { Token, Tokens, marked as Marked } from "marked";

import { sanitizePastedHtml, type HtmlTargetPolicy } from "./safety";

// Block tokens a schema has no node for (ALY-143.9; AC-20, BR-04): the comment input has no headings, lists, quotes,
// code blocks, rules or tables. The old pipeline (markdown-it's HTML parsed by ProseMirror's DOM parser) flattened
// them into the text the schema can hold (`- a\n- b` is the paragraph `ab`, a fence is code-marked lines with line
// breaks, a table is its cell texts). The library drops such a token, so the stored comment would load empty and a
// Save would send nothing. The same flattening is done here for exactly those tokens, with the same ProseMirror DOM
// parser over the editor's own schema (marks, links and images keep the schema's own parse rules).

/** The block token types the flattening can stand in for. */
export const FLATTENABLE = ["heading", "code", "hr", "blockquote", "list", "table"] as const;

/** The token types some extension of the list parses. */
export function handledTokenNames(extensions: readonly AnyExtension[]): Set<string> {
  const names = new Set<string>();
  for (const extension of extensions) {
    const context = { name: extension.name, options: extension.options, storage: extension.storage };
    if (!getExtensionField(extension, "parseMarkdown", context)) continue;
    names.add(String(getExtensionField(extension, "markdownTokenName", context) || extension.name));
  }
  return names;
}

type TaskItem = Tokens.ListItem & { task?: boolean; checked?: boolean };

/** The list items of a task list as plain text (`[ ] `, `[x] `), the way the old pipeline wrote them without a task extension. */
function withTaskText(token: Token): Token {
  const clone = (value: Token): Token => {
    if (value.type === "list") {
      const list = value as Tokens.List;
      return { ...list, items: list.items.map((item) => cloneItem(item as TaskItem)) } as Token;
    }
    const nested = (value as { tokens?: Token[] }).tokens;
    return nested ? ({ ...value, tokens: nested.map(clone) } as Token) : value;
  };
  const cloneItem = (item: TaskItem): TaskItem => {
    const tokens = (item.tokens ?? []).map(clone);
    if (item.task) {
      const marker = `${item.checked ? "[x]" : "[ ]"} `;
      const [first, ...rest] = tokens;
      const text = { type: "text", raw: marker, text: marker, escaped: false } as Token;
      const head = first && "tokens" in first && Array.isArray((first as { tokens?: Token[] }).tokens) ? [{ ...first, tokens: [text, ...((first as { tokens: Token[] }).tokens)] } as Token] : [{ type: "text", raw: marker, text: marker, tokens: [text] } as Token, ...(first ? [first] : [])];
      return { ...item, task: false, tokens: [...head, ...rest] };
    }
    return { ...item, tokens };
  };
  return clone(token);
}

const isBlankParagraph = (node: JSONContent): boolean => node.type === "paragraph" && (node.content === undefined || node.content.length === 0);

/** The blocks the schema keeps of one block token (one empty paragraph when it leaves nothing, like a rule: an empty result would fall through to the library's fallback). */
export function flattenToken(token: Token, marked: typeof Marked, schema: Schema, policy?: HtmlTargetPolicy): JSONContent[] {
  // The rendered HTML gets the same target judgment as the Markdown parse (an image or link the policy refuses is removed or
  // unwrapped, `DATA:` in any case), because the DOM parser would otherwise read the `src` itself.
  const rendered = marked.parser([withTaskText(token)]);
  const html = policy ? sanitizePastedHtml(rendered, policy) : rendered;
  const dom = new window.DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  // The newlines the HTML writer puts between elements are not content (the old parser removed them, except in `pre`).
  const walker = dom.createTreeWalker(dom.body, 4);
  const newlines: Node[] = [];
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (current.textContent === "\n" && !current.parentElement?.closest("pre")) newlines.push(current);
  }
  newlines.forEach((node) => node.parentNode?.removeChild(node));
  const blocks = ProseDOMParser.fromSchema(schema).parse(dom.body).content.toJSON() as JSONContent[] | null;
  return (blocks ?? []).every(isBlankParagraph) ? [{ type: "paragraph" }] : blocks ?? [];
}

/** One manager-only extension per block token type nothing parses (never part of the editor's schema). */
export function unsupportedBlockExtensions(handled: ReadonlySet<string>, marked: typeof Marked, schema: Schema, policy?: HtmlTargetPolicy): AnyExtension[] {
  return FLATTENABLE.filter((type) => !handled.has(type)).map((type) =>
    TiptapNode.create({
      name: `markdownFlatten_${type}`,
      markdownTokenName: type,
      parseMarkdown: (token) => flattenToken(token as unknown as Token, marked, schema, policy) as unknown as JSONContent,
    }),
  );
}
