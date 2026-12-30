import { HttpStatus } from '@nestjs/common';
import { PrismaExceptionFilter } from '../../../../common/http/prisma-exception.filter.js';
import { Prisma } from '@prisma/client';

describe('PrismaExceptionFilter', () => {
  let filter: PrismaExceptionFilter;
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;
  let mockHost: any;

  beforeEach(() => {
    filter = new PrismaExceptionFilter();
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

    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    (console.error as jest.Mock).mockRestore();
  });

  const createPrismaError = (code: string, message = 'Prisma error') => {
    return new Prisma.PrismaClientKnownRequestError(message, {
      code,
      clientVersion: '5.0.0',
    });
  };

  it('logs the code and the model, never the message or the written values', () => {
    const error = new Prisma.PrismaClientKnownRequestError('Unique constraint failed on ada@example.invalid', {
      code: 'P2002',
      clientVersion: '5.0.0',
      meta: { modelName: 'User', target: ['ada@example.invalid'] },
    });
    filter.catch(error, mockHost);

    expect((console.error as jest.Mock).mock.calls).toEqual([['Prisma Error P2002 (User)']]);
  });

  it('should handle P2000 (value too long) with 400', () => {
    const error = createPrismaError('P2000');
    filter.catch(error, mockHost);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          statusCode: HttpStatus.BAD_REQUEST,
          message: 'validation.value_too_long',
        }),
      }),
    );
  });

  it('should handle P2002 (unique constraint) with 409', () => {
    const error = createPrismaError('P2002');
    filter.catch(error, mockHost);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          message: 'validation.unique_constraint',
        }),
      }),
    );
  });

  it('should handle P2003 (foreign key) with 400', () => {
    const error = createPrismaError('P2003');
    filter.catch(error, mockHost);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          message: 'validation.invalid_reference',
        }),
      }),
    );
  });

  it('should handle P2025 (not found) with 404', () => {
    const error = createPrismaError('P2025');
    filter.catch(error, mockHost);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          message: 'validation.record_not_found',
        }),
      }),
    );
  });

  it('should handle P2011 (null constraint) with 400', () => {
    const error = createPrismaError('P2011');
    filter.catch(error, mockHost);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          message: 'validation.null_constraint',
        }),
      }),
    );
  });

  it('answers a generic 500 (and logs) for unhandled Prisma error codes instead of rethrowing', () => {
    const error = createPrismaError('P2999');
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(() => filter.catch(error, mockHost)).not.toThrow();
      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.objectContaining({ statusCode: 500, message: expect.objectContaining({ message: 'Internal Server Error' }) }) }),
      );
      expect(JSON.stringify(log.mock.calls)).toContain('P2999');
    } finally {
      log.mockRestore();
    }
  });

  it('should include request metadata in response', () => {
    const error = createPrismaError('P2002');
    filter.catch(error, mockHost);

    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'req-1',
        correlationId: 'corr-1',
        path: '/api/test',
        timestamp: expect.any(String),
      }),
    );
  });

  describe('live requests routes (ALY-268.7 D-18, AC-24): code only, no message or meta', () => {
    const canary = 'live-request-text-canary-DO-NOT-LOG';
    const hostFor = (url: string, method = 'POST') => ({
      switchToHttp: () => ({
        getRequest: () => ({ url, method, requestId: 'req-1', correlationId: 'corr-1' }),
        getResponse: () => ({ status: mockStatus }),
      }),
    });
    it.each([
      '/api/live/requests',
      '/api/live/requests/55555555-5555-4555-8555-555555555555/decision',
      '/api/live/requests/55555555-5555-4555-8555-555555555555/wait?x=1',
      '/api/live/push/subscriptions', // ALY-274.2 AC-16
      '/api/live/push/subscriptions?x=1',
    ])('%s logs the Prisma code only', (url) => {
      const error = new Prisma.PrismaClientKnownRequestError(`Unique constraint failed on phrase ${canary}`, {
        code: 'P2002',
        clientVersion: '5.0.0',
        meta: { target: [canary], constraint: canary },
      });
      filter.catch(error, hostFor(url) as never);
      expect(console.error).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith('Prisma Error P2002');
      expect(JSON.stringify((console.error as jest.Mock).mock.calls)).not.toContain(canary);
      expect(mockStatus).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    });
    it('an ordinary route logs the Prisma code only too', () => {
      const error = new Prisma.PrismaClientKnownRequestError(`plain ${canary}`, { code: 'P2002', clientVersion: '5.0.0', meta: { target: ['x'] } });
      filter.catch(error, hostFor('/api/memories') as never);
      expect(console.error).toHaveBeenCalledWith('Prisma Error P2002');
      expect(JSON.stringify((console.error as jest.Mock).mock.calls)).not.toContain(canary);
    });
  });
});
