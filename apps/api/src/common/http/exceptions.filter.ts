import { ArgumentsHost, BadRequestException, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import { Request, Response } from 'express';
import { isAlreadyLogged, safeHttpExceptionMessage } from './auth-boundary-error.js';
import { safeRequestPath } from '../logging/redact-sensitive.js';
import { LoggerService } from '../logging/logger.service.js';

const MAX_STACK_FRAMES = 12;

/**
 * Diagnostic details of an unexpected exception WITHOUT its message (messages may carry upstream
 * secrets, see redact-sensitive): class name, Prisma/driver `code` when present and stack frames
 * (the first stack line, which repeats the message, is dropped).
 */
export function unexpectedErrorDetails(exception: unknown) {
  const name = exception instanceof Error ? exception.constructor?.name || exception.name : typeof exception;
  const code = typeof (exception as { code?: unknown })?.code === 'string' ? (exception as { code: string }).code : undefined;
  const stack = exception instanceof Error && typeof exception.stack === 'string'
    ? exception.stack.split('\n').slice(1).map((l) => l.trim()).filter((l) => l.startsWith('at ')).slice(0, MAX_STACK_FRAMES)
    : undefined;
  return { name, ...(code ? { code } : {}), ...(stack?.length ? { stack } : {}) };
}

/** Nest 10 knows the upload errors of multer by their text and misses the reworded ones: they are bad requests, not outages. */
const asHttpError = (exception: unknown): unknown =>
  exception instanceof Error && exception.name === 'MulterError' ? new BadRequestException(exception.message) : exception;

/**
 * The filter that answers every request (registered last in main.ts, so Nest tries it before the
 * APP_FILTER ErrorLoggingFilter). Known errors keep their `{ code, message, details }` body; any
 * 5xx keeps the generic message and is logged with request context (correlation id, route,
 * user, tenant) so it can be traced, including exceptions thrown by guards, which the
 * LoggingInterceptor never sees.
 */
@Catch()
export class GlobalExceptionsFilter implements ExceptionFilter {
  catch(thrown: unknown, host: ArgumentsHost) {
    const exception = asHttpError(thrown);
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();

    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    const message = safeHttpExceptionMessage(exception, req);
    const path = safeRequestPath(req);

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR && !isAlreadyLogged(exception)) {
      const user = (req as any).user ?? {};
      const details = unexpectedErrorDetails(exception);
      LoggerService.logError(`${req.method ?? 'UNKNOWN'} ${path} → ${status} unexpected exception`, {
        correlationId: (req as any).correlationId,
        requestId: (req as any).requestId,
        service: 'GlobalExceptionsFilter',
        method: 'catch',
        request: { method: req.method, url: path },
        user: { id: user.userId, tenantId: user.tenantId },
        tenant: { id: user.tenantId },
        error: { message: 'Unexpected exception', ...details, stack: details.stack?.join('\n'), status },
        data: { teamId: user.teamId ?? null },
      });
    }

    const body = {
      timestamp: new Date().toISOString(),
      requestId: (req as any).requestId,
      correlationId: (req as any).correlationId,
      path,
      error: {
        statusCode: status,
        message,
      },
    };

    // Allowlist: only a numeric-seconds Retry-After may come from an exception
    // (RateLimitedHttpException, ALY-37 AC-10); anything else is ignored.
    // Only a real HttpException answering 429/503 may carry it: not
    // arbitrary library errors that happen to have a `headers` property.
    const headers =
      exception instanceof HttpException && (status === 429 || status === 503)
        ? (exception as { headers?: unknown }).headers
        : undefined;
    if (headers && typeof headers === 'object') {
      const retryAfter = (headers as Record<string, unknown>)['Retry-After'];
      if (
        typeof retryAfter === 'string' &&
        /^\d{1,5}$/.test(retryAfter) &&
        typeof (res as { setHeader?: unknown }).setHeader === 'function'
      ) {
        res.setHeader('Retry-After', retryAfter);
      }
    }

    res.status(status).json(body);
  }
}
