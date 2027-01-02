import { AlphaSettingsSeeder, DEFAULT_WAVE_CAP, getDiscordInviteUrl, parseWaveCapSeed, readSignupSettings, readWaveCapSeed } from '../../../../access/gate/gate.config.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

const cfg = (values: Record<string, unknown>) => ({ get: (k: string) => values[k] }) as any;

describe('parseWaveCapSeed', () => {
  it.each([
    [undefined, 50, false],
    ['', 50, false],
    ['   ', 50, false],
    ['0', 0, false],
    ['25', 25, false],
    [' 100 ', 100, false],
    [7, 7, false],
    ['abc', 50, true],
    ['-1', 50, true],
    ['1.5', 50, true],
    ['NaN', 50, true],
    ['10abc', 50, true],
    [-3, 50, true],
  ])('%p -> %p (warn %p)', (raw, value, warn) => {
    expect(parseWaveCapSeed(raw as any)).toEqual({ value, warn });
  });
  it('default is 50', () => expect(DEFAULT_WAVE_CAP).toBe(50));
  it('reads from config, falling back to process.env without one', () => {
    expect(readWaveCapSeed(cfg({ ALPHA_WAVE_CAP: '9' }))).toEqual({ value: 9, warn: false });
    process.env.ALPHA_WAVE_CAP = '4';
    expect(readWaveCapSeed()).toEqual({ value: 4, warn: false });
    delete process.env.ALPHA_WAVE_CAP;
  });
});

describe('getDiscordInviteUrl', () => {
  it('accepts a valid https URL', () => {
    expect(getDiscordInviteUrl(cfg({ DISCORD_INVITE_URL: ' https://discord.gg/abc ' }))).toBe('https://discord.gg/abc');
  });
  it.each([undefined, '', '  ', 'http://discord.gg/abc', 'javascript:alert(1)', 'not a url', 'discord.gg/abc'])('omits %p', (v) => {
    expect(getDiscordInviteUrl(cfg({ DISCORD_INVITE_URL: v }))).toBeUndefined();
  });
  it('falls back to process.env without a config', () => {
    process.env.DISCORD_INVITE_URL = 'https://discord.gg/x';
    expect(getDiscordInviteUrl()).toBe('https://discord.gg/x');
    delete process.env.DISCORD_INVITE_URL;
  });
});

describe('AlphaSettingsSeeder', () => {
  afterEach(() => jest.restoreAllMocks());

  it('issues one parameterized insert with ON CONFLICT DO NOTHING using the seed value', async () => {
    const prisma = { $executeRaw: jest.fn().mockResolvedValue(1) };
    await new AlphaSettingsSeeder(prisma as any, cfg({ ALPHA_WAVE_CAP: '12' })).onModuleInit();
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...params] = prisma.$executeRaw.mock.calls[0];
    const sql = strings.join('?');
    expect(sql).toMatch(/INSERT INTO alpha_settings\s*\(singleton, wave_cap\)/);
    expect(sql).toMatch(/ON CONFLICT \(singleton\) DO NOTHING/);
    expect(params).toEqual([12]);
  });

  it('logs a warning and seeds 50 for an invalid value', async () => {
    const warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    const prisma = { $executeRaw: jest.fn().mockResolvedValue(1) };
    await new AlphaSettingsSeeder(prisma as any, cfg({ ALPHA_WAVE_CAP: 'abc' })).onModuleInit();
    expect(prisma.$executeRaw.mock.calls[0][1]).toBe(50);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not warn for a valid value', async () => {
    const warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    const prisma = { $executeRaw: jest.fn().mockResolvedValue(1) };
    await new AlphaSettingsSeeder(prisma as any, cfg({})).onModuleInit();
    expect(warn).not.toHaveBeenCalled();
  });

  it('swallows and logs a seeding failure', async () => {
    const err = jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
    const prisma = { $executeRaw: jest.fn().mockRejectedValue(new Error('relation missing')) };
    await expect(new AlphaSettingsSeeder(prisma as any, cfg({})).onModuleInit()).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledTimes(1);
  });
});

describe('readSignupSettings (ALY-377)', () => {
  const before = process.env.ALLYE_DEPLOYMENT;
  afterEach(() => {
    if (before === undefined) delete process.env.ALLYE_DEPLOYMENT;
    else process.env.ALLYE_DEPLOYMENT = before;
  });
  const CLOUD = {
    SIGNUP_OPEN: 'true',
    CHALLENGE_PAGE_URL: 'https://check.example.test/',
    TURNSTILE_SECRET_KEY: 's',
    SIGNUP_DAILY_MAX_PER_ADDRESS: '1',
    SIGNUP_DAILY_MAX_PER_NETWORK: '2',
    SIGNUP_DAILY_MAX_PER_DOMAIN: ' 3 ',
    SIGNUP_DAILY_MAX_TOTAL: '0',
  };

  it.each([undefined, '', 'false', '1', 'yes', 'ture'])('%j is closed, and nothing else is needed (BR-01)', (value) => {
    expect(readSignupSettings({ SIGNUP_OPEN: value })).toEqual({ open: false, limits: null });
  });

  it('open in the cloud with everything it needs', () => {
    expect(readSignupSettings(CLOUD)).toEqual({ open: true, limits: { address: 1, network: 2, domain: 3, total: 0 } });
    expect(readSignupSettings({ ...CLOUD, SIGNUP_OPEN: ' TRUE ' }).open).toBe(true);
  });

  it.each([
    ['no human check', { CHALLENGE_PAGE_URL: '', TURNSTILE_SECRET_KEY: '' }, 'SIGNUP_OPEN needs CHALLENGE_PAGE_URL'],
    ['half a human check', { TURNSTILE_SECRET_KEY: '' }, 'must be set together'],
    ['our own mail off', { AUTH_OWN_MAIL_ENABLED: 'false' }, 'AUTH_OWN_MAIL_ENABLED to be on'],
    ['legacy provider tokens on', { AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: 'true' }, 'AUTH_LEGACY_SUPABASE_TOKENS_ENABLED to be off'],
    ['no limit for all', { SIGNUP_DAILY_MAX_TOTAL: undefined }, 'SIGNUP_DAILY_MAX_TOTAL'],
    ['a limit that is no number', { SIGNUP_DAILY_MAX_PER_ADDRESS: 'many' }, 'SIGNUP_DAILY_MAX_PER_ADDRESS'],
    ['a negative limit', { SIGNUP_DAILY_MAX_PER_DOMAIN: '-1' }, 'SIGNUP_DAILY_MAX_PER_DOMAIN'],
  ])('stops the start when open in the cloud with %s (AC-04)', (_name, change, message) => {
    expect(() => readSignupSettings({ ...CLOUD, ...change })).toThrow(message);
  });

  it('a self-hosted server opens without a check and without limits (AC-14)', () => {
    process.env.ALLYE_DEPLOYMENT = 'self_hosted';
    expect(readSignupSettings({ SIGNUP_OPEN: 'true' })).toEqual({ open: true, limits: null });
    expect(readSignupSettings({})).toEqual({ open: false, limits: null });
  });
});
