import type { NestExpressApplication } from "@nestjs/platform-express";
import type { NextFunction, Request, Response } from "express";

/**
 * Two things that Express 5 no longer does by itself and the handlers and guards expect: a query string with brackets
 * is parsed into arrays and objects (`?tags[]=a`), and `req.body` is `{}`, not undefined, in a request without a body.
 * Call after the OAuth v2 mounts (the provider reads `req.body` itself) and before the body parsers.
 */
export function applyRequestDefaults(app: Pick<NestExpressApplication, "set" | "use">): void {
  app.set("query parser", "extended");
  app.use((req: Request, _res: Response, next: NextFunction) => {
    req.body ??= {};
    next();
  });
}
