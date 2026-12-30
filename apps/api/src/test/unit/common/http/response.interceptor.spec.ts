import { of, throwError } from 'rxjs';
import { ResponseEnvelopeInterceptor } from '../../../../common/http/response.interceptor.js';

describe('ResponseEnvelopeInterceptor', () => {
  let interceptor: ResponseEnvelopeInterceptor<any>;

  beforeEach(() => {
    interceptor = new ResponseEnvelopeInterceptor();
  });

  const createMockContext = (overrides: Record<string, any> = {}) => {
    const req = {
      url: '/api/test',
      correlationId: 'corr-1',
      requestId: 'req-1',
      ...overrides.req,
    };
    const res = {
      headersSent: false,
      ...overrides.res,
    };
    return {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => res,
      }),
    } as any;
  };

  it('should wrap response data in envelope', (done) => {
    const context = createMockContext();
    const handler = { handle: () => of({ name: 'test' }) };

    interceptor.intercept(context, handler as any).subscribe((result) => {
      expect(result).toEqual(
        expect.objectContaining({
          timestamp: expect.any(String),
          requestId: 'req-1',
          correlationId: 'corr-1',
          path: '/api/test',
          durationMs: expect.any(Number),
          data: { name: 'test' },
        }),
      );
      done();
    });
  });

  it('should skip wrapping when data is undefined (manual @Res())', (done) => {
    const context = createMockContext();
    const handler = { handle: () => of(undefined) };

    interceptor.intercept(context, handler as any).subscribe((result) => {
      expect(result).toBeUndefined();
      done();
    });
  });

  it('should skip envelope when headers are already sent (SSE)', (done) => {
    const context = createMockContext({ res: { headersSent: true } });
    const responseData = { stream: true };
    const handler = { handle: () => of(responseData) };

    interceptor.intercept(context, handler as any).subscribe((result) => {
      // Should pass through without wrapping
      expect(result).toEqual(responseData);
      done();
    });
  });

  it('leaves nothing behind for the log lines of another request (ALY-337 BR-06)', () => {
    interceptor.intercept(createMockContext(), { handle: () => of('data') } as any).subscribe();

    expect(Object.keys(globalThis).filter((key) => key.startsWith('__last'))).toEqual([]);
  });
});
