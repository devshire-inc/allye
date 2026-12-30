import { getFrontendUrl } from "../../../config/environments.js";
import { MAIL_FOOTER, renderLayout } from "./mail-layout.js";

export const MAIL_TENANT_NAME_MAX = 80;

export interface MailTemplateInput {
  linkUrl: string;
  tenantName?: string;
  /** Community invite (ALY-243 D-56): shown only when it is a valid https URL. */
  discordUrl?: string;
}

export interface RenderedMail {
  subject: string;
  html: string;
  text: string;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** "://", "www." or a word like "example.com": a mail program makes a link of it. "Acme Inc." and "S.p.A." are names. */
const LINK_LIKE = /:\/\/|www[.\u3002\uff0e\uff61]|[\p{L}\p{N}][.\u3002\uff0e\uff61]\p{L}[\p{L}\p{M}\p{N}-]+/iu;

/**
 * Plain, single-line, length-capped tenant name without invisible characters (BR-12); escaping happens per output
 * format. A name that looks like a link is left out, and the mail uses its text without a name (ALY-332 S-05).
 */
export function cleanTenantName(name: string | undefined): string {
  if (!name) return "";
  // \p{Cf}: direction marks and zero-width characters. Removed first, so they cannot hide a link.
  const flat = name.replace(/\p{Cf}+/gu, "").replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
  if (LINK_LIKE.test(flat)) return "";
  return Array.from(flat).slice(0, MAIL_TENANT_NAME_MAX).join("").trim();
}

/** Throws unless the link is an http(s) URL on the app host (BR-12: every URL has the app host). */
export function assertAppLink(linkUrl: string): void {
  let link: URL;
  try {
    link = new URL(linkUrl);
  } catch {
    throw new Error("mail.invalid_link_url");
  }
  const app = new URL(getFrontendUrl());
  if ((link.protocol !== "https:" && link.protocol !== "http:") || link.host !== app.host) {
    throw new Error("mail.invalid_link_host");
  }
}

interface MailRenderInput {
  /** Absent for mails without a call to action (waitlist). */
  linkUrl?: string;
  tenantName?: string;
  discordUrl?: string;
}

/** The Discord slot is rendered only for a valid https URL; anything else is treated as absent. */
function validDiscordUrl(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  try {
    const url = new URL(text);
    return url.protocol === "https:" && url.hostname !== "" ? text : undefined;
  } catch {
    return undefined;
  }
}

interface Copy {
  subject: (tenant: string) => string;
  preheader: string;
  heading: string;
  intro: (tenant: string) => string;
  /** Absent: no button and no link in html or text. */
  action?: string;
  outro: string;
}

export function renderMail(copy: Copy, input: MailRenderInput): RenderedMail {
  const hasLink = input.linkUrl !== undefined && copy.action !== undefined;
  if (input.linkUrl !== undefined) assertAppLink(input.linkUrl);
  const tenant = cleanTenantName(input.tenantName);
  const link = input.linkUrl ?? "";
  const discord = validDiscordUrl(input.discordUrl);
  const subject = copy.subject(tenant);
  const html = renderLayout({
    title: escapeHtml(subject),
    preheader: copy.preheader,
    heading: copy.heading,
    intro: copy.intro(escapeHtml(tenant)),
    ...(hasLink ? { action: copy.action, link: escapeHtml(link) } : {}),
    outro: copy.outro,
    ...(discord !== undefined ? { discordUrl: escapeHtml(discord) } : {}),
  });
  const text = [copy.heading, "", copy.intro(tenant), "", ...(hasLink ? [`${copy.action}: ${link}`, ""] : []), ...(discord !== undefined ? [`Join the Allye community on Discord: ${discord}`, ""] : []), copy.outro, "", MAIL_FOOTER].join("\n");
  return { subject, html, text };
}
