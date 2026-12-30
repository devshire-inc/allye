import { HttpException, HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { AuthBoundaryError, authUnavailable, mfaCheckUnavailable, refreshUnavailable } from '../../../../common/http/auth-boundary-error.js';

describe('GlobalExceptionsFilter', () => {
  let filter: GlobalExceptionsFilter;
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;
  let mockHost: any;

  beforeEach(() => {
    filter = new GlobalExceptionsFilter();
    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnValue({ json: mockJson });

    mockHost = {
      switchToHttp: () => ({
        getRequest: () => ({
          url: '/api/test',
          requestId: 'req-1',
          correlationId: 'corr-1',
        }),
        getResponse: () => ({
          status: mockStatus,
        }),
      }),
    };
  });

  it('should handle HttpException with correct status', () => {
    const exception = new HttpException('Not Found', HttpStatus.NOT_FOUND);
    filter.catch(exception, mockHost);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          statusCode: HttpStatus.NOT_FOUND,
        }),
      }),
    );
  });

  it.each([
    ['PASSWORD_UPDATE_FAILED', 'We could not update your password. Your link is still valid; try again in a moment.'],
    ['SESSION_END_FAILED', 'Your password was changed, but we could not end every open session. Sign in with the new password and change it again.'],
  ] as const)('keeps the code and text of a 503 %s', (code, message) => {
    filter.catch(new AuthBoundaryError(code), mockHost);

    expect(mockStatus).toHaveBeenCalledWith(503);
    expect(mockJson.mock.calls[0][0].error).toEqual({ statusCode: 503, message: { code, message, retryable: true } });
  });

  it('should handle non-HttpException with 500', () => {
    const exception = new Error('Something broke');
    filter.catch(exception, mockHost);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
  });

  it('should handle unknown exception type with 500', () => {
    filter.catch('string error', mockHost);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
  });

  it('should include request metadata', () => {
    filter.catch(new Error('test'), mockHost);

    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'req-1',
        correlationId: 'corr-1',
        path: '/api/test',
        timestamp: expect.any(String),
      }),
    );
  });

  describe('MCP auth boundary bodies (AC-03)', () => {
    const hostFor = (req: Record<string, unknown>) => ({
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ status: mockStatus }) }),
    });
    let log: jest.SpyInstance;
    beforeEach(() => { log = jest.spyOn(console, 'log').mockImplementation(() => {}); });
    afterEach(() => log.mockRestore());

    it('returns 503 MCP_AUTH_UNAVAILABLE with retryable:true and the incoming request id', () => {
      const req = { method: 'GET', url: '/api/auth/profile', requestId: 'incoming-req-42', correlationId: 'corr-42' };
      filter.catch(new AuthBoundaryError('MCP_AUTH_UNAVAILABLE'), hostFor(req) as any);

      expect(mockStatus).toHaveBeenCalledWith(503);
      const body = mockJson.mock.calls[0][0];
      expect(body.requestId).toBe('incoming-req-42');
      expect(body.error).toEqual({
        statusCode: 503,
        message: { code: 'MCP_AUTH_UNAVAILABLE', message: 'MCP authorization is temporarily unavailable', retryable: true },
      });
    });

    it('returns 429 AUTH_PROVIDER_RATE_LIMITED with the actionable message and retryable:true', () => {
      filter.catch(new AuthBoundaryError('AUTH_PROVIDER_RATE_LIMITED'), hostFor({ url: '/api/auth/login', requestId: 'r' }) as any);
      expect(mockStatus).toHaveBeenCalledWith(429);
      expect(mockJson.mock.calls[0][0].error).toEqual({
        statusCode: 429,
        message: {
          code: 'AUTH_PROVIDER_RATE_LIMITED',
          message: 'Too many attempts from your network. Wait a few minutes and try again.',
          retryable: true,
        },
      });
    });

    it.each([
      ['AUTH_REFRESH_UNAVAILABLE', () => refreshUnavailable(new Error('db down'), 'req-r1'), 'Session refresh is temporarily unavailable'],
      ['AUTH_UNAVAILABLE', () => authUnavailable(new Error('db down'), 'req-r1'), 'Authentication is temporarily unavailable'],
      ['MFA_CHECK_UNAVAILABLE', () => mfaCheckUnavailable(new Error('gotrue down'), 'req-r1'), 'The multi-factor check is temporarily unavailable. Try again shortly.'],
    ])('keeps %s on the 503 body with retryable:true and no token (ALY-278 AC-07/AC-09)', (code, build, message) => {
      const exception = build();
      expect(exception).toBeInstanceOf(AuthBoundaryError);
      filter.catch(exception, hostFor({ url: '/api/auth/refresh-token', requestId: 'req-r1' }) as any);
      expect(mockStatus).toHaveBeenCalledWith(503);
      const body = mockJson.mock.calls[0][0];
      expect(body.error).toEqual({ statusCode: 503, message: { code, message, retryable: true } });
      expect(JSON.stringify(body.error)).not.toMatch(/sign in again|token/i);
    });

    it('logs the refresh 503 at error level with request id, site, class and sanitized cause only (AC-11)', () => {
      log.mockClear();
      const cause = new TypeError('pool timeout password=hunter2 Bearer abc.def.ghi 10.0.0.9');
      refreshUnavailable(cause, 'req-r2');
      mfaCheckUnavailable(new Error('x'), 'req-r3');
      expect(log).toHaveBeenCalledTimes(2);
      const first = log.mock.calls[0][0];
      expect(first).toMatchObject({ level: 'ERROR', requestId: 'req-r2' });
      const text = JSON.stringify(first);
      expect(text).toContain('refresh-token');
      expect(text).toContain('TypeError');
      expect(text).toContain('pool timeout');
      expect(text).not.toContain('hunter2');
      expect(text).not.toContain('abc.def.ghi');
      expect(JSON.stringify(log.mock.calls[1][0])).toContain('refresh-mfa-check');
    });

    it('logs AUTH_UNAVAILABLE exactly once end to end: the factory logs, the filter does not repeat it (ALY-286 AC-09)', () => {
      log.mockClear();
      filter.catch(authUnavailable(new Error('db down'), 'req-a1'), hostFor({ url: '/api/x', requestId: 'req-a1' }) as any);
      expect(mockStatus).toHaveBeenCalledWith(503);
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(log.mock.calls[0][0])).toContain('auth-guard');
    });

    it('still logs the refresh 503 in the filter as before (ALY-278 unchanged)', () => {
      log.mockClear();
      filter.catch(refreshUnavailable(new Error('db down'), 'req-a2'), hostFor({ url: '/api/auth/refresh-token', requestId: 'req-a2' }) as any);
      expect(log).toHaveBeenCalledTimes(2);
    });

    it('keeps other MCP codes without retryable', () => {
      filter.catch(new AuthBoundaryError('MCP_FORBIDDEN'), hostFor({ url: '/api/x', requestId: 'r' }) as any);
      expect(mockJson.mock.calls[0][0].error).toEqual({
        statusCode: 403,
        message: { code: 'MCP_FORBIDDEN', message: 'MCP operation is not authorized' },
      });
    });
  });

  describe('EMBEDDING_UNAVAILABLE (ALY-36.11, AC-15)', () => {
    it('keeps the code on the 503 body with the registry message and retryable:true; no upstream text', () => {
      const exception = new ServiceUnavailableException({
        code: 'EMBEDDING_UNAVAILABLE',
        message: 'memories.embedding_unavailable',
        upstream: 'secret upstream body quoting a memory',
      });
      filter.catch(exception, mockHost);

      expect(mockStatus).toHaveBeenCalledWith(503);
      const body = mockJson.mock.calls[0][0];
      expect(body.error).toEqual({
        statusCode: 503,
        message: {
          code: 'EMBEDDING_UNAVAILABLE',
          message: 'Embedding generation is temporarily unavailable',
          retryable: true,
        },
      });
      expect(JSON.stringify(body)).not.toContain('secret upstream');
    });
  });

  describe('logging of unexpected exceptions', () => {
    const hostWith = (req: Record<string, unknown>) => ({
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ status: mockStatus }) }),
    });
    let log: jest.SpyInstance;
    beforeEach(() => {
      log = jest.spyOn(console, 'log').mockImplementation(() => {});
    });
    afterEach(() => log.mockRestore());

    it('logs a 500 with correlation id, route, user and tenant but keeps the generic body and hides the message', () => {
      const req = {
        method: 'POST',
        url: '/api/tasks/ALY-1.1/complete',
        baseUrl: '/api/tasks',
        route: { path: '/:id/complete' },
        requestId: 'req-9',
        correlationId: 'corr-9',
        user: { userId: 'user-9', tenantId: 'tenant-9', teamId: 'team-9' },
      };
      filter.catch(new TypeError('secret-db-detail'), hostWith(req) as any);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith(
        expect.objectContaining({ error: { statusCode: 500, message: { message: 'Internal Server Error', error: 'Internal Server Error', statusCode: 500 } } }),
      );
      expect(log).toHaveBeenCalledTimes(1);
      const entry = log.mock.calls[0][0];
      expect(entry).toMatchObject({
        level: 'ERROR',
        correlationId: 'corr-9',
        requestId: 'req-9',
        request: { method: 'POST', url: '/api/tasks/:id/complete' },
        user: { id: 'user-9', tenantId: 'tenant-9' },
        tenant: { id: 'tenant-9' },
        error: { name: 'TypeError', status: 500 },
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain('secret-db-detail');
    });

    it('does not log known 4xx errors', () => {
      filter.catch(new HttpException({ code: 'TASK_NOT_FOUND', message: 'task X not found' }, 404), hostWith({ url: '/api/tasks/X' }) as any);
      expect(log).not.toHaveBeenCalled();
      expect(mockJson).toHaveBeenCalledWith(
        expect.objectContaining({ error: { statusCode: 404, message: { code: 'TASK_NOT_FOUND', message: 'task X not found' } } }),
      );
    });
  });
});

