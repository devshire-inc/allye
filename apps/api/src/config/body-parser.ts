import type { NestExpressApplication } from "@nestjs/platform-express";
import { parse as parseLegacyUrl } from "node:url";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { payloadTooLarge } from "../modules/agent-runs/agent-runs-errors.js";
import { validationFailed } from "../common/http/api-error.js";
import { safeRequestPath } from "../common/logging/redact-sensitive.js";

/** Default JSON body limit: specs have no content size limit (API-F2-13, R-05). */
export const DEFAULT_JSON_BODY_LIMIT = "2mb";

/** `JSON_BODY_LIMIT` env value (bytes or a size string such as "2mb"), or the default. */
export function resolveJsonBodyLimit(value: string | undefined = process.env.JSON_BODY_LIMIT): string {
  return value?.trim() || DEFAULT_JSON_BODY_LIMIT;
}

/**
 * Registers the JSON body parser with the raised limit. Call after the OAuth v2 mounts (they parse
 * their own bodies) and before `listen`/`init`; Nest then skips its default 100kb JSON parser.
 * Requests above the limit get the standard 413 from Express.
 */
export function applyJsonBodyLimit(app: NestExpressApplication, limit: string = resolveJsonBodyLimit()): void {
  app.useBodyParser("json", { limit });
}

/** BR-15: the ingest body limit in bytes (16,384). */
export const INGEST_BODY_LIMIT_BYTES = 16 * 1024;

/**
 * The pathname Express routes on. Express uses parseurl, which keeps an origin-form target as is and hands
 * every other target to the legacy `url.parse`; the WHATWG `URL` disagrees on shapes such as `http:///api/...`
 * (empty authority), so the same legacy parser is used here to keep "routed by Express" and "limited" identical.
 */
export function routingPathname(url: string): string | null {
  if (url.startsWith("/")) return url.split(/[?#]/, 1)[0];
  try {
    return parseLegacyUrl(url).pathname ?? null;
  } catch {
    return null;
  }
}

/**
 * True for POST on the ingest route in every spelling Express would still route to it: case-insensitive,
 * with or without a trailing slash, query string ignored, origin-form or absolute-form target. Double slashes
 * and other shapes are not routed to the handler by Express, so they keep the global parser and reach a 404.
 */
export function isIngestRequest(req: Pick<Request, "method" | "url">): boolean {
  if (req.method !== "POST") return false;
  const path = routingPathname(req.url ?? "");
  return path !== null && /^\/api\/agent-runs\/events\/?$/i.test(path);
}

/** ALY-380: the limit of a signed statement in bytes (16,384). */
export const STATEMENT_BODY_LIMIT_BYTES = 16 * 1024;

/** True for POST on the statement route in every spelling Express would still route to it, as `isIngestRequest`. */
export function isStatementRequest(req: Pick<Request, "method" | "url">): boolean {
  if (req.method !== "POST") return false;
  const path = routingPathname(req.url ?? "");
  return path !== null && /^\/api\/entitlements\/?$/i.test(path);
}

type IdCarrier = Request & { requestId?: string; correlationId?: string };

/** Middleware errors bypass Nest's filters: write the GlobalExceptionsFilter envelope here, body never echoed. */
export function respondWith(req: Request, res: Response, status: number, message: unknown): void {
  if (res.headersSent) return;
  const carrier = req as IdCarrier;
  res.status(status).json({
    timestamp: new Date().toISOString(),
    requestId: carrier.requestId,
    correlationId: carrier.correlationId,
    path: safeRequestPath(req),
    error: { statusCode: status, message },
  });
}

function respond(req: Request, res: Response, exception: { getStatus(): number; getResponse(): unknown }): void {
  respondWith(req, res, exception.getStatus(), exception.getResponse());
}

const NOT_JSON = [{ field: "body", constraints: ["isJson"], messages: ["body must be application/json"] }];

/** Maps any parser error to the envelope: no error message, stack or type text is ever echoed. */
function respondParserError(req: Request, res: Response, err: unknown): void {
  const carrier = err as { type?: unknown; status?: unknown; statusCode?: unknown };
  const status = Number(carrier.status ?? carrier.statusCode);
  if (carrier.type === "entity.too.large" || status === 413) return respond(req, res, payloadTooLarge());
  if (Number.isInteger(status) && status >= 400 && status < 500 && status !== 400) {
    return respondWith(req, res, status, { code: "REQUEST_REJECTED", message: "The request body could not be read." });
  }
  respond(req, res, validationFailed([{ field: "body", constraints: ["isJson"], messages: ["body must be valid JSON"] }]));
}

/**
 * Route-scoped JSON parser for the ingest (ALY-201 BR-15, D-14): at most 16,384 bytes whatever the content
 * type, answered before any guard. A declared Content-Length over the limit is 413 before anything is read;
 * a non-JSON content type is refused 400 VALIDATION_FAILED without reading (and marked parsed so no later
 * parser reads it); over the limit while streaming is 413; every other parser error is mapped to the envelope.
 * Mount after the correlation middleware and before the global parsers.
 */
export function createIngestBodyLimitMiddleware(
  limitBytes: number = INGEST_BODY_LIMIT_BYTES,
  parser: RequestHandler = express.json({ limit: limitBytes }),
  matches: (req: Request) => boolean = isIngestRequest,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!matches(req)) return next();
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limitBytes) {
      (req as Request & { _body?: boolean })._body = true;
      res.setHeader("Connection", "close"); // the unread body must not hold a keep-alive socket
      return respond(req, res, payloadTooLarge());
    }
    if (!req.is("application/json")) {
      (req as Request & { _body?: boolean })._body = true;
      res.setHeader("Connection", "close");
      return respond(req, res, validationFailed(NOT_JSON));
    }
    parser(req, res, (err?: unknown) => {
      if (!err) return next();
      (req as Request & { _body?: boolean })._body = true;
      respondParserError(req, res, err);
    });
  };
}

/** Mounts the ingest limit; call before applyJsonBodyLimit (express.json skips a body already parsed). */
export function applyIngestBodyLimit(app: Pick<NestExpressApplication, "use">): void {
  app.use(createIngestBodyLimitMiddleware());
}

/** ALY-380: the same rules for the statement of the billing service; call before applyJsonBodyLimit. */
export function applyStatementBodyLimit(app: Pick<NestExpressApplication, "use">): void {
  app.use(createIngestBodyLimitMiddleware(STATEMENT_BODY_LIMIT_BYTES, undefined, isStatementRequest));
}
