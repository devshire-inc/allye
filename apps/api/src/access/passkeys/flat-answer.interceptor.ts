import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Request } from 'express';
import type { Observable } from 'rxjs';

/** An answer of a device has 3 levels, the body around it one more. */
const MAX_LEVELS = 8;

function isDeeper(value: unknown, levels: number): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return levels === 0 || Object.values(value).some((part) => isDeeper(part, levels - 1));
}

/**
 * Empties a body with too many levels, so it is refused like a wrong answer. It runs before the validation pipe, which walks through
 * every level and would fail with a 500.
 */
@Injectable()
export class FlatAnswerInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<Request>();
    if (isDeeper(request.body, MAX_LEVELS)) request.body = {};
    return next.handle();
  }
}
