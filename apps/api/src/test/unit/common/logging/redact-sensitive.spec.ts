import { Controller, Delete, Get, HttpException, Module, Param, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';
import { LoggingInterceptor } from '../../../../common/logging/logging.interceptor.js';
import { ErrorLoggingFilter } from '../../../../common/logging/error-logging.filter.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { loggerConfig } from '../../../../common/logging/logger.module.js';
import { measureScaling, recordScaling } from '../../../test-metrics.js';

const canary = 'oauth-secret-canary-DO-NOT-LOG';
@Controller('oauth/v2/interactions')
class ProbeController {
  @Post(':uid/:status')
  fail(@Param('status') value: string) {
    const status = Number(value);
    if (status === 500) throw new Error(`upstream HTML contains ${canary}`);
    const code = status === 401 ? 'MCP_GRANT_INVALID' : status === 403 ? 'MCP_FORBIDDEN' : 'MCP_AUTH_UNAVAILABLE';
    throw new HttpException({ code, message: 'Controlled authentication failure' }, status);
  }
}
@Module({ controllers: [ProbeController] })
class ProbeModule {}

describe('authentication boundary secret isolation', () => {
  test('redacts structured secrets, encoded URLs/forms, errors, arrays and cycles without mutating input', () => {
    const { redactSensitive } = require('../../../../common/logging/redact-sensitive.js');
    const value: Record<string, unknown> = {
      safe: 'correlation-123',
      nested: [{ accessToken: canary, refresh_token: canary, 'Proxy-Authorization': canary, csrfToken: canary }],
      headers: { authorization: `Bearer ${canary}`, cookie: canary, 'set-cookie': canary },
      url: `https://example.invalid/token?code=${canary}&code_verifier=${canary}`,
      form: `client_secret=${canary}&refresh_token=${canary}`,
      error: new Error(`unstructured upstream error ${canary}`),
    };
    value.cycle = value;
    const encoded = JSON.stringify(redactSensitive(value));
    expect(encoded).not.toContain(canary);
    expect(encoded).toContain('correlation-123');
    expect(value.headers).toEqual({ authorization: `Bearer ${canary}`, cookie: canary, 'set-cookie': canary });
    let deep: unknown = { token: canary };
    for (let i = 0; i < 100; i++) deep = { nested: deep };
    expect(JSON.stringify(redactSensitive(deep))).not.toContain(canary);
  });

  test('redacts the password fields of the change and reset bodies (ALY-94)', () => {
    const { redactSensitive } = require('../../../../common/logging/redact-sensitive.js');
    const encoded = JSON.stringify(redactSensitive({ newPassword: canary, currentPassword: canary, form: `newPassword=${canary}&currentPassword=${canary}` }));
    expect(encoded).not.toContain(canary);
  });

  test('HTTP serializer never emits OAuth query credentials or interaction identifiers', () => {
    const encoded = JSON.stringify(loggerConfig.pinoHttp.serializers.req({ method: 'POST', url: `/oauth/v2/interactions/${canary}/decision?code=${canary}`, correlationId: 'safe-correlation' }));
    expect(encoded).not.toContain(canary);
    expect(encoded).toContain('safe-correlation');
  });

  test('real Nest HTTP sinks preserve 401/403/503 while never logging request or upstream secrets', async () => {
    const sink = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const filter of [new ErrorLoggingFilter(), new GlobalExceptionsFilter()]) {
        const app = await NestFactory.create(ProbeModule, { logger: false });
        app.useGlobalInterceptors(new LoggingInterceptor());
        app.useGlobalFilters(filter);
        await app.init();
        try {
          for (const [status, code] of [[401, 'MCP_GRANT_INVALID'], [403, 'MCP_FORBIDDEN'], [503, 'MCP_AUTH_UNAVAILABLE']] as const) {
            const response = await request(app.getHttpServer()).post(`/oauth/v2/interactions/${canary}/${status}?code=${canary}`)
              .set('Authorization', `Bearer ${canary}`).set('Cookie', `interaction=${canary}`)
              .send({ nested: [{ codeVerifier: canary, client_secret: canary }] });
            expect(response.status).toBe(status);
            expect(response.body.error).toMatchObject({ statusCode: status, message: { code } });
          }
          const response = await request(app.getHttpServer()).post(`/oauth/v2/interactions/${canary}/500`).type('form').send({ refresh_token: canary });
          expect(response.status).toBe(500);
          expect(JSON.stringify(response.body)).not.toContain(canary);
          expect(JSON.stringify(sink.mock.calls)).not.toContain(canary);
        } finally { await app.close(); }
      }
    } finally { sink.mockRestore(); }
  });
});

