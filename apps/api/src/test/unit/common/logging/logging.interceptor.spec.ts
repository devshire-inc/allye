import { ExecutionContext } from '@nestjs/common';
import { firstValueFrom, of, throwError } from 'rxjs';
import { LoggingInterceptor, requestBodyBytes } from '../../../../common/logging/logging.interceptor.js';
import { loggingConfig } from '../../../../common/logging/logging.config.js';

function context(url: string, body: unknown = {}, statusCode = 200): ExecutionContext {
  const req = { url, body, method: 'POST', headers: {}, query: {}, params: {}, correlationId: 'safe-correlation', user: { userId: 'actor-123' } };
  // An in-process execution-context fixture; only these methods are used by Nest's interceptor contract.
  return {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ statusCode }) }),
    getClass: () => ({ name: 'ProbeController' }), getHandler: () => ({ name: 'probe' }),
  } as unknown as ExecutionContext;
}

describe('request logging output', () => {
  let sink: jest.SpyInstance;
  let threshold: number;
  beforeEach(() => {
    sink = jest.spyOn(console, 'log').mockImplementation(() => {});
    threshold = loggingConfig.slowOperationThresholdMs;
  });
  afterEach(() => { sink.mockRestore(); loggingConfig.slowOperationThresholdMs = threshold; });

  test('redacts nested credentials in slow-operation logs while keeping actor and correlation', async () => {
    loggingConfig.slowOperationThresholdMs = -1;
    const result = await firstValueFrom(new LoggingInterceptor().intercept(context('/api/profile?token=secret-canary', [{ password: 'secret-canary' }]), { handle: () => of({ ok: true }) }));
    expect(result).toEqual({ ok: true });
    const output = JSON.stringify(sink.mock.calls);
    expect(output).not.toContain('secret-canary');
    expect(output).toContain('actor-123');
    expect(output).toContain('safe-correlation');
  });

  test('propagates the original exception without logging arbitrary upstream messages', async () => {
    const error = new Error('upstream HTML secret-canary');
    await expect(firstValueFrom(new LoggingInterceptor().intercept(context('/api/profile'), { handle: () => throwError(() => error) }))).rejects.toBe(error);
    expect(JSON.stringify(sink.mock.calls)).not.toContain('secret-canary');
    expect(JSON.stringify(sink.mock.calls)).toContain('safe-correlation');
  });

  test('keeps successful health probes quiet even when slow-operation logging is enabled', async () => {
    loggingConfig.slowOperationThresholdMs = -1;
    expect(await firstValueFrom(new LoggingInterceptor().intercept(context('/health?check=true'), { handle: () => of('healthy') }))).toBe('healthy');
    expect(sink).not.toHaveBeenCalled();
  });

  describe('request body is never logged', () => {
    const marker = 'body-marker-7f3a';
    const body = { content: marker };
    const expectedBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    const noBody = () => {
      const output = JSON.stringify(sink.mock.calls);
      expect(output).not.toContain(marker);
      expect(output).not.toContain('"content"');
      expect(output).toContain(`"bodyBytes":${expectedBytes}`);
    };

    test('exception path logs bodyBytes only', async () => {
      await expect(firstValueFrom(new LoggingInterceptor().intercept(context('/api/notes', body), { handle: () => throwError(() => new Error('boom')) }))).rejects.toThrow('boom');
      noBody();
    });

    test('4xx path logs bodyBytes only', async () => {
      await firstValueFrom(new LoggingInterceptor().intercept(context('/api/notes', body, 400), { handle: () => of({ ok: false }) }));
      expect(sink).toHaveBeenCalled();
      noBody();
    });

    test('slow path logs bodyBytes only', async () => {
      loggingConfig.slowOperationThresholdMs = -1;
      await firstValueFrom(new LoggingInterceptor().intercept(context('/api/notes', body), { handle: () => of({ ok: true }) }));
      expect(sink).toHaveBeenCalled();
      noBody();
    });

    test('bodyBytes is 0 when the body is absent and survives circular bodies', async () => {
      loggingConfig.slowOperationThresholdMs = -1;
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      await firstValueFrom(new LoggingInterceptor().intercept(context('/api/notes', undefined), { handle: () => of(1) }));
      await firstValueFrom(new LoggingInterceptor().intercept(context('/api/notes', circular), { handle: () => of(1) }));
      const output = JSON.stringify(sink.mock.calls);
      expect(output).toContain('"bodyBytes":0');
    });

    test('multibyte marker is absent and bodyBytes is the UTF-8 length', async () => {
      const mb = { content: 'marcador-ação-日本-7f3a' };
      await expect(firstValueFrom(new LoggingInterceptor().intercept(context('/api/notes', mb), { handle: () => throwError(() => new Error('boom')) }))).rejects.toThrow('boom');
      const output = JSON.stringify(sink.mock.calls);
      expect(output).not.toContain('marcador');
      expect(output).not.toContain('"content"');
      expect(output).toContain(`"bodyBytes":${Buffer.byteLength(JSON.stringify(mb), 'utf8')}`);
      expect(Buffer.byteLength(JSON.stringify(mb), 'utf8')).toBeGreaterThan(JSON.stringify(mb).length);
    });

    test('requestBodyBytes handles absent, string, circular and BigInt bodies', () => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      expect(requestBodyBytes(undefined)).toBe(0);
      expect(requestBodyBytes(null)).toBe(0);
      expect(requestBodyBytes('ação')).toBe(Buffer.byteLength('ação', 'utf8'));
      expect(requestBodyBytes(circular)).toBe(0);
      expect(requestBodyBytes({ n: BigInt(1) })).toBe(0);
    });
  });
});

describe('request logging never carries the caller email (ALY-245 AC-11)', () => {
  test('neither the request start log nor the 400 error log contains user.email or the typed email', async () => {
    const email = 'ana.silva@example.com';
    const sink = jest.spyOn(console, 'log').mockImplementation(() => {});
    const req = { url: '/api/account', body: { confirmEmail: email }, method: 'DELETE', headers: {}, query: {}, params: {}, correlationId: 'c', user: { userId: 'actor-123', email } };
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ statusCode: 400 }) }),
      getClass: () => ({ name: 'AccountController' }), getHandler: () => ({ name: 'deleteAccount' }),
    } as unknown as ExecutionContext;
    await firstValueFrom(new LoggingInterceptor().intercept(ctx, { handle: () => throwError(() => new Error('mismatch')) })).catch(() => undefined);
    const output = JSON.stringify(sink.mock.calls);
    sink.mockRestore();
    expect(output).toContain('actor-123');
    expect(output.toLowerCase()).not.toContain('ana.silva');
  });
});
