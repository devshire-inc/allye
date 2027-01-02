jest.mock('../../../../config/environments.js', () => ({
  getFrontendUrl: () => 'https://app.example.test/hq',
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeMailPreviews } from '../../../../../scripts/mail/preview';

const DARK_QUERY = '@media (prefers-color-scheme: dark)';
const SAMPLE_LINK = 'https://app.example.test/hq/accept-invite?t=preview-token';
const LOGO_LIGHT = 'https://app.example.test/hq/logos/email/logo-light.png';
const LOGO_DARK = 'https://app.example.test/hq/logos/email/logo-dark.png';

const TYPES = ['invite', 'signup', 'recovery'];
const VARIANTS = ['', '-tenant'];
const GATED = ['password-changed', 'mfa-locked', 'passkey-added', 'passkey-removed', 'passkey-reset-by-admin', 'passkey-reset-by-admin-with-passkeys', 'billing-grace-payment-failed', 'billing-grace-cancelled', 'sign-in-code', 'confirm-code', 'access', 'access-discord', 'welcome', 'welcome-discord'];
const ACCESS_LINK = 'https://app.example.test/hq/create-account#token=preview-token';
const LOGIN_LINK = 'https://app.example.test/hq/login';
const DISCORD_LINK = 'https://discord.gg/preview';

describe('mail preview writer', () => {
  let tmp: string;
  let out: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-preview-'));
    out = path.join(tmp, 'out');
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const read = (name: string) => fs.readFileSync(path.join(out, name), 'utf8');

  it('writes the html, txt and index.html of every mail', () => {
    writeMailPreviews(out, {});
    const names = fs.readdirSync(out).sort();
    const expected: string[] = ['index.html'];
    for (const t of TYPES) {
      for (const v of VARIANTS) {
        expected.push(`${t}${v}.light.html`, `${t}${v}.dark.html`, `${t}${v}.txt`);
      }
    }
    expected.push('waitlist.light.html', 'waitlist.dark.html', 'waitlist.txt');
    for (const g of GATED) expected.push(`${g}.light.html`, `${g}.dark.html`, `${g}.txt`);
    expect(names).toEqual(expected.sort());
    const index = read('index.html');
    for (const n of expected.filter((n) => n !== 'index.html')) {
      expect(index).toContain(n);
    }
  });

  it('makes dark variants by replacing the dark media query with @media all', () => {
    writeMailPreviews(out, {});
    for (const t of TYPES) {
      for (const v of VARIANTS) {
        const light = read(`${t}${v}.light.html`);
        const dark = read(`${t}${v}.dark.html`);
        expect(light).toContain(DARK_QUERY);
        expect(dark).not.toContain(DARK_QUERY);
        expect(dark).toContain('@media all');
      }
    }
  });

  it('writes the waitlist email in light and dark with the dark query swapped', () => {
    writeMailPreviews(out, {});
    expect(read('waitlist.light.html')).toContain(DARK_QUERY);
    expect(read('waitlist.dark.html')).not.toContain(DARK_QUERY);
    expect(read('waitlist.light.html')).not.toContain('href=');
  });

  it('shows the Discord link only in the Discord variants of access and welcome', () => {
    writeMailPreviews(out, {});
    expect(read('access.light.html')).not.toContain(DISCORD_LINK);
    expect(read('welcome.light.html')).not.toContain(DISCORD_LINK);
    expect(read('access-discord.light.html')).toContain(DISCORD_LINK);
    expect(read('welcome-discord.txt')).toContain(DISCORD_LINK);
    expect(read('access.light.html')).toContain('create-account#token=preview-token');
  });

  it('shows the tenant name only in the tenant variants', () => {
    writeMailPreviews(out, {});
    expect(read('invite-tenant.light.html')).toContain('Acme Labs');
    expect(read('invite.light.html')).not.toContain('Acme Labs');
  });

  it('keeps app-host logo URLs and notes it when no logo dir is given', () => {
    const res = writeMailPreviews(out, {});
    expect(res.logosCopied).toBe(false);
    expect(read('invite.light.html')).toContain(LOGO_LIGHT);
    expect(fs.existsSync(path.join(out, 'logo-light.png'))).toBe(false);
  });

  it('copies the logos and rewrites the two logo URLs in preview files only', () => {
    const logos = path.join(tmp, 'logos');
    fs.mkdirSync(logos);
    fs.writeFileSync(path.join(logos, 'logo-light.png'), 'fakepng-light');
    fs.writeFileSync(path.join(logos, 'logo-dark.png'), 'fakepng-dark');
    const res = writeMailPreviews(out, { logoDir: logos });
    expect(res.logosCopied).toBe(true);
    expect(fs.readFileSync(path.join(out, 'logo-light.png'), 'utf8')).toBe('fakepng-light');
    expect(fs.readFileSync(path.join(out, 'logo-dark.png'), 'utf8')).toBe('fakepng-dark');
    const html = read('signup.dark.html');
    expect(html).toContain('src="logo-light.png"');
    expect(html).toContain('src="logo-dark.png"');
    expect(html).not.toContain(LOGO_LIGHT);
    expect(html).not.toContain(LOGO_DARK);
  });

  it('contains no URL other than the sample link and the logo URLs', () => {
    writeMailPreviews(out, {});
    const allowed = new Set([SAMPLE_LINK, ACCESS_LINK, LOGIN_LINK, DISCORD_LINK, LOGO_LIGHT, LOGO_DARK]);
    for (const name of fs.readdirSync(out)) {
      const urls = read(name).match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
      for (const u of urls) {
        expect(allowed.has(u.replace(/&amp;/g, '&'))).toBe(true);
      }
    }
  });
});
