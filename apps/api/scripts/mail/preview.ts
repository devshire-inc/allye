#!/usr/bin/env ts-node

/**
 * ALY-231 (AC-10, D-07, D-11) - `mail:preview`: renders the transactional mails (invite, signup,
 * recovery, waitlist, password changed, passkey changed, second factor locked, sign-in code, access and welcome with a Discord variant), each with and without a tenant name, and writes light and dark HTML, the text part and an
 * index.html under tmp/mail-previews/ (or the directory given as first argument).
 *
 * No network, no mail sent, no secret and no .env read: the link is a fixed sample on getFrontendUrl().
 * The dark variant is the same HTML with the dark media query replaced by `@media all`; the logo URL
 * rewrite to local copies exists only here, never in the renderer.
 *
 * Logo PNGs: MAIL_PREVIEW_LOGO_DIR, else apps/web/public/logos/email/ of this repository.
 */
import * as fs from "fs";
import * as path from "path";
import Module from "module";
import type { MailTemplateInput, RenderedMail } from "../../src/common/mail/templates/template-utils";

/**
 * src uses ESM-style `./x.js` specifiers (resolved by tsc/jest). Under ts-node the .js file does not
 * exist, so main() maps a missing relative `.js` to its `.ts` before src is loaded. The src modules are
 * therefore required lazily (never at import time), which also keeps the jest test unaffected.
 */
function installTsResolver(): void {
  const mod = Module as unknown as {
    _resolveFilename: (request: string, ...rest: unknown[]) => string;
  };
  const original = mod._resolveFilename;
  mod._resolveFilename = function (request: string, parent?: unknown, ...rest: unknown[]) {
    try {
      return original.call(this, request, parent, ...rest);
    } catch (err) {
      if (/^\.{1,2}\/.*\.js$/.test(request)) {
        return original.call(this, request.replace(/\.js$/, ".ts"), parent, ...rest);
      }
      throw err;
    }
  };
}

/**
 * src/config/environments.ts calls dotenv's config() (reads .env) and throws without the server's
 * required variables at import time. The preview needs neither: neutralize dotenv and give the
 * required variables inert placeholders (only when unset), so no .env or secret is ever read.
 */
function isolateEnvironment(): void {
  for (const name of ["DATABASE_URL", "SUPABASE_URL", "SUPABASE_ANON_KEY", "API_JWT_PRIVATE_KEY", "API_JWT_KID"]) {
    process.env[name] = process.env[name] || "mail-preview-unused";
  }
  const mod = Module as unknown as {
    _load: (request: string, ...rest: unknown[]) => unknown;
  };
  const original = mod._load;
  mod._load = function (request: string, ...rest: unknown[]) {
    if (request === "dotenv") return { config: () => ({ parsed: {} }) };
    return original.call(this, request, ...rest);
  };
}

function loadSrc() {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { getFrontendUrl } = require("../../src/config/environments") as typeof import("../../src/config/environments");
  const { appAssetUrl } = require("../../src/common/mail/templates/mail-layout") as typeof import("../../src/common/mail/templates/mail-layout");
  const { renderInviteMail } = require("../../src/common/mail/templates/invite.template") as typeof import("../../src/common/mail/templates/invite.template");
  const { renderSignupMail } = require("../../src/common/mail/templates/signup.template") as typeof import("../../src/common/mail/templates/signup.template");
  const { renderRecoveryMail } = require("../../src/common/mail/templates/recovery.template") as typeof import("../../src/common/mail/templates/recovery.template");
  const { renderWaitlistMail } = require("../../src/common/mail/templates/waitlist.template") as typeof import("../../src/common/mail/templates/waitlist.template");
  const { renderAccessMail } = require("../../src/common/mail/templates/access.template") as typeof import("../../src/common/mail/templates/access.template");
  const { renderWelcomeMail } = require("../../src/common/mail/templates/welcome.template") as typeof import("../../src/common/mail/templates/welcome.template");
  const { renderPasswordChangedMail } = require("../../src/common/mail/templates/password-changed.template") as typeof import("../../src/common/mail/templates/password-changed.template");
  const { renderPasskeyChangedMail } = require("../../src/common/mail/templates/passkey-changed.template") as typeof import("../../src/common/mail/templates/passkey-changed.template");
  const { renderMfaLockedMail } = require("../../src/common/mail/templates/mfa-locked.template") as typeof import("../../src/common/mail/templates/mfa-locked.template");
  const { renderBillingGraceMail } = require("../../src/common/mail/templates/billing-grace.template") as typeof import("../../src/common/mail/templates/billing-grace.template");
  const { renderSignInCodeMail } = require("../../src/common/mail/templates/sign-in-code.template") as typeof import("../../src/common/mail/templates/sign-in-code.template");
  /* eslint-enable @typescript-eslint/no-require-imports */
  const mails: Array<{ type: string; render: (input: MailTemplateInput) => RenderedMail }> = [
    { type: "invite", render: renderInviteMail },
    { type: "signup", render: renderSignupMail },
    { type: "recovery", render: renderRecoveryMail },
  ];
  return { getFrontendUrl, appAssetUrl, mails, renderWaitlistMail, renderAccessMail, renderWelcomeMail, renderPasswordChangedMail, renderPasskeyChangedMail, renderMfaLockedMail, renderBillingGraceMail, renderSignInCodeMail };
}

