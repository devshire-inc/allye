import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from "@nestjs/common";
import { Observable } from "rxjs";
import { tap, catchError } from "rxjs/operators";
import { Response } from "express";
import { LoggerService } from "./logger.service.js";
import { loggingConfig } from "./logging.config.js";
import { requestLogDetails, safeExceptionDetails, safeRequestPath } from "./redact-sensitive.js";
import type { LoggedRequest } from "./redact-sensitive.js";

/** UTF-8 byte length of a request body; never throws, 0 when absent or unserializable. */
export function requestBodyBytes(body: unknown): number {
  if (body === undefined || body === null) return 0;
  try {
    if (typeof body === "string") return Buffer.byteLength(body, "utf8");
    const json = JSON.stringify(body);
    return json === undefined ? 0 : Buffer.byteLength(json, "utf8");
  } catch {
    return 0;
  }
}

@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<LoggedRequest>();
    const response = context.switchToHttp().getResponse<Response>();

    // Ignorar rotas de health check e monitoramento
    if (this.isIgnoredRoute(request.url)) {
      return next.handle();
    }

    const startTime = Date.now();
    const correlationId = request.correlationId;
    const requestId = request.requestId;
    const service = context.getClass().name;
    const method = context.getHandler().name;
    const path = safeRequestPath(request);

    // Captura contexto completo (mas não loga ainda)
    const buildRequestContext = () => ({
      correlationId,
      requestId,
      service,
      method,
      request: {
        method: request.method,
        url: path,
        ...requestLogDetails(request, path, requestBodyBytes(request.body)),
      },
      user: {
        id: request.user?.userId,
        tenantId: request.user?.tenantId,
      },
    });

    return next.handle().pipe(
      tap((responseData) => {
        const duration = Date.now() - startTime;
        const statusCode = response.statusCode;

        // Loga apenas se: status >= 400 OU operação lenta
        const isError = statusCode >= 400;
        const isSlow = duration > loggingConfig.slowOperationThresholdMs;

        if (isError) {
          // Log de erro (status 4xx ou 5xx)
          LoggerService.logWarn(
            `${request.method} ${path} → ${statusCode} (${duration}ms)`,
            {
              ...buildRequestContext(),
              performance: {
                duration,
                timestamp: new Date().toISOString(),
              },
              response: {
                statusCode,
                size: responseData ? JSON.stringify(responseData).length : 0,
              },
            },
          );
        } else if (isSlow) {
          // Log de operação lenta (sucesso mas demorou)
          LoggerService.logWarn(
            `Slow operation: ${request.method} ${path} → ${statusCode} (${duration}ms)`,
            {
              ...buildRequestContext(),
              performance: {
                duration,
                timestamp: new Date().toISOString(),
              },
              response: {
                statusCode,
                size: responseData ? JSON.stringify(responseData).length : 0,
              },
            },
          );
        }
        // Se for sucesso rápido (200 OK < 4s): não loga nada
      }),
      catchError((error) => {
        const duration = Date.now() - startTime;

        // SEMPRE loga exceptions com contexto completo
        LoggerService.logError(
          `${request.method} ${path} → Exception (${duration}ms)`,
          {
            ...buildRequestContext(),
            performance: {
              duration,
              timestamp: new Date().toISOString(),
            },
            error: safeExceptionDetails(error),
          },
        );

        throw error; // Re-throw para o ErrorLoggingFilter processar
      }),
    );
  }

  /**
   * Verifica se a rota deve ser ignorada
   */
  private isIgnoredRoute(url: string): boolean {
    return loggingConfig.ignoredRoutes.some(
      (route) => url === route || url.startsWith(`${route}?`),
    );
  }

}