const repoCanary = 'ghp_REPO_URL_CANARY_DO_NOT_LOG';
@Controller('api/project-apps')
class ResolveProbeController {
  @Post('resolve')
  fail() {
    throw new HttpException({ code: 'INVALID_REPOSITORY_URL', message: 'not a repository URL' }, 400);
  }
}
@Module({ controllers: [ResolveProbeController] })
class ResolveProbeModule {}

describe('repository_url redaction (ALY-15 AC-21)', () => {
  test('redacts repository_url values of any form, nested or top-level', () => {
    const { redactSensitive } = require('../../../../common/logging/redact-sensitive.js');
    const forms = [
      `ssh://git:${repoCanary}@github.com/org/repo.git`,
      `git@github.com:org/${repoCanary}.git`,
      `https://github.com/org/repo?x=${repoCanary}`,
      `not a url ${repoCanary}`,
    ];
    for (const form of forms) {
      expect(JSON.stringify(redactSensitive({ repository_url: form }))).not.toContain(repoCanary);
      expect(JSON.stringify(redactSensitive({ apps: [{ repositoryUrl: form }] }))).not.toContain(repoCanary);
    }
    expect(redactSensitive({ repository_url: 'x', name: 'api' })).toEqual({ repository_url: '[REDACTED]', name: 'api' });
  });

  test('the HTTP logging sinks never log the resolve body on a 400', async () => {
    const sink = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const filter of [new ErrorLoggingFilter(), new GlobalExceptionsFilter()]) {
        const app = await NestFactory.create(ResolveProbeModule, { logger: false });
        app.useGlobalInterceptors(new LoggingInterceptor());
        app.useGlobalFilters(filter);
        await app.init();
        try {
          const response = await request(app.getHttpServer()).post('/api/project-apps/resolve')
            .send({ repository_url: `ssh://git:${repoCanary}@github.com/org/repo.git` });
          expect(response.status).toBe(400);
          expect(JSON.stringify(response.body)).not.toContain(repoCanary);
          expect(sink).toHaveBeenCalled();
          expect(JSON.stringify(sink.mock.calls)).not.toContain(repoCanary);
        } finally { await app.close(); }
      }
    } finally { sink.mockRestore(); }
  });
});