describe('GlobalExceptionsFilter response headers (ALY-37.5 AC-10)', () => {
  const host = (res: any) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ url: '/api/x', requestId: 'r', correlationId: 'c' }),
        getResponse: () => res,
      }),
    }) as any;
  const makeRes = () => {
    const json = jest.fn();
    return { status: jest.fn().mockReturnValue({ json }), setHeader: jest.fn(), json };
  };

  it('sets Retry-After from the exception headers and keeps status and body shape', () => {
    const res = makeRes();
    const e = Object.assign(new HttpException('llm.rate_limited', 429), {
      headers: { 'Retry-After': '3' },
    });
    new GlobalExceptionsFilter().catch(e, host(res));
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '3');
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ statusCode: 429 }) }),
    );
  });

  it('leaves exceptions without headers unchanged', () => {
    const res = makeRes();
    new GlobalExceptionsFilter().catch(new HttpException('x', 404), host(res));
    expect(res.setHeader).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('ignores headers on a non-HttpException (library errors, http-errors)', () => {
    const res = makeRes();
    const e = Object.assign(new Error('x'), { status: 429, headers: { 'Retry-After': '5' } });
    new GlobalExceptionsFilter().catch(e, host(res));
    expect(res.setHeader).not.toHaveBeenCalled();
  });

  it('ignores headers on an HttpException whose status is not 429 or 503', () => {
    for (const code of [500, 400, 404]) {
      const res = makeRes();
      const e = Object.assign(new HttpException('x', code), { headers: { 'Retry-After': '5' } });
      new GlobalExceptionsFilter().catch(e, host(res));
      expect(res.setHeader).not.toHaveBeenCalled();
    }
  });

  it('honors Retry-After on 503 as well as 429', () => {
    const res = makeRes();
    const e = Object.assign(new HttpException('x', 503), { headers: { 'Retry-After': '7' } });
    new GlobalExceptionsFilter().catch(e, host(res));
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '7');
  });

  it('ignores any header outside the Retry-After allowlist', () => {
    const res = makeRes();
    const e = Object.assign(new HttpException('x', 429), {
      headers: { 'Set-Cookie': 'a=b', 'X-Evil': '1', 'Retry-After': '2' },
    });
    new GlobalExceptionsFilter().catch(e, host(res));
    expect(res.setHeader).toHaveBeenCalledTimes(1);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '2');
  });

  it.each([['2\r\nSet-Cookie: a=b'], ['abc'], ['-1'], ['1e9'], ['']])(
    'does not emit a hostile or malformed Retry-After value (%j)',
    (value) => {
      const res = makeRes();
      const e = Object.assign(new HttpException('x', 429), { headers: { 'Retry-After': value } });
      new GlobalExceptionsFilter().catch(e, host(res));
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(429);
    },
  );

  it('does not emit a header when the exception carries non-string values', () => {
    const res = makeRes();
    const e = Object.assign(new HttpException('x', 429), { headers: { 'Retry-After': 5 } });
    new GlobalExceptionsFilter().catch(e, host(res));
    expect(res.setHeader).not.toHaveBeenCalled();
  });
});

