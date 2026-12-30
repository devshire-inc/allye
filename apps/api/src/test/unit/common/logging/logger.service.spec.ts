import express from 'express';
import { inspect } from 'node:util';
import request from 'supertest';
import { CorrelationMiddleware } from '../../../../common/logging/correlation.middleware.js';
import { runWithRequestNumbers } from '../../../../common/logging/request-context.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

describe('LoggerService', () => {
  let consoleSpy: jest.SpyInstance;

  beforeEach(() => {
    consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  describe('logInfo', () => {
    it('should log with INFO level', () => {
      LoggerService.logInfo('test message');

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'INFO',
          message: 'test message',
        }),
      );
    });

    it('should include context fields', () => {
      LoggerService.logInfo('test', {
        service: 'TestService',
        method: 'testMethod',
        correlationId: 'corr-1',
        requestId: 'req-1',
      });

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          service: 'TestService',
          method: 'testMethod',
          correlationId: 'corr-1',
          requestId: 'req-1',
        }),
      );
    });

    it('should include optional context sections', () => {
      LoggerService.logInfo('test', {
        user: { id: 'u1' },
        tenant: { id: 't1' },
        data: { key: 'value' },
      });

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          user: { id: 'u1' },
          tenant: { id: 't1' },
          data: { key: 'value' },
        }),
      );
    });
  });

  describe('logError', () => {
    it('should log with ERROR level', () => {
      LoggerService.logError('something failed');

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'ERROR',
          message: 'something failed',
        }),
      );
    });
  });

  describe('logWarn', () => {
    it('should log with WARN level', () => {
      LoggerService.logWarn('warning message');

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'WARN',
          message: 'warning message',
        }),
      );
    });
  });

  describe('logDebug', () => {
    it('should log in non-production environment', () => {
      // NODE_ENV is 'test' (set by setup.ts)
      LoggerService.logDebug('debug message');

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'DEBUG',
          message: 'debug message',
        }),
      );
    });

    it('should not log in production', () => {
      const origEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';

      LoggerService.logDebug('debug message');

      expect(consoleSpy).not.toHaveBeenCalled();

      process.env.NODE_ENV = origEnv;
    });
  });

  describe('logOperationStart', () => {
    it('should log operation start with phase', () => {
      LoggerService.logOperationStart('createUser');

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'createUser started',
          operation: 'createUser',
          phase: 'start',
        }),
      );
    });
  });

  describe('logOperationEnd', () => {
    it('should log operation end with phase', () => {
      LoggerService.logOperationEnd('createUser');

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'createUser completed',
          operation: 'createUser',
          phase: 'end',
        }),
      );
    });
  });

  describe('logOperationFailed', () => {
    it('should log operation failure with error details', () => {
      const error = new Error('DB connection failed');
      LoggerService.logOperationFailed('createUser', error);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'ERROR',
          message: 'createUser failed',
          operation: 'createUser',
          phase: 'failed',
          error: expect.objectContaining({
            message: 'DB connection failed',
            name: 'Error',
          }),
        }),
      );
    });

    it('should include error code if available', () => {
      const error: any = new Error('fail');
      error.code = 'ECONNREFUSED';
      LoggerService.logOperationFailed('connect', error);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({
            code: 'ECONNREFUSED',
          }),
        }),
      );
    });
  });

  describe('logPerformance', () => {
    it('should log performance with duration', () => {
      LoggerService.logPerformance('queryUsers', 250);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'queryUsers performance',
          operation: 'queryUsers',
          performance: expect.objectContaining({
            duration: 250,
          }),
        }),
      );
    });
  });

  describe('logDatabaseQuery', () => {
    it('should log database query', () => {
      LoggerService.logDatabaseQuery('SELECT * FROM users', 50);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'DEBUG',
          message: 'Database query executed',
          database: expect.objectContaining({
            query: 'SELECT * FROM users',
            duration: 50,
          }),
        }),
      );
    });

    it('should truncate long queries to 200 chars', () => {
      const longQuery = 'SELECT ' + 'x'.repeat(300);
      LoggerService.logDatabaseQuery(longQuery, 100);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          database: expect.objectContaining({
            query: expect.stringContaining('...'),
          }),
        }),
      );
    });
  });

  describe('logExternalCall', () => {
    it('should log external service call', () => {
      LoggerService.logExternalCall('Supabase', 'POST', 'https://supabase.co/auth', 320);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'External Supabase call',
          external: expect.objectContaining({
            service: 'Supabase',
            method: 'POST',
            url: 'https://supabase.co/auth',
            duration: 320,
          }),
        }),
      );
    });
  });

  describe('numbers of the request (ALY-337 AC-10)', () => {
    it('two requests at the same time, with a body and after waiting: each line has its own numbers', async () => {
      const app = express();
      app.use(new CorrelationMiddleware().use);
      app.use(express.json());
      // Nobody is answered before both are here, so the second one always arrives while the first one waits
      let arrived = 0;
      let open!: () => void;
      const both = new Promise<void>((resolve) => { open = resolve; });
      app.post('/', async (req, res) => {
        if (++arrived === 2) open();
        await both;
        await new Promise((resolve) => setImmediate(resolve));
        LoggerService.logInfo('line', { data: { name: req.body.name } });
        res.end();
      });
      await Promise.all(['a', 'b'].map((name) =>
        request(app).post('/').set('X-Request-Id', `req-${name}`).set('X-Correlation-Id', `corr-${name}`).send({ name })));

      const lines = consoleSpy.mock.calls.map(([line]) => [line.data.name, line.requestId, line.correlationId]).sort();
      expect(lines).toEqual([['a', 'req-a', 'corr-a'], ['b', 'req-b', 'corr-b']]);

      LoggerService.logInfo('outside');
      expect(consoleSpy.mock.lastCall?.[0]).toMatchObject({ correlationId: 'unknown', requestId: 'unknown' });
    });

    it('numbers given by the caller win', () => {
      runWithRequestNumbers({ correlationId: 'corr-1', requestId: 'req-1' }, () => LoggerService.logInfo('test', { requestId: 'req-2' }));
      expect(consoleSpy.mock.lastCall?.[0]).toMatchObject({ correlationId: 'corr-1', requestId: 'req-2' });
    });
  });

  describe('addresses (ALY-337 AC-09)', () => {
    const printed = () => consoleSpy.mock.lastCall?.[0];

    it('masks an address in the message, in every field and in keys, and keeps the rest', () => {
      LoggerService.logInfo('Invite for ana.silva+x@example.com sent', {
        user: { id: 'u1', email: 'ana.silva+x@example.com' },
        correlationId: 'ana@example.com',
        external: { url: 'https://auth.test/admin/users?email=ana%40example.com&page=2' } as never,
        data: { list: [{ to: ['<jo\u00e3o@exemplo.com.br>'] }], 'bob@example.com': 1, count: 2, when: new Date(0) },
      });
      expect(printed()).toMatchObject({
        message: 'Invite for [REDACTED] sent',
        user: { id: 'u1', email: '[REDACTED]' },
        correlationId: '[REDACTED]',
        external: { url: 'https://auth.test/admin/users?email=[REDACTED]&page=2' },
        data: { list: [{ to: ['<[REDACTED]>'] }], '[REDACTED]': 1, count: 2, when: new Date(0) },
      });
    });

    it.each([
      ["o'brien@example.com refused", '[REDACTED] refused'],
      ["user 'ana@example.com', id 7", "user '[REDACTED]', id 7"],
      ['ana@example.com,bob@example.com.', '[REDACTED],[REDACTED].'],
      ['ana@example.com-7', '[REDACTED]'],
      ['ana@example.com.1', '[REDACTED].1'],
      ['at run (/app/node_modules/@nestjs/core/router.js:9:17)', 'at run (/app/node_modules/@nestjs/core/router.js:9:17)'],
      ['pg@8.11.3 is old, 5 @ 3', 'pg@8.11.3 is old, 5 @ 3'],
    ])('%s', (text, expected) => {
      LoggerService.logWarn(text);
      expect(printed().message).toBe(expected);
    });

    it('keeps the text, stack and code of an error, without the address, and does not change the error', () => {
      const error = Object.assign(new Error('Key (email)=(ana@example.com) already exists.'), { code: '23505' });
      LoggerService.logError('failed', { error });
      const line = printed();
      expect(line.error).toMatchObject({ message: 'Key (email)=([REDACTED]) already exists.', code: '23505', name: 'Error' });
      expect(line.error.stack).toContain('logger.service.spec.ts');
      expect(inspect(line)).not.toContain('ana@');
      expect(error.message).toContain('ana@example.com');

      LoggerService.logOperationFailed('createUser', error);
      expect(inspect(printed(), { depth: 9 })).not.toContain('ana@');
    });

    it('a database query is masked before it is cut', () => {
      LoggerService.logDatabaseQuery(`${'x'.repeat(180)} ana.silva@example.com`, 1);
      expect(printed().database.query).not.toContain('ana.silva');
    });

    it('masks an object that writes itself as text, and survives a circle', () => {
      const data: Record<string, unknown> = { url: new URL('https://x.test/?email=ana@example.com') };
      data.self = data;
      LoggerService.logInfo('test', { data });
      expect(inspect(printed(), { depth: 9 })).not.toContain('ana@');
    });

    it('a very long text costs no more than its length', () => {
      const text = 'a'.repeat(400_000) + '@'.repeat(400_000);
      LoggerService.logInfo(text);
      expect(printed().message).toBe(text);
    });
  });

  describe('production JSON output', () => {
    it('should output JSON string in production', () => {
      const origEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';

      LoggerService.logInfo('prod message');

      expect(consoleSpy).toHaveBeenCalledWith(expect.any(String));
      const logged = consoleSpy.mock.calls[0][0];
      const parsed = JSON.parse(logged);
      expect(parsed.level).toBe('INFO');
      expect(parsed.message).toBe('prod message');

      process.env.NODE_ENV = origEnv;
    });
  });
});