describe('redactSensitive characterization (ALY-21 AC-03)', () => {
  const { redactSensitive } = require('../../../../common/logging/redact-sensitive.js');

  test.each([
    ['form with sensitive keys', 'client_secret=s1&refresh_token=r1', 'client_secret=%5BREDACTED%5D&refresh_token=%5BREDACTED%5D'],
    ['form with only non-sensitive keys', 'a=1&b=2', 'a=1&b=2'],
    ['form with encoded and invalid escapes', 'a=b%20c+d&x=%zz', 'a=b+c+d&x=%25zz'],
    ['form with empty pair and bare key', 'x=1&&y', 'x=1&y='],
    ['form with empty value', 'x=', 'x='],
    ['string with inner whitespace', 'name=x y', 'name=x y'],
    ['string starting with =', '=a&b=c', '=a&b=c'],
    ['string starting with = that a form round-trip would change', '=a%20b', '=a%20b'],
    ['value containing a tab', 'a=b\tc', 'a=b\tc'],
    ['value containing a newline', 'a=b\nc', 'a=b\nc'],
    ['sensitive value containing =', 'token=a=b', 'token=%5BREDACTED%5D'],
    ['non-sensitive value containing =', 'a=b=c', 'a=b%3Dc'],
    ['trailing &', 'a=1&', 'a=1'],
    ['trailing & after a sensitive key', 'a=1&token=t&', 'a=1&token=%5BREDACTED%5D'],
    ['first key containing &', 'a&b=c', 'a&b=c'],
    ['whitespace only', '   ', '   '],
    ['leading whitespace', ' a=b', ' a=b'],
    ['absolute URL with userinfo, query and hash', 'https://u:p@h.invalid/p?code=c&x=1#f', 'https://h.invalid/p?code=%5BREDACTED%5D&x=1'],
    ['absolute path with query', '/oauth/x?token=t&ok=1', '/oauth/x?token=%5BREDACTED%5D&ok=1'],
  ])('%s', (_name, input, expected) => {
    expect(redactSensitive(input)).toBe(expected);
  });

  test('nested objects, arrays, errors and cycles', () => {
    const value: Record<string, unknown> = { a: [1, { token: 't', s: 'k=v' }], e: new Error('x') };
    value.self = value;
    expect(redactSensitive(value)).toEqual({ a: [1, { token: '[REDACTED]', s: 'k=v' }], e: { category: 'Error' }, self: '[Circular]' });
  });
});

describe('characterization (ALY-30.1)', () => {
  const { redactSensitive } = require('../../../../common/logging/redact-sensitive.js');

  test.each([
    ['mytoken=abc', 'mytoken=abc'],
    ['tokens=5', 'tokens=5'],
    ['x_tokens=1', 'x_tokens=1'],
    ['token2=x', 'token2=x'],
    ['the token is abc', 'the token is abc'],
    ['password', 'password'],
    ['code: 200', 'code: 200'],
    ['a == b', 'a == b'],
    ['name=José&x=1', 'name=Jos%C3%A9&x=1'],
    ['https://example.invalid/a?x=1', 'https://example.invalid/a?x=1'],
  ])('AC-05 string with no sensitive pair %j', (input, expected) => {
    expect(redactSensitive(input)).toBe(expected);
  });

  test.each([
    ['client_secret and refresh_token only', 'client_secret=s&refresh_token=r', 'client_secret=%5BREDACTED%5D&refresh_token=%5BREDACTED%5D'],
    ['sensitive mixed with non-sensitive', 'grant_type=refresh_token&refresh_token=r&client_id=c', 'grant_type=refresh_token&refresh_token=%5BREDACTED%5D&client_id=c'],
    ['only non-sensitive keys', 'client_id=c&scope=read', 'client_id=c&scope=read'],
    ['URL with userinfo and sensitive query', 'https://user:pw@example.invalid/a?token=x&y=1#frag', 'https://example.invalid/a?token=%5BREDACTED%5D&y=1'],
    ['URL with userinfo only', 'http://user:pw@example.invalid/a', 'http://example.invalid/a'],
    ['absolute path with sensitive query', '/foo?token=x', '/foo?token=%5BREDACTED%5D'],
    ['absolute path without query', '/foo/bar', '/foo/bar'],
  ])('AC-06 %s', (_name, input, expected) => {
    expect(redactSensitive(input)).toBe(expected);
  });

  test('AC-06 nested objects and arrays', () => {
    expect(redactSensitive({ a: { b: [{ password: 'p', ok: 'v' }, 'client_secret=s', 3, null] }, url: 'https://u:p@h.invalid/x?code=c' }))
      .toEqual({ a: { b: [{ password: '[REDACTED]', ok: 'v' }, 'client_secret=%5BREDACTED%5D', 3, null] }, url: 'https://h.invalid/x?code=%5BREDACTED%5D' });
    expect(redactSensitive(['a=1', { token: 't' }, ['x']])).toEqual(['a=1', { token: '[REDACTED]' }, ['x']]);
  });

  test('AC-06 Error instances and cycles', () => {
    expect(redactSensitive(new Error('secret'))).toEqual({ category: 'Error' });
    expect(redactSensitive(new HttpException('secret', 400))).toEqual({ category: 'HttpException' });
    const list: unknown[] = ['k=v'];
    list.push(list);
    expect(redactSensitive(list)).toEqual(['k=v', '[Circular]']);
    const obj: Record<string, unknown> = { a: 1 };
    obj.me = obj;
    expect(redactSensitive(obj)).toEqual({ a: 1, me: '[Circular]' });
  });
});

