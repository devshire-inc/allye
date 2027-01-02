import { BadRequestException, HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SupportedStorage } from '@supabase/supabase-js';
import { getFrontendUrl } from '../../../config/environments.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { isPasswordsEnded } from '../../auth-bridge/auth-bridge.config.js';
import { AuthBridgeStore } from '../../auth-bridge/auth-bridge.store.js';
import { bridgeError } from '../../auth-bridge/auth-bridge.types.js';
import { getOAuthIssuerOrigin } from '../../../modules/oauth/oauth.config.js';
import { SupabaseService } from '../../supabase/supabase.service.js';
import { AccessLinkService } from '../../gate/access-link.service.js';
import { SocialGateService, type ProviderSessionUser, type SocialFlags } from '../../gate/social-gate.service.js';
import { AuthenticationService } from '../authentication.service.js';
import { signInMembership } from '../../identity/identity-context.js';
import { OPEN_TEAM } from '../../identity/open-team.js';
import { findByAddress } from '../../../modules/users/infrastructure/same-address.js';

export const OAUTH_CODE_INVALID = 'OAUTH_CODE_INVALID';
export const OAUTH_REDIRECT_NOT_ALLOWED = 'OAUTH_REDIRECT_NOT_ALLOWED';
const OAUTH_CODE_INVALID_MESSAGE = 'This sign-in link is invalid or has expired. Start the sign-in again.';
const OAUTH_REDIRECT_MESSAGE = 'This sign-in destination is not allowed.';

/** Providers the app already offers social sign-in for. */
export const OAUTH_PROVIDERS = ['google', 'github'] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];
export type OAuthTarget = 'web' | 'desktop';

/** The fixed desktop landing (ALY-225 BR-06). */
export const DESKTOP_CALLBACK_URI = 'allye://auth/callback';
/** Where the web lands when the client sent no `redirect` (D-01 c). */
export const DEFAULT_WEB_REDIRECT = '/auth/callback';
export const STATE_TTL_MS = 10 * 60 * 1000;
export const CODE_TTL_MS = 60 * 1000;

/** D-01 (c): a same-app path, no `//`, no backslash, after one decode. */
const REDIRECT_PATTERN = /^\/(?![/\\])[A-Za-z0-9._~/?=&%-]*$/;
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const VERIFIER_KEY = 'ob-code-verifier';
/** Matches the social-login evidence rule: a session lives at most 30 days from its last authentication. */
const EVIDENCE_MAX_AGE_SECONDS = 30 * 86400;
const FUTURE_SKEW_SECONDS = 60;

interface StateRecord {
  verifier: string;
  challenge: string;
  target: OAuthTarget;
  redirect: string;
  /** sha256 of the access link of a start-with-link request (BR-06); the token itself is never stored. */
  linkHash?: string;
}

/** Besides the PKCE challenge, email and API session only the computed flags are stored (BR-04, D-105, AC-18). */
interface CodeRecord {
  challenge: string;
  email: string;
  session: { access_token: string; refresh_token: string };
  flags?: SocialFlags;
  name?: string;
  linkHash?: string;
  /** When the provider was asked to authenticate, in seconds. */
  authenticatedAt?: number;
  /** When a mailed code was the first factor, in seconds. Such a code opens only the account of its row. */
  codeAt?: number;
}

/** What POST /auth/oauth/exchange needs from a sign-in with a mailed code that goes on in another app. */
export function codeSignInRecord(input: { challenge: string; email: string; session: CodeRecord['session']; codeAt: number }): CodeRecord {
  return { ...input, authenticatedAt: input.codeAt };
}

export function isPkceChallenge(value: unknown): value is string {
  return typeof value === 'string' && CHALLENGE_PATTERN.test(value);
}

export interface OAuthStartInput {
  provider: string;
  codeChallenge: unknown;
  target: unknown;
  redirect?: unknown;
  /** Access link of a start-with-link request (POST body); validated here, only its hash is kept. */
  linkToken?: unknown;
}

export function invalidCode(): HttpException {
  return bridgeError(HttpStatus.BAD_REQUEST, OAUTH_CODE_INVALID, OAUTH_CODE_INVALID_MESSAGE);
}

/** Closed allow-list of callback failure reasons (ALY-251 BR-02); nothing from the provider is ever added. */
export const OAUTH_FAILURE_REASONS = ['signup_closed', 'sign_in_failed'] as const;
export type OAuthFailureReason = (typeof OAUTH_FAILURE_REASONS)[number];
export interface OAuthCallbackFailure {
  ok: false;
  reason: OAuthFailureReason;
}
const SIGNUP_DISABLED = 'signup_disabled';

