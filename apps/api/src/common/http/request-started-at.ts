import type { NextFunction, Request, Response } from "express";

/**
 * Request entry stamp (ALY-37.7, AC-14): the memory save deadline is measured
 * from the moment the request entered the process, so everything before the
 * service (body parse, throttler, AuthGuard, validation pipe) is counted.
 * Always the SERVER clock: any inbound value on the request is overwritten and
 * no client header, query or body field is ever read.
 */
export interface RequestWithStartedAt {
  requestStartedAt?: number;
}

export function createRequestStartedAtMiddleware(
  now: () => number = Date.now,
) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    (req as Request & RequestWithStartedAt).requestStartedAt = now();
    next();
  };
}

/** The stamp when it is a finite non-negative number; undefined otherwise. */
export function getRequestStartedAt(req: unknown): number | undefined {
  const value = (req as RequestWithStartedAt | undefined)?.requestStartedAt;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}
