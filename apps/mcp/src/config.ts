import { readFileSync } from 'node:fs';
import { LEVELS, type Level } from './logging.ts';

/** Version of this program, from its package.json (one folder above both `src` and `dist`). */
export const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** What the HTTP mode needs on top of {@link Settings}. */
export interface HttpSettings {
  host: string;
  port: number;
  /** Issuer of the access tokens; `<issuer>/token` gives the service credential. */
  issuer: string;
  jwksUrl: string;
  jwksCacheSeconds: number;
  jwksCooldownSeconds: number;
  /** Public address of this server, and the audience of the access tokens. */
  resource: string;
  /** Audience of the service credential. */
  internalResource: string;
  allowedOrigins: ReadonlySet<string>;
  clientId: string;
  clientSecret: string;
}

export interface Settings {
  apiUrl: string;
  /** Public address of the knowledge base web app; empty: page addresses are refused. */
  kbBaseUrl: string;
  timeoutMs: number;
  logLevel: Level;
  /** Personal access token of the stdio mode. HTTP requests never use it. */
  stdio: { token: string | undefined } | undefined;
  http: HttpSettings | undefined;
}

/** A setting is missing or wrong. The message names the setting and never shows its value. */
export class SettingsError extends Error {
  override readonly name = 'SettingsError';
}

const isHttpUrl = (value: string): boolean => /^https?:\/\//i.test(value) && URL.canParse(value);

/** Why `value` cannot be the address of the knowledge base, or `undefined`. */
export function baseUrlProblem(value: string): string | undefined {
  const text = value.trim();
  // eslint-disable-next-line no-control-regex -- control characters are what it refuses
  if (/[\s\x00-\x1f\x7f-\x9f\\]/.test(text)) return 'it must not contain whitespace or control characters';
  if (!URL.canParse(text)) return 'it is not a valid URL';
  if (!isHttpUrl(text)) return 'it must be an http(s) URL with a host';
  const url = new URL(text);
  if (url.username || url.password || text.split('/')[2]?.includes('@')) return 'it must not contain user info';
  if (/[?#]/.test(text)) return 'it must not contain a query or fragment';
  return undefined;
}

const withoutBearer = (token: string | undefined): string | undefined =>
  token?.trim().replace(/^bearer\s+/i, '').trim() || undefined;

/**
 * Reads the settings from the environment of the process only. A `.env` file is never read: one in a
 * cloned folder could send the personal access token to another address.
 */
export function loadSettings(env: NodeJS.ProcessEnv, patArgument?: string): Settings {
  const read = (name: string): string => env[`ALLYE_${name}`] ?? '';

  const number = (name: string, fallback: number, accepts: (value: number) => boolean, rule: string): number => {
    const text = env[`ALLYE_${name}`];
    if (text === undefined) return fallback;
    const value = text.trim() === '' ? Number.NaN : Number(text);
    if (!Number.isFinite(value) || !accepts(value)) throw new SettingsError(`ALLYE_${name} must be ${rule}`);
    return value;
  };

  const url = (name: string): string => {
    const value = read(name);
    if (!isHttpUrl(value)) throw new SettingsError(`ALLYE_${name} must be an http(s) URL`);
    return value;
  };

  const mode = env.ALLYE_TRANSPORT_MODE ?? 'stdio';
  if (mode !== 'stdio' && mode !== 'http' && mode !== 'both') {
    throw new SettingsError('ALLYE_TRANSPORT_MODE must be stdio, http or both');
  }
  const logLevel = LEVELS.find((level) => level === (env.ALLYE_LOG_LEVEL ?? 'INFO').toUpperCase());
  if (!logLevel) throw new SettingsError(`ALLYE_LOG_LEVEL must be one of ${LEVELS.join(', ')}`);

  const kbBaseUrl = read('KB_BASE_URL');
  const problem = kbBaseUrl.trim() ? baseUrlProblem(kbBaseUrl) : undefined;
  if (problem) throw new SettingsError(`ALLYE_KB_BASE_URL is not usable: ${problem}`);

  const http = (): HttpSettings => {
    const required = [
      'API_URL', 'AUTH_SERVER_URL', 'JWKS_URL', 'MCP_CLIENT_ID', 'MCP_CLIENT_SECRET', 'MCP_RESOURCE', 'INTERNAL_RESOURCE',
      'ALLOWED_ORIGINS',
    ];
    const missing = required.filter((name) => !read(name).trim()).map((name) => `ALLYE_${name}`);
    if (missing.length > 0) throw new SettingsError(`The HTTP mode needs these settings: ${missing.join(', ')}`);
    return {
      host: env.ALLYE_HTTP_HOST ?? '127.0.0.1',
      port: number('HTTP_PORT', 3000, (value) => Number.isInteger(value) && value >= 0 && value <= 65_535, 'a port number'),
      issuer: url('AUTH_SERVER_URL'),
      jwksUrl: url('JWKS_URL'),
      jwksCacheSeconds: number('JWKS_CACHE_TTL', 3600, (value) => value >= 0, 'a number of seconds'),
      jwksCooldownSeconds: number('JWKS_REFETCH_COOLDOWN_SECONDS', 10, (value) => value >= 0, 'a number of seconds'),
      resource: url('MCP_RESOURCE'),
      internalResource: url('INTERNAL_RESOURCE'),
      allowedOrigins: origins(read('ALLOWED_ORIGINS')),
      clientId: read('MCP_CLIENT_ID'),
      clientSecret: read('MCP_CLIENT_SECRET'),
    };
  };

  return {
    apiUrl: read('API_URL') ? url('API_URL') : mode === 'stdio' ? 'https://api.allye.app' : '',
    kbBaseUrl,
    timeoutMs: number('HTTP_TIMEOUT', 30, (value) => value > 0, 'a number of seconds above 0') * 1000,
    logLevel,
    stdio: mode === 'http' ? undefined : { token: withoutBearer(patArgument) ?? withoutBearer(env.ALLYE_PAT_TOKEN) },
    http: mode === 'stdio' ? undefined : http(),
  };
}

/** A JSON list of origins. They are compared with the `Origin` header character by character. */
function origins(text: string): ReadonlySet<string> {
  const wrong = new SettingsError('ALLYE_ALLOWED_ORIGINS must be a JSON list of URL origins with at least one entry');
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    throw wrong;
  }
  const isOrigin = (entry: unknown): entry is string =>
    typeof entry === 'string' && isHttpUrl(entry) && new URL(entry).pathname === '/' && !/[?#]/.test(entry);
  if (!Array.isArray(list) || list.length === 0 || !list.every(isOrigin)) throw wrong;
  return new Set(list);
}
