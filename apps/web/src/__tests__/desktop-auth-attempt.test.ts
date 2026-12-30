// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { DESKTOP_CSP } from '../../../desktop/src-electron/csp';
import {
  ATTEMPT_TTL_MS,
  AuthDeepLinkCoordinator,
  buildStartUrl,
  classifyDeepLink,
  apiOriginsFromCsp,
  createPkce,
  isAuthProvider,
  parseAuthCallback,
  resolveApiBase,
} from '../../../desktop/src-electron/auth-attempt';

const CODE = 'abcDEF0123456789_-xyz';
const LINK = `allye://auth/callback?code=${CODE}`;

describe('desktop auth attempt: pure helpers', () => {
  it('createPkce returns an S256 pair', () => {
    const { codeVerifier, codeChallenge } = createPkce();
    expect(codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(codeChallenge).toBe(createHash('sha256').update(codeVerifier).digest('base64url'));
    expect(createPkce().codeVerifier).not.toBe(codeVerifier);
  });

  it('builds the start URL with target=desktop, the challenge and no redirect', () => {
    const url = new URL(buildStartUrl('https://api.example.com', 'github', 'chal'));
    expect(url.origin + url.pathname).toBe('https://api.example.com/api/auth/oauth/github/start');
    expect(url.searchParams.get('target')).toBe('desktop');
    expect(url.searchParams.get('code_challenge')).toBe('chal');
    expect(url.searchParams.has('redirect')).toBe(false);
  });

  it('derives the production API origins from the CSP connect-src (no wildcard, no storage host)', () => {
    expect(apiOriginsFromCsp(DESKTOP_CSP)).toEqual(['https://allye-api.devshire.app']);
    expect(apiOriginsFromCsp("default-src 'self'")).toEqual([]);
  });

  describe('resolveApiBase: main decides, the renderer value is only a hint', () => {
    const production = apiOriginsFromCsp(DESKTOP_CSP);
    const prod = { production, allowDev: false };
    const dev = { production, allowDev: true };

    it('accepts the allow-listed production origin (path and trailing slash ignored)', () => {
      expect(resolveApiBase('https://allye-api.devshire.app', prod)).toBe('https://allye-api.devshire.app');
      expect(resolveApiBase('https://allye-api.devshire.app/x?y=1', prod)).toBe('https://allye-api.devshire.app');
    });

    it('accepts dev origins only when allowDev', () => {
      for (const origin of ['http://localhost:3000', 'http://localhost:3001', 'http://127.0.0.1:3000', 'http://127.0.0.1:3001']) {
        expect(resolveApiBase(origin, dev)).toBe(origin);
        expect(resolveApiBase(origin, prod)).toBeNull();
      }
      expect(resolveApiBase('http://localhost:4000', dev)).toBeNull();
    });

    it('refuses http in production, lookalikes, userinfo tricks, other schemes and non-strings', () => {
      for (const bad of [
        'http://allye-api.devshire.app',
        'https://allye-api.devshire.app.evil.com',
        'https://evil.com/https://allye-api.devshire.app',
        'https://evil.com#@allye-api.devshire.app',
        'https://allye-api.devshire.app@evil.com',
        'https://allye-api.devshire.app:evil@evil.com',
        'https://user:pw@allye-api.devshire.app',
        'https://xallye-api.devshire.app',
        'https://allye-api.devshire.app:8443',
        'https://abc.supabase.co',
        'file:///etc/passwd',
        'javascript:alert(1)',
        'allye://x',
        'nope',
        '',
        5,
        undefined,
      ]) {
        expect(resolveApiBase(bad, dev), String(bad)).toBeNull();
      }
    });
  });

  it('whitelists providers', () => {
    expect(isAuthProvider('google')).toBe(true);
    expect(isAuthProvider('github')).toBe(true);
    expect(isAuthProvider('evil')).toBe(false);
    expect(isAuthProvider(undefined)).toBe(false);
  });

  it('parses only allye://auth/callback with a single well-formed code', () => {
    expect(parseAuthCallback(LINK)).toBe(CODE);
    expect(parseAuthCallback(`${LINK}&state=x&token=y`)).toBe(CODE);
    expect(parseAuthCallback('allye://auth/callback')).toBeNull();
    expect(parseAuthCallback('allye://auth/callback?code=short')).toBeNull();
    expect(parseAuthCallback(`allye://auth/callback?code=${CODE}&code=${CODE}`)).toBeNull();
    expect(parseAuthCallback('allye://auth/callback?code=bad%20code%20with%20spaces%21%21')).toBeNull();
    expect(parseAuthCallback(`https://auth/callback?code=${CODE}`)).toBeNull();
    expect(parseAuthCallback(`allye://evil/callback?code=${CODE}`)).toBeNull();
    expect(parseAuthCallback(`allye://auth/other?code=${CODE}`)).toBeNull();
    expect(classifyDeepLink('allye://auth/callback?code=x')).toEqual({ kind: 'auth', code: null });
    expect(classifyDeepLink('allye://projects/ALY-1')).toEqual({ kind: 'other' });
    expect(classifyDeepLink('not a url')).toEqual({ kind: 'other' });
  });
});

describe('AuthDeepLinkCoordinator', () => {
  let now: number;
  const sendCode = vi.fn();
  const sendIgnored = vi.fn();
  const forwardOther = vi.fn();
  let coordinator: AuthDeepLinkCoordinator;
  let verifierCount: number;

  beforeEach(() => {
    now = 1_000;
    verifierCount = 0;
    sendCode.mockReset();
    sendIgnored.mockReset();
    forwardOther.mockReset();
    coordinator = new AuthDeepLinkCoordinator({
      now: () => now,
      pkce: () => {
        verifierCount += 1;
        return { codeVerifier: `verifier-${verifierCount}`, codeChallenge: `challenge-${verifierCount}` };
      },
      sendCode,
      sendIgnored,
      forwardOther,
    });
  });

  it('startAttempt returns the challenge and keeps the verifier inside', () => {
    expect(coordinator.startAttempt()).toBe('challenge-1');
    expect(coordinator.hasPendingAttempt()).toBe(true);
  });

  it('delivers the code with the pending verifier and ends the attempt only on a successful result', () => {
    coordinator.setRendererReady(true);
    coordinator.startAttempt();
    coordinator.handleLink(LINK);
    expect(sendCode).toHaveBeenCalledExactlyOnceWith({ code: CODE, codeVerifier: 'verifier-1' });
    expect(coordinator.hasPendingAttempt()).toBe(true);
    coordinator.reportResult(true);
    expect(coordinator.hasPendingAttempt()).toBe(false);
    coordinator.handleLink(`allye://auth/callback?code=${CODE}zz`);
    expect(sendCode).toHaveBeenCalledTimes(1);
    expect(sendIgnored).toHaveBeenCalledTimes(1);
  });

  it('a bad or attacker-supplied code does not destroy the legitimate attempt', () => {
    coordinator.setRendererReady(true);
    coordinator.startAttempt();
    const attacker = 'attackerCODE0123456789';
    coordinator.handleLink(`allye://auth/callback?code=${attacker}`);
    expect(sendCode).toHaveBeenCalledWith({ code: attacker, codeVerifier: 'verifier-1' });
    coordinator.reportResult(false);
    coordinator.handleLink('allye://auth/callback?code=short');
    expect(coordinator.hasPendingAttempt()).toBe(true);
    coordinator.handleLink(LINK);
    expect(sendCode).toHaveBeenLastCalledWith({ code: CODE, codeVerifier: 'verifier-1' });
    coordinator.reportResult(true);
    expect(coordinator.hasPendingAttempt()).toBe(false);
  });

  it('a late success of a replaced attempt does not end the new attempt', () => {
    coordinator.setRendererReady(true);
    coordinator.startAttempt();
    coordinator.handleLink(LINK);
    coordinator.startAttempt();
    coordinator.reportResult(true);
    expect(coordinator.hasPendingAttempt()).toBe(true);
  });

  it('ignores a callback without a pending attempt', () => {
    coordinator.setRendererReady(true);
    coordinator.handleLink(LINK);
    expect(sendCode).not.toHaveBeenCalled();
    expect(sendIgnored).toHaveBeenCalledTimes(1);
  });

  it('ignores a duplicate code even with a new attempt', () => {
    coordinator.setRendererReady(true);
    coordinator.startAttempt();
    coordinator.handleLink(LINK);
    coordinator.startAttempt();
    coordinator.handleLink(LINK);
    expect(sendCode).toHaveBeenCalledTimes(1);
    expect(sendIgnored).toHaveBeenCalledTimes(1);
    expect(coordinator.hasPendingAttempt()).toBe(true);
  });

  it('ignores an expired attempt', () => {
    coordinator.setRendererReady(true);
    coordinator.startAttempt();
    now += ATTEMPT_TTL_MS + 1;
    expect(coordinator.hasPendingAttempt()).toBe(false);
    coordinator.handleLink(LINK);
    expect(sendCode).not.toHaveBeenCalled();
    expect(sendIgnored).toHaveBeenCalledTimes(1);
  });

  it('a new attempt replaces the previous verifier', () => {
    coordinator.setRendererReady(true);
    coordinator.startAttempt();
    coordinator.startAttempt();
    coordinator.handleLink(LINK);
    expect(sendCode).toHaveBeenCalledWith({ code: CODE, codeVerifier: 'verifier-2' });
  });

  it('cold start: keeps only the last queued auth link until the renderer is ready', () => {
    coordinator.startAttempt();
    coordinator.handleLink('allye://auth/callback?code=firstCODE0123456789');
    coordinator.handleLink(LINK);
    expect(sendCode).not.toHaveBeenCalled();
    expect(sendIgnored).not.toHaveBeenCalled();
    coordinator.setRendererReady(true);
    expect(sendCode).toHaveBeenCalledExactlyOnceWith({ code: CODE, codeVerifier: 'verifier-1' });
    expect(sendIgnored).not.toHaveBeenCalled();
    coordinator.setRendererReady(true);
    expect(sendCode).toHaveBeenCalledTimes(1);
  });

  it('queues again after the renderer reports not ready', () => {
    coordinator.setRendererReady(true);
    coordinator.setRendererReady(false);
    coordinator.startAttempt();
    coordinator.handleLink(LINK);
    expect(sendCode).not.toHaveBeenCalled();
    coordinator.setRendererReady(true);
    expect(sendCode).toHaveBeenCalledTimes(1);
  });

  it('drops queued links older than the TTL on flush', () => {
    coordinator.handleLink(LINK);
    now += ATTEMPT_TTL_MS + 1;
    coordinator.startAttempt();
    coordinator.setRendererReady(true);
    expect(sendCode).not.toHaveBeenCalled();
    expect(sendIgnored).not.toHaveBeenCalled();
  });

  it('a malformed auth link is ignored and never forwarded raw', () => {
    coordinator.setRendererReady(true);
    coordinator.startAttempt();
    coordinator.handleLink('allye://auth/callback?code=x');
    expect(sendIgnored).toHaveBeenCalledTimes(1);
    expect(forwardOther).not.toHaveBeenCalled();
    expect(coordinator.hasPendingAttempt()).toBe(true);
  });

  it('forwards other links unchanged', () => {
    coordinator.handleLink('allye://projects/ALY-1');
    expect(forwardOther).toHaveBeenCalledWith('allye://projects/ALY-1');
  });
});
