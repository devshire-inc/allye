// Theme generator (ALY-68.2: AC-01, AC-02, BR-01, D-01, D-05, D-07).
//
//   node scripts/gen-themes.mjs        (bun run gen:themes)
//
// Reads ONLY src/v2/tokens/themes.json (object keyed by theme id, insertion order kept) and writes,
// deterministically (UTF-8, LF, trailing newline, no locale or date input):
//   src/v2/tokens/themes.generated.css  one `html[data-theme="<id>"]` block per theme: the 28 `--ay-<token>`
//                                       variables plus the shadcn compatibility variables (D-07)
//   src/v2/tokens/themes.generated.ts   typed registry (THEMES, ThemeId, isThemeId, defaults) and, apart,
//                                       THEME_TOKENS so the token table tree-shakes out of initial chunks
//   public/theme-boot.js                ES5 IIFE that applies the stored theme before first paint (ALY-68.4)
// Types: gen-themes.d.mts. Tests: src/v2/tokens/__tests__/themes.test.ts.
// No static node:* imports: the pure builders stay importable from any environment (tests, a future
// boot-script builder). main() loads fs/url lazily and only runs as a CLI.

export const THEMES_JSON = `${import.meta.dirname}/../src/v2/tokens/themes.json`;
export const CSS_FILE = `${import.meta.dirname}/../src/v2/tokens/themes.generated.css`;
export const TS_FILE = `${import.meta.dirname}/../src/v2/tokens/themes.generated.ts`;
export const BOOT_FILE = `${import.meta.dirname}/../public/theme-boot.js`;

/** The 28 tokens of every theme, in output order (BR-01). */
export const TOKEN_NAMES = [
  "bg", "p", "r", "b", "b2", "t", "t2", "m", "a", "ai", "as", "g", "blue", "warn", "red", "vio", "cyan",
  "f", "cs", "ws", "rs", "sh", "shs", "scrim", "glow", "ar", "bc", "mr",
];
export const DEFAULT_DARK = "allye";
export const DEFAULT_LIGHT = "allyelight";

const ID_PATTERN = /^[a-z][a-z0-9]*$/;
const HEX_PATTERN = /^#[0-9a-fA-F]{6}$/;
const RGBA_PATTERN = /^rgba\((\d{1,3}),(\d{1,3}),(\d{1,3}),(\d*\.?\d+)\)$/;

/** Strict rgba(): integer channels 0..255 and alpha 0..1 (no injection, no out-of-range). */
function isRgba(value) {
  const m = RGBA_PATTERN.exec(value);
  if (!m) return false;
  const alpha = Number(m[4]);
  return [m[1], m[2], m[3]].every((c) => Number(c) <= 255) && alpha >= 0 && alpha <= 1;
}
/** Tokens that feed the shadcn variables must be #rrggbb; the rest may also be rgba(). */
const ALPHA_TOKENS = new Set(["sh", "shs", "scrim", "glow"]);

/**
 * Constants that are the same in every theme (not derived from tokens): the arcade/terminal-only
 * Game Boy greens of the v1 design system (terminal and TUI only).
 */
const FIXED_VARS = {
  arcade: "71 85% 40%",
  "arcade-dim": "74 86% 29%",
};

/**
 * The shadcn variables the v1 UI consumes (tailwind.config.ts colors + index.css `:root,.dark`),
 * each derived from the tokens of the theme (D-07). `--radius*` are not colors and stay in index.css.
 *
 * Mapping (hex -> HSL triplet `H S% L%`, integer rounding):
 *   background, card(p), popover(r), secondary(r), accent(r), muted(r), border/input(b), ring(f),
 *   foreground(t), muted-foreground(m), primary(a), success(g), warning(warn+red mix), destructive(red)
 *   sidebar-background(p) sidebar-foreground(m) sidebar-primary(a) sidebar-accent(as) sidebar-accent-foreground(t2)
 *   sidebar-border(b) sidebar-ring(f) sidebar-muted(text-muted)
 *   accent-dim(mix a->f 40%) accent-muted(f) terminal(bg darkened 70%) border-medium(b2)
 *   border-strong(mix b2->m 30%) text-secondary(m) text-muted(mix m->bg 40%)
 *   priority-high(mix warn->red 40%) priority-medium(warn) priority-low(g)
 * Text-on-color pairings (primary/success/warning/destructive foreground, sidebar-primary-foreground) use
 * `onColor`: the first of ai, bg, t with contrast >= 4.5 against the background, else the best of them.
 */
