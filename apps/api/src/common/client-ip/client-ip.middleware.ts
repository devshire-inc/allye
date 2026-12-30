import type { NextFunction, Request, Response } from "express";
import { LoggerService } from "../logging/logger.service.js";
import { runWithClientIp } from "./client-ip.context.js";
import { isPublicIp } from "./is-public-ip.js";

/**
 * ALY-226 BR-01/BR-03: stores req.ip (post trust-proxy) for the whole request.
 * Only req.ip is read: never sb-forwarded-for, x-forwarded-for or cf-connecting-ip.
 * A non-public or missing value is stored as undefined and logged without the value.
 */
export function createClientIpMiddleware() {
  return (req: Request, _res: Response, next: NextFunction): void => {
    let ip: string | undefined;
    try {
      const candidate = req.ip;
      if (isPublicIp(candidate)) {
        ip = candidate;
      } else {
        LoggerService.logWarn("client_ip_not_forwardable");
      }
    } catch {
      ip = undefined;
    }
    runWithClientIp(ip, next);
  };
}
