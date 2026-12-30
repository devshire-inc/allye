// GitHub account age lookup for the social signup gate (ALY-247.2; AC-05, AC-19, BR-03, BR-12, BR-13, D-59).
import { Inject, Injectable, Optional } from '@nestjs/common';
import { LoggerService } from '../../common/logging/logger.service.js';
import { createSafeFetch, type SafeFetch } from '../../common/security/safe-fetch.js';

/** D-59: constant in code, not an env flag. */
export const GITHUB_MIN_ACCOUNT_AGE_DAYS = 180;
export const GITHUB_USER_URL = 'https://api.github.com/user';
export const GITHUB_AGE_FETCH = Symbol('GITHUB_AGE_FETCH');
/** Test seam for the clock; production binds nothing and the system clock is used. */
export const GITHUB_AGE_CLOCK = Symbol('GITHUB_AGE_CLOCK');

const GITHUB_MAX_BODY_BYTES = 64 * 1024;
const GITHUB_DEADLINE_MS = 3000;
const DAY_MS = 86_400_000;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function logFailure(reason: string): void {
  try {
    // Only a coarse reason: never the token, headers, email or the upstream message.
    LoggerService.logWarn('github.age_lookup_failed', {
      service: 'GithubAgeService',
      data: { event: 'github.age_lookup_failed', reason },
    });
  } catch {
    // logging never turns into an exception
  }
}

/** Schema check of the /user body: id (integer number or numeric string) and an ISO-8601 UTC created_at. */
function parseUser(raw: string): { id: string; createdAt: Date } | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const { id, created_at: createdAt } = body as Record<string, unknown>;
  const validId =
    (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ||
    (typeof id === 'string' && /^\d{1,20}$/.test(id));
  if (!validId || typeof createdAt !== 'string' || !ISO_INSTANT.test(createdAt)) return null;
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return null;
  return { id: String(id), createdAt: date };
}

@Injectable()
export class GithubAgeService {
  private readonly fetcher: SafeFetch;
  private readonly now: () => Date;

  constructor(
    @Optional() @Inject(GITHUB_AGE_FETCH) fetcher?: SafeFetch,
    @Optional() @Inject(GITHUB_AGE_CLOCK) now?: () => Date,
  ) {
    this.now = now ?? (() => new Date());
    this.fetcher =
      fetcher ?? createSafeFetch({ maxBytes: GITHUB_MAX_BODY_BYTES, deadlineMs: GITHUB_DEADLINE_MS });
  }

  /**
   * true/false by account age; null on any failure, timeout, invalid body or id mismatch
   * (the caller then decides by the domain rule alone). BR-13 (only emails without an
   * account) is applied by the caller.
   */
  async isOldEnough(input: { providerToken: string; identityProviderId: string }): Promise<boolean | null> {
    const { providerToken, identityProviderId } = input;
    if (!providerToken || !identityProviderId) return null;
    try {
      const raw = await this.fetcher(GITHUB_USER_URL, {
        followRedirects: false,
        timeoutMs: GITHUB_DEADLINE_MS,
        headers: {
          Authorization: `Bearer ${providerToken}`,
          Accept: 'application/vnd.github+json',
        },
      });
      const user = parseUser(raw);
      if (!user) {
        logFailure('invalid_body');
        return null;
      }
      if (user.id !== String(identityProviderId)) {
        logFailure('id_mismatch');
        return null;
      }
      const ageMs = this.now().getTime() - user.createdAt.getTime();
      if (ageMs < 0) {
        logFailure('invalid_body');
        return null;
      }
      return ageMs >= GITHUB_MIN_ACCOUNT_AGE_DAYS * DAY_MS;
    } catch (err) {
      const kind = (err as { kind?: unknown } | null)?.kind;
      logFailure(typeof kind === 'string' ? `fetch_${kind}` : 'error');
      return null;
    }
  }
}
