/**
 * Source of `src/test/fixtures/kb/markdown-corpus.json` (ALY-42 D-06, AC-41, AC-16). Consumers (the
 * web editor round-trip tests and the MCP) copy the generated JSON, so every document must be valid
 * knowledge base Markdown (accepted by the content guard) and stable byte for byte.
 *
 * `style` is who typically writes the text: `agent` (LF, `-` bullets, fenced code with a language)
 * or `editor` (the web editor's serializer: `*` bullets, CRLF from Windows clients, trailing hard
 * breaks, setext headings pasted from elsewhere).
 */
export interface CorpusDocument {
  id: string;
  style: "agent" | "editor";
  features: string[];
  markdown: string;
}

const doc = (id: string, style: CorpusDocument["style"], features: string[], markdown: string): CorpusDocument => ({
  id,
  style,
  features,
  markdown,
});

export const MARKDOWN_CORPUS: CorpusDocument[] = [
  doc("agent-plain-paragraphs", "agent", ["paragraph"], "First paragraph with **bold** and `code`.\n\nSecond paragraph.\n"),
  doc("agent-atx-headings", "agent", ["atx"], "# Title\n\n## Section one\n\nText.\n\n### Sub section\n\nMore text.\n\n## Section two\n\nEnd.\n"),
  doc("agent-bullets", "agent", ["list"], "- one\n- two\n- three\n"),
  doc("agent-numbered", "agent", ["list"], "1. first\n2. second\n3. third\n"),
  doc("agent-nested-lists", "agent", ["nested-list"], "- parent\n  - child a\n  - child b\n    - grandchild\n- sibling\n\n1. step\n   1. sub step\n   2. other sub step\n2. next\n"),
  doc("agent-task-list", "agent", ["list", "task"], "- [ ] open item\n- [x] done item\n"),
  doc("agent-fenced-code", "agent", ["fence"], "```ts\nconst x: number = 1;\nconsole.log(x);\n```\n\nAfter the fence.\n"),
  doc("agent-fence-inner-fences", "agent", ["fence", "inner-fence"], "````markdown\nExample:\n\n```js\nlet a = 1;\n```\n\nEnd of example.\n````\n\nTail.\n"),
  doc("agent-tilde-fence", "agent", ["fence"], "~~~sh\nnpm run build\n~~~\n"),
  doc("agent-table", "agent", ["table"], "| Name | Value |\n| ---- | ----- |\n| a | 1 |\n| b | 2 |\n"),
  doc("agent-table-alignment", "agent", ["table"], "| Left | Center | Right |\n| :--- | :----: | ----: |\n| a | b | c |\n"),
  doc("agent-blockquote", "agent", ["blockquote"], "> Quoted line one.\n> Quoted line two.\n\nOutside.\n"),
  doc("agent-hr", "agent", ["hr"], "Above.\n\n***\n\nBelow.\n"),
  doc("agent-inline-link", "agent", ["link"], "See [the docs](https://example.com/docs) and [mail us](mailto:team@example.com).\n"),
  doc("agent-kb-page-link", "agent", ["link", "kb-page"], "Read [the deploy guide](kb-page:k7Xp3mQ9ab) and [a heading](kb-page:k7Xp3mQ9ab#rollback).\n"),
  doc("agent-kb-attachment-image", "agent", ["image", "kb-attachment"], "![Architecture](kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001)\n"),
  doc("agent-spec-mention", "agent", ["mention"], "Tracked in @ALY-42 and implemented by @ALY-42.4.\n"),
  doc("agent-reference-definitions", "agent", ["reference-definition"], "See [the guide][guide] and [the spec][spec].\n\n[guide]: https://example.com/guide\n[spec]: https://example.com/spec \"Spec title\"\n"),
  doc("agent-front-matter", "agent", ["front-matter"], "---\ntitle: Runbook\ntags: [ops, deploy]\n---\n\n# Runbook\n\nSteps follow.\n"),
  doc("agent-setext-headings", "agent", ["setext"], "Title\n=====\n\nSection\n-------\n\nBody text.\n"),
  doc("agent-emoji-zwj", "agent", ["emoji", "zwj"], "Family \u{1F468}‍\u{1F469}‍\u{1F467} and the flag \u{1F3F3}️‍\u{1F308}.\n"),
  doc("agent-pt-br", "agent", ["unicode", "pt-br"], "# Guia de implantação\n\nAção, coração, não, são, pão. Configuração do ambiente: título, índice e referências.\n"),
  doc("agent-mermaid", "agent", ["fence", "mermaid"], "```mermaid\ngraph TD\n  A[Start] --> B{Ok?}\n  B -->|yes| C[Done]\n```\n"),
  doc("agent-long-lines", "agent", ["paragraph"], `${"Long sentence segment. ".repeat(40).trim()}\n`),
  doc("agent-empty", "agent", ["empty"], ""),
  doc("editor-crlf-paragraphs", "editor", ["crlf"], "First line.\r\n\r\nSecond paragraph.\r\n\r\n- item\r\n- item two\r\n"),
  doc("editor-crlf-fence", "editor", ["crlf", "fence"], "```js\r\nconst a = 1;\r\n```\r\n\r\nText after.\r\n"),
  doc("editor-star-bullets", "editor", ["list"], "* one\n* two\n    * nested four-space indent\n* three\n"),
  doc("editor-hard-breaks", "editor", ["hard-break"], "Line one  \nLine two  \nLine three\n"),
  doc("editor-setext-pasted", "editor", ["setext", "crlf"], "Heading\r\n=======\r\n\r\nSubheading\r\n----------\r\n\r\nBody.\r\n"),
  doc("editor-nested-quote-list", "editor", ["blockquote", "nested-list"], "> * quoted item\n>   * nested quoted\n> * second\n>\n> Closing quote.\n"),
  doc("editor-table-with-inline", "editor", ["table", "inline"], "| Key | Meaning |\n|-----|---------|\n| `a` | **bold** |\n| _b_ | [link](https://example.com) |\n"),
  doc("editor-ordered-start", "editor", ["list"], "3. third\n4. fourth\n5. fifth\n"),
  doc("editor-loose-list", "editor", ["list", "loose"], "- one\n\n- two\n\n- three\n"),
  doc("editor-reference-shortcut", "editor", ["reference-definition"], "A [shortcut] and a [full][Full Ref].\n\n[shortcut]: https://example.com/a\n[Full Ref]: <https://example.com/b>\n"),
  doc("editor-trailing-whitespace", "editor", ["whitespace"], "Paragraph with trailing spaces.   \n\n\n\nAfter blank lines.\n"),
  doc("editor-emoji-and-accents", "editor", ["emoji", "unicode", "pt-br"], "Reunião às 10h \u{1F4C5} — pauta: coração ❤️ e ação.\n"),
  doc("editor-code-span-backticks", "editor", ["inline-code"], "Use `` `tick` `` inside and ``a ` b`` too.\n"),
  doc("editor-lone-cr", "editor", ["lone-cr"], "First line.\r\rSecond paragraph after a lone CR pair.\r"),
  doc("editor-mixed-line-endings", "editor", ["crlf", "lone-cr", "mixed-eol"], "# Mixed\r\n\nLF paragraph.\n\r\n- item one\r- item two\n- item three\r\n"),
  doc("editor-tabs", "editor", ["tabs"], "Column\tvalue\n\n\t- tab indented item\n- item\n\t- nested by tab\n\n```\n\tindented code\tkeeps tabs\n```\n"),
  doc("agent-no-trailing-newline", "agent", ["no-trailing-newline"], "# Title\n\nLast line without a newline"),
  doc("editor-image-with-title", "editor", ["image", "kb-attachment"], "![Alt text](kb-attachment:7e7e7e7e-0000-4000-8000-00000000a002 \"Caption\")\n"),
];
