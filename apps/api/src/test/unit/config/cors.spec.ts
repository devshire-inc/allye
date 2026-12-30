import cors from "cors";
import express from "express";
import request from "supertest";

import { createCorsOptions, CORS_ALLOWED_HEADERS } from "../../../config/cors.js";
import { defaultCorsOrigins } from "../../../config/environments.js";

const PRODUCTION_ORIGINS = ["https://allye.app"];

describe("CORS configuration", () => {
  it("allows x-device-name on a cross-origin decision preflight (ALY-268.15)", async () => {
    const app = express();
    app.use(cors(createCorsOptions(PRODUCTION_ORIGINS)));
    const response = await request(app)
      .options("/api/live/requests/abc/decision")
      .set("Origin", "https://allye.app")
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "authorization,content-type,x-device-name")
      .expect(204);
    const allowed = response.headers["access-control-allow-headers"].split(",").map((h: string) => h.trim().toLowerCase());
    expect(allowed).toContain("x-device-name");
  });

  it("allows the production login preflight headers without using a wildcard origin", async () => {
    const productionOrigins = PRODUCTION_ORIGINS;
    const corsOptions = createCorsOptions(productionOrigins);
    const app = express();
    app.use(cors(corsOptions));

    const response = await request(app)
      .options("/api/auth/login")
      .set("Origin", "https://allye.app")
      .set("Access-Control-Request-Method", "POST")
      .set(
        "Access-Control-Request-Headers",
        "authorization,content-type,x-allye-channel,x-correlation-id,x-request-id,x-team-id",
      )
      .expect(204);

    const allowedHeaders = response.headers["access-control-allow-headers"]
      .split(",")
      .map((header: string) => header.trim().toLowerCase());

    expect(response.headers["access-control-allow-origin"]).toBe(
      "https://allye.app",
    );
    expect(response.headers["access-control-allow-credentials"]).toBe("true");
    expect(response.headers["access-control-expose-headers"]).not.toMatch(
      /chat|conversation/i,
    );
    expect(corsOptions.credentials).toBe(true);
    expect(CORS_ALLOWED_HEADERS).toEqual(
      expect.arrayContaining([
        "Content-Type",
        "Authorization",
        "Accept",
        "Origin",
        "X-Requested-With",
        "x-correlation-id",
        "x-request-id",
        "X-Team-Id",
        "X-Allye-Channel",
      ]),
    );
    expect(allowedHeaders).toEqual(
      expect.arrayContaining([
        "authorization",
        "content-type",
        "x-allye-channel",
        "x-correlation-id",
        "x-request-id",
        "x-team-id",
      ]),
    );
  });

  it.each(["production", "staging"])("without CORS_ORIGIN a %s server allows no other origin", async (nodeEnv) => {
    expect(defaultCorsOrigins(nodeEnv)).toEqual([]);
    const app = express();
    app.use(cors(createCorsOptions(defaultCorsOrigins(nodeEnv))));
    const response = await request(app).options("/api/auth/login").set("Origin", "http://localhost:3000");
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("without CORS_ORIGIN a development server allows the local web app", () => {
    expect(defaultCorsOrigins("development")).toContain("http://localhost:3000");
    expect(defaultCorsOrigins(undefined)).toContain("http://127.0.0.1:5173");
  });

  it("exposes X-Total-Count (AC-06) while keeping the existing exposed headers", () => {
    const exposed = createCorsOptions(["https://allye.app"]).exposedHeaders as string[];

    expect(exposed).toEqual(
      expect.arrayContaining([
        "Content-Range",
        "X-Content-Range",
        "x-correlation-id",
        "x-request-id",
        "X-Total-Count",
      ]),
    );
  });

  it("allows x-mfa-ticket in the preflight of GET /auth/mfa/factors (ALY-225 D-01)", async () => {
    const app = express();
    app.use(cors(createCorsOptions(PRODUCTION_ORIGINS)));

    const response = await request(app)
      .options("/api/auth/mfa/factors")
      .set("Origin", "https://allye.app")
      .set("Access-Control-Request-Method", "GET")
      .set("Access-Control-Request-Headers", "x-mfa-ticket")
      .expect(204);

    const allowed = response.headers["access-control-allow-headers"]
      .split(",")
      .map((header: string) => header.trim().toLowerCase());
    expect(allowed).toContain("x-mfa-ticket");
    expect(CORS_ALLOWED_HEADERS.map((h) => h.toLowerCase())).toContain("x-mfa-ticket");
  });
});