const SHADCN_VARS = [
  ["background", (t) => t.bg],
  ["foreground", (t) => t.t],
  ["card", (t) => t.p],
  ["card-foreground", (t) => t.t],
  ["popover", (t) => t.r],
  ["popover-foreground", (t) => t.t],
  ["primary", (t) => t.a],
  ["primary-foreground", (t) => onColor(t.a, t)],
  ["secondary", (t) => t.r],
  ["secondary-foreground", (t) => t.t],
  ["accent", (t) => t.r],
  ["accent-foreground", (t) => t.t],
  ["muted", (t) => t.r],
  ["muted-foreground", (t) => t.m],
  ["destructive", (t) => t.red],
  ["destructive-foreground", (t) => onColor(t.red, t)],
  ["success", (t) => t.g],
  ["success-foreground", (t) => onColor(t.g, t)],
  ["warning", (t) => mix(t.warn, t.red, 0.4)],
  ["warning-foreground", (t) => onColor(mix(t.warn, t.red, 0.4), t)],
  ["border", (t) => t.b],
  ["input", (t) => t.b],
  ["ring", (t) => t.f],
  ["sidebar-background", (t) => t.p],
  ["sidebar-foreground", (t) => t.m],
  ["sidebar-primary", (t) => t.a],
  ["sidebar-primary-foreground", (t) => onColor(t.a, t)],
  ["sidebar-accent", (t) => t.as],
  ["sidebar-accent-foreground", (t) => t.t2],
  ["sidebar-border", (t) => t.b],
  ["sidebar-ring", (t) => t.f],
  ["sidebar-muted", (t) => mix(t.m, t.bg, 0.4)],
  ["accent-dim", (t) => mix(t.a, t.f, 0.4)],
  ["accent-muted", (t) => t.f],
  ["terminal", (t) => mix(t.bg, "#000000", 0.7)],
  ["border-medium", (t) => t.b2],
  ["border-strong", (t) => mix(t.b2, t.m, 0.3)],
  ["text-secondary", (t) => t.m],
  ["text-muted", (t) => mix(t.m, t.bg, 0.4)],
  ["priority-high", (t) => mix(t.warn, t.red, 0.4)],
  ["priority-medium", (t) => t.warn],
  ["priority-low", (t) => t.g],
];

/** Names of the compatibility variables, in output order (exported for tests). */
export const SHADCN_VAR_NAMES = [...SHADCN_VARS.map(([name]) => name), ...Object.keys(FIXED_VARS)];

/**
 * Per-theme literal triplets that win over the derived value. Only `allye`: v1 renders from index.css
 * today (an older, hand-tuned palette) and must stay pixel-identical for default users. Each entry is the
 * index.css `:root,.dark` value where the derivation above differs. No other theme receives these.
 */
const OVERRIDES = {
  allye: {
    destructive: "0 84% 60%", // #ef4444 (token red is #f87171)
    "destructive-foreground": "0 0% 100%",
    warning: "25 95% 53%", // #f97316 (token warn is #eab308)
    "warning-foreground": "0 0% 10%",
    "sidebar-accent-foreground": "120 38% 84%", // #c8e6c8, 1% rounding drift
    "sidebar-muted": "120 18% 35%", // #4a6a4a
    "accent-dim": "142 71% 45%", // #22c55e
    terminal: "120 33% 2%", // #030603
    "border-strong": "120 29% 32%", // #3a6a3a
    "text-muted": "120 18% 35%",
    "priority-high": "25 95% 53%",
  },
};

