// Pure desktop social-login logic (ALY-228.3b, AC-07, BR-03, D-02). No electron imports, so the web vitest root can
// test it. The PKCE verifier lives only in this process's memory: it goes to the renderer once, for the exchange.
import { createHash, randomBytes } from 'node:crypto';

export const ATTEMPT_TTL_MS = 10 * 60 * 1000;
export const AUTH_PROVIDERS = ['google', 'github'] as const;
export type AuthProvider = (typeof AUTH_PROVIDERS)[number];

const CODE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
const MAX_SEEN = 64;

export interface Pkce {
  codeVerifier: string;
  codeChallenge: string;
}

export function createPkce(): Pkce {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function isAuthProvider(value: unknown): value is AuthProvider {
  return typeof value === 'string' && (AUTH_PROVIDERS as readonly string[]).includes(value);
}

const DEV_API_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
] as const;

/** Production API origins: the plain https hosts of the CSP connect-src (no wildcard, never the storage host). */
export function apiOriginsFromCsp(csp: string): string[] {
  const connect = csp.split(';').map((part) => part.trim().split(/\s+/)).find((parts) => parts[0] === 'connect-src');
  const origins: string[] = [];
  for (const token of connect?.slice(1) ?? []) {
    if (!/^https:\/\/[a-z0-9.-]+$/i.test(token) || token.endsWith('.supabase.co')) continue;
    origins.push(new URL(token).origin);
  }
  return origins;
}

/**
 * The API origin for the start URL, derived by main. The renderer's base is only a hint and must equal an
 * allow-listed origin (exact origin match, no credentials); dev origins only when `allowDev`. Otherwise null.
 */
export function resolveApiBase(hint: unknown, allowed: { production: readonly string[]; allowDev: boolean }): string | null {
  if (typeof hint !== 'string' || hint === '') return null;
  try {
    const parsed = new URL(hint);
    if (parsed.username || parsed.password) return null;
    const origins: readonly string[] = allowed.allowDev ? [...allowed.production, ...DEV_API_ORIGINS] : allowed.production;
    return origins.includes(parsed.origin) ? parsed.origin : null;
  } catch {
    return null;
  }
}

/** The API start URL with target=desktop and the S256 challenge (no redirect parameter). */
export function buildStartUrl(apiBase: string, provider: AuthProvider, codeChallenge: string): string {
  const query = new URLSearchParams({ target: 'desktop', code_challenge: codeChallenge });
  return `${apiBase}/api/auth/oauth/${provider}/start?${query.toString()}`;
}

export type DeepLinkKind = { kind: 'other' } | { kind: 'auth'; code: string | null };

/** `allye://auth/callback?code=<code>` is the only auth link; any other param is ignored, a bad code gives null. */
export function classifyDeepLink(url: string): DeepLinkKind {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { kind: 'other' };
  }
  if (parsed.protocol !== 'allye:' || parsed.hostname !== 'auth') return { kind: 'other' };
  if (parsed.pathname.replace(/\/+$/, '') !== '/callback') return { kind: 'other' };
  const codes = parsed.searchParams.getAll('code');
  if (codes.length !== 1 || !CODE_PATTERN.test(codes[0])) return { kind: 'auth', code: null };
  return { kind: 'auth', code: codes[0] };
}

export function parseAuthCallback(url: string): string | null {
  const result = classifyDeepLink(url);
  return result.kind === 'auth' ? result.code : null;
}

export interface CoordinatorDeps {
  now: () => number;
  pkce?: () => Pkce;
  /** Sends the code and the verifier to the renderer (once per attempt). */
  sendCode: (payload: { code: string; codeVerifier: string }) => void;
  /** Tells the renderer a link arrived that cannot be exchanged (it shows a toast). */
  sendIgnored: () => void;
  /** Non-auth links, forwarded as before. */
  forwardOther: (url: string) => void;
}

interface Attempt {
  verifier: string;
  startedAt: number;
}

export class AuthDeepLinkCoordinator {
  private attempt: Attempt | null = null;
  private ready = false;
  private queued: { code: string | null; at: number } | null = null;
  private delivered: Attempt | null = null;
  private seen: string[] = [];

  constructor(private readonly deps: CoordinatorDeps) {}

  /** Starts an attempt (replacing any previous one) and returns its challenge; the verifier stays inside. */
  startAttempt(): string {
    const { codeVerifier, codeChallenge } = (this.deps.pkce ?? createPkce)();
    this.attempt = { verifier: codeVerifier, startedAt: this.deps.now() };
    return codeChallenge;
  }

  cancelAttempt(): void {
    this.attempt = null;
  }

  /** The renderer's exchange outcome: success ends the attempt that delivered the code; failure keeps it until the TTL. */
  reportResult(ok: boolean): void {
    if (ok && this.delivered !== null && this.attempt === this.delivered) this.attempt = null;
    this.delivered = null;
  }

  hasPendingAttempt(): boolean {
    return this.attempt !== null && this.deps.now() - this.attempt.startedAt <= ATTEMPT_TTL_MS;
  }

  /** The renderer registered (true) or removed (false) its listeners; true flushes the queue in order. */
  setRendererReady(ready: boolean): void {
    this.ready = ready;
    if (!ready) return;
    const item = this.queued;
    this.queued = null;
    if (item && this.deps.now() - item.at <= ATTEMPT_TTL_MS) this.process(item.code);
  }

  handleLink(url: string): void {
    const result = classifyDeepLink(url);
    if (result.kind === 'other') {
      this.deps.forwardOther(url);
      return;
    }
    if (!this.ready) {
      // One attempt exists, so only the last auth link can matter.
      this.queued = { code: result.code, at: this.deps.now() };
      return;
    }
    this.process(result.code);
  }

  private process(code: string | null): void {
    if (code === null) {
      this.deps.sendIgnored();
      return;
    }
    if (this.seen.includes(code)) {
      this.deps.sendIgnored();
      return;
    }
    this.seen.push(code);
    if (this.seen.length > MAX_SEEN) this.seen.shift();
    // The attempt is NOT consumed here: a bad or attacker-supplied code must not destroy the real one. It ends on a
    // successful exchange (reportResult), the TTL, or a new attempt.
    const attempt = this.attempt;
    if (!attempt || this.deps.now() - attempt.startedAt > ATTEMPT_TTL_MS) {
      this.deps.sendIgnored();
      return;
    }
    this.delivered = attempt;
    this.deps.sendCode({ code, codeVerifier: attempt.verifier });
  }
}
