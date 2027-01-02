import { describe, expect, it } from 'vitest';
import { loadSettings } from '../src/config.ts';

const HTTP = {
  ALLYE_TRANSPORT_MODE: 'http',
  ALLYE_API_URL: 'https://api.example.test',
  ALLYE_AUTH_SERVER_URL: 'https://api.example.test/oauth/v2',
  ALLYE_JWKS_URL: 'https://api.example.test/oauth/v2/jwks',
  ALLYE_MCP_CLIENT_ID: 'client',
  ALLYE_MCP_CLIENT_SECRET: 'canary-secret',
  ALLYE_MCP_RESOURCE: 'https://mcp.example.test/mcp',
  ALLYE_INTERNAL_RESOURCE: 'https://api.example.test/internal/mcp',
  ALLYE_ALLOWED_ORIGINS: '["https://app.example.test"]',
};

describe('settings', () => {
  it('has the defaults of the stdio mode', () => {
    expect(loadSettings({})).toEqual({
      apiUrl: 'https://api.allye.app',
      kbBaseUrl: '',
      timeoutMs: 30_000,
      logLevel: 'INFO',
      stdio: { token: undefined },
      http: undefined,
    });
  });

  it('reads the HTTP mode from the names that the deploy sets', () => {
    const settings = loadSettings({ ...HTTP, ALLYE_HTTP_PORT: '8080', ALLYE_HTTP_TIMEOUT: '2.5', ALLYE_LOG_LEVEL: 'debug' });
    expect(settings).toMatchObject({ timeoutMs: 2500, logLevel: 'DEBUG', stdio: undefined });
    expect(settings.http).toEqual({
      host: '127.0.0.1',
      port: 8080,
      issuer: 'https://api.example.test/oauth/v2',
      jwksUrl: 'https://api.example.test/oauth/v2/jwks',
      jwksCacheSeconds: 3600,
      jwksCooldownSeconds: 10,
      resource: 'https://mcp.example.test/mcp',
      internalResource: 'https://api.example.test/internal/mcp',
      allowedOrigins: new Set(['https://app.example.test']),
      clientId: 'client',
      clientSecret: 'canary-secret',
    });
  });

  it.each(Object.keys(HTTP).filter((name) => name !== 'ALLYE_TRANSPORT_MODE'))('does not start without %s', (name) => {
    expect(() => loadSettings({ ...HTTP, [name]: ' ' })).toThrow(name);
  });

  it.each([
    ['ALLYE_TRANSPORT_MODE', 'canary'],
    ['ALLYE_LOG_LEVEL', 'canary'],
    ['ALLYE_API_URL', 'canary'],
    ['ALLYE_JWKS_URL', 'ftp://canary'],
    ['ALLYE_HTTP_PORT', 'canary'],
    ['ALLYE_HTTP_PORT', '70000'],
    ['ALLYE_HTTP_TIMEOUT', '0'],
    ['ALLYE_HTTP_TIMEOUT', ''],
    ['ALLYE_JWKS_REFETCH_COOLDOWN_SECONDS', '-1'],
    ['ALLYE_ALLOWED_ORIGINS', 'https://canary'],
    ['ALLYE_ALLOWED_ORIGINS', '[]'],
    ['ALLYE_ALLOWED_ORIGINS', '["https://canary/path"]'],
    ['ALLYE_KB_BASE_URL', 'https://canary:canary@app.example.test/hq'],
    ['ALLYE_KB_BASE_URL', 'https://app.example.test/hq?canary'],
  ])('names a wrong %s and never shows its value (%s)', (name, value) => {
    let message = '';
    try {
      loadSettings({ ...HTTP, [name]: value });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain(name);
    expect(message).not.toContain('canary');
  });

  it('takes the personal access token only for the stdio mode', () => {
    const token = (env: NodeJS.ProcessEnv, argument?: string) => loadSettings(env, argument).stdio?.token;
    expect(token({ ALLYE_PAT_TOKEN: ' Bearer one ' })).toBe('one');
    expect(token({ ALLYE_PAT_TOKEN: 'one' }, 'two')).toBe('two');
    expect(loadSettings({ ...HTTP, ALLYE_PAT_TOKEN: 'one' }, 'two').stdio).toBeUndefined();
  });
});