/** @param {string} hex `#rrggbb` @returns {[number, number, number]} */
function rgb(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** @param {string} a @param {string} b @param {number} w weight of `b` (0..1) @returns {string} */
function mix(a, b, w) {
  const ca = rgb(a);
  const cb = rgb(b);
  const out = ca.map((v, i) => Math.round(v * (1 - w) + cb[i] * w));
  return `#${out.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/** WCAG relative luminance. @param {string} hex */
function luminance(hex) {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio. @param {string} a @param {string} b */
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Text color on `background`: first of ai, bg, t with contrast >= 4.5, else the best one. */
function onColor(background, tokens) {
  const candidates = [tokens.ai, tokens.bg, tokens.t];
  const ok = candidates.find((c) => contrast(c, background) >= 4.5);
  if (ok) return ok;
  return candidates.reduce((best, c) => (contrast(c, background) > contrast(best, background) ? c : best));
}

/** `#rrggbb` -> `H S% L%` with integer rounding. @param {string} hex */
export function hexToHsl(hex) {
  const [r, g, b] = rgb(hex).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return `${Math.round(h) % 360} ${Math.round(s * 100)}% ${Math.round(l * 100)}%`;
}

/** Derived (and overridden) shadcn variables of one theme: name -> triplet. */
export function shadcnVars(id, tokens) {
  const out = {};
  for (const [name, derive] of SHADCN_VARS) out[name] = hexToHsl(derive(tokens));
  Object.assign(out, FIXED_VARS);
  const overrides = Object.hasOwn(OVERRIDES, id) ? OVERRIDES[id] : {};
  for (const [name, value] of Object.entries(overrides)) out[name] = value;
  return out;
}

/** Validates the parsed themes.json and returns [id, theme] entries in insertion order. */
function entries(themes) {
  if (themes === null || typeof themes !== "object" || Array.isArray(themes)) {
    throw new Error("themes.json must be an object keyed by theme id");
  }
  const list = Object.entries(themes);
  if (list.length === 0) throw new Error("themes.json has no themes");
  for (const [id, theme] of list) {
    if (!ID_PATTERN.test(id)) throw new Error(`invalid theme id ${JSON.stringify(id)} (expected ${ID_PATTERN})`);
    if (theme === null || typeof theme !== "object" || typeof theme.light !== "boolean") {
      throw new Error(`theme ${id}: "light" must be a boolean`);
    }
    if (theme.name !== undefined && typeof theme.name !== "string") throw new Error(`theme ${id}: "name" must be a string`);
    const tokens = theme.tokens;
    if (tokens === null || typeof tokens !== "object") throw new Error(`theme ${id}: missing tokens`);
    const keys = Object.keys(tokens);
    if (keys.length !== TOKEN_NAMES.length || !TOKEN_NAMES.every((name) => Object.hasOwn(tokens, name))) {
      throw new Error(`theme ${id}: expected exactly the 28 tokens ${TOKEN_NAMES.join(",")}`);
    }
    for (const name of TOKEN_NAMES) {
      const value = tokens[name];
      const ok = typeof value === "string" && (HEX_PATTERN.test(value) || (ALPHA_TOKENS.has(name) && isRgba(value)));
      if (!ok) throw new Error(`theme ${id}: invalid value for token ${name}: ${JSON.stringify(value)}`);
    }
  }
  for (const id of [DEFAULT_DARK, DEFAULT_LIGHT]) {
    if (!list.some(([key]) => key === id)) throw new Error(`default theme ${id} is missing from themes.json`);
  }
  return list;
}

const CSS_HEADER = `/* Generated by scripts/gen-themes.mjs from themes.json, do not edit (bun run gen:themes). */\n`;
const TS_HEADER = `// Generated by scripts/gen-themes.mjs from themes.json, do not edit (bun run gen:themes).\n`;

/** @param {Record<string, any>} themes parsed themes.json @returns {string} */
export function buildCss(themes) {
  const blocks = entries(themes).map(([id, theme]) => {
    const lines = TOKEN_NAMES.map((name) => `  --ay-${name}: ${theme.tokens[name]};`);
    const shadcn = shadcnVars(id, theme.tokens);
    for (const name of SHADCN_VAR_NAMES) lines.push(`  --${name}: ${shadcn[name]};`);
    return `html[data-theme="${id}"] {\n${lines.join("\n")}\n}\n`;
  });
  return `${CSS_HEADER}\n${blocks.join("\n")}`;
}

/** @param {Record<string, any>} themes parsed themes.json @returns {string} */
export function buildRegistry(themes) {
  const list = entries(themes);
  const q = JSON.stringify;
  const out = [TS_HEADER];
  out.push(`export const THEME_IDS = [${list.map(([id]) => q(id)).join(", ")}] as const;\n`);
  out.push(`export type ThemeId = (typeof THEME_IDS)[number];\n`);
  out.push(`export interface ThemeMeta {\n  readonly id: ThemeId;\n  readonly name: string;\n  readonly light: boolean;\n}\n`);
  out.push(`export interface ThemeTokens {\n${TOKEN_NAMES.map((name) => `  readonly ${name}: string;`).join("\n")}\n}\n`);
  out.push(`export const DEFAULT_DARK: ThemeId = ${q(DEFAULT_DARK)};`);
  out.push(`export const DEFAULT_LIGHT: ThemeId = ${q(DEFAULT_LIGHT)};\n`);
  const meta = list.map(([id, t]) => `  ${id}: { id: ${q(id)}, name: ${q(t.name ?? id)}, light: ${t.light} },`);
  out.push(`export const THEMES: Readonly<Record<ThemeId, ThemeMeta>> = {\n${meta.join("\n")}\n};\n`);
  out.push(
    `export function isThemeId(value: unknown): value is ThemeId {\n` +
      `  return typeof value === "string" && Object.prototype.hasOwnProperty.call(THEMES, value);\n}\n`,
  );
  const tokens = list.map(
    ([id, t]) => `  ${id}: {\n${TOKEN_NAMES.map((name) => `    ${name}: ${q(t.tokens[name])},`).join("\n")}\n  },`,
  );
  out.push(`export const THEME_TOKENS: Readonly<Record<ThemeId, ThemeTokens>> = {\n${tokens.join("\n")}\n};`);
  return `${out.join("\n")}\n`;
}

const BOOT_HEADER = `// Generated by scripts/gen-themes.mjs from themes.json, do not edit (bun run gen:themes).\n`;

/**
 * The boot script (AC-13, BR-10, D-12): a classic ES5 IIFE served same-origin that sets `data-theme` and the
 * mode class on <html> before first paint, then the content of the existing theme-color meta (never creates one).
 * Same resolution as src/v2/tokens/theme.ts resolveTheme.
 * @param {Record<string, any>} themes parsed themes.json @returns {string}
 */
export function buildBoot(themes) {
  const list = entries(themes);
  const q = JSON.stringify;
  const map = list.map(([id, t]) => `${q(id)}:${t.light ? "true" : "false"}`).join(",");
  // id -> bg for the theme-color meta (ALY-272 AC-08, D-08): built here, with `L`, and only in this script.
  const colors = list.map(([id, t]) => `${q(id)}:${q(t.tokens.bg)}`).join(",");
  const body = [
    `(function () {`,
    `  try {`,
    `    var L = {${map}};`,
    `    var C = {${colors}};`,
    `    var raw = null;`,
    `    try { raw = localStorage.getItem("allye-ui-theme"); } catch (e) { raw = null; }`,
    `    var dark = false;`,
    `    try {`,
    `      dark = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches === true;`,
    `    } catch (e) { dark = false; }`,
    `    var id = ${q(DEFAULT_DARK)};`,
    `    if (typeof raw === "string") {`,
    `      if (Object.prototype.hasOwnProperty.call(L, raw)) id = raw;`,
    `      else if (raw === "light") id = ${q(DEFAULT_LIGHT)};`,
    `      else if (raw === "dark") id = ${q(DEFAULT_DARK)};`,
    `      else if (raw === "system") id = dark ? ${q(DEFAULT_DARK)} : ${q(DEFAULT_LIGHT)};`,
    `    }`,
    `    var root = document.documentElement;`,
    `    var mode = L[id] ? "light" : "dark";`,
    `    root.setAttribute("data-theme", id);`,
    `    root.classList.remove(mode === "light" ? "dark" : "light");`,
    `    root.classList.add(mode);`,
    `    try {`,
    `      var meta = document.querySelector('meta[name="theme-color"]');`,
    `      if (meta && Object.prototype.hasOwnProperty.call(C, id)) meta.setAttribute("content", C[id]);`,
    `    } catch (e) {}`,
    `  } catch (e) {}`,
    `})();`,
  ];
  return `${BOOT_HEADER}${body.join("\n")}\n`;
}

/**
 * Writes the generated files from themes.json (or, for tests, `themesFile` into `outDir`).
 * @param {{ themesFile?: string, outDir?: string, log?: (line: string) => void }} [options]
 */
export async function main(options = {}) {
  const { readFileSync, writeFileSync, realpathSync, statSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { resolve, sep, dirname, basename } = await import("node:path");
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`));
  const themesFile = options.themesFile ?? THEMES_JSON;
  if (options.themesFile && !(existsSync(themesFile) && statSync(realpathSync(themesFile)).isFile())) {
    throw new Error(`--themes is not a regular file: ${themesFile}`);
  }
  if (options.outDir) {
    // Only a directory inside the cwd or the temp dir may be written (test hook, not a general output flag).
    const out = resolve(options.outDir);
    const real = existsSync(out) ? realpathSync(out) : resolve(realpathSync(dirname(out)), basename(out));
    const inside = (root) => {
      const base = realpathSync(root);
      return real === base || real.startsWith(base + sep);
    };
    if (!inside(process.cwd()) && !inside(tmpdir())) throw new Error(`--out must be inside the cwd or the temp dir: ${options.outDir}`);
  }
  const themes = JSON.parse(readFileSync(themesFile, "utf8"));
  const css = options.outDir ? `${options.outDir}/themes.generated.css` : CSS_FILE;
  const ts = options.outDir ? `${options.outDir}/themes.generated.ts` : TS_FILE;
  writeFileSync(css, buildCss(themes), "utf8");
  writeFileSync(ts, buildRegistry(themes), "utf8");
  writeFileSync(options.outDir ? `${options.outDir}/theme-boot.js` : BOOT_FILE, buildBoot(themes), "utf8");
  log("gen-themes: wrote themes.generated.css, themes.generated.ts and theme-boot.js");
}

/** `--themes <file>` and `--out <dir>` (test hooks); anything else is an error. @param {string[]} argv */
function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if ((flag !== "--themes" && flag !== "--out") || !value) throw new Error(`usage: gen-themes.mjs [--themes <file> --out <dir>]`);
    if (flag === "--themes") options.themesFile = value;
    else options.outDir = value;
  }
  return options;
}

// Entry-point guard: cheap name check first so an import (tests) never loads node:* modules.
if (process.argv[1]?.endsWith("gen-themes.mjs")) {
  const { realpathSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  if (realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    try {
      await main(parseArgs(process.argv.slice(2)));
    } catch (failure) {
      process.stderr.write(`gen-themes: ${failure instanceof Error ? failure.message : String(failure)}\n`);
      process.exitCode = 1;
    }
  }
}
