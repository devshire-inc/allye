import { Injectable, NestMiddleware } from "@nestjs/common";
import { randomUUID } from "crypto";
import { Request, Response, NextFunction } from "express";
import type { LoggedRequest } from "./redact-sensitive.js";
import { runWithRequestNumbers } from "./request-context.js";

export const CORRELATION_ID_HEADER = "x-correlation-id";
export const REQUEST_ID_HEADER = "x-request-id";

/** Allow-list for an incoming X-Request-Id; validated as received (no trimming). */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** Returns the incoming id when well-formed, otherwise a fresh UUID. Never echoes a rejected value. */
const resolveRequestId = (incoming: unknown): string =>
  typeof incoming === "string" && REQUEST_ID_PATTERN.test(incoming)
    ? incoming
    : randomUUID();

@Injectable()
export class CorrelationMiddleware implements NestMiddleware {
  // Must not rely on `this`: main.ts registers `use` unbound.
  use(req: Request, res: Response, next: NextFunction) {
    const loggedReq = req as LoggedRequest;
    const incomingCorrelationId = (
      req.header(CORRELATION_ID_HEADER) || ""
    ).trim();
    // It runs twice (main.ts and app.module.ts): the second time keeps the numbers of the first
    const correlationId =
      loggedReq.correlationId || incomingCorrelationId || randomUUID();
    const requestId =
      loggedReq.requestId || resolveRequestId(req.header(REQUEST_ID_HEADER));

    // attach to req for later use
    loggedReq.correlationId = correlationId;
    loggedReq.requestId = requestId;

    // set on response headers
    res.setHeader(CORRELATION_ID_HEADER, correlationId);
    res.setHeader(REQUEST_ID_HEADER, requestId);

    runWithRequestNumbers({ correlationId, requestId }, next);
  }
}
