import { HttpException } from '@nestjs/common';
import { McpDelegationService } from '../../../../access/permissions/mcp-delegation.service.js';
import { AuthBoundaryError, mcpAuthUnavailable } from '../../../../common/http/auth-boundary-error.js';
import type { OAuthGrantRecord, ServicePrincipal } from '../../../../modules/oauth/oauth-contracts.js';
import type { OAuthGrantRepository } from '../../../../modules/oauth/infrastructure/oauth-grant.repository.js';
import type { OAuthSigningKeysService } from '../../../../modules/oauth/oauth-signing-keys.service.js';
import type { PrismaService } from '../../../../database/prisma.service.js';
import { measureScaling, recordMetric, recordScaling, timeMsAsync } from '../../../test-metrics.js';

const CANARY = 'MCP_DELEGATION_CANARY_DO_NOT_LOG';
const JWT = `eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIke0NBTkFSWX0ifQ.${CANARY}sig`;
const RESOURCE = 'https://mcp.example.test/mcp';

const config = {
  serviceClientId: 'allye-mcp-service',
  internalResource: 'https://api.example.test/internal',
  resources: [RESOURCE],
  issuer: 'https://api.example.test/oauth/v2',
};

const servicePrincipal = (): ServicePrincipal => ({
  clientId: config.serviceClientId,
  resource: config.internalResource,
  scopes: ['mcp:delegate'],
  expiresAt: Math.floor(Date.now() / 1000) + 300,
});

const grant = (): OAuthGrantRecord => ({
  id: 'grant-1',
  userId: 'user-1',
  tenantId: 'tenant-1',
  clientId: 'client-1',
  resource: RESOURCE,
  scopes: ['mcp:tools'],
  createdAt: new Date('2026-01-01T00:00:00Z'),
  expiresAt: new Date('2026-12-31T00:00:00Z'),
  revokedAt: null,
  revokedBy: null,
  revokeReason: null,
});

const activeIdentity = () => ({
  status: 'active',
  tenant_users: [{ status: 'active', tenant: { status: 'active' } }],
  team_members: [{ team_id: 'team-1' }],
});

