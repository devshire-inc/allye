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
import { renderPasskeyChangedMail, type PasskeyChange } from '../../../../common/mail/templates/passkey-changed.template.js';
import { renderMfaLockedMail } from '../../../../common/mail/templates/mfa-locked.template.js';
import { MAIL_TENANT_NAME_MAX } from '../../../../common/mail/templates/template-utils.js';

const LINK = 'https://app.example.test/hq/auth/accept?t=abc123';
const LOGO_LIGHT = 'https://app.example.test/hq/logos/email/logo-light.png';
const LOGO_DARK = 'https://app.example.test/hq/logos/email/logo-dark.png';

const renderers = [
  ['invite', renderInviteMail],
  ['signup', renderSignupMail],
  ['recovery', renderRecoveryMail],
] as const;

describe.each(renderers)('%s template (BR-12)', (_name, render) => {
  it('renders subject, html and text, and every URL is exactly the link', () => {
    const mail = render({ linkUrl: LINK, tenantName: 'Acme' });
    expect(mail.subject.length).toBeGreaterThan(0);
    expect(mail.html).toContain('href="https://app.example.test/hq/auth/accept?t=abc123"');
    expect(mail.text).toContain(LINK);
    for (const body of [mail.html, mail.text]) {
      const urls = (body.match(/https?:\/\/[^\s"'<>]+/g) ?? []).map((u) => u.replace(/&amp;/g, '&'));
      expect(urls.length).toBeGreaterThan(0);
      const expected = body === mail.html ? [LINK, LOGO_LIGHT, LOGO_DARK] : [LINK];
      expect(new Set(urls)).toEqual(new Set(expected));
    }
    expect(mail.html).not.toMatch(/<script|<link|@import|url\(|xmlns|track/i);
    expect(mail.html.match(/<img\b/gi)).toHaveLength(2);
    expect(mail.html.match(/<style\b/gi)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it('works without a tenant name', () => {
    const mail = render({ linkUrl: LINK });
    expect(mail.html).toContain(LINK);
    expect(mail.text).not.toMatch(/undefined|null/);
  });

  it('HTML-escapes the tenant name and keeps it out of the subject unescaped', () => {
    const mail = render({ linkUrl: LINK, tenantName: '<img src=x onerror=alert(1)> & "q" \'s' });
    expect(mail.html).not.toContain('<img src=x');
    expect(mail.html.match(/<img\b/gi)).toHaveLength(2);
    expect(mail.html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot; &#39;s');
  });

  it('caps the tenant name length', () => {
    const mail = render({ linkUrl: LINK, tenantName: 'N'.repeat(500) });
    expect(mail.html).not.toContain('N'.repeat(MAIL_TENANT_NAME_MAX + 1));
    expect(mail.html).toContain('N'.repeat(MAIL_TENANT_NAME_MAX));
    expect(mail.subject).not.toContain('N'.repeat(MAIL_TENANT_NAME_MAX + 1));
  });

  it('strips control characters and newlines from the tenant name', () => {
    const mail = render({ linkUrl: LINK, tenantName: 'Ac\r\nme\u0000' });
    expect(mail.subject).not.toMatch(/[\r\n\u0000]/);
  });

  it.each([
    'https://evil.example.test/hq/auth/accept?t=abc',
    'http://app.example.test.evil.test/x',
    'javascript:alert(1)',
    'not a url',
    '',
  ])('throws when the link host is not the app host (%s)', (linkUrl) => {
    expect(() => render({ linkUrl, tenantName: 'Acme' })).toThrow();
  });
});

describe('waitlist template (AC-12)', () => {
  it('renders English subject, html and text with no link and only the two logo URLs', () => {
    const mail = renderWaitlistMail();
    expect(mail.subject).toBe("You're on the Allye waitlist");
    expect(mail.html).toContain("You're on the list");
    expect(mail.text).toContain("You're on the list");
    expect(mail.text).toMatch(/email you/i);
    const urls = (mail.html.match(/https?:\/\/[^\s"'<>]+/g) ?? []).map((u) => u.replace(/&amp;/g, '&'));
    expect(new Set(urls)).toEqual(new Set([LOGO_LIGHT, LOGO_DARK]));
    expect(mail.html).not.toMatch(/<script|<link|@import|url\(|xmlns|track|<a\b/i);
  });
});

describe('password changed template (ALY-321)', () => {
  it('says when it changed, in UTC, and what to do, with no link', () => {
    const mail = renderPasswordChangedMail(new Date('2026-12-26T20:53:10Z'));
    expect(mail.subject).toBe('Your Allye password was changed');
    for (const body of [mail.html, mail.text]) {
      expect(body).toContain('was changed on December 26, 2026 at 8:53 PM UTC. If this was you');
      expect(body).toContain('choose Forgot password');
    }
    expect(mail.text).not.toMatch(/https?:/);
    expect(mail.html).not.toMatch(/<a\b/i);
    expect(new Set(mail.html.match(/https?:\/\/[^\s"'<>]+/g))).toEqual(new Set([LOGO_LIGHT, LOGO_DARK]));
  });
});

describe('passkey changed template (ALY-404 BR-12, AC-19)', () => {
  const AT = new Date('2027-01-10T20:53:10Z');
  const ON = 'on January 10, 2027 at 8:53 PM UTC';

  it.each<[PasskeyChange, string, string]>([
    ['added', 'A passkey was added to your Allye account', `A passkey was added to your Allye account ${ON}. If this was you, there is nothing else to do.`],
    ['removed', 'A passkey was removed from your Allye account', `A passkey was removed from your Allye account ${ON}. If this was you, there is nothing else to do.`],
    ['reset_by_admin', 'Your Allye two-step verification was reset', `An administrator of your organization reset the two-step verification of your Allye account ${ON}. You can set it up again`],
    ['reset_by_admin_with_passkeys', 'Your Allye two-step verification was reset', `An administrator of your organization reset the two-step verification of your Allye account and removed its passkeys ${ON}. You can set it up again`],
  ])('%s: says what happened, when, and what to do, with no link, button, name, device or place', (change, subject, what) => {
    const mail = renderPasskeyChangedMail(change, AT, true);
    expect(mail.subject).toBe(subject);
    for (const body of [mail.html, mail.text]) {
      expect(body).toContain(what);
      expect(body).toContain('open Settings > Security in Allye, remove every passkey you do not know, change your password, and then choose Sign out everywhere.');
    }
    expect(mail.text).not.toMatch(/https?:/);
    expect(mail.html).not.toMatch(/<a\b|href=/i);
    expect(new Set(mail.html.match(/https?:\/\/[^\s"'<>]+/g))).toEqual(new Set([LOGO_LIGHT, LOGO_DARK]));
  });

  it('speaks of no password where the account cannot have one', () => {
    for (const change of ['added', 'removed', 'reset_by_admin', 'reset_by_admin_with_passkeys'] as const) {
      const mail = renderPasskeyChangedMail(change, AT, false);
      for (const body of [mail.subject, mail.html, mail.text]) expect(body).not.toMatch(/password/i);
      expect(mail.text).toContain('remove every passkey you do not know, and then choose Sign out everywhere.');
    }
  });
});

describe('second factor locked template (ALY-337 AC-04)', () => {
  it('speaks of no password once passwords ended (ALY-373 BR-07)', () => {
    const mail = renderMfaLockedMail(new Date('2026-12-28T20:53:10Z'), '15 minutes', true);
    for (const body of [mail.subject, mail.html, mail.text]) expect(body).not.toMatch(/password/i);
    expect(mail.text).toContain('New codes are refused for 15 minutes.');
    expect(mail.text).toContain('Secure those accounts now.');
  });

  it('says when and for how long, in the decided words, with no link, button, code or place', () => {
    const mail = renderMfaLockedMail(new Date('2026-12-28T20:53:10Z'), '15 minutes');
    expect(mail.subject).toBe('Wrong codes were entered for your Allye account');
    for (const body of [mail.html, mail.text]) {
      expect(body).toContain('Somebody entered several wrong two-step verification codes for your Allye account on December 28, 2026 at 8:53 PM UTC. New codes are refused for 15 minutes. If this was you, wait and try again.');
      expect(body).toContain('If it was not you, somebody may know your password. Open the Allye sign-in page, choose Forgot password and set a new one now. Allye never asks for your password or a code by email.');
    }
    expect(mail.text).not.toMatch(/https?:/);
    expect(mail.html).not.toMatch(/<a\b/i);
    expect(new Set(mail.html.match(/https?:\/\/[^\s"'<>]+/g))).toEqual(new Set([LOGO_LIGHT, LOGO_DARK]));
  });
});

describe('access and welcome templates (ALY-243 AC-12, BR-12, D-56)', () => {
  const ACCESS_LINK = 'https://app.example.test/hq/create-account#token=tok_abc-123';
  const LOGIN_LINK = 'https://app.example.test/hq/login';
  const DISCORD = 'https://discord.gg/allye?x=1&y=2';

  it('access mail: button to the fragment link, validity window, no tenant wording, no Discord by default', () => {
    const mail = renderAccessMail({ linkUrl: ACCESS_LINK, validForHours: 24 });
    expect(mail.subject).toBe('Your Allye access is ready');
    expect(mail.html).toContain(`href="${ACCESS_LINK}"`);
    expect(mail.text).toContain(`Create your account: ${ACCESS_LINK}`);
    expect(mail.text).toContain('24 hours');
    expect(mail.html).not.toMatch(/tenant|workspace|discord/i);
    expect(mail.text).not.toMatch(/tenant|workspace|discord/i);
    expect(ACCESS_LINK).not.toContain('?');
  });

  it('access mail: 72 hour window for operator approvals', () => {
    expect(renderAccessMail({ linkUrl: ACCESS_LINK, validForHours: 72 }).text).toContain('72 hours');
  });

  it('access mail: refuses a link that is not on the app host', () => {
    expect(() => renderAccessMail({ linkUrl: 'https://evil.example/create-account#token=x', validForHours: 24 })).toThrow();
  });

  it('welcome mail: Sign in button to the app login', () => {
    const mail = renderWelcomeMail({ linkUrl: LOGIN_LINK });
    expect(mail.subject).toBe('Welcome to Allye');
    expect(mail.html).toContain(`href="${LOGIN_LINK}"`);
    expect(mail.text).toContain(`Sign in: ${LOGIN_LINK}`);
    expect(mail.html).not.toMatch(/discord/i);
  });

  it.each([
    ['access', () => renderAccessMail({ linkUrl: ACCESS_LINK, validForHours: 24, discordUrl: DISCORD })],
    ['welcome', () => renderWelcomeMail({ linkUrl: LOGIN_LINK, discordUrl: DISCORD })],
  ])('%s mail: shows the escaped Discord link in html and text when provided', (_n, render) => {
    const mail = render();
    expect(mail.html).toContain('href="https://discord.gg/allye?x=1&amp;y=2"');
    expect(mail.text).toContain(`Join the Allye community on Discord: ${DISCORD}`);
  });

  it.each(['http://discord.gg/x', 'javascript:alert(1)', 'not a url', '   '])(
    'omits the Discord slot for an invalid or non-https value %j',
    (bad) => {
      const mail = renderWelcomeMail({ linkUrl: LOGIN_LINK, discordUrl: bad });
      expect(mail.html).not.toMatch(/discord|<script/i);
      expect(mail.text).not.toMatch(/discord/i);
    },
  );

  it('escapes a hostile but https-valid Discord value in html', () => {
    const mail = renderWelcomeMail({ linkUrl: LOGIN_LINK, discordUrl: 'https://x.test/"><script>' });
    expect(mail.html).not.toContain('<script');
    expect(mail.html).toContain('&quot;&gt;&lt;script&gt;');
  });
});

// ALY-332 S-05: the name is typed by the inviting organization and must not become a second link or disguise the text
describe('the organization name in the invite mail', () => {
  const invite = (tenantName: string) => renderInviteMail({ linkUrl: LINK, tenantName });
  const neutral = renderInviteMail({ linkUrl: LINK });

  it.each([
    'https://evil.example/login', 'HTTP://evil', 'Acme www.evil', 'Acme WWW.evil', 'evil.com', 'Go to evil.com now', 'a.co', 'evil.com/path',
    'help@evil.com', 'exämple.рф', 'evil\u3002com', 'evil\uff0ecom', 'ev\u200bil.\u200bcom', 'https\u200b://evil', `${'N'.repeat(90)} evil.com`,
  ])('uses the neutral text for %j', (name) => {
    expect(invite(name)).toEqual(neutral);
  });

  it.each(['Acme Inc.', 'Acme Inc. Brasil', 'St. John & Co.', 'Foo S.p.A.', 'U.S. Steel', 'Version 2.0', 'Équipe nº 5', 'www', 'A/B: Test'])('keeps %j', (name) => {
    expect(invite(name).subject).toBe(`You were invited to ${name} on Allye`);
  });

  it('removes direction and zero-width characters, and line separators', () => {
    expect(invite('A\u202ec\u2066m\u200be\u200d\u2060\ufeff\u061c\u00ad\u2028Corp\u0085').subject).toBe('You were invited to Acme Corp on Allye');
    expect(invite('\u200b\u202e')).toEqual(neutral);
  });
});
