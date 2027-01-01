jest.mock('../../../../config/environments.js', () => ({
  getFrontendUrl: () => 'https://app.example.test/hq',
}));

import { renderSignInCodeMail } from '../../../../common/mail/templates/sign-in-code.template.js';

const LOGOS = ['https://app.example.test/hq/logos/email/logo-light.png', 'https://app.example.test/hq/logos/email/logo-dark.png'];
const CHROME_WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const input = { code: '04815162', validForMinutes: 10, askedAt: new Date('2027-01-01T20:53:10Z'), userAgent: CHROME_WINDOWS };
/** What a person sees of the HTML part. */
const seen = (html: string) => html.slice(html.indexOf('<h1')).split(/<[^>]*>/).join('').replace(/&#8204;/g, '');

describe('sign-in code template (ALY-373 AC-06, BR-04)', () => {
  it.each([
    ['sign_in' as const, 'Your code to sign in to Allye', '04815162 is your code to sign in to Allye.'],
    ['confirm' as const, 'Your code to confirm an action in Allye', '04815162 is your code to confirm a sensitive action in your Allye account.'],
  ])('%s: says the code, its use, its life, when and from where, and the two warnings, in HTML and plain text', (purpose, subject, sentence) => {
    const mail = renderSignInCodeMail({ ...input, purpose });
    expect(mail.subject).toBe(subject);
    for (const body of [seen(mail.html), mail.text]) {
      expect(body).toContain(sentence);
      expect(body).toContain('It works once and for 10 minutes.');
      expect(body).toContain('It was asked for on January 1, 2027 at 8:53 PM UTC from Chrome on Windows.');
      expect(body).toContain('Type it only on allye.app.');
      expect(body).toContain('Nobody from Allye will ever ask you for it.');
    }
  });

  it.each(['sign_in', 'confirm'] as const)('%s: has no link or button, and the code is neither in the subject nor in the preview line', (purpose) => {
    const mail = renderSignInCodeMail({ ...input, purpose });
    expect(mail.subject).not.toMatch(/\d/);
    expect(mail.html.slice(0, mail.html.indexOf('<h1'))).not.toContain(input.code);
    expect(mail.html).not.toMatch(/<a\b|<button|href=|m-btn"/i);
    expect(mail.html.match(/https?:\/\/[^\s"'<>]+/g)).toEqual(LOGOS);
    expect(mail.text).not.toMatch(/https?:|<[a-z]/i);
  });

  it.each(['sign_in', 'confirm'] as const)('%s: writes the domain so that a mail client does not link it, only in the HTML part (ALY-402 AC-02)', (purpose) => {
    const mail = renderSignInCodeMail({ ...input, purpose });
    expect(mail.html).toContain('Type it only on allye&#8204;.app.');
    expect(mail.html).not.toContain('allye.app');
    expect(mail.text).toContain('Type it only on allye.app.');
    expect(mail.text).not.toMatch(/\u200c|&#/);
  });

  it.each([
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15', 'Safari on macOS'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1', 'Safari on iOS'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0 Mobile/15E148 Safari/604.1', 'Chrome on iOS'],
    ['Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36', 'Chrome on Android'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0', 'Firefox on Linux'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0', 'Edge on Windows'],
    ['curl/8.9', 'an unknown browser'],
    ['', 'an unknown browser'],
    [undefined, 'an unknown browser'],
  ])('names the kind of browser of %j', (userAgent, name) => {
    expect(renderSignInCodeMail({ ...input, purpose: 'sign_in', userAgent }).text).toContain(`from ${name}.`);
  });

  it('never repeats what a stranger wrote in the browser header', () => {
    const mail = renderSignInCodeMail({ ...input, purpose: 'sign_in', userAgent: `${CHROME_WINDOWS} <a href="https://evil.example">call 555</a>` });
    expect(mail.html + mail.text).not.toMatch(/evil|555/);
    expect(mail.text).toContain('from Chrome on Windows.');
  });
});
