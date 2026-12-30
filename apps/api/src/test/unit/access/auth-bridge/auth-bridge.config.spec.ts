import { isLegacyEnabled, isOwnMailEnabled } from '../../../../access/auth-bridge/auth-bridge.config.js';

const cfg = (value: unknown) => ({ get: (k: string) => (k === 'AUTH_OWN_MAIL_ENABLED' ? value : undefined) }) as any;

describe('isOwnMailEnabled (default ON, ALY-225 coordinator decision)', () => {
  const saved = process.env.AUTH_OWN_MAIL_ENABLED;
  afterEach(() => {
    if (saved === undefined) delete process.env.AUTH_OWN_MAIL_ENABLED;
    else process.env.AUTH_OWN_MAIL_ENABLED = saved;
  });

  describe('ConfigService path', () => {
    it('unset => true', () => expect(isOwnMailEnabled(cfg(undefined))).toBe(true));
    it('empty string => true', () => expect(isOwnMailEnabled(cfg(''))).toBe(true));
    it.each(['false', '0', 'no', 'off', 'FALSE', ' false ', 'Off', ' NO '])('%j => false', (v) => {
      expect(isOwnMailEnabled(cfg(v))).toBe(false);
    });
    it('boolean false => false', () => expect(isOwnMailEnabled(cfg(false))).toBe(false));
    it.each(['true', 'TRUE', ' true ', '1', 'yes', 'on', 'YES', ' On '])('%j => true', (v) => {
      expect(isOwnMailEnabled(cfg(v))).toBe(true);
    });
    it.each(['flase', 'maybe', 'enabled', '   '])('unrecognised %j falls back to the default (true)', (v) => {
      expect(isOwnMailEnabled(cfg(v))).toBe(true);
    });
    it('null => true', () => expect(isOwnMailEnabled(cfg(null))).toBe(true));
    it('boolean true => true', () => expect(isOwnMailEnabled(cfg(true))).toBe(true));
  });

  describe('process.env fallback path', () => {
    it('unset => true', () => {
      delete process.env.AUTH_OWN_MAIL_ENABLED;
      expect(isOwnMailEnabled()).toBe(true);
    });
    it('empty string => true', () => {
      process.env.AUTH_OWN_MAIL_ENABLED = '';
      expect(isOwnMailEnabled()).toBe(true);
    });
    it.each(['false', '0', 'no', 'off', 'FALSE', ' false '])('%j => false', (v) => {
      process.env.AUTH_OWN_MAIL_ENABLED = v;
      expect(isOwnMailEnabled()).toBe(false);
    });
    it.each(['true', '1', 'yes', 'on', 'YES', ' On '])('%j => true', (v) => {
      process.env.AUTH_OWN_MAIL_ENABLED = v;
      expect(isOwnMailEnabled()).toBe(true);
    });
    it.each(['flase', 'maybe', 'enabled', '   '])('unrecognised %j falls back to the default (true)', (v) => {
      process.env.AUTH_OWN_MAIL_ENABLED = v;
      expect(isOwnMailEnabled()).toBe(true);
    });
  });
});

describe('isLegacyEnabled is off unless it is turned on (ALY-368)', () => {
  const FLAG = 'AUTH_LEGACY_SUPABASE_TOKENS_ENABLED';
  const previous = process.env[FLAG];
  afterEach(() => {
    if (previous === undefined) delete process.env[FLAG];
    else process.env[FLAG] = previous;
  });
  it.each([[undefined, false], ['', false], ['false', false], ['1', false], ['treu', false], ['true', true], [' TRUE ', true]])('%j => %s', (value, on) => {
    expect(isLegacyEnabled({ get: () => value } as any)).toBe(on);
    if (value === undefined) delete process.env[FLAG];
    else process.env[FLAG] = value;
    expect(isLegacyEnabled()).toBe(on);
  });
});
