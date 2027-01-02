import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ChallengeModule } from '../../../../access/challenge/challenge.module.js';
import { ChallengeService, readChallengeSettings } from '../../../../access/challenge/challenge.service.js';
import { captureLogs, type LogCapture } from '../auth-bridge/fake-gotrue.js';

const SETTINGS = { url: 'https://check.example.test/check/', secret: 'the-secret' };
const PASSED = { success: true, 'error-codes': [], challenge_ts: '2027-01-01T12:00:00Z', hostname: 'check.example.test', action: 'sign-in', cdata: '' };
const refused = (...codes: string[]) => ({ success: false, 'error-codes': codes, messages: [] });
const FAILED = { status: 422, response: { code: 'CHALLENGE_FAILED' } };
const UNAVAILABLE = { status: 503, response: { code: 'CHALLENGE_UNAVAILABLE' } };

describe('the human check (ALY-377)', () => {
  let provider: jest.SpiedFunction<typeof fetch>;
  let logs: LogCapture;
  const answers = (body: unknown, status = 200) => provider.mockImplementation(async () => new Response(JSON.stringify(body), { status }));
  const check = (token: unknown, settings: typeof SETTINGS | null = SETTINGS) => new ChallengeService(settings).verify(token, '203.0.113.7');
  const reasons = () => logs.calls().filter((c) => c.channel.startsWith('LoggerService.')).map((c) => [c.channel.slice('LoggerService.'.length), (c.args[1] as { data: { reason: string } }).data.reason]);

  beforeEach(() => {
    logs = captureLogs();
    provider = jest.spyOn(globalThis, 'fetch');
    answers(PASSED);
  });
  afterEach(() => {
    provider.mockRestore();
    logs.restore();
  });

  it('asks the provider once with the secret, the token and the address of the visitor', async () => {
    await expect(check('token-1')).resolves.toBeUndefined();
    expect(provider).toHaveBeenCalledTimes(1);
    const [url, init] = provider.mock.calls[0];
    expect(url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' } });
    expect(JSON.parse(String(init?.body))).toEqual({ secret: 'the-secret', response: 'token-1', remoteip: '203.0.113.7' });
  });

  it.each([undefined, null, '', 5, { a: 1 }, ['token'], 'x'.repeat(2049)])('refuses %j without asking the provider (AC-02)', async (token) => {
    await expect(check(token)).rejects.toMatchObject(FAILED);
    expect(provider).not.toHaveBeenCalled();
  });

  it.each([
    ['a wrong token', refused('invalid-input-response'), 'wrong'],
    ['a used or expired token', refused('timeout-or-duplicate'), 'used_or_expired'],
    ['a token for another action', { ...PASSED, action: 'sign-up' }, 'other_action'],
    ['a token without an action', { ...PASSED, action: undefined }, 'other_action'],
    ['a token of another site', { ...PASSED, hostname: 'check.example.test.evil.test' }, 'other_site'],
    ['a token without a site', { ...PASSED, hostname: undefined }, 'other_site'],
  ])('refuses %s with the same 422 (AC-02)', async (_name, answer, reason) => {
    answers(answer);
    await expect(check('token-1')).rejects.toMatchObject(FAILED);
    expect(reasons()).toEqual([['logWarn', reason]]);
  });

  it.each([
    ['our secret is refused', refused('invalid-input-secret'), 400, 'secret_refused'],
    ['the provider has an error', refused('internal-error'), 200, 'unavailable'],
    ['a refusal has no reason', refused(), 200, 'unavailable'],
    ['a refusal has a reason we do not know', refused('toString'), 200, 'unavailable'],
    ['the answer says nothing', {}, 500, 'unavailable'],
    ['success is not true itself', { ...PASSED, success: 'true' }, 200, 'unavailable'],
    ['the answer is null', null, 200, 'unavailable'],
  ])('answers 503 and alerts when %s (AC-03)', async (_name, answer, status, reason) => {
    answers(answer, status);
    await expect(check('token-1')).rejects.toMatchObject(UNAVAILABLE);
    expect(reasons()).toEqual([['logError', reason]]);
  });

  it('answers 503 when the provider cannot be reached or sends no JSON (AC-03)', async () => {
    provider.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(new Response('<html>', { status: 502 }));
    await expect(check('token-1')).rejects.toMatchObject(UNAVAILABLE);
    await expect(check('token-1')).rejects.toMatchObject(UNAVAILABLE);
  });

  it('gives up after 3 seconds (AC-03)', async () => {
    const ending = new AbortController();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(ending.signal);
    provider.mockImplementation((_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))));
    const asked = check('token-1');
    ending.abort();
    await expect(asked).rejects.toMatchObject(UNAVAILABLE);
    expect(timeout).toHaveBeenCalledWith(3000);
    timeout.mockRestore();
  });

  it('logs neither secret, token nor address', async () => {
    provider.mockRejectedValueOnce(new Error('the-secret token-1 203.0.113.7'));
    await expect(check('token-1')).rejects.toMatchObject(UNAVAILABLE);
    expect(logs.text()).toContain('signup.challenge_failed');
    expect(logs.text()).not.toMatch(/the-secret|token-1|203\.0\.113/);
  });

  it('lets everything through, without the provider, where the check is off (AC-04, AC-14)', async () => {
    await expect(check(undefined, null)).resolves.toBeUndefined();
    expect(provider).not.toHaveBeenCalled();
  });

  describe('settings', () => {
    const before = process.env.ALLYE_DEPLOYMENT;
    afterEach(() => {
      if (before === undefined) delete process.env.ALLYE_DEPLOYMENT;
      else process.env.ALLYE_DEPLOYMENT = before;
    });
    const read = (url?: string, secret?: string) => readChallengeSettings({ CHALLENGE_PAGE_URL: url, TURNSTILE_SECRET_KEY: secret });

    it('is on with both and off with none', () => {
      expect(read(` ${SETTINGS.url} `, ' the-secret\n')).toEqual(SETTINGS);
      expect(read('http://localhost:4000/check/', 'x')).not.toBeNull();
      expect(read()).toBeNull();
      expect(read('', ' ')).toBeNull();
    });

    it.each([
      [SETTINGS.url, undefined],
      [' ', 'the-secret'],
      ['check.example.test', 'the-secret'],
      ['http://check.example.test/', 'the-secret'],
      ['javascript:alert(1)', 'the-secret'],
    ])('stops the start with address %j and secret %j, and names no value (AC-04)', (url, secret) => {
      expect(() => read(url, secret)).toThrow(/CHALLENGE_PAGE_URL/);
      expect(() => read(url, secret)).not.toThrow(/the-secret|example/);
    });

    it('is off on a self-hosted server whatever is set (AC-14)', () => {
      process.env.ALLYE_DEPLOYMENT = 'self_hosted';
      expect(read(SETTINGS.url, 'the-secret')).toBeNull();
      expect(read(SETTINGS.url)).toBeNull();
    });
  });

  describe('GET /auth/challenge', () => {
    const names = ['CHALLENGE_PAGE_URL', 'TURNSTILE_SECRET_KEY'];
    const before = names.map((name) => process.env[name]);
    let app: INestApplication | undefined;
    afterEach(async () => {
      await app?.close();
      app = undefined;
      names.forEach((name, i) => (before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i])));
    });
    async function answer(url: string, secret: string) {
      process.env.CHALLENGE_PAGE_URL = url;
      process.env.TURNSTILE_SECRET_KEY = secret;
      const module = await Test.createTestingModule({ imports: [ChallengeModule] }).compile();
      app = module.createNestApplication();
      await app.init();
      const response = await request(app.getHttpServer()).get('/auth/challenge').expect(200).expect('Content-Type', /json/);
      return response.text;
    }

    it('answers the address of the page and nothing else, or a JSON null (AC-04)', async () => {
      expect(await answer(SETTINGS.url, 'the-secret')).toBe('{"url":"https://check.example.test/check/"}');
      await app?.close();
      expect(await answer('', '')).toBe('null');
    });

    it('the module does not start with half a check', async () => {
      await expect(answer(SETTINGS.url, '')).rejects.toThrow('must be set together');
    });
  });
});
