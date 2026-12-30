import type { CorsOptions } from "cors";

export const CORS_ALLOWED_HEADERS = [
  "Content-Type",
  "Authorization",
  "Accept",
  "Origin",
  "X-Requested-With",
  "x-correlation-id",
  "x-request-id",
  "X-Team-Id",
  "X-Allye-Channel",
  "x-mfa-ticket",
  "x-device-name",
];

const CORS_EXPOSED_HEADERS = [
  "Content-Range",
  "X-Content-Range",
  "x-correlation-id",
  "x-request-id",
  "X-Total-Count",
];

export function createCorsOptions(origins: string[]): CorsOptions {
  return {
    origin: origins,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: CORS_ALLOWED_HEADERS,
    exposedHeaders: CORS_EXPOSED_HEADERS,
  };
}
