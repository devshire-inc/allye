import { BadRequestException, ForbiddenException, HttpException, HttpStatus, ParseIntPipe, ValidationError, ValidationPipe } from "@nestjs/common";

/**
 * Cross-cutting error codes (any module). Every error body follows the standard shape
 * `{ code, message, details? }`, returned by the global filter under `error.message`.
 * Domain codes of the Projects module live in `modules/projects/shared/projects-errors.ts`.
 */
export const COMMON_ERROR_STATUS = {
  /** DTO / param validation (class-validator, ParseIntPipe). details.fields: ValidationFieldError[]. */
  VALIDATION_FAILED: HttpStatus.BAD_REQUEST,
  /** RBAC: the caller lacks the module permission required by the route. details.required, details.mode. */
  MISSING_PERMISSION: HttpStatus.FORBIDDEN,
  /** Team rule: the resource belongs to another team and the caller lacks `<module>:manage`. */
  FORBIDDEN_TEAM: HttpStatus.FORBIDDEN,
  /** Membership rule: the caller is not a member of the target team and lacks `<module>:manage`. */
  TEAM_NOT_MEMBER: HttpStatus.FORBIDDEN,
  /** A write names a deleted team of the caller in X-Team-Id or ?teamId; nothing is saved (ALY-361 D-07). */
  TEAM_DELETED: HttpStatus.FORBIDDEN,
  /** Comments: only the author can edit/delete a comment. */
  COMMENT_NOT_AUTHOR: HttpStatus.FORBIDDEN,
  /** Plan rule: the tenant's plan does not allow creating more of a feature. details.feature, details.limit, details.current. */
  PLAN_LIMIT_REACHED: HttpStatus.FORBIDDEN,
  /** A write to an organization whose grace after a payment problem is over (ALY-380 D-40). details.reason, details.since, details.fixUrl. */
  ORGANIZATION_READ_ONLY: HttpStatus.FORBIDDEN,
} as const;

export type CommonErrorCode = keyof typeof COMMON_ERROR_STATUS;

export interface ApiErrorBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * `{ code, message, details? }` exception with the status of the common code. Uses Nest's built-in
 * classes (ForbiddenException, BadRequestException) so `instanceof` checks keep working.
 */
export function apiError(code: CommonErrorCode, message: string, details?: Record<string, unknown>): HttpException {
  const body: ApiErrorBody = details === undefined ? { code, message } : { code, message, details };
  switch (COMMON_ERROR_STATUS[code]) {
    case HttpStatus.FORBIDDEN:
      return new ForbiddenException(body);
    case HttpStatus.BAD_REQUEST:
      return new BadRequestException(body);
    default:
      return new HttpException(body, COMMON_ERROR_STATUS[code]);
  }
}

export interface ValidationFieldError {
  /** Dotted path of the property (`tasks.0.title`). */
  field: string;
  /** class-validator constraint names (`isString`, `whitelistValidation`, ...). */
  constraints: string[];
  messages: string[];
}

/** Flattens a class-validator error tree into one entry per failing property path. */
export function flattenValidationErrors(errors: readonly ValidationError[], parent = ""): ValidationFieldError[] {
  const out: ValidationFieldError[] = [];
  for (const error of errors) {
    const field = parent ? `${parent}.${error.property}` : error.property;
    const constraints = error.constraints ?? {};
    if (Object.keys(constraints).length > 0) {
      out.push({ field, constraints: Object.keys(constraints), messages: Object.values(constraints) });
    }
    if (error.children?.length) out.push(...flattenValidationErrors(error.children, field));
  }
  return out;
}

export function validationFailed(fields: ValidationFieldError[]): BadRequestException {
  const summary = fields.flatMap((f) => f.messages).join("; ") || "invalid request";
  const body: ApiErrorBody = { code: "VALIDATION_FAILED", message: `Validation failed: ${summary}`, details: { fields } };
  return new BadRequestException(body);
}

/** The global ValidationPipe (main.ts and HTTP test harnesses): class-validator → VALIDATION_FAILED. */
export function createValidationPipe(): ValidationPipe {
  return new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
    exceptionFactory: (errors) => validationFailed(flattenValidationErrors(errors)),
  });
}

/** ParseIntPipe for a route param that answers VALIDATION_FAILED with the param name. */
export function parseIntParam(name: string): ParseIntPipe {
  return new ParseIntPipe({
    exceptionFactory: () =>
      validationFailed([{ field: name, constraints: ["isInt"], messages: [`${name} must be an integer`] }]),
  });
}
