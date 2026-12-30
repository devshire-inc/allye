import { HttpException, HttpStatus } from "@nestjs/common";

/**
 * Domain error codes of the todo-items module (ALY-144 D-10). Same `{ code, message }` body shape and
 * actionable English messages as `ProjectsDomainError`; the global exception filter passes the body through
 * as `error.message`. Cross-cutting VALIDATION_FAILED stays in `common/http/api-error.ts`.
 */
export const TODO_ERROR_STATUS = {
  TODO_NOT_FOUND: HttpStatus.NOT_FOUND,
  TODO_DATE_IN_PAST: HttpStatus.BAD_REQUEST,
  TODO_DATE_CONFLICT: HttpStatus.BAD_REQUEST,
  TODO_LIMIT_REACHED: HttpStatus.CONFLICT,
  INVALID_CURSOR: HttpStatus.BAD_REQUEST,
  TODO_CLOSED: HttpStatus.CONFLICT,
  CHECKLIST_ITEM_NOT_FOUND: HttpStatus.NOT_FOUND,
  CHECKLIST_LIMIT_REACHED: HttpStatus.CONFLICT,
  SPEC_NOT_FOUND_OR_UNREADABLE: HttpStatus.NOT_FOUND,
} as const;

export type TodoErrorCode = keyof typeof TODO_ERROR_STATUS;

export class TodoDomainError extends HttpException {
  readonly code: TodoErrorCode;

  constructor(code: TodoErrorCode, message: string) {
    super({ code, message }, TODO_ERROR_STATUS[code]);
    this.code = code;
  }
}

/**
 * The ONE not-found error (BR-02, AC-04): a todo of another user and an unknown id are indistinguishable, so
 * neither the body nor any log line says that a foreign id exists. The message carries no id.
 */
export function todoNotFound(): TodoDomainError {
  return new TodoDomainError("TODO_NOT_FOUND", "Todo not found");
}

/** A checklist item that is not in this todo of this user (unknown id, another todo's item, another user's item). */
export function checklistItemNotFound(): TodoDomainError {
  return new TodoDomainError("CHECKLIST_ITEM_NOT_FOUND", "Checklist item not found");
}

/**
 * The ONE error for a spec key that does not exist and one the caller cannot read (BR-07): same code, status and
 * message, which only echoes the key the caller sent.
 */
export function specNotFoundOrUnreadable(specKey: string): TodoDomainError {
  return new TodoDomainError("SPEC_NOT_FOUND_OR_UNREADABLE", `No spec with key ${specKey} that you can read.`);
}

/**
 * What may be logged about a Prisma failure (BR-09, AC-15): its code and `meta.target`, never its message or
 * arguments, which carry the todo's title, content and search text. null when the error is not a Prisma one.
 */
export function prismaErrorSummary(error: unknown): { code: string; target: string } | null {
  const e = error as { name?: unknown; code?: unknown; meta?: { target?: unknown } } | null;
  if (!e || typeof e !== "object") return null;
  const code = typeof e.code === "string" && /^P\d{4}$/.test(e.code) ? e.code : null;
  const prismaClass = typeof e.name === "string" && e.name.startsWith("PrismaClient");
  if (!code && !prismaClass) return null;
  const rawTarget = e.meta?.target;
  const target = (Array.isArray(rawTarget) ? rawTarget.join(",") : typeof rawTarget === "string" ? rawTarget : "")
    .replace(/[^\w,.-]/g, "")
    .slice(0, 100);
  return { code: code ?? "unknown", target: target || "none" };
}
