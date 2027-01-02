import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { LoggerService } from '../../common/logging/logger.service.js';
import { readDeploymentMode } from '../../config/deployment.js';
import { bridgeError } from '../auth-bridge/auth-bridge.types.js';

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TIMEOUT_MS = 3000;
/** The longest token the provider makes. */
const MAX_TOKEN_LENGTH = 2048;
const ACTION = 'sign-in';
/** Answers that are about the token. Every other refusal is about our request or the provider, so the check was not done. */
const TOKEN_ERRORS: Readonly<Record<string, string>> = {
  'missing-input-response': 'missing',
  'invalid-input-response': 'wrong',
  'timeout-or-duplicate': 'used_or_expired',
};

export const CHALLENGE_SETTINGS = 'CHALLENGE_SETTINGS';

export interface ChallengeSettings {
  /** The page that shows the check; a token made on another site is refused. */
  url: string;
  secret: string;
}

/** Null where the check is off: on every self-hosted server, and where neither setting is there. Half a check stops the start. */
export function readChallengeSettings(env: NodeJS.ProcessEnv = process.env): ChallengeSettings | null {
  if (readDeploymentMode() === 'self_hosted') return null;
  const url = setting(env, "CHALLENGE_PAGE_URL");
  const secret = setting(env, "TURNSTILE_SECRET_KEY");
  if (!url && !secret) return null;
  if (!url || !secret) throw new Error('CHALLENGE_PAGE_URL and TURNSTILE_SECRET_KEY must be set together.');
  if (!isPageUrl(url)) throw new Error('CHALLENGE_PAGE_URL must be an https address.');
  return { url, secret };
}

function setting(env: NodeJS.ProcessEnv, name: string): string {
  return env[name]?.trim() ?? '';
}

function isPageUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const { protocol, hostname } = new URL(text);
  return protocol === 'https:' || (protocol === 'http:' && hostname === 'localhost');
}

interface Verdict {
  success?: unknown;
  action?: unknown;
  hostname?: unknown;
  'error-codes'?: unknown;
}

/** The human check (Cloudflare Turnstile) in front of every request that mails a sign-in code. */
@Injectable()
export class ChallengeService {
  constructor(@Inject(CHALLENGE_SETTINGS) private readonly settings: ChallengeSettings | null) {}

  get enabled(): boolean {
    return this.settings !== null;
  }

  page(): { url: string } | null {
    return this.settings && { url: this.settings.url };
  }

  /** 422 CHALLENGE_FAILED for a token that proves nothing here, 503 CHALLENGE_UNAVAILABLE when nobody could check it. */
  async verify(token: unknown, ip: string | undefined): Promise<void> {
    if (!this.settings) return;
    if (token === undefined || token === null || token === '') this.fail('missing');
    if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) this.fail('wrong');
    const verdict = await this.ask(this.settings.secret, token, ip);
    if (verdict?.success === true) {
      if (verdict.action !== ACTION) this.fail('other_action');
      if (verdict.hostname !== new URL(this.settings.url).hostname) this.fail('other_site');
      return;
    }
    const codes = Array.isArray(verdict?.['error-codes']) ? verdict['error-codes'].map(String) : [];
    if (codes.length > 0 && codes.every((code) => Object.hasOwn(TOKEN_ERRORS, code))) this.fail(TOKEN_ERRORS[codes[0]]);
    this.unavailable(codes.some((code) => code.endsWith('-input-secret')) ? 'secret_refused' : 'unavailable');
  }

  private async ask(secret: string, token: string, ip: string | undefined): Promise<Verdict | null> {
    try {
      const response = await fetch(VERIFY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret, response: token, ...(ip ? { remoteip: ip } : {}) }),
        redirect: 'error',
        // Ends the reading of the body too
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return (await response.json()) as Verdict | null;
    } catch {
      // The cause is not logged: it may hold the request
      return null;
    }
  }

  private fail(reason: string): never {
    LoggerService.logWarn('signup.challenge_failed', { data: { event: 'signup.challenge_failed', reason } });
    throw bridgeError(HttpStatus.UNPROCESSABLE_ENTITY, 'CHALLENGE_FAILED', 'The check that you are a person did not work. Try it again.');
  }

  private unavailable(reason: string): never {
    LoggerService.logError('signup.challenge_failed', { data: { event: 'signup.challenge_failed', reason } });
    throw bridgeError(HttpStatus.SERVICE_UNAVAILABLE, 'CHALLENGE_UNAVAILABLE', 'The check that you are a person is not available now. Try again shortly.');
  }
}
