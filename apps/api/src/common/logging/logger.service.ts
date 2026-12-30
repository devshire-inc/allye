import { Injectable } from "@nestjs/common";
import { maskEmails } from "./redact-sensitive.js";
import { getRequestNumbers } from "./request-context.js";
import { LogContext, LogEvent } from "./types/log-event.interface.js";

@Injectable()
export class LoggerService {
  /**
   * Log de informação geral
   */
  static logInfo(message: string, context: LogContext = {}): void {
    this.logEvent("INFO", message, context);
  }

  /**
   * Log de erro
   */
  static logError(message: string, context: LogContext = {}): void {
    this.logEvent("ERROR", message, context);
  }

  /**
   * Log de warning
   */
  static logWarn(message: string, context: LogContext = {}): void {
    this.logEvent("WARN", message, context);
  }

  /**
   * Log de debug (apenas em desenvolvimento)
   */
  static logDebug(message: string, context: LogContext = {}): void {
    if (process.env.NODE_ENV !== "production") {
      this.logEvent("DEBUG", message, context);
    }
  }

  /**
   * Log de início de operação
   */
  static logOperationStart(operation: string, context: LogContext = {}): void {
    this.logEvent("INFO", `${operation} started`, {
      ...context,
      operation,
      phase: "start",
    });
  }

  /**
   * Log de fim de operação
   */
  static logOperationEnd(operation: string, context: LogContext = {}): void {
    this.logEvent("INFO", `${operation} completed`, {
      ...context,
      operation,
      phase: "end",
    });
  }

  /**
   * Log de operação falhada
   */
  static logOperationFailed(
    operation: string,
    error: Error,
    context: LogContext = {},
  ): void {
    this.logEvent("ERROR", `${operation} failed`, {
      ...context,
      operation,
      phase: "failed",
      error: {
        message: error.message,
        name: error.constructor.name,
        stack: error.stack,
        ...((error as any).code && { code: (error as any).code }),
      },
    });
  }

  /**
   * Log estruturado principal
   */
  private static logEvent(
    level: string,
    message: string,
    context: LogContext,
  ): void {
    const numbers = getRequestNumbers();
    // The one place that masks addresses (ALY-337 D-08), so a new line is covered too
    const logEntry: LogEvent = maskEmails({
      level,
      timestamp: new Date().toISOString(),
      message,
      correlationId:
        context.correlationId || numbers?.correlationId || "unknown",
      requestId: context.requestId || numbers?.requestId || "unknown",
      service: context.service || "unknown",
      method: context.method || "unknown",

      // Contexto opcional
      ...(context.user && { user: context.user }),
      ...(context.tenant && { tenant: context.tenant }),
      ...(context.error && { error: context.error }),
      ...(context.request && { request: context.request }),
      ...(context.response && { response: context.response }),
      ...(context.database && { database: context.database }),
      ...(context.external && { external: context.external }),
      ...(context.performance && { performance: context.performance }),
      ...(context.data && { data: context.data }),
      ...(context.operation && { operation: context.operation }),
      ...(context.phase && { phase: context.phase }),
    } as LogEvent);

    // One JSON line in production, a readable object elsewhere
    if (process.env.NODE_ENV === "production") {
      console.log(JSON.stringify(logEntry));
    } else {
      console.log(logEntry);
    }
  }

  /**
   * Log de performance (timing)
   */
  static logPerformance(
    operation: string,
    duration: number,
    context: LogContext = {},
  ): void {
    this.logEvent("INFO", `${operation} performance`, {
      ...context,
      operation,
      performance: {
        duration,
        timestamp: new Date().toISOString(),
      },
    });
  }

  /**
   * Log de query de banco
   */
  static logDatabaseQuery(
    query: string,
    duration: number,
    context: LogContext = {},
  ): void {
    // Before it is cut: half an address is no longer recognized
    const text = maskEmails(query);
    this.logEvent("DEBUG", "Database query executed", {
      ...context,
      database: {
        query: text.substring(0, 200) + (text.length > 200 ? "..." : ""), // Truncar queries muito longas
        duration,
        timestamp: new Date().toISOString(),
      },
    });
  }

  /**
   * Log de chamada externa (Supabase, APIs, etc.)
   */
  static logExternalCall(
    service: string,
    method: string,
    url: string,
    duration: number,
    context: LogContext = {},
  ): void {
    this.logEvent("INFO", `External ${service} call`, {
      ...context,
      external: {
        service,
        method,
        url,
        duration,
        timestamp: new Date().toISOString(),
      },
    });
  }
}
