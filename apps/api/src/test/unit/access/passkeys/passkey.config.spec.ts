import { assertPasskeysCanStart, readPasskeySettings } from '../../../../access/passkeys/passkey.config.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

const NAMES = ['PASSKEY_RP_ID', 'FRONTEND_URL', 'NODE_ENV', 'AUTH_LEGACY_SUPABASE_TOKENS_ENABLED', 'AUTH_OWN_MAIL_ENABLED'] as const;

describe('the passkey setting (ALY-404 BR-15, BR-16, AC-18, D-14, D-15)', () => {
  const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  let warnings: jest.SpyInstance;

  function given(values: Partial<Record<(typeof NAMES)[number], string>>) {
    for (const name of NAMES) delete process.env[name];
    Object.assign(process.env, { NODE_ENV: 'production', FRONTEND_URL: 'https://app.example.test/hq' }, values);
  }

  beforeEach(() => {
    warnings = jest.spyOn(LoggerService, 'logWarn').mockImplementation();
  });
  afterEach(() => {
    warnings.mockRestore();
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it.each([undefined, '', '  '])('%j turns passkeys off, whatever the other settings say', (value) => {
    given({ FRONTEND_URL: 'not an address', AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: 'true', ...(value !== undefined && { PASSKEY_RP_ID: value }) });
    expect(readPasskeySettings()).toBeNull();
    expect(() => assertPasskeysCanStart()).not.toThrow();
    expect(warnings).not.toHaveBeenCalled();
  });

  it('the exact host of the web address gives that host and the origin without the path', () => {
    given({ PASSKEY_RP_ID: 'app.example.test' });
    expect(readPasskeySettings()).toEqual({ rpId: 'app.example.test', origin: 'https://app.example.test' });
    expect(() => assertPasskeysCanStart()).not.toThrow();
  });

  it.each([
    ['a parent of the host', 'example.test'],
    ['a subdomain of the host', 'beta.app.example.test'],
    ['another host', 'app.example.invalid'],
    ['an address', 'https://app.example.test'],
    ['capitals', 'App.example.test'],
    ['a space', ' app.example.test'],
  ])('%s stops the start and names the setting', (_what, value) => {
    given({ PASSKEY_RP_ID: value });
    expect(() => assertPasskeysCanStart()).toThrow(/PASSKEY_RP_ID/);
  });

  it.each([undefined, 'not an address'])('a web address that is %j stops the start and names both settings', (address) => {
    given({ PASSKEY_RP_ID: 'app.example.test' });
    if (address === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = address;
    expect(() => assertPasskeysCanStart()).toThrow(/PASSKEY_RP_ID.*FRONTEND_URL/);
  });

  it('http is taken only for localhost outside production', () => {
    given({ PASSKEY_RP_ID: 'localhost', FRONTEND_URL: 'http://localhost:3000/hq/', NODE_ENV: 'development' });
    expect(readPasskeySettings()).toEqual({ rpId: 'localhost', origin: 'http://localhost:3000' });

    given({ PASSKEY_RP_ID: 'localhost', FRONTEND_URL: 'http://localhost:3000/hq/' });
    expect(() => assertPasskeysCanStart()).toThrow(/PASSKEY_RP_ID/);

    given({ PASSKEY_RP_ID: 'app.example.test', FRONTEND_URL: 'http://app.example.test', NODE_ENV: 'development' });
    expect(() => assertPasskeysCanStart()).toThrow(/PASSKEY_RP_ID/);
  });

  it('the old provider-token paths and passkeys do not start together', () => {
    given({ PASSKEY_RP_ID: 'app.example.test', AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: 'true' });
    expect(() => assertPasskeysCanStart()).toThrow(/PASSKEY_RP_ID.*AUTH_LEGACY_SUPABASE_TOKENS_ENABLED/);
  });

  it('with the own mail off it starts with one warning, because no notice of a change can be sent (BR-12)', () => {
    given({ PASSKEY_RP_ID: 'app.example.test', AUTH_OWN_MAIL_ENABLED: 'false' });
    assertPasskeysCanStart();
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(warnings).toHaveBeenCalledWith('passkey_notice_unavailable', { data: { event: 'passkey_notice_unavailable', setting: 'AUTH_OWN_MAIL_ENABLED' } });

    warnings.mockClear();
    given({ PASSKEY_RP_ID: 'app.example.test' });
    assertPasskeysCanStart();
    expect(warnings).not.toHaveBeenCalled();
  });
});
