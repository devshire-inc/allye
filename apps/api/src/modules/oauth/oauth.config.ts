import { createPrivateKey } from 'node:crypto';
import type { JWK } from 'oidc-provider';

export interface OAuthV2Config {
  issuer: string;
  resources: readonly string[];
  internalResource: string;
  serviceClientId: string;
  serviceClientSecret: string;
  jwks: { keys: JWK[] };
  cookieKeys: string[];
  frontendOrigin: string;
  databaseUrl: string;
  secureCookies: boolean;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() !== value) throw new Error(`${name} is required and must not contain surrounding whitespace`);
  return value;
}

function canonicalUrl(value: string, name: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${name} must be a valid URL`); }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.href.replace(/\/$/, '') !== value.replace(/\/$/, '')) throw new Error(`${name} must be a canonical HTTPS URL (HTTP only on loopback)`);
  return url;
}

function stringArray(name: string): string[] {
  let value: unknown;
  try { value = JSON.parse(required(name)); } catch { throw new Error(`${name} must be a JSON array`); }
  if (!Array.isArray(value) || value.length === 0 || !value.every(item => typeof item === 'string' && item.length > 0) || new Set(value).size !== value.length) throw new Error(`${name} must contain unique non-empty strings`);
  return value;
}

/** Origin of OAUTH_ISSUER_URL (the API's public base); throws when it is missing or not a canonical https (loopback http) URL. */
export function getOAuthIssuerOrigin(): string {
  return canonicalUrl(required('OAUTH_ISSUER_URL'), 'OAUTH_ISSUER_URL').origin;
}

export function loadOAuthV2Config(): OAuthV2Config {
  const issuer = required('OAUTH_ISSUER_URL');
  const issuerUrl = canonicalUrl(issuer, 'OAUTH_ISSUER_URL');
  if (issuerUrl.pathname !== '/oauth/v2') throw new Error('OAUTH_ISSUER_URL must end in /oauth/v2');
  const resources = stringArray('OAUTH_MCP_RESOURCES');
  for (const resource of resources) {
    if (canonicalUrl(resource, 'OAUTH_MCP_RESOURCES').pathname !== '/mcp') throw new Error('MCP resource path must be /mcp');
  }
  const internalResource = required('OAUTH_INTERNAL_RESOURCE');
  if (canonicalUrl(internalResource, 'OAUTH_INTERNAL_RESOURCE').pathname !== '/internal/mcp' || resources.includes(internalResource)) throw new Error('Internal MCP resource is invalid');
  const frontend = canonicalUrl(required('FRONTEND_URL'), 'FRONTEND_URL');
  // Other identity flows use FRONTEND_URL's /hq path; OAuth uses its origin only.
  if (!['/', '/hq', '/hq/'].includes(frontend.pathname)) throw new Error('FRONTEND_URL must identify the web application');
  const serviceClientId = required('OAUTH_MCP_CLIENT_ID');
  if (serviceClientId !== 'allye-mcp-internal') throw new Error('OAUTH_MCP_CLIENT_ID must identify the static MCP service');
  const serviceClientSecret = required('OAUTH_MCP_CLIENT_SECRET');
  const cookieKeys = stringArray('OAUTH_COOKIE_KEYS');
  if (serviceClientSecret.length < 32 || cookieKeys.some(key => key.length < 32)) throw new Error('OAuth service and cookie secrets must be at least 32 characters');
  const databaseUrl = required('OAUTH_DATABASE_URL');
  try {
    if (!['postgres:', 'postgresql:'].includes(new URL(databaseUrl).protocol)) throw new Error();
  } catch { throw new Error('OAUTH_DATABASE_URL must use PostgreSQL'); }
  let input: unknown;
  try { input = JSON.parse(required('OAUTH_JWKS')); } catch { throw new Error('OAUTH_JWKS must be a private JWKS'); }
  if (!input || typeof input !== 'object' || !('keys' in input) || !Array.isArray(input.keys) || input.keys.length === 0) throw new Error('OAUTH_JWKS must contain private RSA signing keys');
  const kids = new Set<string>();
  const keys: JWK[] = input.keys.map((key: unknown) => {
    if (!key || typeof key !== 'object' || !('kty' in key) || key.kty !== 'RSA' || !('kid' in key) || typeof key.kid !== 'string' || !key.kid || kids.has(key.kid)) throw new Error('OAUTH_JWKS requires unique RSA key identifiers');
    if (('alg' in key && key.alg !== 'RS256') || ('use' in key && key.use !== 'sig')) throw new Error('OAUTH_JWKS permits RS256 signing keys only');
    kids.add(key.kid);
    const parsed: JWK = { kty: 'RSA', kid: key.kid, alg: 'RS256', use: 'sig' };
    // oidc-provider requires retained keys to remain private until removed from its JWKS.
    for (const field of ['n', 'e', 'd', 'p', 'q', 'dp', 'dq', 'qi'] as const) {
      if (!(field in key)) throw new Error('OAUTH_JWKS requires complete private RSA keys');
      const value: unknown = Reflect.get(key, field);
      if (typeof value !== 'string' || !value) throw new Error('OAUTH_JWKS requires complete private RSA keys');
      parsed[field] = value;
    }
    try {
      if ((createPrivateKey({ key: { ...parsed }, format: 'jwk' }).asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error();
    } catch { throw new Error('OAUTH_JWKS has an invalid or undersized RSA key'); }
    return parsed;
  });
  if (process.env.NODE_ENV === 'production' && (issuer !== 'https://api.allye.app/oauth/v2' || resources.length !== 1 || resources[0] !== 'https://mcp.allye.app/mcp' || internalResource !== 'https://api.allye.app/internal/mcp' || frontend.origin !== 'https://allye.app')) throw new Error('Production OAuth URLs must match the canonical deployment');
  return { issuer, resources, internalResource, serviceClientId, serviceClientSecret, jwks: { keys }, cookieKeys, frontendOrigin: frontend.origin, databaseUrl, secureCookies: issuerUrl.protocol === 'https:' };
}
