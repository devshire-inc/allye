import { redirectHostOf } from '../../../../modules/oauth/oauth-interactions.service.js';

describe('redirectHostOf (ALY-98.8, D-06)', () => {
  it.each([
    ['AC-06 plain https host', 'https://app.example.com/callback', 'app.example.com'],
    ['AC-06 loopback with a port', 'http://127.0.0.1:39991/callback', '127.0.0.1'],
    ['AC-06 loopback without a port', 'http://127.0.0.1/callback', '127.0.0.1'],
    ['AC-06 userinfo is not the host', 'https://good.example@evil.example/cb', 'evil.example'],
    ['AC-06 userinfo with password is not the host', 'https://good.example:pw@evil.example:8443/cb', 'evil.example'],
    ['AC-06 punycode as parsed', 'https://bücher.example/callback', 'xn--bcher-kva.example'],
    ['AC-06 IPv6 keeps its brackets', 'http://[::1]:39991/callback', '[::1]'],
    ['AC-06 custom scheme without a host is empty', 'com.example.app:/oauth/callback', ''],
    ['AC-06 garbage is empty', 'not a url', ''],
    ['AC-06 empty string is empty', '', ''],
  ])('%s', (_label, uri, expected) => {
    expect(redirectHostOf(uri)).toBe(expected);
  });

  it.each([undefined, null, 42, ['https://a.example/cb']])('AC-06 a non-string (%p) is empty', value => {
    expect(redirectHostOf(value)).toBe('');
  });
});