class PrismaClientKnownRequestError extends Error {
  constructor(message: string, readonly code: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

describe('McpDelegationService', () => {
  let service: McpDelegationService;
  let grants: { requireActive: jest.Mock };
  let prisma: { user: { findUnique: jest.Mock } };
  let log: jest.SpyInstance;

  beforeEach(() => {
    grants = { requireActive: jest.fn().mockResolvedValue(grant()) };
    prisma = { user: { findUnique: jest.fn().mockResolvedValue(activeIdentity()) } };
    const signingKeys = { config, verifyServiceBearer: jest.fn() };
    service = new McpDelegationService(
      signingKeys as unknown as OAuthSigningKeysService,
      grants as unknown as OAuthGrantRepository,
      prisma as unknown as PrismaService,
    );
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => log.mockRestore());

  const unavailableEvents = () => log.mock.calls
    .map(([entry]) => entry)
    .filter(entry => entry?.data?.event === 'mcp_auth.unavailable');

  const check = (requestId?: string) => service.checkGrant({
    servicePrincipal: servicePrincipal(),
    grantId: 'grant-1',
    resource: RESOURCE,
    ...(requestId !== undefined && { requestId }),
  });

  it('resolves an active grant without logging', async () => {
    await expect(check('req-ok')).resolves.toMatchObject({ principal: { grantId: 'grant-1', teamIds: ['team-1'] } });
    expect(log).not.toHaveBeenCalled();
  });

  describe('requireActiveGrant catch-all', () => {
    it('returns 503 MCP_AUTH_UNAVAILABLE and logs one sanitized error line with request id, site and countable event', async () => {
      const root = new TypeError(`socket closed client_secret=${CANARY}`);
      grants.requireActive.mockRejectedValue(new Error(`grant lookup failed Authorization: Bearer ${CANARY} token ${JWT}`, { cause: root }));

      const error = await check('req-grant-1').catch((e: unknown) => e);

      expect(error).toBeInstanceOf(AuthBoundaryError);
      expect(error).toMatchObject({ status: 503, response: { code: 'MCP_AUTH_UNAVAILABLE' } });
      expect(log).toHaveBeenCalledTimes(1);
      const entry = log.mock.calls[0][0];
      expect(entry).toMatchObject({
        level: 'ERROR',
        requestId: 'req-grant-1',
        method: 'mcp_delegation.require_active_grant',
        error: { name: 'Error', message: expect.stringContaining('grant lookup failed') },
        data: {
          event: 'mcp_auth.unavailable',
          service: 'allye-api',
          site: 'mcp_delegation.require_active_grant',
          causeClass: 'Error',
          cause: [
            { class: 'Error', message: expect.stringContaining('grant lookup failed') },
            { class: 'TypeError', message: expect.stringContaining('socket closed') },
          ],
        },
      });
      expect(entry.error.stack).toBeUndefined();
      expect(JSON.stringify(log.mock.calls)).not.toContain(CANARY);
    });

    it('passes an AuthBoundaryError through without logging', async () => {
      grants.requireActive.mockRejectedValue(new AuthBoundaryError('MCP_GRANT_INVALID'));

      await expect(check('req-x')).rejects.toMatchObject({ status: 401, response: { code: 'MCP_GRANT_INVALID' } });
      expect(unavailableEvents()).toHaveLength(0);
      expect(log).not.toHaveBeenCalled();
    });

    it('maps a 401 HttpException to MCP_GRANT_INVALID without logging', async () => {
      grants.requireActive.mockRejectedValue(new HttpException('revoked', 401));

      await expect(check('req-x')).rejects.toMatchObject({ status: 401, response: { code: 'MCP_GRANT_INVALID' } });
      expect(log).not.toHaveBeenCalled();
    });
  });

  describe('loadActiveIdentity catch-all', () => {
    it('returns 503 MCP_AUTH_UNAVAILABLE and logs the driver error class and code', async () => {
      prisma.user.findUnique.mockRejectedValue(new PrismaClientKnownRequestError(`Can't reach database server password=${CANARY}`, 'P1001'));

      await expect(check('req-identity-1')).rejects.toMatchObject({ status: 503, response: { code: 'MCP_AUTH_UNAVAILABLE' } });
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toMatchObject({
        level: 'ERROR',
        requestId: 'req-identity-1',
        error: { name: 'PrismaClientKnownRequestError', code: 'P1001' },
        data: {
          event: 'mcp_auth.unavailable',
          service: 'allye-api',
          site: 'mcp_delegation.load_active_identity',
          causeClass: 'PrismaClientKnownRequestError',
        },
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain(CANARY);
    });

    it('carries the request id through resolveVerified', async () => {
      prisma.user.findUnique.mockRejectedValue(new Error('pool timeout'));

      await expect(service.resolveVerified({
        servicePrincipal: servicePrincipal(),
        grantId: 'grant-1',
        resource: RESOURCE,
        method: 'GET',
        route: '/api/auth/profile',
        requestId: 'req-verified-1',
      })).rejects.toMatchObject({ status: 503, response: { code: 'MCP_AUTH_UNAVAILABLE' } });
      expect(unavailableEvents()).toHaveLength(1);
      expect(log.mock.calls[0][0]).toMatchObject({ requestId: 'req-verified-1', data: { site: 'mcp_delegation.load_active_identity' } });
    });

    it('passes identity denials through without logging', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(check('req-x')).rejects.toMatchObject({ status: 401, response: { code: 'MCP_GRANT_INVALID' } });
      expect(log).not.toHaveBeenCalled();
    });
  });

  describe('ALY-222 AC-09 requested team (x-team-id) on a delegated call', () => {
    const resolveFor = (requestedTeamId: string) => service.resolveVerified({
      servicePrincipal: servicePrincipal(),
      grantId: 'grant-1',
      resource: RESOURCE,
      requestedTeamId,
      method: 'GET',
      route: '/api/projects',
      requestId: 'req-ac09',
    });

    it('AC-09 a foreign x-team-id is rejected with 403 MCP_FORBIDDEN by the service, not only by a mocked guard', async () => {
      await expect(resolveFor('foreign-team')).rejects.toMatchObject({ status: 403, response: { code: 'MCP_FORBIDDEN' } });
    });

    it('AC-09 an x-team-id of a team the user is a member of passes and is carried on the principal', async () => {
      await expect(resolveFor('team-1')).resolves.toMatchObject({ teamId: 'team-1', teamIds: ['team-1'], isMcpDelegation: true });
    });
  });

  it('survives a cyclic cause chain and a non-Error cause', async () => {
    const a = new Error('a') as Error & { cause?: unknown };
    const b = new Error('b', { cause: a });
    a.cause = b;
    grants.requireActive.mockRejectedValue(a);

    await expect(check('req-cycle')).rejects.toMatchObject({ status: 503 });
    expect(log.mock.calls[0][0].data.cause.length).toBeLessThanOrEqual(3);

    log.mockClear();
    grants.requireActive.mockRejectedValue(`raw string Bearer ${CANARY}`);
    await expect(check('req-string')).rejects.toMatchObject({ status: 503 });
    expect(log.mock.calls[0][0]).toMatchObject({ data: { causeClass: 'string' } });
    expect(JSON.stringify(log.mock.calls)).not.toContain(CANARY);
  });

  describe('reporter hardening', () => {
    const rejectWith = (cause: unknown) => {
      grants.requireActive.mockRejectedValue(cause);
      return check('req-h');
    };
    const logged = () => JSON.stringify(log.mock.calls);

    it('sanitizes an adversarial long message to at most 500 characters', async () => {
      const message = 'a+'.repeat(2e5);
      const { ms } = await timeMsAsync(() =>
        expect(rejectWith(new Error(message))).rejects.toMatchObject({ status: 503, response: { code: 'MCP_AUTH_UNAVAILABLE' } }),
      );
      recordMetric('mcp-delegation.reporter.adversarial-long-message', ms, 'ms', { context: { chars: message.length } });
      expect(log.mock.calls[0][0].error.message.length).toBeLessThanOrEqual(500);
    });

    it('truncates before any regex runs: input that is quadratic untruncated stays bounded, and no match reaches past the input cap', async () => {
      const message = 'a://'.repeat(1e5);
      const { ms } = await timeMsAsync(() => expect(rejectWith(new Error(message))).rejects.toMatchObject({ status: 503 }));
      recordMetric('mcp-delegation.reporter.quadratic-untruncated', ms, 'ms', { context: { chars: message.length } });
      expect(log.mock.calls[0][0].error.message.length).toBeLessThanOrEqual(500);
      // an "@" 100 KB away would make the whole run URL userinfo; the regexes only see the bounded input
      log.mockClear();
      await expect(rejectWith(new Error(`a://${'b'.repeat(1e5)}:pw@host`))).rejects.toMatchObject({ status: 503 });
      expect(log.mock.calls[0][0].error.message).toBe(`a://${'b'.repeat(496)}`);
    });

    it('never reads past the input cap: a secret after char 1000 cannot surface', async () => {
      await expect(rejectWith(new Error(`${'x'.repeat(1100)} Bearer ${CANARY}`))).rejects.toMatchObject({ status: 503 });
      expect(logged()).not.toContain(CANARY);
    });

    it.each([
      ['cookie with several pairs', `Cookie: sid=${CANARY}; theme=dark; ${CANARY}2=z`],
      ['lowercase cookie with equals', `cookie=a=b; later=${CANARY}`],
      ['set-cookie with attributes', `Set-Cookie: session=abc; Path=/; HttpOnly; token2=${CANARY}`],
    ])('redacts %s to the end of the line', async (_name, message) => {
      await expect(rejectWith(new Error(`failed ${message}`))).rejects.toMatchObject({ status: 503 });
      expect(logged()).not.toContain(CANARY);
      expect(logged()).not.toContain('theme=dark');
      expect(logged()).not.toContain('HttpOnly');
    });

    it.each([
      ['JSON set-cookie array', `{"headers":{"set-cookie":["a=${CANARY}1; Path=/","b=${CANARY}2"]}}`],
      ['JSON cookie array', `{"cookie":["a=${CANARY}1","b=${CANARY}2"]}`],
      ['JSON token array', `{"token":["${CANARY}1","${CANARY}2"]}`],
      ['plural cookies header', `cookies: a=${CANARY}1; b=${CANARY}2`],
    ])('redacts %s', async (_name, message) => {
      await expect(rejectWith(new Error(`failed ${message}`))).rejects.toMatchObject({ status: 503 });
      expect(logged()).not.toContain(CANARY);
    });

    it.each([
      ['single-quoted set-cookie array', `{ 'set-cookie': [ 'a=@@1; Path=/', 'b=@@2' ] }`],
      ['single-quoted x-api-key', `{ 'x-api-key': '@@1' }`],
      ['single-quoted x-auth-token', `{ 'x-auth-token': '@@1' }`],
      ['single-quoted token array', `{'token':['@@1']}`],
      ['single-quoted key and value', `'token': '@@1'`],
      ['spaced single-quoted value (=)', `token='@@1 @@2'`],
      ['spaced single-quoted value (object)', `{ token: '@@1 @@2' }`],
      ['spaced single-quoted password', `password: '@@1 @@2'`],
      ['escaped quote in double-quoted value', `{"token":"a\\"@@1 @@2"}`],
      ['nested array value', `{"token":[["@@1"],["@@2"]]}`],
      ['object value', `{"token":{"a":"@@1","b":"@@2"}}`],
      ['unterminated quoted value', `token="@@1 @@2`],
    ])('redacts %s', async (_name, template) => {
      const message = template.replace(/@@/g, CANARY);
      await expect(rejectWith(new Error(`failed ${message}`))).rejects.toMatchObject({ status: 503 });
      expect(logged()).not.toContain(CANARY);
    });

    it('still returns 503 for a null-prototype cause', async () => {
      await expect(rejectWith(Object.create(null))).rejects.toMatchObject({ status: 503, response: { code: 'MCP_AUTH_UNAVAILABLE' } });
    });

    it('still returns 503 when code and cause getters throw', async () => {
      const hostile = Object.defineProperties(new Error('x'), {
        code: { get() { throw new Error('boom'); } },
        cause: { get() { throw new Error('boom'); } },
      });
      await expect(rejectWith(hostile)).rejects.toMatchObject({ status: 503, response: { code: 'MCP_AUTH_UNAVAILABLE' } });
    });

    it('still returns 503 for a throwing Proxy cause', async () => {
      const proxy = new Proxy({}, { get() { throw new Error('boom'); }, has() { throw new Error('boom'); } });
      await expect(rejectWith(proxy)).rejects.toMatchObject({ status: 503, response: { code: 'MCP_AUTH_UNAVAILABLE' } });
    });

    it('still returns 503 when the logger throws', async () => {
      log.mockImplementation(() => { throw new Error('sink down'); });
      await expect(rejectWith(new Error('db'))).rejects.toMatchObject({ status: 503, response: { code: 'MCP_AUTH_UNAVAILABLE' } });
    });

    it.each([
      ['apikey', `apikey=${CANARY}`],
      ['api-key', `api-key: ${CANARY}`],
      ['x-api-key', `x-api-key=${CANARY}`],
      ['json api_key', `{"api_key":"${CANARY}"}`],
      ['env _KEY', `SUPABASE_ANON_KEY=${CANARY}`],
      ['service_role', `service_role=${CANARY}`],
      ['SERVICE_ROLE env', `SUPABASE_SERVICE_ROLE_KEY=${CANARY}`],
      ['sb_secret token', `leaked sb_secret_${CANARY} here`],
      ['sbp token', `leaked sbp_${CANARY} here`],
      ['userinfo with slash and at', `postgresql://postgres:p@ss/${CANARY}@host:5432/db`],
    ])('redacts %s', async (_name, message) => {
      await expect(rejectWith(new Error(`failed ${message}`))).rejects.toMatchObject({ status: 503 });
      expect(logged()).not.toContain(CANARY);
      if (_name === 'userinfo with slash and at') expect(logged()).not.toContain('ss/');
    });

    it.each([
      // Pretty-printed JSON / util.inspect values span several lines.
      ['multi-line inspected object under a key', `{\n  token: {\n    a: '@@1',\n    b: '@@2'\n  }\n}`],
      ['multi-line inspected set-cookie array', `{\n  'set-cookie': [\n    'a=@@1; Path=/',\n    'b=@@2'\n  ]\n}`],
      ['multi-line pretty JSON token array', `{\n  "token": [\n    "@@1",\n    "@@2"\n  ]\n}`],
      ['multi-line cookie object', `cookie: {\n  sid: '@@1'\n}`],
      ['multi-line credentials object', `{\n  "credentials": {\n    "user": "@@1",\n    "pass": "@@2"\n  }\n}`],
      ['unterminated quote across lines', `token: "@@1\n@@2`],
      // Residual value and key forms.
      ['unquoted value with spaces', `password: @@1 @@2`],
      ['unquoted value with semicolon', `token=@@1;@@2`],
      ['backtick-quoted value', 'token: `@@1 @@2`'],
      ['curly-quoted value', `token: \u201c@@1 @@2\u201d`],
      ['chars glued after closing quote', `token="@@1"@@2`],
      ['backtick-quoted key', '`token`: @@1'],
      ['curly-quoted key', `\u201ctoken\u201d: @@1`],
      ['passwd key', `passwd=@@1`],
      ['pwd key', `pwd: @@1`],
      // Only compound session keys are secrets; plain "session" is prose.
      ['session_id key', `session_id=@@1`],
      ['session-token key', `session-token: @@1`],
      ['sessionid key', `sessionid=@@1`],
      ['session_key key', `session_key=@@1`],
      ['session_secret key', `session_secret=@@1`],
      ['sessionToken key', `{"sessionToken":"@@1"}`],
      ['credential key', `credential: @@1`],
      ['credentials env key', `DB_CREDENTIALS=@@1`],
      // Whitespace inside URL userinfo.
      ['userinfo with whitespace', `postgres://admin:my @@1 pass@db.internal:5432/app`],
      // A URL earlier on the line must not swallow the key of a secret containing "@".
      ['url then password with at', `connecting to https://api.test with password=p@ss@@1`],
      ['url then JSON token with at', `GET https://h/v1 failed: {"token":"ab@@@1"}`],
      ['url then secret with at', `redis://cache:6379 auth failed, secret: x@@@1`],
      ['userinfo url then api_key with at', `postgres://u:p@db/app ok; api_key=k@@@1`],
      ['repro 1', 'connecting to https://api.test with password=p@ssS3CR3T'],
      ['repro 2', 'GET https://h/v1 failed: {"token":"ab@S3CR3T"}'],
      ['repro 3', 'redis://cache:6379 auth failed, secret: x@S3CR3T'],
      ['repro 4', 'postgres://u:p@db/app ok; api_key=k@S3CR3T'],
      // A sensitive key inside URL userinfo must not leak the userinfo before it.
      ['key after comma in userinfo', 'postgres://admin:S3CR3T,token=x@db/app'],
      ['key glued in userinfo', 'postgres://admin:S3CR3Tpassword=x@db'],
      ['query token with at, no path', 'https://h?token=x@S3CR3T'],
      // A bare session key with a token-like value.
      ['session= token-like value', 'session=S3CR3Tab12cd34ef56'],
      ['session: token-like value', 'session: S3CR3T0123456789abcdef'],
      ['JSON session token-like value', '{"session":"S3CR3T0123456789abcdef"}'],
      ['session: JWT value', 'Session: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTM0NSM1QifQ.S3CR3Tsig'],
      // Escaped JSON keys and PEM blocks.
      ['escaped JSON token', `{\\"token\\":\\"@@1\\"}`],
      ['escaped JSON password with spaces', `{\\"user\\":\\"bob\\",\\"password\\":\\"@@1 @@2\\"}`],
      ['PEM private key block', `-----BEGIN PRIVATE KEY-----\n@@1\n@@2\n-----END PRIVATE KEY-----`],
      ['PEM RSA private key block', `load -----BEGIN RSA PRIVATE KEY-----\n@@1\n-----END RSA PRIVATE KEY----- done`],
      ['unterminated PEM block', `-----BEGIN EC PRIVATE KEY-----\n@@1\n@@2`],
    ])('redacts residual form: %s', async (_name, template) => {
      const message = template.replace(/@@/g, CANARY);
      await expect(rejectWith(new Error(`failed ${message}`))).rejects.toMatchObject({ status: 503 });
      expect(logged()).not.toContain(CANARY);
      expect(logged()).not.toContain('S3CR3T');
    });

    it.each([
      ['driver error', 'connect ECONNREFUSED 127.0.0.1:5432 (timeout after 30s); retry 2/3', 'connect ECONNREFUSED 127.0.0.1:5432 (timeout after 30s); retry 2/3'],
      ['multi-line prisma error', "Invalid `prisma.user.findUnique()` invocation:\n\nCan't reach database server at `db.internal:5432`", "Invalid `prisma.user.findUnique()` invocation: Can't reach database server at `db.internal:5432`"],
      ['plain url without userinfo', 'request to https://api.example.test/v1/users?page=2 failed with 502', 'request to https://api.example.test/v1/users?page=2 failed with 502'],
      // No over-redaction.
      ['already redacted value keeps following lines', 'auth failed token: eyJhbGc.eyJzdWI.sig\nretry 2/3', 'auth failed token: [REDACTED] retry 2/3'],
      ['email after a url keeps the host', 'https://api.x.test/v1 failed; contact ops@x.test', 'https://api.x.test/v1 failed; contact [REDACTED]'],
      ['plain session prose', 'Session: expired, please sign in again', 'Session: expired, please sign in again'],
      // Host:port followed by prose with an e-mail is not userinfo.
      ['host:port then e-mail', 'fetch https://h:8080 failed for bob@corp.test', 'fetch https://h:8080 failed for [REDACTED]'],
      ['host:port then e-mail after semicolon', 'redis://cache:6379 refused; mail admin@x.test', 'redis://cache:6379 refused; mail [REDACTED]'],
      ['session prose with a duration', 'Session: expired after 30 minutes', 'Session: expired after 30 minutes'],
      ['text after a PEM block', 'key load failed: -----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY----- retry 2/3', 'key load failed: [REDACTED_PEM] retry 2/3'],
    ])('preserves non-secret text: %s', async (_name, message, expected) => {
      await expect(rejectWith(new Error(message))).rejects.toMatchObject({ status: 503 });
      expect(log.mock.calls[0][0].error.message).toBe(expected);
    });

    it.each([
      ['brace after key, repeated', 'token:{'.repeat(150000)],
      ['open quotes after key, repeated', 'token:"'.repeat(150000)],
      ['schemes without at, repeated', 'a://b '.repeat(180000)],
      ['dash-joined words, no key', 'a-'.repeat(524288)],
      ['key-like words without separator', 'x_token_'.repeat(131072)],
      ['dash-joined key-like words', 'x-token-'.repeat(131072)],
      ['newline-separated keys', 'cookie:[\n'.repeat(116508)],
    ])('stays bounded on a 1MiB adversarial input: %s (the cost does not grow with the input, CPU-time ratio)', async (name, message) => {
      expect(message.length).toBeGreaterThanOrEqual(1024 * 1024 - 16);
      const { ms } = await timeMsAsync(() => expect(rejectWith(new Error(message))).rejects.toMatchObject({ status: 503 }));
      recordMetric(`mcp-delegation.reporter.1mib.${name}`, ms, 'ms', { context: { chars: message.length } });
      expect(log.mock.calls[0][0].error.message.length).toBeLessThanOrEqual(500);
      // the reporter the service calls, on 16x the input: bounded (truncated first) about 1x, linear about 16x
      const small = new Error(message.slice(0, 64 * 1024));
      const large = new Error(message);
      const scaling = measureScaling(
        () => mcpAuthUnavailable('mcp_delegation.require_active_grant', small),
        () => mcpAuthUnavailable('mcp_delegation.require_active_grant', large),
        { maxRatio: 8 },
      );
      recordScaling(`mcp-delegation.reporter.1mib-vs-64kib.${name}`, scaling, { chars: message.length });
      expect(scaling.ratio).toBeLessThan(8);
    });
  });
});