describe('ALY-30.2 sensitive pairs anywhere in a string', () => {
  const { redactSensitive } = require('../../../../common/logging/redact-sensitive.js');

  test('AC-01 redacts the value of a pair followed by free text', () => {
    expect(redactSensitive('token=abc def')).toBe('token=[REDACTED] def');
  });

  test.each([
    ['=a&token=t', '=a&token=[REDACTED]', ['t'], ['=a&']],
    ['x&token=t', 'x&token=[REDACTED]', ['t'], ['x&']],
    ['retry failed: Access_Token=abc next', 'retry failed: Access_Token=[REDACTED] next', ['abc'], ['next', 'failed']],
    ['a=1;password=p2;b=2', 'a=1%3Bpassword%3D%5BREDACTED%5D%3Bb%3D2', ['p2'], []],
    ['/foo token=abc', '/foo%20token=[REDACTED]', ['abc'], ['/foo']],
    ['GET /cb?code=c1&state=s failed', 'GET /cb?code=[REDACTED]&state=s failed', ['c1'], ['state=s', 'failed']],
  ])('AC-02 %j', (input, expected, secrets, kept) => {
    const output = redactSensitive(input) as string;
    expect(output).toBe(expected);
    const stripped = output.replace(/\[REDACTED\]|%5BREDACTED%5D/g, '');
    for (const secret of secrets) expect(stripped.split(/[^A-Za-z0-9]/)).not.toContain(secret);
    for (const text of kept) expect(output).toContain(text);
  });

  test.each([
    ['token="abc def" next', 'token="[REDACTED]" next'],
    ["login password='p w' ok", "login password='[REDACTED]' ok"],
    ['ctx secret="unterminated value', 'ctx secret="[REDACTED]'],
  ])('AC-03 quoted values %j', (input, expected) => {
    expect(redactSensitive(input)).toBe(expected);
  });

  test('AC-04 free text inside an object field', () => {
    expect(redactSensitive({ message: 'retry with client_secret=s3 later' })).toEqual({ message: 'retry with client_secret=[REDACTED] later' });
  });

  test('BR-01/BR-02 boundaries: embedded keys stay, empty value stays, ; and & end values', () => {
    expect(redactSensitive('see mytoken=abc and x-token=1')).toBe('see mytoken=abc and x-token=[REDACTED]');
    expect(redactSensitive('a token= b')).toBe('a token= b');
    expect(redactSensitive('see (token=abc) ok')).toBe('see (token=[REDACTED] ok');
  });

  test.each([
    ['log authorization=Bearer abc.def ok', 'log authorization=[REDACTED]'],
    ['Proxy-Authorization=Basic dXNlcjpwdw== tail\nnext=1', 'Proxy-Authorization=[REDACTED]\nnext=1'],
    ['log cookie=a=b; c=d', 'log cookie=[REDACTED]'],
    ['set-cookie=sid=1; Path=/; HttpOnly\r\nok', 'set-cookie=[REDACTED]\r\nok'],
    ['x SET_COOKIE=a b;c', 'x SET_COOKIE=[REDACTED]'],
  ])('ALY-91 AC-01/AC-02 line values %j', (input, expected) => {
    expect(redactSensitive(input)).toBe(expected);
  });

  test.each([
    ['db_password=hunter2 ok', 'db_password=[REDACTED] ok'],
    ['log id_token=abc&x=1', 'log id_token=[REDACTED]&x=1'],
    ['x-api-key=k1 next', 'x-api-key=[REDACTED] next'],
    ['log client_secret_key=k1;z', 'log client_secret_key=[REDACTED];z'],
    ['PRIVATE-KEY=k1 ok', 'PRIVATE-KEY=[REDACTED] ok'],
    ['log my_apikey=k1', 'log my_apikey=[REDACTED]'],
  ])('ALY-91 AC-03 compound keys %j', (input, expected) => {
    expect(redactSensitive(input)).toBe(expected);
  });

  test.each([
    'monkey=1 tokens=5 passwords=2 keyboard=3',
    'turkey=1 my_monkey=2 some_key=3 the_secrets=4 a_tokens=5',
    'plain prose about tokens, a password policy and the key idea',
    'authorizations=a cookies=b',
  ])('ALY-91 AC-03 over-redaction guard %j', (input) => {
    expect(redactSensitive(input)).toBe(input);
  });

  test('ALY-91 AC-03 compound keys in objects, URLs and forms', () => {
    expect(redactSensitive({ db_password: 'p', 'x-api-key': 'k', monkey: 'm' })).toEqual({ db_password: '[REDACTED]', 'x-api-key': '[REDACTED]', monkey: 'm' });
    expect(redactSensitive('https://h.invalid/p?id_token=abc&monkey=1')).toBe('https://h.invalid/p?id_token=%5BREDACTED%5D&monkey=1');
  });

  test.each([
    ['token="ab\\"cd ef" next', 'token="[REDACTED]" next'],
    ["password='it\\'s a b' ok", "password='[REDACTED]' ok"],
    ['secret="a\\\\" tail=1', 'secret="[REDACTED]" tail=1'],
    ['log secret="abc\\"', 'log secret="[REDACTED]'],
  ])('ALY-91 AC-04 escaped quotes %j', (input, expected) => {
    expect(redactSensitive(input)).toBe(expected);
  });

  const big = 50_000;
  // each shape is built for a size n so the same shape can be timed at n and at n / 8
  const shapes: Array<[string, (n: number) => string]> = [
    ['key, =, long & run, whitespace', (n) => 'a=' + '&'.repeat(n) + ' '],
    ['sensitive key, =, long & run, whitespace', (n) => 'token=' + '&'.repeat(n) + ' '],
    ['long key-char run without =', (n) => 'a'.repeat(n)],
    ['long key-char run with - and _ without =', (n) => 'to_ken-'.repeat(Math.floor(n / 7) + 1)],
    ['token= repeated', (n) => 'token='.repeat(Math.floor(n / 6) + 1)],
    ['= repeated', (n) => '='.repeat(n)],
    ['a= repeated', (n) => 'a='.repeat(Math.floor(n / 2))],
    ['unclosed " after token=', (n) => 'token="' + 'a b '.repeat(Math.floor(n / 4))],
    ['token= repeated with spaces', (n) => 'token= '.repeat(Math.floor(n / 7) + 1)],
    ['authorization= repeated', (n) => 'authorization='.repeat(Math.floor(n / 14) + 1)],
    ['cookie= with long line value', (n) => 'cookie=' + 'a=b; '.repeat(Math.floor(n / 5))],
    ['compound key db_password= repeated', (n) => 'db_password='.repeat(Math.floor(n / 12) + 1)],
    ['long a_ run before =', (n) => 'a_'.repeat(Math.floor(n / 2)) + 'password='],
    ['unclosed " with escapes after token=', (n) => 'token="' + 'a\\" '.repeat(Math.floor(n / 4))],
  ];
  test.each(shapes)('AC-07 / NFR-01 %s (>= 50,000 chars) runs in linear time (8x the input, CPU-time ratio)', (name, build) => {
    const input = build(big);
    expect(input.length).toBeGreaterThanOrEqual(big);
    const smaller = build(Math.floor(big / 8));
    const scaling = measureScaling(() => redactSensitive(smaller), () => redactSensitive(input), { maxRatio: 32 });
    recordScaling(`logging.redact-sensitive.pairs.${name}`, scaling, { chars: input.length });
    // linear at most about 8x; a super-linear scan is far above (quadratic about 64x)
    expect(scaling.ratio).toBeLessThan(32);
  });
});

