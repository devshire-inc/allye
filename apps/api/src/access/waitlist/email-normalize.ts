import { domainToASCII } from "node:url";

export interface NormalizedWaitlistEmail {
  /** The delivered address: trimmed, lower-cased, NFC, punycode domain; the +tag is kept as typed. */
  email: string;
  /** Canonical identity (BR-10): +tag removed everywhere, dots removed from the local part for gmail/googlemail. */
  identityKey: string;
}

const MAX_EMAIL = 254;
const MAX_LOCAL = 64;
const MAX_DOMAIN = 253;
const ATEXT = "[a-z0-9!#$%&'*+/=?^_`{|}~-]+";
const LOCAL_DOT_ATOM = new RegExp(`^${ATEXT}(?:\\.${ATEXT})*$`);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOT_STRIPPING_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/**
 * BR-05: trim, lower-case, NFC, at most 254 chars; ASCII dot-atom local part; domain converted to punycode and
 * syntactically valid (LDH labels, at least two, non-numeric TLD). Returns null when malformed. BR-10 gives the
 * identity key. Pure: no I/O.
 */
export function normalizeWaitlistEmail(raw: unknown): NormalizedWaitlistEmail | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim().normalize("NFC").toLowerCase().normalize("NFC");
  if (text.length === 0 || text.length > MAX_EMAIL) return null;

  const at = text.indexOf("@");
  if (at <= 0 || at !== text.lastIndexOf("@")) return null;
  const local = text.slice(0, at);
  const rawDomain = text.slice(at + 1);
  if (local.length > MAX_LOCAL || !LOCAL_DOT_ATOM.test(local)) return null;
  if (rawDomain.length === 0 || /[\s[\]<>,;:]/.test(rawDomain)) return null;

  const domain = domainToASCII(rawDomain);
  if (!domain || domain.length > MAX_DOMAIN) return null;
  const labels = domain.split(".");
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return null;
  if (/^[0-9]+$/.test(labels[labels.length - 1])) return null;

  const email = `${local}@${domain}`;
  if (email.length > MAX_EMAIL) return null;
  return { email, identityKey: `${identityLocal(local, domain)}@${domain}` };
}

function identityLocal(local: string, domain: string): string {
  const plus = local.indexOf("+");
  let base = plus >= 0 ? local.slice(0, plus) : local;
  if (DOT_STRIPPING_DOMAINS.has(domain)) base = base.replace(/\./g, "");
  return base.length > 0 ? base : local;
}