const DARK_QUERY = "@media (prefers-color-scheme: dark)";
const SAMPLE_TENANT = "Acme Labs";
const LOGO_FILES = ["logo-light.png", "logo-dark.png"] as const;

export interface WriteMailPreviewsOptions {
  /** Directory with logo-light.png and logo-dark.png; omitted or without both PNGs keeps app-host URLs. */
  logoDir?: string;
}

export interface WriteMailPreviewsResult {
  files: string[];
  logosCopied: boolean;
}

export function writeMailPreviews(outDir: string, opts: WriteMailPreviewsOptions = {}): WriteMailPreviewsResult {
  const { getFrontendUrl, appAssetUrl, mails, renderWaitlistMail, renderAccessMail, renderWelcomeMail, renderPasswordChangedMail, renderPasskeyChangedMail, renderMfaLockedMail, renderBillingGraceMail, renderSignInCodeMail } = loadSrc();
  fs.mkdirSync(outDir, { recursive: true });
  const files: string[] = [];
  const write = (name: string, content: string | Buffer) => {
    fs.writeFileSync(path.join(outDir, name), content);
    files.push(name);
  };

  const logosCopied =
    !!opts.logoDir && LOGO_FILES.every((f) => fs.existsSync(path.join(opts.logoDir as string, f)));
  if (logosCopied) {
    for (const f of LOGO_FILES) {
      write(f, fs.readFileSync(path.join(opts.logoDir as string, f)));
    }
  }
  const useLocalLogos = (html: string) =>
    logosCopied
      ? LOGO_FILES.reduce((acc, f) => acc.split(appAssetUrl(`/logos/email/${f}`)).join(f), html)
      : html;

  const link = `${getFrontendUrl()}/accept-invite?t=preview-token`;
  const pages: Array<{ base: string; label: string }> = [];

  for (const { type, render } of mails) {
    for (const withTenant of [false, true]) {
      const base = withTenant ? `${type}-tenant` : type;
      const mail = render({ linkUrl: link, tenantName: withTenant ? SAMPLE_TENANT : undefined });
      const light = useLocalLogos(mail.html);
      write(`${base}.light.html`, light);
      write(`${base}.dark.html`, light.split(DARK_QUERY).join("@media all"));
      write(`${base}.txt`, mail.text);
      pages.push({ base, label: `${type}${withTenant ? ` (tenant: ${SAMPLE_TENANT})` : ""}` });
    }
  }

  const waitlist = renderWaitlistMail();
  const waitlistLight = useLocalLogos(waitlist.html);
  write("waitlist.light.html", waitlistLight);
  write("waitlist.dark.html", waitlistLight.split(DARK_QUERY).join("@media all"));
  write("waitlist.txt", waitlist.text);
  pages.push({ base: "waitlist", label: "waitlist (no button)" });

  const SAMPLE_DISCORD = "https://discord.gg/preview";
  const accessLink = `${getFrontendUrl()}/create-account#token=preview-token`;
  const loginLink = `${getFrontendUrl()}/login`;
  const sampleCode = {
    code: "04815162",
    validForMinutes: 10,
    askedAt: new Date("2027-01-01T20:53:00Z"),
    userAgent: "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36",
  };
  const gated: Array<{ base: string; label: string; mail: RenderedMail }> = [
    { base: "password-changed", label: "password changed (no button)", mail: renderPasswordChangedMail(new Date("2026-12-26T20:53:00Z")) },
    ...(["added", "removed", "reset_by_admin", "reset_by_admin_with_passkeys"] as const).map((change) => ({
      base: `passkey-${change.replaceAll("_", "-")}`,
      label: `passkey ${change.replaceAll("_", " ")} (no button)`,
      mail: renderPasskeyChangedMail(change, new Date("2027-01-10T20:53:00Z"), true),
    })),
    { base: "mfa-locked", label: "second factor locked (no button)", mail: renderMfaLockedMail(new Date("2026-12-28T20:53:00Z"), "15 minutes") },
    ...(["payment_failed", "cancelled"] as const).map((reason) => ({
      base: `billing-grace-${reason.replace("_", "-")}`,
      label: `grace of the Team plan, ${reason} (no button)`,
      mail: renderBillingGraceMail({ tenantName: SAMPLE_TENANT, reason, readOnlyAt: new Date("2027-01-17T12:00:00Z") }, new Date("2027-01-10T12:00:00Z")),
    })),
    { base: "sign-in-code", label: "sign-in code (no button)", mail: renderSignInCodeMail({ ...sampleCode, purpose: "sign_in" }) },
    { base: "confirm-code", label: "confirmation code (no button)", mail: renderSignInCodeMail({ ...sampleCode, purpose: "confirm" }) },
    { base: "access", label: "access", mail: renderAccessMail({ linkUrl: accessLink, validForHours: 24 }) },
    { base: "access-discord", label: "access (Discord slot)", mail: renderAccessMail({ linkUrl: accessLink, validForHours: 72, discordUrl: SAMPLE_DISCORD }) },
    { base: "welcome", label: "welcome", mail: renderWelcomeMail({ linkUrl: loginLink }) },
    { base: "welcome-discord", label: "welcome (Discord slot)", mail: renderWelcomeMail({ linkUrl: loginLink, discordUrl: SAMPLE_DISCORD }) },
  ];
  for (const { base, label, mail } of gated) {
    const light = useLocalLogos(mail.html);
    write(`${base}.light.html`, light);
    write(`${base}.dark.html`, light.split(DARK_QUERY).join("@media all"));
    write(`${base}.txt`, mail.text);
    pages.push({ base, label });
  }

  const rows = pages
    .map(
      ({ base, label }) =>
        `<h2>${label}</h2>\n<p><a href="${base}.light.html">light</a> · <a href="${base}.dark.html">dark</a> · <a href="${base}.txt">text</a></p>\n` +
        `<div style="display:flex;gap:16px"><iframe src="${base}.light.html" title="${label} light" style="flex:1;height:640px;border:1px solid #888"></iframe>` +
        `<iframe src="${base}.dark.html" title="${label} dark" style="flex:1;height:640px;border:1px solid #888"></iframe></div>`,
    )
    .join("\n");
  write(
    "index.html",
    `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Mail previews</title></head>\n<body style="font-family:sans-serif">\n<h1>Mail previews</h1>\n${rows}\n</body></html>\n`,
  );

  return { files, logosCopied };
}

function resolveLogoDir(): string | undefined {
  const fromEnv = process.env.MAIL_PREVIEW_LOGO_DIR;
  if (fromEnv) return fromEnv;
  const webApp = path.resolve(__dirname, "../../../web/public/logos/email");
  return fs.existsSync(webApp) ? webApp : undefined;
}

function main(): void {
  installTsResolver();
  isolateEnvironment();
  const outDir = path.resolve(process.argv[2] ?? path.join(__dirname, "../../tmp/mail-previews"));
  const { files, logosCopied } = writeMailPreviews(outDir, { logoDir: resolveLogoDir() });
  if (!logosCopied) {
    console.log("mail:preview: logo PNGs not found (set MAIL_PREVIEW_LOGO_DIR); previews keep the app-host logo URLs.");
  }
  console.log(`mail:preview: wrote ${files.length} files to ${outDir}`);
}

if (require.main === module) {
  main();
}
