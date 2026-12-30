import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpStatus,
} from "@nestjs/common";
import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { GlobalExceptionsFilter } from "./exceptions.filter.js";

@Catch(Prisma.PrismaClientKnownRequestError)
export class PrismaExceptionFilter implements ExceptionFilter {
  private readonly fallback = new GlobalExceptionsFilter();

  catch(
    exception: Prisma.PrismaClientKnownRequestError,
    host: ArgumentsHost,
  ) {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();

    let status: HttpStatus;
    let messageKey: string;

    // Prisma messages and most of meta embed the written values (titles, content, addresses): only the code and the
    // model are logged.
    const model = exception.meta?.modelName;
    console.error(`Prisma Error ${exception.code}${typeof model === "string" ? ` (${model})` : ""}`);

    switch (exception.code) {
      case "P2000":
        // Value too long for column
        status = HttpStatus.BAD_REQUEST;
        messageKey = "validation.value_too_long";
        break;

      case "P2002":
        // Unique constraint violation
        status = HttpStatus.CONFLICT;
        messageKey = "validation.unique_constraint";
        break;

      case "P2003":
        // Foreign key constraint failed
        status = HttpStatus.BAD_REQUEST;
        messageKey = "validation.invalid_reference";
        break;

      case "P2025":
        // Record not found
        status = HttpStatus.NOT_FOUND;
        messageKey = "validation.record_not_found";
        break;

      case "P2011":
        // Null constraint violation
        status = HttpStatus.BAD_REQUEST;
        messageKey = "validation.null_constraint";
        break;

      default:
        // Unknown Prisma code: generic 500, logged with request context. Rethrowing from a filter
        // would escape Nest's handler (unhandled rejection, request left hanging).
        return this.fallback.catch(exception, host);
    }

    const body = {
      timestamp: new Date().toISOString(),
      requestId: (req as any).requestId,
      correlationId: (req as any).correlationId,
      path: req.url,
      error: {
        statusCode: status,
        message: messageKey,
      },
    };

    res.status(status).json(body);
  }
}
