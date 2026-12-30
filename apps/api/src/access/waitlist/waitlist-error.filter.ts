import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from "@nestjs/common";
import type { Response } from "express";
import { GlobalExceptionsFilter } from "../../common/http/exceptions.filter.js";
import { WAITLIST_IP_THROTTLED_MESSAGE } from "./waitlist.service.js";

const FLAT_STATUSES: ReadonlySet<number> = new Set([
  HttpStatus.UNPROCESSABLE_ENTITY,
  HttpStatus.TOO_MANY_REQUESTS,
  HttpStatus.SERVICE_UNAVAILABLE,
]);

/**
 * Flat error bodies of POST /api/waitlist (ALY-237 D-40): `{ statusCode, code, message }` for 422, 429 and 503
 * only. Scoped to WaitlistController, so it also sees the route-throttle 429 thrown by the guard. A throttler 429
 * has no code and becomes WAITLIST_IP_THROTTLED (Retry-After set by the throttler is kept). Anything else, and any
 * of these statuses without a string code/message, goes to the global filter (5xx stay masked there).
 */
@Catch(HttpException)
export class WaitlistErrorFilter implements ExceptionFilter {
  private readonly fallback = new GlobalExceptionsFilter();

  catch(exception: HttpException, host: ArgumentsHost): void {
    const status = exception.getStatus();
    if (!FLAT_STATUSES.has(status)) return this.fallback.catch(exception, host);
    const response = exception.getResponse();
    let code: string | undefined;
    let message: string | undefined;
    if (typeof response === "object" && response !== null) {
      const body = response as { code?: unknown; message?: unknown };
      if (typeof body.code === "string" && typeof body.message === "string") {
        code = body.code;
        message = body.message;
      }
    }
    if (code === undefined && status === HttpStatus.TOO_MANY_REQUESTS) {
      code = "WAITLIST_IP_THROTTLED";
      message = WAITLIST_IP_THROTTLED_MESSAGE;
    }
    if (code === undefined || message === undefined) return this.fallback.catch(exception, host);
    host.switchToHttp().getResponse<Response>().status(status).json({ statusCode: status, code, message });
  }
}