/** Only `code` and `status` of a GoTrue error are read, never its message or description (ALY-251 D-03). */
function isSignupDisabledError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, status } = error as { code?: unknown; status?: unknown };
  if (code === SIGNUP_DISABLED) return true;
  // An older GoTrue answers 422 without an error code.
  return status === 422 && (code === undefined || code === null);
}

export const OAUTH_UNAVAILABLE = 'OAUTH_UNAVAILABLE';

/** Where the provider returns: the issuer origin plus the global-prefixed callback route; never the request's Host or protocol. */
function callbackUrl(): string {
  try {
    return `${getOAuthIssuerOrigin()}/api/auth/oauth/callback`;
  } catch {
    throw bridgeError(HttpStatus.SERVICE_UNAVAILABLE, OAUTH_UNAVAILABLE, 'Social sign-in is temporarily unavailable.');
  }
}

export function redirectNotAllowed(): HttpException {
  return bridgeError(HttpStatus.BAD_REQUEST, OAUTH_REDIRECT_NOT_ALLOWED, OAUTH_REDIRECT_MESSAGE);
}

/** The exact origin of the web app; no wildcard, no subdomain, no other port (BR-06). */
export function webOrigin(): string {
  return new URL(getFrontendUrl()).origin;
}

/** The validated `redirect` path, or throws OAUTH_REDIRECT_NOT_ALLOWED. Absent means the default landing. */
export function validateRedirect(value: unknown): string {
  if (value === undefined || value === null || value === '') return DEFAULT_WEB_REDIRECT;
  if (typeof value !== 'string' || value.length > 512) throw redirectNotAllowed();
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw redirectNotAllowed();
  }
  if (!REDIRECT_PATTERN.test(value) || !REDIRECT_PATTERN.test(decoded)) throw redirectNotAllowed();
  // Belt and braces: the joined URL must still be on the web origin.
  const origin = webOrigin();
  let joined: URL;
  try {
    joined = new URL(value, origin);
  } catch {
    throw redirectNotAllowed();
  }
  if (joined.origin !== origin || joined.username || joined.password) throw redirectNotAllowed();
  return value;
}

