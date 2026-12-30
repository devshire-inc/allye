/**
 * Logger Service - Structured logging for the frontend
 *
 * Production: JSON single-line for log aggregators
 * Development: Human-readable format for debugging
 */

import { scrubKbText } from '@/lib/kb-url'

type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'

interface LogContext {
  [key: string]: unknown
}

interface LogEntry {
  level: LogLevel
  message: string
  timestamp: string
  service: string
  environment: string
  [key: string]: unknown
}

const isProduction = import.meta.env.PROD
const SERVICE_NAME = 'allye-web'

/** Beyond the walked depth, or for non-plain objects, the value is serialized and scrubbed as text. */
function scrubOpaque(value: object): string {
  if (value instanceof Error) return scrubKbText(`${value.name}: ${value.message}\n${value.stack ?? ''}`)
  try {
    return scrubKbText(JSON.stringify(value) ?? '[unserializable]')
  } catch {
    return '[unserializable]'
  }
}

/** Knowledge base page paths may carry titles: reduce `/kb/...` to `/kb/:space/:shortId` in every string (AC-38). */
function scrubKb(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrubKbText(value)
  if (!value || typeof value !== 'object') return value
  if (depth > 6) return scrubOpaque(value)
  if (Array.isArray(value)) return value.map((item) => scrubKb(item, depth + 1))
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return scrubOpaque(value)
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubKb(item, depth + 1)]))
}

class LoggerServiceClass {
  private formatLog(level: LogLevel, message: string, context?: LogContext): LogEntry {
    return {
      level,
      message: scrubKbText(message),
      timestamp: new Date().toISOString(),
      service: SERVICE_NAME,
      environment: isProduction ? 'production' : 'development',
      ...(scrubKb(context) as LogContext | undefined),
    }
  }

  private output(level: LogLevel, logEntry: LogEntry): void {
    if (isProduction) {
      // Production: JSON single-line for log aggregators
      const jsonLog = JSON.stringify(logEntry)
      switch (level) {
        case 'ERROR':
          console.error(jsonLog)
          break
        case 'WARN':
          console.warn(jsonLog)
          break
        default:
          console.log(jsonLog)
      }
    } else {
      // Development: human-readable format
      const prefix = `[${level}] [${logEntry.service}]`
      const { level: _, message, timestamp: __, service: ___, environment: ____, ...rest } = logEntry

      switch (level) {
        case 'ERROR':
          console.error(prefix, message, Object.keys(rest).length > 0 ? rest : '')
          break
        case 'WARN':
          console.warn(prefix, message, Object.keys(rest).length > 0 ? rest : '')
          break
        case 'DEBUG':
          console.debug(prefix, message, Object.keys(rest).length > 0 ? rest : '')
          break
        default:
          console.log(prefix, message, Object.keys(rest).length > 0 ? rest : '')
      }
    }
  }

  /**
   * Debug log - only in development
   */
  debug(message: string, context?: LogContext): void {
    if (isProduction) return
    const logEntry = this.formatLog('DEBUG', message, context)
    this.output('DEBUG', logEntry)
  }

  /**
   * Info log
   */
  info(message: string, context?: LogContext): void {
    const logEntry = this.formatLog('INFO', message, context)
    this.output('INFO', logEntry)
  }

  /**
   * Warning log
   */
  warn(message: string, context?: LogContext): void {
    const logEntry = this.formatLog('WARN', message, context)
    this.output('WARN', logEntry)
  }

  /**
   * Error log
   */
  error(message: string, error?: Error | unknown, context?: LogContext): void {
    const errorContext: LogContext = { ...context }

    if (error instanceof Error) {
      errorContext.error = {
        name: error.name,
        message: error.message,
        stack: error.stack,
      }
    } else if (error) {
      errorContext.error = error
    }

    const logEntry = this.formatLog('ERROR', message, errorContext)
    this.output('ERROR', logEntry)
  }

  /**
   * API call log
   */
  api(message: string, context?: LogContext): void {
    this.debug(`[API] ${message}`, context)
  }

  /**
   * Performance log
   */
  perf(operation: string, durationMs: number, context?: LogContext): void {
    this.debug(`[Perf] ${operation} took ${durationMs}ms`, {
      operation,
      durationMs,
      ...context,
    })
  }
}

// Singleton
export const Logger = new LoggerServiceClass()
