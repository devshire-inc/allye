import type { HttpSettings, Settings } from '../../src/config.ts';

export const RESOURCE = 'https://mcp.example.test/mcp';
export const ORIGIN = 'https://app.example.test';

/** Settings of the HTTP mode with the sign-in service and the API at `url`. */
export function httpSettings(url: string, changes: Partial<Settings> = {}, http: Partial<HttpSettings> = {}) {
  return {
    apiUrl: url,
    kbBaseUrl: 'https://app.example.test/hq',
    timeoutMs: 5000,
    logLevel: 'DEBUG' as const,
    stdio: undefined,
    ...changes,
    http: {
      host: '127.0.0.1',
      port: 0,
      issuer: `${url}/oauth/v2`,
      jwksUrl: `${url}/oauth/v2/jwks`,
      jwksCacheSeconds: 3600,
      jwksCooldownSeconds: 10,
      resource: RESOURCE,
      internalResource: 'https://api.example.test/internal/mcp',
      allowedOrigins: new Set([ORIGIN]),
      clientId: 'invented client',
      clientSecret: 'invented:secret',
      ...http,
    },
  };
}
