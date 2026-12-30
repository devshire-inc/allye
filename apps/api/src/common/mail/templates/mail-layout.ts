/**
 * Shared branded layout for every transactional email (ALY-231). Pure: no I/O.
 * Table-based, inline styles; the single <style> block only carries the dark-mode color overrides.
 * Callers pass already-escaped strings; the layout never escapes or builds URLs from input except
 * through appAssetUrl (logo files on the app host).
 */
import { getFrontendUrl } from "../../../config/environments.js";

/**
 * Tokens copied from apps/web/src/v2/tokens/themes.json
 * (light base = theme `allyelight`, dark override = theme `allye`, the app default).
 * Pinned by a test; changing a value here must follow a change in the app.
 */
export const MAIL_THEME = {
  light: {
    page: "#F3F7F3", // allyelight bg
    card: "#FFFFFF", // allyelight p
    border: "#D6E4D7", // allyelight b
    text: "#08140C", // allyelight t
    text2: "#1F3526", // allyelight t2
    muted: "#4A6852", // allyelight m
    accent: "#147B3B", // allyelight a
    accentInk: "#FFFFFF", // allyelight ai
  },
  dark: {
    page: "#0A0C0A", // allye bg
    card: "#0D150D", // allye p
    border: "#1A2E1A", // allye b
    text: "#F0FAF0", // allye t
    text2: "#C8E6C8", // allye t2
    muted: "#7AAB8A", // allye m
    accent: "#4ADE80", // allye a
    accentInk: "#041C0A", // allye ai
  },
} as const;

/** Single quotes inside: the stacks are interpolated into style="..." attributes.
 * Body stack: apps/web tailwind.config.ts sans, with email-safe fallbacks. */
export const MAIL_FONT_SANS = "Inter, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
/** Wordmark stack: AllyeLogo.tsx WORDMARK. */
export const MAIL_FONT_MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, 'Courier New', monospace";

export const MAIL_FOOTER = "This is an automated message from Allye.";

export const MAIL_LOGO_WIDTH = 149;
export const MAIL_LOGO_HEIGHT = 36;

/** Only way to build an asset URL: always the app host, never from input. */
export function appAssetUrl(path: string): string {
  return `${getFrontendUrl().replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export interface LayoutParts {
  /** Already escaped. */
  title: string;
  preheader: string;
  heading: string;
  /** Already escaped. */
  intro: string;
  /** Button label. Optional with `link`: both absent omits the button and the copy-link fallback (D-45). */
  action?: string;
  /** Already escaped link URL. */
  link?: string;
  outro: string;
  /** Already escaped https URL of the community invite (ALY-243 D-56). Absent: no Discord row, output unchanged. */
  discordUrl?: string;
}

const L = MAIL_THEME.light;
const D = MAIL_THEME.dark;

const DARK_CSS = [
  "@media (prefers-color-scheme: dark) {",
  `.m-page { background-color: ${D.page} !important; }`,
  `.m-card { background-color: ${D.card} !important; border-color: ${D.border} !important; }`,
  `.m-t { color: ${D.text} !important; }`,
  `.m-t2 { color: ${D.text2} !important; }`,
  `.m-m { color: ${D.muted} !important; }`,
  `.m-a { color: ${D.accent} !important; }`,
  `.m-btn { background-color: ${D.accent} !important; }`,
  `.m-btn-a { color: ${D.accentInk} !important; }`,
  ".m-logo-light { display: none !important; }",
  ".m-logo-dark { display: block !important; }",
  "}",
].join("\n");

function ctaRows(action: string, link: string, font: string): string[] {
  return [
    `<tr><td class="m-card" bgcolor="${L.card}" style="padding:24px 32px 0 32px;background-color:${L.card};">`,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td class="m-btn" bgcolor="${L.accent}" style="background-color:${L.accent};border-radius:12px;padding:14px 28px;">` +
      `<a class="m-btn-a" href="${link}" style="display:inline-block;color:${L.accentInk};${font}font-size:16px;line-height:1.45;font-weight:600;text-decoration:none;">${action}</a></td></tr></table>`,
    "</td></tr>",
    `<tr><td class="m-card m-m" bgcolor="${L.card}" style="padding:16px 32px 0 32px;background-color:${L.card};color:${L.muted};${font}font-size:14px;line-height:1.5;word-break:break-all;">If the button does not work, copy this link into your browser:<br><a class="m-a" href="${link}" style="color:${L.accent};text-decoration:underline;">${link}</a></td></tr>`,
  ];
}

