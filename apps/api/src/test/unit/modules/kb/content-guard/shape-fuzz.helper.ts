/**
 * Random-shape generator used to calibrate and regression-test the content
 * guard bounds (not a spec file). A shape is a short unit of 1-6 tokens drawn
 * from a delimiter / bracket / prefix / whitespace / container alphabet,
 * repeated up to a target size. Deterministic for a (seed, index) pair.
 *
 * Calibration (see markdown.ts header): the same generator is run in child
 * processes measuring process.cpuUsage() per ACCEPTED shape.
 */

export const SHAPE_ALPHABET: readonly string[] = [
  "*", "**", "***", "_", "__", "___", "~", "~~", "[", "]", "(", ")", "![", "](", ")[", "`", "``", "```",
  "<", ">", "<a>", "</a>", "<!--", "&amp;", "\\", "!", "|", "|-|-|\n", "#", "# ", "=", "-", "- ", "* ", "+ ",
  "1. ", "1) ", "> ", ">", "> > ", "    ", "\t", "  ", " ", "\n", "\n\n", "\r\n",
  "a", "b ", "ab_", "a_", "_a ", "*a", "a*", "x y", "http://x.y", "https://a.b/c_d", "kb-page:abcdefghjk",
  "[a]", "[a]: #x\n", "[a][b]", "[1]", "[ ]", "](u)", "](", "`a`", "a`b", "$$", "{{", "::", ":", ";", ",", ".", "%20",
  // autolink atoms (GFM url / email backpedal) and reference-definition atoms
  "www.", "http://", "https://", "@", "(www.a.b", "(http://a.b/c", "https://a.b/c(", "a@b.c", "/", "./", "://",
  // round 8: escaped backticks, padding letters, astral / combining / private-use characters
  "\\`", "[](`", "a".repeat(8), "a".repeat(40), "\u{1D482}", "\u{20000}", "\u0301", "\uE000", "_\u{1D482}",
  "[a]: http://x.example/" + "x".repeat(200) + "\n\n", "[a] ", "[a]: <http://x.example/y>\n\n", "[r]: /" + "p".repeat(64) + "\n\n", "[r] ",
];

export interface GeneratedShape {
  unit: string;
  reps: number;
  text: string;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param maxSize largest text size produced (characters)
 */
const DENSE_ATOMS: readonly string[] = ["~", "`", "``", "*", "**", "***", "_", "[", "]", "(", ")", "a", " ", "\n", "\\`", "\u{1D482}", "\u0301"];

export function generateShape(seed: number, index: number, maxSize = 500_000): GeneratedShape {
  const random = mulberry32((seed * 2654435761 + index * 40503 + 17) >>> 0);
  if (random() < 0.3) {
    // dense delimiter / backtick documents: 2-8 paragraphs of 1-4 KB units
    const paragraphs = 2 + Math.floor(random() * 7);
    const parts: string[] = [];
    let first = "";
    for (let p = 0; p < paragraphs; p += 1) {
      let unit = "";
      const tokens = 2 + Math.floor(random() * 5);
      for (let i = 0; i < tokens; i += 1) unit += DENSE_ATOMS[Math.floor(random() * DENSE_ATOMS.length)];
      if (unit.length === 0) unit = "~`";
      if (p === 0) first = unit;
      const size = 1024 + Math.floor(random() * 3072);
      parts.push(unit.repeat(Math.ceil(size / unit.length)).slice(0, size));
    }
    const text = parts.join("\n\n").slice(0, maxSize);
    return { unit: first, reps: paragraphs, text };
  }
  const pick = (): string => SHAPE_ALPHABET[Math.floor(random() * SHAPE_ALPHABET.length)];
  const alphabet = [pick(), pick(), pick(), pick(), pick(), pick()];
  const tokens = 1 + Math.floor(random() * 6);
  let unit = "";
  for (let i = 0; i < tokens; i += 1) unit += alphabet[Math.floor(random() * alphabet.length)];
  if (unit.length === 0) unit = "a";
  // log-uniform target size between 200 characters and maxSize
  const target = Math.floor(Math.exp(Math.log(200) + random() * (Math.log(maxSize) - Math.log(200))));
  const reps = Math.max(1, Math.ceil(target / unit.length));
  // optional container head and trailing structure
  const heads = ["", "", "", "- a\n", "> a\n", "1. a\n", "|a|b|\n|-|-|\n", "[a]: #x\n\n", "> - a\n"];
  const head = heads[Math.floor(random() * heads.length)];
  const text = (head + unit.repeat(reps)).slice(0, maxSize);
  return { unit, reps, text };
}
