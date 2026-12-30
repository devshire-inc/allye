import { Controller, Get, INestApplication, Param } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { GlobalExceptionsFilter } from "../../../../common/http/exceptions.filter.js";
import {
  fromContentViolation,
  kbBlockConflict,
  kbForbidden,
  kbNotFound,
  kbStaleRevision,
} from "../../../../modules/kb/kb.errors.js";

@Controller("kb")
class KbErrorProbeController {
  @Get("e/:kind")
  fail(@Param("kind") kind: string) {
    switch (kind) {
      case "not-found":
        throw kbNotFound();
      case "forbidden":
        throw kbForbidden();
      case "stale":
        throw kbStaleRevision({ revision: 4, content_md: "current", content_sha256: "abc" });
      case "conflict":
        throw kbBlockConflict({
          revision: 4,
          content_md: "current",
          conflicts: [{ base_index: 0, mine: "a", theirs: "b", kind: "both_changed" }],
        });
      case "busy":
        throw fromContentViolation("limit.content_busy");
      case "unavailable":
        throw fromContentViolation("limit.content_unavailable");
      case "size":
        throw fromContentViolation("limit.content_size");
      default:
        throw fromContentViolation("content.link_target");
    }
  }
}

describe("kb errors through the real GlobalExceptionsFilter (D-04)", () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [KbErrorProbeController] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api");
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const get = (kind: string) => request(app.getHttpServer()).get(`/api/kb/e/${kind}`);

  it("delivers the { code, message } object for KB_NOT_FOUND, identical for every request", async () => {
    const a = await get("not-found");
    const b = await get("not-found");
    expect(a.status).toBe(404);
    expect(a.body.error.statusCode).toBe(404);
    expect(a.body.error.message).toEqual({ code: "KB_NOT_FOUND", message: expect.any(String) });
    expect(a.body.error.message).toEqual(b.body.error.message);
    expect(a.body.path).toBe("/api/kb/e/:kind");
  });

  it("delivers 403, 409 stale and 409 conflict bodies with their details", async () => {
    const forbidden = await get("forbidden");
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.message.code).toBe("KB_FORBIDDEN");

    const stale = await get("stale");
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toMatchObject({
      code: "KB_STALE_REVISION",
      details: { revision: 4, content_md: "current" },
    });

    const conflict = await get("conflict");
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.message.details.conflicts).toEqual([
      { base_index: 0, mine: "a", theirs: "b", kind: "both_changed" },
    ]);
  });

  it("maps content rules: 422 invalid content, 422 size limit", async () => {
    const invalid = await get("rule");
    expect(invalid.status).toBe(422);
    expect(invalid.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "content.link_target" } });
    const size = await get("size");
    expect(size.status).toBe(422);
    expect(size.body.error.message).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "content_size" } });
  });

  it("busy is 429 KB_LIMIT_EXCEEDED with Retry-After; unavailable is a generic 503 with Retry-After", async () => {
    const busy = await get("busy");
    expect(busy.status).toBe(429);
    expect(busy.headers["retry-after"]).toBe("2");
    expect(busy.body.error.message).toMatchObject({
      code: "KB_LIMIT_EXCEEDED",
      details: { limit: "content_validation_concurrency" },
    });

    const down = await get("unavailable");
    expect(down.status).toBe(503);
    expect(down.headers["retry-after"]).toBe("5");
    expect(JSON.stringify(down.body)).not.toContain("KB_");
  });
});
