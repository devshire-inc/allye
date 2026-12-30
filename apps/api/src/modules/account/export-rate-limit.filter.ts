import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus } from "@nestjs/common";
import { ThrottlerException } from "@nestjs/throttler";
import type { Response } from "express";

export const EXPORT_RATE_LIMITED = "EXPORT_RATE_LIMITED";
const FALLBACK_RETRY_AFTER_SECONDS = 3600;

/**
 * The 429 of POST /api/account/export (ALY-245.6, AC-14): a specific code and message with the wait time, instead of
 * the stock throttler body. Scoped to that route with @UseFilters; any other exception goes to the global filter. The
 * throttler already set the `Retry-After` header (seconds until the window frees); it is read back here and kept.
 */
@Catch(ThrottlerException)
export class ExportRateLimitFilter implements ExceptionFilter {
  catch(_exception: ThrottlerException, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const header = Number(response.getHeader("Retry-After"));
    const retryAfterSeconds = Number.isFinite(header) && header > 0 ? Math.ceil(header) : FALLBACK_RETRY_AFTER_SECONDS;
    const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    response.setHeader("Retry-After", String(retryAfterSeconds));
    response.status(HttpStatus.TOO_MANY_REQUESTS).json({
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      code: EXPORT_RATE_LIMITED,
      message: `You can export your data 3 times per hour. Try again in about ${minutes} minute${minutes === 1 ? "" : "s"}.`,
      retryAfterSeconds,
    });
  }
}