function discordRow(url: string, font: string): string {
  return `<tr><td class="m-card m-t2" bgcolor="${L.card}" style="padding:16px 32px 0 32px;background-color:${L.card};color:${L.text2};${font}font-size:16px;line-height:1.45;">Join the Allye community on Discord: <a class="m-a" href="${url}" style="color:${L.accent};text-decoration:underline;">${url}</a></td></tr>`;
}

export function renderLayout(p: LayoutParts): string {
  const logoStyle = (display: string) =>
    `display:${display};border:0;outline:none;text-decoration:none;height:${MAIL_LOGO_HEIGHT}px;width:${MAIL_LOGO_WIDTH}px;` +
    `font-family:${MAIL_FONT_MONO};font-weight:bold;font-size:24px;letter-spacing:-0.03em;line-height:${MAIL_LOGO_HEIGHT}px;color:`;
  const filler = "&#847;&zwnj;&nbsp;".repeat(80);
  const lightLogo = `<img class="m-logo-light" src="${appAssetUrl("/logos/email/logo-light.png")}" width="${MAIL_LOGO_WIDTH}" height="${MAIL_LOGO_HEIGHT}" alt="Allye" style="${logoStyle("block")}${L.text};">`;
  const darkLogo = `<img class="m-logo-dark" src="${appAssetUrl("/logos/email/logo-dark.png")}" width="${MAIL_LOGO_WIDTH}" height="${MAIL_LOGO_HEIGHT}" alt="Allye" style="${logoStyle("none")}${D.text};">`;
  const font = `font-family:${MAIL_FONT_SANS};`;

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Type" content="text/html; charset=utf-8">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="supported-color-schemes" content="light dark">',
    `<title>${p.title}</title>`,
    `<style>\n${DARK_CSS}\n</style>`,
    "</head>",
    `<body class="m-page" bgcolor="${L.page}" style="margin:0;padding:0;background-color:${L.page};color:${L.text};">`,
    `<div style="display:none;mso-hide:all;font-size:0;line-height:0;max-height:0;max-width:0;width:0;height:0;overflow:hidden;opacity:0;visibility:hidden;color:${L.page};background-color:${L.page};">${p.preheader}${filler}</div>`,
    `<table role="presentation" class="m-page" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${L.page}" style="width:100%;background-color:${L.page};">`,
    `<tr><td align="center" class="m-page" bgcolor="${L.page}" style="padding:32px 16px;background-color:${L.page};">`,
    `<table role="presentation" class="m-card" width="600" cellpadding="0" cellspacing="0" border="0" bgcolor="${L.card}" style="width:100%;max-width:600px;background-color:${L.card};border:1px solid ${L.border};border-radius:16px;">`,
    `<tr><td class="m-card" bgcolor="${L.card}" style="padding:32px 32px 8px 32px;background-color:${L.card};">${lightLogo}${darkLogo}</td></tr>`,
    `<tr><td class="m-card m-t" bgcolor="${L.card}" style="padding:16px 32px 0 32px;background-color:${L.card};color:${L.text};${font}font-size:24px;line-height:1.3;font-weight:bold;"><h1 style="margin:0;padding:0;font-size:24px;line-height:1.3;font-weight:bold;color:${L.text};${font}" class="m-t">${p.heading}</h1></td></tr>`,
    `<tr><td class="m-card m-t2" bgcolor="${L.card}" style="padding:16px 32px 0 32px;background-color:${L.card};color:${L.text2};${font}font-size:16px;line-height:1.45;">${p.intro}</td></tr>`,
    ...(p.action !== undefined && p.link !== undefined ? ctaRows(p.action, p.link, font) : []),
    ...(p.discordUrl !== undefined ? [discordRow(p.discordUrl, font)] : []),
    `<tr><td class="m-card m-t2" bgcolor="${L.card}" style="padding:24px 32px 32px 32px;background-color:${L.card};color:${L.text2};${font}font-size:16px;line-height:1.45;">${p.outro}</td></tr>`,
    "</table>",
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;"><tr><td class="m-page m-m" align="center" bgcolor="${L.page}" style="padding:16px 32px;background-color:${L.page};color:${L.muted};${font}font-size:14px;line-height:1.5;">${MAIL_FOOTER}</td></tr></table>`,
    "</td></tr>",
    "</table>",
    "</body>",
    "</html>",
  ].join("\n");
}