describe('form detection runs in linear time (ALY-21)', () => {
  const { redactSensitive } = require('../../../../common/logging/redact-sensitive.js');

  const adversarial = (ampersands: number) => 'a=' + '&'.repeat(ampersands) + ' ';

  test.each([
    ['ALY-21 AC-02 returns a short', 27],
    ['ALY-21 AC-01 returns a 10,000-&', 10_000],
  ])('%s adversarial key=&...& input unchanged, in linear time (8x the input, CPU-time ratio)', (_name, ampersands) => {
    const input = adversarial(ampersands);
    expect(redactSensitive(input)).toBe(input);
    const eighth = Math.floor(ampersands / 8);
    const smaller = adversarial(eighth);
    const scaling = measureScaling(() => redactSensitive(smaller), () => redactSensitive(input), { maxRatio: 32 });
    recordScaling(`logging.redact-sensitive.form.${ampersands}-vs-${eighth}-ampersands`, scaling, { chars: input.length });
    // linear at most about 8x; the super-linear form match ALY-21 removed is far above (quadratic about 64x)
    expect(scaling.ratio).toBeLessThan(32);
  });
});

describe('hook pairing secrets (ALY-193 D-29, NFR-02)', () => {
  const { redactSensitive } = require('../../../../common/logging/redact-sensitive.js');
  const canary = 'hook-canary-DO-NOT-LOG';

  test.each(['pairingCode', 'pairing_code', 'pairing-code', 'PAIRINGCODE', 'verifier', 'Verifier', 'challenge', 'CHALLENGE'])(
    'redacts the %s key in objects and key=value text',
    (key) => {
      const encoded = JSON.stringify(redactSensitive({ body: { [key]: canary, deviceName: 'laptop-1' }, text: `${key}=${canary}` }));
      expect(encoded).not.toContain(canary);
      expect(encoded).toContain('laptop-1');
    },
  );

  test('keeps unrelated keys that merely contain the words', () => {
    expect(redactSensitive({ challengeCount: 2, verifiers_total: 3 })).toEqual({ challengeCount: 2, verifiers_total: 3 });
  });
});

