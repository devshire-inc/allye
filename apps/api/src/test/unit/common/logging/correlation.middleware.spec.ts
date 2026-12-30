import { getRequestNumbers } from '../../../../common/logging/request-context.js';
import { CorrelationMiddleware, CORRELATION_ID_HEADER, REQUEST_ID_HEADER } from '../../../../common/logging/correlation.middleware.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('CorrelationMiddleware', () => {
  let middleware: CorrelationMiddleware;
  let headers: Record<string, unknown>;
  let mockReq: Record<string, any>;
  let mockRes: Record<string, any>;
  let mockNext: jest.Mock;
  /** What code of this request reads. */
  let seen: ReturnType<typeof getRequestNumbers>;

  beforeEach(() => {
    middleware = new CorrelationMiddleware();
    headers = {};
    mockReq = {
      header: jest.fn().mockImplementation((name: string) => headers[name.toLowerCase()]),
    };
    mockRes = {
      setHeader: jest.fn(),
    };
    seen = undefined;
    mockNext = jest.fn(() => { seen = getRequestNumbers(); });
  });

  it('should generate correlationId and requestId when none provided', () => {
    middleware.use(mockReq as any, mockRes as any, mockNext);

    expect(mockReq.correlationId).toBeDefined();
    expect(mockReq.requestId).toBeDefined();
    expect(mockReq.correlationId).toMatch(UUID_RE);
    expect(mockReq.requestId).toMatch(UUID_RE);
  });

  it('should use incoming correlation ID if provided', () => {
    headers[CORRELATION_ID_HEADER] = 'incoming-corr-id';

    middleware.use(mockReq as any, mockRes as any, mockNext);

    expect(mockReq.correlationId).toBe('incoming-corr-id');
    expect(mockReq.requestId).toMatch(UUID_RE);
  });

  it('should set response headers', () => {
    middleware.use(mockReq as any, mockRes as any, mockNext);

    expect(mockRes.setHeader).toHaveBeenCalledWith(CORRELATION_ID_HEADER, mockReq.correlationId);
    expect(mockRes.setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, mockReq.requestId);
  });

  it('gives the numbers to the code of this request only', () => {
    middleware.use(mockReq as any, mockRes as any, mockNext);

    expect(seen).toEqual({ correlationId: mockReq.correlationId, requestId: mockReq.requestId });
    expect(getRequestNumbers()).toBeUndefined();
  });

  it('keeps the numbers when it runs twice for one request (main.ts and app.module.ts)', () => {
    middleware.use(mockReq as any, mockRes as any, mockNext);
    const first = seen;
    middleware.use(mockReq as any, mockRes as any, mockNext);

    expect(seen).toEqual(first);
  });

  it('should call next()', () => {
    middleware.use(mockReq as any, mockRes as any, mockNext);

    expect(mockNext).toHaveBeenCalledTimes(1);
  });

  it('should trim whitespace from incoming correlation ID', () => {
    headers[CORRELATION_ID_HEADER] = '  corr-id-trimmed  ';

    middleware.use(mockReq as any, mockRes as any, mockNext);

    expect(mockReq.correlationId).toBe('corr-id-trimmed');
  });

  it('should export correct header constants', () => {
    expect(CORRELATION_ID_HEADER).toBe('x-correlation-id');
    expect(REQUEST_ID_HEADER).toBe('x-request-id');
  });

  it('works when use() is called unbound (main.ts registers it that way)', () => {
    headers[REQUEST_ID_HEADER] = 'unbound-req-1';
    const { use } = middleware;

    use(mockReq as any, mockRes as any, mockNext);

    expect(mockReq.requestId).toBe('unbound-req-1');
    expect(mockNext).toHaveBeenCalledTimes(1);
  });

  describe('incoming X-Request-Id', () => {
    const expectAccepted = (value: string) => {
      headers[REQUEST_ID_HEADER] = value;

      middleware.use(mockReq as any, mockRes as any, mockNext);

      expect(mockReq.requestId).toBe(value);
      expect(seen?.requestId).toBe(value);
      expect(mockRes.setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, value);
      expect(mockNext).toHaveBeenCalledTimes(1);
    };

    it('accepts a well-formed id on req, context and response header', () => {
      expectAccepted('abc-DEF_123.req:42');
    });

    it('accepts an id of exactly 128 characters', () => {
      expectAccepted('a'.repeat(128));
    });

    it('accepts a single character id', () => {
      expectAccepted('Z');
    });

    it('reads the header name x-request-id', () => {
      headers[REQUEST_ID_HEADER] = 'req-1';

      middleware.use(mockReq as any, mockRes as any, mockNext);

      expect(mockReq.header).toHaveBeenCalledWith(REQUEST_ID_HEADER);
    });

    const rejected: Array<[string, unknown]> = [
      ['129 characters', 'b'.repeat(129)],
      ['empty string', ''],
      ['whitespace-padded', '  padded-id  '],
      ['trailing CR/LF', 'req-1\r\nX-Injected: yes'],
      ['only LF', 'req\nnext'],
      ['inner space', 'req 1'],
      ['slash', 'req/1'],
      ['angle bracket', '<script>'],
      ['array value', ['req-a', 'req-b']],
      ['comma-joined duplicate header', 'req-a, req-b'],
    ];

    it.each(rejected)('falls back to a fresh UUID for %s and never stores or logs the raw value', (_label, value) => {
      headers[REQUEST_ID_HEADER] = value;
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

      try {
        middleware.use(mockReq as any, mockRes as any, mockNext);

        expect(mockReq.requestId).toMatch(UUID_RE);
        expect(seen?.requestId).toBe(mockReq.requestId);
        expect(mockRes.setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, mockReq.requestId);
        expect(mockNext).toHaveBeenCalledTimes(1);

        const raw = Array.isArray(value) ? value : [value as string];
        const everything = JSON.stringify({
          req: { requestId: mockReq.requestId, correlationId: mockReq.correlationId },
          context: seen,
          headers: mockRes.setHeader.mock.calls,
          logs: [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls],
        });
        for (const r of raw) {
          if (r.length > 0) expect(everything).not.toContain(JSON.stringify(r).slice(1, -1));
        }
        expect(logSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    it('does not trim before validating', () => {
      headers[REQUEST_ID_HEADER] = ' req-1';

      middleware.use(mockReq as any, mockRes as any, mockNext);

      expect(mockReq.requestId).not.toBe('req-1');
      expect(mockReq.requestId).toMatch(UUID_RE);
    });

    it('leaves the correlation id untouched when a request id is supplied', () => {
      headers[REQUEST_ID_HEADER] = 'req-1';
      headers[CORRELATION_ID_HEADER] = 'corr-1';

      middleware.use(mockReq as any, mockRes as any, mockNext);

      expect(mockReq.correlationId).toBe('corr-1');
      expect(mockReq.requestId).toBe('req-1');
    });
  });
});
