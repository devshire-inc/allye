jest.mock('../../../../config/environments.js', () => ({
  getFrontendUrl: () => process.env.TEST_FRONTEND_URL ?? 'https://app.example.test/hq',
}));

import { renderInviteMail } from '../../../../common/mail/templates/invite.template.js';
import { renderSignupMail } from '../../../../common/mail/templates/signup.template.js';
import { renderRecoveryMail } from '../../../../common/mail/templates/recovery.template.js';
import { renderWaitlistMail } from '../../../../common/mail/templates/waitlist.template.js';
import { renderAccessMail } from '../../../../common/mail/templates/access.template.js';
import { renderWelcomeMail } from '../../../../common/mail/templates/welcome.template.js';
import { renderPasswordChangedMail } from '../../../../common/mail/templates/password-changed.template.js';
import { renderPasskeyChangedMail } from '../../../../common/mail/templates/passkey-changed.template.js';
import { renderMfaLockedMail } from '../../../../common/mail/templates/mfa-locked.template.js';
import { MAIL_THEME, renderLayout } from '../../../../common/mail/templates/mail-layout.js';

const LINK = 'https://app.example.test/hq/auth/accept?t=abc123';
const LOGO_LIGHT = 'https://app.example.test/hq/logos/email/logo-light.png';
const LOGO_DARK = 'https://app.example.test/hq/logos/email/logo-dark.png';

const renderers = [
  ['invite', renderInviteMail],
  ['signup', renderSignupMail],
  ['recovery', renderRecoveryMail],
] as const;