describe('auth bridge redaction keys (ALY-225 AC-20, BR-08)', () => {
  const { redactSensitive } = require('../../../../common/logging/redact-sensitive.js');
  const canary = 'auth-canary-DO-NOT-LOG';

  test.each([
    'linkToken', 'link_token', 'inviteLinkToken', 'invite_link_token', 'joinPass', 'join_pass', 'mfaTicket', 'x-mfa-ticket', 'X-MFA-Ticket', 'ticket', 'actionLink', 'action_link',
    'hashedToken', 'hashed_token', 'codeVerifier', 'code_verifier', 'email', 'Email', 'to', 'ob_state',
  ])('redacts the %s key in objects and key=value text', (key) => {
    const encoded = JSON.stringify(redactSensitive({ body: { [key]: canary, tenantId: 't-1' }, text: `${key}=${canary}` }));
    expect(encoded).not.toContain(canary);
    expect(encoded).toContain('t-1');
  });

  test('keeps unrelated keys that merely contain the words', () => {
    expect(redactSensitive({ emailCount: 2, tickets_total: 3, toggle: true })).toEqual({ emailCount: 2, tickets_total: 3, toggle: true });
  });
});

describe('edge proxy secret header (ALY-200 AC-03)', () => {
  const { redactSensitive } = require('../../../../common/logging/redact-sensitive.js');
  const canary = 'edge-canary-DO-NOT-LOG';

  test.each(['X-Allye-Edge-Auth', 'x-allye-edge-auth', 'x_allye_edge_auth', 'xAllyeEdgeAuth', 'xalleyedgeauth'])(
    'redacts the %s key in objects and key=value text',
    (key) => {
      const encoded = JSON.stringify(redactSensitive({ headers: { [key]: canary, host: 'api.test' }, text: `${key}=${canary}` }));
      expect(encoded).not.toContain(canary);
      expect(encoded).toContain('api.test');
    },
  );
});

