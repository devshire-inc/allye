import { ExceptionFilter, Catch, ArgumentsHost, HttpException, HttpStatus } from '@nestjs/common';
import { Response } from 'express';
import { LogContext } from './types/log-event.interface.js';
import { requestLogDetails, safeExceptionDetails, safeRequestPath } from './redact-sensitive.js';
import { safeHttpExceptionMessage } from '../http/auth-boundary-error.js';
import type { LoggedRequest } from './redact-sensitive.js';
import { requestBodyBytes } from './logging.interceptor.js';

@Catch()
export class ErrorLoggingFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<LoggedRequest>();
    const response = ctx.getResponse<Response>();

    const status = exception instanceof HttpException 
      ? exception.getStatus() 
      : HttpStatus.INTERNAL_SERVER_ERROR;

    const path = safeRequestPath(request);

    // Log estruturado do erro
    this.logError('Unhandled exception caught', {
      correlationId: request.correlationId,
      requestId: request.requestId,
      error: safeExceptionDetails(exception),
      request: {
        method: request.method,
        url: path,
        ...requestLogDetails(request, path, requestBodyBytes(request.body)),
      },
      user: {
        id: request.user?.userId,
        tenantId: request.user?.tenantId,
      }
    });

    // Resposta padronizada
    const errorResponse = {
      timestamp: new Date().toISOString(),
      requestId: request.requestId,
      correlationId: request.correlationId,
      path,
      error: {
        statusCode: status,
        message: safeHttpExceptionMessage(exception, request),
      },
    };

    response.status(status).json(errorResponse);
  }

  private logError(message: string, context: LogContext): void {
    const logEntry = {
      level: 'ERROR',
      timestamp: new Date().toISOString(),
      message,
      correlationId: context.correlationId || 'unknown',
      requestId: context.requestId || 'unknown',
      service: 'ErrorFilter',
      method: 'catch',
      ...context
    };

    if (process.env.NODE_ENV === 'production') {
      console.log(JSON.stringify(logEntry));
    } else {
      console.log(logEntry);
    }
  }

}
