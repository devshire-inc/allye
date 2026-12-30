import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorLoggingFilter } from '../../../../common/logging/error-logging.filter.js';

describe('ErrorLoggingFilter', () => {
  let filter: ErrorLoggingFilter;
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;
  let mockHost: any;
  let consoleSpy: jest.SpyInstance;

  beforeEach(() => {
    filter = new ErrorLoggingFilter();
    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnValue({ json: mockJson });
    consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    mockHost = {
      switchToHttp: () => ({
        getRequest: () => ({
          url: '/api/test',
          method: 'GET',
          requestId: 'req-1',
          correlationId: 'corr-1',
          headers: { 'user-agent': 'Jest', 'content-type': 'application/json' },
          body: {},
          params: {},
          query: {},
          user: { sub: 'user-1', email: 'test@test.com', tenantId: 'tenant-1' },
        }),
        getResponse: () => ({
          status: mockStatus,
        }),
      }),
    };
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it('should handle HttpException with correct status', () => {
    const exception = new HttpException('Not Found', HttpStatus.NOT_FOUND);
    filter.catch(exception, mockHost);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          statusCode: HttpStatus.NOT_FOUND,
          message: 'Not Found',
        }),
      }),
    );
  });

  it('should handle unknown exception with 500', () => {
    const exception = new Error('Something broke');
    filter.catch(exception, mockHost);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          statusCode: 500,
          message: expect.objectContaining({
            message: 'Internal Server Error',
          }),
        }),
      }),
    );
  });


  it('should include request metadata in response', () => {
    filter.catch(new Error('fail'), mockHost);

    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'req-1',
        correlationId: 'corr-1',
        path: '/api/test',
        timestamp: expect.any(String),
      }),
    );
  });

  it('logs bodyBytes and no body values or keys', () => {
    const marker = 'body-marker-7f3a';
    const body = { content: marker, password: 'secret123' };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({
          url: '/api/notes',
          method: 'POST',
          headers: {},
          body,
          params: { id: 'p-1' },
          query: { q: 'x' },
        }),
        getResponse: () => ({ status: mockStatus }),
      }),
    };

    filter.catch(new Error('fail'), host as any);

    const logEntry = consoleSpy.mock.calls[0][0];
    const output = JSON.stringify(consoleSpy.mock.calls);
    expect(output).not.toContain(marker);
    expect(output).not.toContain('secret123');
    expect(output).not.toContain('"content"');
    expect(logEntry.request.body).toBeUndefined();
    expect(logEntry.request.bodyBytes).toBe(Buffer.byteLength(JSON.stringify(body), 'utf8'));
    expect(logEntry.request.params).toEqual({ id: 'p-1' });
    expect(logEntry.request.query).toEqual({ q: 'x' });
  });

  it('logs bodyBytes 0 when the body is absent', () => {
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ url: '/api/x', method: 'GET', headers: {}, params: {}, query: {} }),
        getResponse: () => ({ status: mockStatus }),
      }),
    };
    filter.catch(new Error('fail'), host as any);
    expect(consoleSpy.mock.calls[0][0].request.bodyBytes).toBe(0);
  });
  it('never logs the caller email on a 400 (ALY-245 AC-11: DELETE /account confirmation mismatch)', () => {
    const email = 'ana.silva@example.com';
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({
          url: '/api/account', method: 'DELETE', requestId: 'r', correlationId: 'c', headers: {},
          body: { confirmEmail: email }, params: {}, query: {},
          user: { userId: 'user-1', email, tenantId: 'tenant-1' },
        }),
        getResponse: () => ({ status: mockStatus }),
      }),
    };
    filter.catch(
      new HttpException({ code: 'ACCOUNT_DELETE_CONFIRMATION_MISMATCH', message: 'Type your account email exactly to confirm.' }, 400),
      host as any,
    );
    const output = JSON.stringify(consoleSpy.mock.calls);
    expect(output).toContain('user-1');
    expect(output.toLowerCase()).not.toContain('ana.silva');
  });
});