const stripStyle = (html: string) => html.replace(/<style\b[\s\S]*?<\/style>/gi, '');

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('MAIL_THEME token pin (AC-05, D-05)', () => {
  it('matches BR-03 exactly', () => {
    expect(MAIL_THEME).toEqual({
      light: { page: '#F3F7F3', card: '#FFFFFF', border: '#D6E4D7', text: '#08140C', text2: '#1F3526', muted: '#4A6852', accent: '#147B3B', accentInk: '#FFFFFF' },
      dark: { page: '#0A0C0A', card: '#0D150D', border: '#1A2E1A', text: '#F0FAF0', text2: '#C8E6C8', muted: '#7AAB8A', accent: '#4ADE80', accentInk: '#041C0A' },
    });
  });

  it.each(['light', 'dark'] as const)('every text/background pair used in %s reaches 4.5:1', (mode) => {
    const t = MAIL_THEME[mode];
    const pairs: Array<[string, string, string]> = [
      ['heading/logo alt on card', t.text, t.card],
      ['intro and outro on card', t.text2, t.card],
      ['fallback line on card', t.muted, t.card],
      ['fallback link on card', t.accent, t.card],
      ['button label on accent', t.accentInk, t.accent],
      ['footer on page', t.muted, t.page],
    ];
    for (const [, fg, bg] of pairs) expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(renderers)('%s: light colors are inline and dark colors are in the media query', (_n, render) => {
    const html = render({ linkUrl: LINK }).html;
    const [css] = html.match(/<style\b[\s\S]*?<\/style>/i) ?? [''];
    expect(css).toContain('@media (prefers-color-scheme: dark)');
    for (const v of Object.values(MAIL_THEME.light)) expect(stripStyle(html).toUpperCase()).toContain(v.toUpperCase());
    for (const v of Object.values(MAIL_THEME.dark)) expect(css.toUpperCase()).toContain(v.toUpperCase());
  });
});

describe.each(renderers)('%s layout', (_name, render) => {
  const variants = [
    ['without tenant', undefined],
    ['with tenant', 'Acme & Co'],
  ] as const;

  describe.each(variants)('%s', (_label, tenantName) => {
    const mail = render({ linkUrl: LINK, tenantName });
    const html = mail.html;
    const bare = stripStyle(html);

    it('matches the stored snapshot (AC-09)', () => {
      expect(html).toMatchSnapshot();
    });

    it('has the document structure (AC-01, AC-03)', () => {
      expect(html.startsWith('<!doctype html>')).toBe(true);
      expect(html).toContain('<html lang="en">');
      expect(html).toMatch(/<meta name="color-scheme" content="light dark">/);
      expect(html).toMatch(/<meta name="supported-color-schemes" content="light dark">/);
      const title = html.match(/<title>([\s\S]*?)<\/title>/)?.[1];
      expect(title).toBe(mail.subject.replace(/&/g, '&amp;'));
      const tables = html.match(/<table\b[^>]*>/g) ?? [];
      expect(tables.length).toBeGreaterThan(0);
      for (const t of tables) expect(t).toContain('role="presentation"');
      expect(tables.some((t) => /width="100%"/.test(t) && /width:100%/.test(t))).toBe(true);
      expect(tables.some((t) => /width="600"/.test(t) && /max-width:600px/.test(t) && /width:100%/.test(t))).toBe(true);
      const btn = bare.match(/<td\b[^>]*bgcolor="#147B3B"[^>]*>\s*<a\b[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/);
      expect(btn).not.toBeNull();
      expect(btn![1]).toBe(LINK);
      const fallback = bare.match(/<br><a\b[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/);
      expect(fallback?.[1]).toBe(LINK);
      expect(fallback?.[2]).toBe(LINK);
    });

    it('has a hidden preheader first in the body without the tenant (AC-04)', () => {
      const m = html.match(/<body\b[^>]*>\s*<div style="([^"]*)">([\s\S]*?)<\/div>/);
      expect(m).not.toBeNull();
      expect(m![1]).toMatch(/display:none/);
      expect(m![1]).toMatch(/mso-hide:all/);
      expect(m![1]).toMatch(/font-size:0/);
      expect(m![1]).toMatch(/max-height:0/);
      expect(m![2]).not.toContain('Acme');
    });

    it('stays complete and readable without the <style> block (AC-02)', () => {
      expect(bare).not.toMatch(/<style/i);
      expect(bare).toContain('alt="Allye"');
      expect(bare).toContain('<h1');
      expect(bare).toContain(mail.text.split('\n')[0]); // heading
      expect(bare).toContain('If the button does not work');
      const tds = bare.match(/<td\b[^>]*>[\s\S]*?(?=<td\b|<\/tr>)/g) ?? [];
      expect(tds.length).toBeGreaterThan(0);
      for (const td of tds) {
        const open = td.match(/^<td\b[^>]*>/)![0];
        expect(open).toMatch(/bgcolor="#[0-9A-F]{6}"/i);
        expect(open).toMatch(/style="[^"]*background-color:#[0-9A-F]{6}/i);
        if (!td.replace(open, '').trimStart().startsWith('<')) expect(open).toMatch(/style="[^"]*[^-]color:#[0-9A-F]{6}/i);
      }
      // layout lives in inline styles, not classes
      expect(bare).toMatch(/max-width:600px/);
      expect(bare).toMatch(/padding:14px 28px/);
      expect(bare).toMatch(/border-radius:16px/);
      expect(bare).toMatch(/<h1\b[^>]*style="[^"]*color:#/);
      expect(bare).toMatch(/<a\b[^>]*style="[^"]*color:#/);
    });

    it('is email-client safe (AC-06)', () => {
      expect(html).not.toMatch(/<script|<link|@import|url\(|@font-face|xmlns/i);
      expect(html.match(/<img\b/gi)).toHaveLength(2);
      // attribute values must stay well formed: a style attribute is followed by a space or the tag end
      expect(html.match(/style="[^"]*"(?![\s>])/g)).toBeNull();
      const fonts = [...html.matchAll(/style="([^"]*)"/g)].flatMap((m) => [...m[1].matchAll(/font-family:([^;]+)/g)].map((f) => f[1].trim()));
      expect(fonts.length).toBeGreaterThan(0);
      for (const f of fonts) expect(f).toMatch(/(sans-serif|monospace)$/);
      const urls = (s: string) => new Set((s.match(/https?:\/\/[^\s"'<>]+/g) ?? []).map((u) => u.replace(/&amp;/g, '&')));
      expect(urls(html)).toEqual(new Set([LINK, LOGO_LIGHT, LOGO_DARK]));
      expect(urls(mail.text)).toEqual(new Set([LINK]));
    });

    it('has the logo images of AC-11', () => {
      const imgs = html.match(/<img\b[^>]*>/g)!;
      const light = imgs.find((i) => i.includes('logo-light.png'))!;
      const dark = imgs.find((i) => i.includes('logo-dark.png'))!;
      for (const [img, src] of [[light, LOGO_LIGHT], [dark, LOGO_DARK]] as const) {
        expect(img).toContain(`src="${src}"`);
        expect(img).toContain('width="149"');
        expect(img).toContain('height="36"');
        expect(img).toContain('alt="Allye"');
      }
      expect(light).toMatch(/style="display:block;/);
      expect(dark).toMatch(/style="display:none;/);
      expect(html).toMatch(/\.m-logo-dark \{ display: block !important; \}/);
      expect(html).toMatch(/\.m-logo-light \{ display: none !important; \}/);
      expect(html).not.toMatch(/<a\b[^>]*>\s*<img/i);
      expect(html).not.toMatch(/<img[^>]*>\s*<\/a>/i);
    });

    it('has a plain-text part (AC-08)', () => {
      expect(mail.text).toContain(`${render({ linkUrl: LINK }).text.split('\n').find((l) => l.includes(': http'))!.split(':')[0]}: ${LINK}`);
      expect(mail.text).not.toMatch(/<[a-z/!][^>]*>|undefined|null|&amp;/i);
      expect(mail.text.split('\n').length).toBeGreaterThanOrEqual(7);
      expect(Buffer.byteLength(html)).toBeLessThan(100000); // NFR-01
    });
  });

  it('trims a trailing slash of FRONTEND_URL in the logo URLs (AC-11)', () => {
    process.env.TEST_FRONTEND_URL = 'https://app.example.test/hq/';
    try {
      const html = render({ linkUrl: LINK }).html;
      expect(html).toContain(`src="${LOGO_LIGHT}"`);
      expect(html).toContain(`src="${LOGO_DARK}"`);
      expect(html).not.toContain('hq//logos');
    } finally {
      delete process.env.TEST_FRONTEND_URL;
    }
  });
});

describe('preheaders (AC-04)', () => {
  it('differ per type', () => {
    const pre = renderers.map(([, r]) => r({ linkUrl: LINK }).html.match(/mso-hide:all[^"]*">([^<]*?)(?:&#847;|<)/)![1]);
    expect(new Set(pre).size).toBe(3);
  });
});

describe('waitlist layout without a call to action (AC-12, D-45)', () => {
  const mail = renderWaitlistMail();
  const html = mail.html;
  const bare = stripStyle(html);

  it('matches the stored snapshot', () => {
    expect(html).toMatchSnapshot();
  });

  it('is English, has no button, no fallback link and no link at all', () => {
    expect(html).toContain('<html lang="en">');
    expect(mail.subject).toBe("You're on the Allye waitlist");
    expect(bare).not.toMatch(/<a\b/i);
    expect(bare).not.toContain('If the button does not work');
    expect(bare).not.toContain('bgcolor="#147B3B"');
    expect(html).not.toContain('href=');
    expect(mail.text).not.toMatch(/https?:\/\//);
    expect(mail.text).not.toMatch(/undefined|null/);
  });

  it('keeps the branded layout in light and dark', () => {
    expect(html.match(/<img\b/gi)).toHaveLength(2);
    expect(html).toContain('@media (prefers-color-scheme: dark)');
    const { accent: _a, accentInk: _i, ...lightNoCta } = MAIL_THEME.light;
    for (const v of Object.values(lightNoCta)) expect(stripStyle(html).toUpperCase()).toContain(v.toUpperCase());
    const urls = (html.match(/https?:\/\/[^\s"'<>]+/g) ?? []).sort();
    expect(new Set(urls)).toEqual(new Set([LOGO_LIGHT, LOGO_DARK]));
  });

  it('renderLayout omits the CTA and fallback when action and link are absent', () => {
    const out = renderLayout({ title: 't', preheader: 'p', heading: 'h', intro: 'i', outro: 'o' });
    expect(out).not.toContain('class="m-btn-a"');
    expect(out).not.toContain('If the button does not work');
  });
});

describe('passkey mails keep the branded layout in light and dark (ALY-404 AC-19)', () => {
  it.each(['added', 'removed', 'reset_by_admin', 'reset_by_admin_with_passkeys'] as const)('%s: both logos and themes, and no button', (change) => {
    const { html } = renderPasskeyChangedMail(change, new Date('2027-01-10T20:53:00Z'), true);
    expect(html.match(/<img\b/gi)).toHaveLength(2);
    expect(html).toContain('@media (prefers-color-scheme: dark)');
    expect(stripStyle(html)).not.toContain('bgcolor="#147B3B"');
    const { accent: _a, accentInk: _i, ...light } = MAIL_THEME.light;
    for (const color of Object.values(light)) expect(stripStyle(html).toUpperCase()).toContain(color.toUpperCase());
  });
});

describe('access and welcome layout snapshots with and without the Discord slot (ALY-243 AC-12)', () => {
  const ACCESS_LINK = 'https://app.example.test/hq/create-account#token=tok_abc-123';
  const LOGIN_LINK = 'https://app.example.test/hq/login';
  const DISCORD = 'https://discord.gg/allye';

  it.each([
    ['access', renderAccessMail({ linkUrl: ACCESS_LINK, validForHours: 24 })],
    ['access with discord', renderAccessMail({ linkUrl: ACCESS_LINK, validForHours: 72, discordUrl: DISCORD })],
    ['welcome', renderWelcomeMail({ linkUrl: LOGIN_LINK })],
    ['password changed', renderPasswordChangedMail(new Date('2026-12-26T20:53:00Z'))],
    ['second factor locked', renderMfaLockedMail(new Date('2026-12-28T20:53:00Z'), '15 minutes')],
    ['passkey added', renderPasskeyChangedMail('added', new Date('2027-01-10T20:53:00Z'), true)],
    ['welcome with discord', renderWelcomeMail({ linkUrl: LOGIN_LINK, discordUrl: DISCORD })],
  ])('%s matches the stored snapshot', (_n, mail) => {
    expect(mail.html).toMatchSnapshot();
    expect(mail.text).toMatchSnapshot();
  });

  it('renderLayout is unchanged without discordUrl and adds one row with it', () => {
    const base = { title: 't', preheader: 'p', heading: 'h', intro: 'i', outro: 'o' };
    const without = renderLayout(base);
    const withDiscord = renderLayout({ ...base, discordUrl: DISCORD });
    expect(without).not.toMatch(/discord/i);
    expect(withDiscord.replace(/<tr><td[^>]*>Join the Allye community on Discord:[\s\S]*?<\/td><\/tr>\n/, '')).toBe(without);
  });
});
