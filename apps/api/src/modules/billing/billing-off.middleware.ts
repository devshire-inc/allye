import type { RequestHandler } from "express";
import type { BillingSettings } from "../../config/billing.js";
import { respondWith, routingPathname } from "../../config/body-parser.js";

/** /api/billing with everything below it, and /api/entitlements, in every spelling Express would route there. */
const BILLING_PATHS = /^\/api\/(billing(\/.*)?|entitlements\/?)$/i;

/**
 * Without billing on this server (always on a self-hosted one) every billing route answers 404 (ALY-380 BR-09, AC-13). Mount it before
 * the body parsers: no guard, parser or handler sees the request, so a valid statement and a broken one get the same answer.
 */
export function createBillingOffMiddleware(settings: BillingSettings | null): RequestHandler {
  return (req, res, next) => {
    if (settings !== null || !BILLING_PATHS.test(routingPathname(req.url) ?? "")) return next();
    res.setHeader("Connection", "close"); // the unread body must not hold a keep-alive socket
    respondWith(req, res, 404, "Not Found");
  };
}