describe('live request routes: body capture off (ALY-268.7 D-18, AC-24)', () => {
  const textCanary = 'live-request-text-canary-DO-NOT-LOG';
  const nonceCanary = 'live-request-nonce-canary-DO-NOT-LOG';
  const id = '55555555-5555-4555-8555-555555555555';

  @Controller('api/live/requests')
  class LiveRequestsProbe {
    @Post() open() { throw new HttpException({ code: 'invalid_request', message: 'bad' }, 400); }
    @Get(':id/wait') wait(@Param('id') _id: string) { throw new HttpException({ code: 'not_found', message: 'nope' }, 404); }
    @Post(':id/ack') ack(@Param('id') _id: string) { throw new Error(`boom ${textCanary}`); }
    @Post(':id/cancel') cancel(@Param('id') _id: string) { throw new HttpException({ code: 'conflict', message: 'x' }, 409); }
    @Post(':id/decision') decision(@Param('id') _id: string) { throw new HttpException({ code: 'nonce_mismatch', message: 'x' }, 403); }
  }
  @Module({ controllers: [LiveRequestsProbe] })
  class LiveRequestsProbeModule {}

  test('requestLogDetails prints the body size only: no body, params or query', () => {
    const { requestLogDetails } = require('../../../../common/logging/redact-sensitive.js');
    for (const url of ['/api/live/requests', `/api/live/requests/${id}/decision`, `/live/requests/${id}/wait`, `/api/live/requests/${id}/ack?x=${textCanary}`]) {
      const out = requestLogDetails({ url, params: { id, other: textCanary }, query: { q: textCanary }, body: { phrase: textCanary } }, url.split('?')[0], 42);
      expect(out).toEqual({ bodyBytes: 42 });
    }
    // the neighbours keep their own shapes
    expect(requestLogDetails({ url: '/api/projects', params: { a: 'b' }, query: {} }, '/api/projects', 1)).toHaveProperty('params');
  });

  test('isLiveRequestsRequest matches the segment only (absolute-form, api prefix), not look-alikes', () => {
    const { isLiveRequestsRequest } = require('../../../../common/logging/redact-sensitive.js');
    expect(isLiveRequestsRequest({ url: '/api/live/requests/x/wait' })).toBe(true);
    expect(isLiveRequestsRequest({ url: 'http://h/api/live/requests?x=1' })).toBe(true);
    expect(isLiveRequestsRequest({ url: '/api/live/requests-other' })).toBe(false);
    expect(isLiveRequestsRequest({ url: '/api/live' })).toBe(false);
    expect(isLiveRequestsRequest({ url: '/api/runs/live/requests' })).toBe(false);
  });

  test('an unmatched live requests path never echoes the raw path', () => {
    const { safeRequestPath } = require('../../../../common/logging/redact-sensitive.js');
    expect(safeRequestPath({ url: `/api/live/requests/${textCanary}/zzz` })).toBe('/api/live/requests/[unmatched]');
  });

  // ALY-274.2 AC-16: the same off switch covers /live/push/* (subscription bodies hold endpoints and keys).
  test('push routes: the predicate matches /live/push as a segment (with or without /api), not look-alikes', () => {
    const { isLiveRequestsRequest } = require('../../../../common/logging/redact-sensitive.js');
    expect(isLiveRequestsRequest({ url: '/api/live/push/subscriptions' })).toBe(true);
    expect(isLiveRequestsRequest({ url: '/live/push/vapid-key' })).toBe(true);
    expect(isLiveRequestsRequest({ url: 'http://h/api/live/push/subscriptions?x=1' })).toBe(true);
    expect(isLiveRequestsRequest({ url: '/api/live/push' })).toBe(true);
    expect(isLiveRequestsRequest({ url: '/api/live/push-other' })).toBe(false);
    expect(isLiveRequestsRequest({ url: '/api/live/pushy/subscriptions' })).toBe(false);
    expect(isLiveRequestsRequest({ url: '/api/runs/live/push/subscriptions' })).toBe(false);
  });

  test('push routes: requestLogDetails prints the body size only', () => {
    const { requestLogDetails } = require('../../../../common/logging/redact-sensitive.js');
    for (const url of ['/api/live/push/subscriptions', '/live/push/subscriptions', `/api/live/push/subscriptions?x=${textCanary}`]) {
      const out = requestLogDetails({ url, params: { other: textCanary }, query: { q: textCanary }, body: { endpoint: textCanary } }, url.split('?')[0], 7);
      expect(out).toEqual({ bodyBytes: 7 });
    }
  });

  test('push routes: an unmatched path never echoes the raw path; a matched route keeps its template', () => {
    const { safeRequestPath } = require('../../../../common/logging/redact-sensitive.js');
    expect(safeRequestPath({ url: `/api/live/push/${textCanary}/zzz` })).toBe('/api/live/push/[unmatched]');
    expect(safeRequestPath({ url: '/api/live/push/subscriptions', baseUrl: '/api', route: { path: '/live/push/subscriptions' } })).toBe('/api/live/push/subscriptions');
  });

  test('real Nest sinks never log a push subscription body, endpoint or keys', async () => {
    const endpointCanary = 'https://fcm.googleapis.com/fcm/send/push-endpoint-canary-DO-NOT-LOG';
    @Controller('api/live/push')
    class LivePushProbe {
      @Post('subscriptions') sub() { throw new Error(`boom ${endpointCanary}`); }
      @Delete('subscriptions') unsub() { throw new Error(`boom ${endpointCanary}`); }
    }
    @Module({ controllers: [LivePushProbe] })
    class LivePushProbeModule {}
    const sink = jest.spyOn(console, 'log').mockImplementation(() => {});
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const filter of [new ErrorLoggingFilter(), new GlobalExceptionsFilter()]) {
        const app = await NestFactory.create(LivePushProbeModule, { logger: false });
        app.useGlobalInterceptors(new LoggingInterceptor());
        app.useGlobalFilters(filter);
        await app.init();
        try {
          const http = request(app.getHttpServer());
          const body = { endpoint: endpointCanary, keys: { p256dh: nonceCanary, auth: nonceCanary } };
          await http.post('/api/live/push/subscriptions?e=' + textCanary).send(body);
          await http.delete('/api/live/push/subscriptions').send(body);
          await http.post('/api/live/push/' + textCanary).send(body);
          const logged = JSON.stringify([...sink.mock.calls, ...err.mock.calls]);
          expect(sink).toHaveBeenCalled();
          for (const canary of [endpointCanary, nonceCanary, textCanary]) expect(logged).not.toContain(canary);
        } finally { await app.close(); }
      }
    } finally { sink.mockRestore(); err.mockRestore(); }
  });

  test('real Nest sinks never log the open, decision, wait, ack or cancel body, params or query', async () => {
    const sink = jest.spyOn(console, 'log').mockImplementation(() => {});
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const filter of [new ErrorLoggingFilter(), new GlobalExceptionsFilter()]) {
        const app = await NestFactory.create(LiveRequestsProbeModule, { logger: false });
        app.useGlobalInterceptors(new LoggingInterceptor());
        app.useGlobalFilters(filter);
        await app.init();
        try {
          const http = request(app.getHttpServer());
          const body = { run_id: 'r', phrase: textCanary, questions: [{ question: textCanary }], nonce: nonceCanary, decision: { behavior: 'deny', message: textCanary, answers: [{ other: textCanary }] } };
          await http.post('/api/live/requests').send(body);
          await http.post(`/api/live/requests/${id}/decision`).send(body);
          await http.get(`/api/live/requests/${id}/wait?note=${textCanary}`);
          await http.post(`/api/live/requests/${id}/ack`).send(body);
          await http.post(`/api/live/requests/${id}/cancel`).send(body);
          const logged = JSON.stringify([...sink.mock.calls, ...err.mock.calls]);
          expect(sink).toHaveBeenCalled();
          expect(logged).not.toContain(textCanary);
          expect(logged).not.toContain(nonceCanary);
        } finally { await app.close(); }
      }
    } finally { sink.mockRestore(); err.mockRestore(); }
  });
});