/** In-memory storage for one auth-js client; discarded with the request (never shared between flows). */
function memoryStorage(seed: Record<string, string> = {}): SupportedStorage {
  const map = new Map<string, string>(Object.entries(seed));
  return {
    getItem: async (key: string) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: async (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: async (key: string) => {
      map.delete(key);
    },
  };
}

function newestOauthEvidence(amr: unknown): number | undefined {
  if (!Array.isArray(amr)) return undefined;
  const latest = Date.now() / 1000 + FUTURE_SKEW_SECONDS;
  let newest: number | undefined;
  for (const entry of amr) {
    const method = (entry as { method?: unknown })?.method;
    const timestamp = (entry as { timestamp?: unknown })?.timestamp;
    if ((method !== 'oauth' && (method !== 'password' || isPasswordsEnded())) || typeof timestamp !== 'number' || !Number.isFinite(timestamp)) continue;
    if (timestamp <= latest && (newest === undefined || timestamp > newest)) newest = timestamp;
  }
  return newest;
}

function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** Constant-time compare of two equal-length strings; different lengths are unequal. */
function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * API-owned OAuth (ALY-225.9): start, callback, exchange. The Supabase PKCE exchange happens on the server with a
 * request-scoped client; the client only ever receives a one-time code (BR-05).
 */
@Injectable()
export class OAuthBridgeService {
  constructor(
    private readonly store: AuthBridgeStore,
    private readonly supabase: SupabaseService,
    private readonly prisma: PrismaService,
    private readonly authentication: AuthenticationService,
    private readonly social: SocialGateService,
    private readonly accessLinks: AccessLinkService,
  ) {}

  /** Creates the state record and returns the provider URL plus the state id for the `__Host-ob_state` cookie. */
  async start(input: OAuthStartInput): Promise<{ providerUrl: string; stateId: string }> {
    const provider = (OAUTH_PROVIDERS as readonly string[]).includes(input.provider) ? (input.provider as OAuthProvider) : undefined;
    if (!provider) throw new BadRequestException('Unsupported provider.');
    if (!isPkceChallenge(input.codeChallenge)) {
      throw new BadRequestException('code_challenge must be an S256 challenge (43 base64url characters).');
    }
    if (input.target !== 'web' && input.target !== 'desktop') throw redirectNotAllowed();
    const target: OAuthTarget = input.target;
    const redirect = validateRedirect(input.redirect);
    const redirectTo = callbackUrl();
    let linkHash: string | undefined;
    if (input.linkToken !== undefined) {
      if (typeof input.linkToken !== 'string' || input.linkToken.length === 0 || input.linkToken.length > 512) {
        throw new BadRequestException('linkToken must be a non-empty string.');
      }
      await this.accessLinks.peekEntryId(input.linkToken); // throws the LINK_* errors of the access link
      linkHash = AuthBridgeStore.sha256(input.linkToken);
    }

    const storage = memoryStorage();
    const client = this.supabase.createPkceClient(storage);
    const { data, error } = await client.auth.signInWithOAuth({
      provider,
      options: { redirectTo, skipBrowserRedirect: true },
    });
    const verifier = await storage.getItem(VERIFIER_KEY);
    if (error || !data?.url || typeof verifier !== 'string' || verifier.length === 0) {
      this.logFailure('start', HttpStatus.BAD_GATEWAY);
      throw new HttpException('Sign-in provider unavailable.', HttpStatus.BAD_GATEWAY);
    }

    const stateId = randomBytes(32).toString('base64url');
    const record: StateRecord = { verifier, challenge: input.codeChallenge, target, redirect, ...(linkHash ? { linkHash } : {}) };
    await this.store.put({ kind: 'oauth_state', id: AuthBridgeStore.sha256(stateId), payload: record, ttlMs: STATE_TTL_MS });
    return { providerUrl: data.url, stateId };
  }

  /**
   * Resolves the flow from the cookie only. Returns the URL to redirect to (a one-time code, never a token) or, for any
   * sign-in failure, only a fixed reason (ALY-251). `errorCode` is the provider's query `error_code`; it is matched
   * against the allow-list and nothing else of the provider's text is read. Store-down (503) still throws.
   */
  async callback(stateId: string | undefined, code: unknown, errorCode?: unknown): Promise<string | OAuthCallbackFailure> {
    let record: StateRecord | undefined;
    if (typeof stateId === 'string' && OPAQUE_ID_PATTERN.test(stateId)) {
      // Single use: the record is gone whatever happens next.
      const entry = await this.store.consume('oauth_state', AuthBridgeStore.sha256(stateId));
      if (entry && entry.payload && !Buffer.isBuffer(entry.payload)) record = entry.payload as StateRecord;
    }
    if (errorCode !== undefined && errorCode !== null) {
      return this.fail(errorCode === SIGNUP_DISABLED ? 'signup_closed' : 'sign_in_failed');
    }
    if (!record) return this.fail('sign_in_failed');
    if (typeof code !== 'string' || code.length === 0 || code.length > 2048) return this.fail('sign_in_failed');

    const client = this.supabase.createPkceClient(memoryStorage({ [VERIFIER_KEY]: record.verifier }));
    const callbackStartedAtMs = Date.now();
    let session:
      | { access_token?: string; refresh_token?: string; provider_token?: string | null; user?: ProviderSessionUser }
      | null
      | undefined;
    let authenticatedAt: number;
    try {
      // The sign-in time, taken before the provider is asked.
      authenticatedAt = Math.floor(Date.now() / 1000);
      const { data, error } = await client.auth.exchangeCodeForSession(code);
      if (error) return this.fail(isSignupDisabledError(error) ? 'signup_closed' : 'sign_in_failed');
      session = data?.session;
    } catch {
      return this.fail('sign_in_failed');
    }
    if (!session?.access_token || !session.refresh_token) return this.fail('sign_in_failed');

    let supabaseUser: Awaited<ReturnType<SupabaseService['validateSupabaseTokenAndGetAal']>> | undefined;
    try {
      supabaseUser = await this.supabase.validateSupabaseTokenAndGetAal(session.access_token);
    } catch {
      supabaseUser = undefined;
    }
    const evidence = newestOauthEvidence(supabaseUser?.amr);
    if (!supabaseUser?.email || evidence === undefined) return this.fail('sign_in_failed');
    if (Math.floor(Date.now() / 1000) - Math.floor(evidence) > EVIDENCE_MAX_AGE_SECONDS) return this.fail('sign_in_failed');

    // The provider token is read once for the age lookup inside computeFlags and dropped here (BR-04, D-105).
    const flags = await this.computeFlags(session, supabaseUser.email, callbackStartedAtMs);
    const oneTime = randomBytes(32).toString('base64url');
    const payload: CodeRecord = {
      challenge: record.challenge,
      email: supabaseUser.email,
      session: { access_token: session.access_token, refresh_token: session.refresh_token },
      authenticatedAt,
      flags,
      name: this.social.deriveName(session.user, supabaseUser.email),
      ...(record.linkHash ? { linkHash: record.linkHash } : {}),
    };
    await this.store.put({
      kind: 'oauth_code',
      id: AuthBridgeStore.sha256(oneTime),
      userId: supabaseUser.userId,
      payload,
      ttlMs: CODE_TTL_MS,
    });
    return record.target === 'desktop' ? `${DESKTOP_CALLBACK_URI}?code=${oneTime}` : this.webLanding(record.redirect, oneTime);
  }

  /** Redeems the code: single use, bound to the client by the PKCE verifier; same payload as login. */
  async exchange(code: unknown, codeVerifier: unknown, correlationId?: string, inviteLinkToken?: string) {
    if (typeof code !== 'string' || !OPAQUE_ID_PATTERN.test(code)) throw invalidCode();
    if (typeof codeVerifier !== 'string' || !VERIFIER_PATTERN.test(codeVerifier)) throw invalidCode();
    // Atomic delete: a wrong verifier below leaves the code burned.
    const entry = await this.store.consume('oauth_code', AuthBridgeStore.sha256(code));
    if (!entry || !entry.payload || Buffer.isBuffer(entry.payload)) throw invalidCode();
    const record = entry.payload as CodeRecord;
    if (!constantTimeEqual(s256(codeVerifier), record.challenge)) throw invalidCode();

    try {
      const user = await this.loadUser(record.email);
      if (record.codeAt !== undefined && user?.id !== entry.userId) throw invalidCode();
      // No local account: the social gate decides (ALY-247); nothing local is created here.
      if (!user) {
        return await this.social.resolveUnknown({
          email: record.email,
          name: record.name ?? record.email.split('@')[0],
          flags: record.flags,
          challenge: record.challenge,
          session: record.session,
          linkHash: record.linkHash,
          goTrueUserId: entry.userId ?? undefined,
        });
      }
      if (user.status !== 'active') throw new UnauthorizedException('User is not active');
      return await this.authentication.buildLoginResult(user, record.session, correlationId, record.authenticatedAt, inviteLinkToken, record.codeAt);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logFailure('exchange', HttpStatus.INTERNAL_SERVER_ERROR);
      throw new HttpException('Error during social login. Please try again.', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  /** Fails closed: an error computing the flags leaves an ineligible set (the unknown-email path then queues). */
  private async computeFlags(
    session: { provider_token?: string | null; user?: ProviderSessionUser },
    email: string,
    callbackStartedAtMs: number,
  ): Promise<SocialFlags> {
    try {
      return await this.social.computeFlags({
        user: session.user,
        email,
        providerToken: typeof session.provider_token === 'string' ? session.provider_token : undefined,
        callbackStartedAtMs,
      });
    } catch {
      this.logFailure('callback', HttpStatus.INTERNAL_SERVER_ERROR);
      return { emailVerified: false, provider: null, githubOldEnough: null, createdHere: false };
    }
  }

  /** Logs only the operation and the reason enum (ALY-251 BR-03) and returns the failure result. */
  private fail(reason: OAuthFailureReason): OAuthCallbackFailure {
    LoggerService.logWarn('oauth_bridge_failure', { data: { event: 'oauth_bridge_failure', op: 'callback', reason } });
    return { ok: false, reason };
  }

  private webLanding(redirect: string, oneTime: string): string {
    const url = new URL(redirect, webOrigin());
    url.search = '';
    url.searchParams.set('code', oneTime);
    return url.toString();
  }

  private async loadUser(typed: string) {
    const user = await findByAddress(this.prisma.user, typed, (email) =>
      this.prisma.user.findUnique({
        where: { email },
        include: {
          tenant_users: { orderBy: [{ created_at: 'asc' }, { id: 'asc' }], include: { tenant: { include: { plan: true } } } },
          team_members: { where: { team: OPEN_TEAM }, include: { team: { select: { id: true, name: true, prefix: true, tenant_id: true } } } },
        },
      }),
    );
    const tenantId = signInMembership(user?.tenant_users)?.tenant_id;
    if (user && tenantId) {
      (user as any).team_members = ((user as any).team_members || []).filter((tm: any) => tm.team?.tenant_id === tenantId);
    }
    return user;
  }

  /** Operation and status only: never a state id, code, verifier, token or email. */
  private logFailure(op: string, status: number): void {
    LoggerService.logWarn('oauth_bridge_failure', { data: { event: 'oauth_bridge_failure', op, status } });
  }
}
