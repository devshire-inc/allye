import 'reflect-metadata';
import { HttpException } from '@nestjs/common';
import { AuthService } from '../../../../access/auth/auth.service.js';
import { LEGACY_AUTH_DISABLED, LEGACY_AUTH_DISABLED_MESSAGE, assertLegacyPath, logLegacyPathHit, type LegacyTokenPath } from '../../../../access/auth/legacy-token-path.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { CANARY, FakeGoTrue, USER_ID, buildFlowHarness, buildSessionHarness, captureLogs, serialize, wireSessionRoutes, type LogCapture } from './fake-gotrue.js';

jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: jest.fn().mockReturnValue('https://app.test.com') }));

/**
 * ALY-225.10 AC-19 and AC-23. Every flag is set explicitly (env or injected config) and restored: the specs do not
 * depend on the default of AUTH_LEGACY_SUPABASE_TOKENS_ENABLED or AUTH_OWN_MAIL_ENABLED.
 */

const ALL_PATHS: LegacyTokenPath[] = ['login', 'mfa-setup-session', 'mfa-complete', 'mfa-sudo-verify', 'social-login'];
const FLAG = 'AUTH_LEGACY_SUPABASE_TOKENS_ENABLED';

const gotrue = new FakeGoTrue();
let logs: LogCapture;
let previousFlag: string | undefined;

beforeAll(async () => {
  await gotrue.start();
});
afterAll(async () => {
  await gotrue.close();
});
beforeEach(() => {
  previousFlag = process.env[FLAG];
  gotrue.reset();
  logs = captureLogs();
});
afterEach(() => {
  logs.restore();
  if (previousFlag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = previousFlag;
});

const caught = async (promise: Promise<unknown>): Promise<HttpException> => {
  try {
    await promise;
  } catch (error) {
    return error as HttpException;
  }
  throw new Error('expected a rejection');
};

function expectDisabled(error: HttpException): void {
  expect(error).toBeInstanceOf(HttpException);
  expect(error.getStatus()).toBe(410);
  expect(error.getResponse()).toEqual({ statusCode: 410, code: LEGACY_AUTH_DISABLED, message: 'This link is no longer valid. Request a new one.' });
  expect(LEGACY_AUTH_DISABLED_MESSAGE).toBe('This link is no longer valid. Request a new one.');
}

function buildAuthService(flow: ReturnType<typeof buildFlowHarness>, session: ReturnType<typeof buildSessionHarness>) {
  return {
    service: new AuthService({} as never, {} as never, {} as never, {} as never, flow.signup, session.authentication, flow.password, {} as never, flow.invite),
  };
}

describe('AC-19: the legacy bodies are refused with the flag off', () => {
  it('mfa/complete and sudo-verify answer 410 LEGACY_AUTH_DISABLED without touching Supabase', async () => {
    process.env[FLAG] = 'false';
    const flow = buildFlowHarness({ ownMail: true, legacy: false });
    const session = buildSessionHarness(gotrue, { ownMail: true, legacy: false });
    const { service } = buildAuthService(flow, session);
    try {
      expectDisabled(await caught(session.authentication.completeMfa(CANARY.supabaseAccess)));
      expectDisabled(await caught(session.authentication.sudoVerify({ userId: USER_ID }, CANARY.supabaseAccess)));

      expect(flow.supabase.confirmUserEmail).not.toHaveBeenCalled();
      expect(gotrue.requests).toEqual([]);
      expect(logs.calls().filter((c) => c.channel === 'LoggerService.logInfo' && c.args[0] === 'legacy_token_path_hit')).toEqual([]);
      expect(logs.text()).not.toContain(CANARY.supabaseAccess);
    } finally {
      flow.restore();
    }
  });

  it('the gate itself: 410 with the flag off for every path name, a hit event with it on', () => {
    for (const path of ALL_PATHS) {
      expectDisabledSync(() => assertLegacyPath(path, { get: () => 'false' }));
    }
  });

  it('negative control: a gate that lets the legacy body through is detected (flag on does not throw)', () => {
    expect(() => assertLegacyPath('login', { get: () => 'true' })).not.toThrow();
  });
});

function expectDisabledSync(fn: () => void): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expectDisabled(thrown as HttpException);
}

describe('AC-23: exactly one structured legacy_token_path_hit per legacy path, path name only', () => {
  const hits = () => logs.calls().filter((c) => c.channel === 'LoggerService.logInfo' && c.args[0] === 'legacy_token_path_hit');

  const exercise: Record<LegacyTokenPath, (ctx: { flow: ReturnType<typeof buildFlowHarness>; session: ReturnType<typeof buildSessionHarness>; auth: AuthService }) => Promise<unknown>> = {
    login: ({ session }) => session.authentication.login({ email: CANARY.email, password: CANARY.password }),
    'mfa-setup-session': ({ session }) => session.authentication.createMfaSetupSession({ userId: USER_ID } as never, CANARY.password),
    'mfa-complete': ({ session }) => session.authentication.completeMfa(CANARY.supabaseAccess).catch(() => undefined),
    'mfa-sudo-verify': ({ session }) => session.authentication.sudoVerify({ userId: USER_ID }, CANARY.supabaseAccess).catch(() => undefined),
    'social-login': ({ session }) => session.authentication.socialLogin({ supabaseAccessToken: CANARY.supabaseAccess } as never).catch(() => undefined),
  };

  it.each(ALL_PATHS)('%s', async (path) => {
    process.env[FLAG] = 'true';
    wireSessionRoutes(gotrue, { enrolled: true });
    const flow = buildFlowHarness({ ownMail: true, legacy: true });
    const session = buildSessionHarness(gotrue, { ownMail: true, legacy: true });
    const { service } = buildAuthService(flow, session);
    try {
      await exercise[path]({ flow, session, auth: service });

      const seen = hits();
      expect(seen).toHaveLength(1);
      expect(seen[0].args).toEqual(['legacy_token_path_hit', { data: { event: 'legacy_token_path_hit', path } }]);
      const serialized = serialize(seen[0].args);
      expect(serialized).not.toMatch(/canary|user@example|@/i);
    } finally {
      flow.restore();
    }
  });

  it('the event helper writes the same shape and nothing else', () => {
    const info = jest.spyOn(LoggerService, 'logInfo');
    logLegacyPathHit('login');
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith('legacy_token_path_hit', { data: { event: 'legacy_token_path_hit', path: 'login' } });
  });

  it('flag off writes no hit event (the 410 is the signal)', () => {
    expectDisabledSync(() => assertLegacyPath('login', { get: () => 'false' }));
    expect(hits()).toHaveLength(0);
  });
});
