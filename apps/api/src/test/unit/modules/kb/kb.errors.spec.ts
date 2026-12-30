import { HttpException, ServiceUnavailableException } from "@nestjs/common";
import {
  KB_ERROR_CODES,
  KB_ERROR_STATUS,
  KbDomainError,
  fromContentViolation,
  kbBlockConflict,
  kbForbidden,
  kbInvalidContent,
  kbLimitExceeded,
  kbNotFound,
  kbStaleRevision,
} from "../../../../modules/kb/kb.errors.js";
import { KB_CONTENT_RULES } from "../../../../modules/kb/content-guard/index.js";

describe("KbDomainError", () => {
  it("has exactly the six closed codes with the statuses of D-04", () => {
    expect([...KB_ERROR_CODES].sort()).toEqual(
      [
        "KB_BLOCK_CONFLICT",
        "KB_FORBIDDEN",
        "KB_INVALID_CONTENT",
        "KB_LIMIT_EXCEEDED",
        "KB_NOT_FOUND",
        "KB_STALE_REVISION",
      ].sort(),
    );
    expect(KB_ERROR_STATUS).toEqual({
      KB_FORBIDDEN: 403,
      KB_NOT_FOUND: 404,
      KB_BLOCK_CONFLICT: 409,
      KB_STALE_REVISION: 409,
      KB_LIMIT_EXCEEDED: 422,
      KB_INVALID_CONTENT: 422,
    });
  });

  it("is an HttpException whose body is { code, message, details? }", () => {
    const err = new KbDomainError("KB_FORBIDDEN", "You can read this page but not change it.");
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(403);
    expect(err.getResponse()).toEqual({ code: "KB_FORBIDDEN", message: "You can read this page but not change it." });
    const withDetails = new KbDomainError("KB_STALE_REVISION", "Stale.", { details: { revision: 4 } });
    expect(withDetails.getResponse()).toEqual({ code: "KB_STALE_REVISION", message: "Stale.", details: { revision: 4 } });
  });

  it("allows an explicit 429 only for KB_LIMIT_EXCEEDED", () => {
    const rate = new KbDomainError("KB_LIMIT_EXCEEDED", "Too many saves.", { status: 429 });
    expect(rate.getStatus()).toBe(429);
    expect(() => new KbDomainError("KB_FORBIDDEN", "x", { status: 429 })).toThrow();
    expect(() => new KbDomainError("KB_LIMIT_EXCEEDED", "x", { status: 500 as never })).toThrow();
  });

  it("KB_NOT_FOUND has one body for every cause and never echoes an id", () => {
    const a = kbNotFound();
    const b = kbNotFound();
    expect(a.getStatus()).toBe(404);
    expect(a.getResponse()).toEqual(b.getResponse());
    expect(JSON.stringify(a.getResponse())).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(Object.keys(a.getResponse() as object).sort()).toEqual(["code", "message"]);
  });

  it("helpers build the documented codes", () => {
    expect(kbForbidden().code).toBe("KB_FORBIDDEN");
    expect(kbLimitExceeded("content_size").getResponse()).toMatchObject({
      code: "KB_LIMIT_EXCEEDED",
      details: { limit: "content_size" },
    });
    expect(kbLimitExceeded("saves_per_minute", { status: 429 }).getStatus()).toBe(429);
    expect(kbInvalidContent("content.link_target").getResponse()).toMatchObject({
      code: "KB_INVALID_CONTENT",
      details: { rule: "content.link_target" },
    });
    expect(kbStaleRevision({ revision: 3, content_md: "x" }).getStatus()).toBe(409);
    expect(kbBlockConflict({ revision: 3, content_md: "x", conflicts: [] }).getResponse()).toMatchObject({
      code: "KB_BLOCK_CONFLICT",
    });
  });
});

describe("fromContentViolation", () => {
  it("maps busy to 429 KB_LIMIT_EXCEEDED naming the pool limit, with Retry-After", () => {
    const err = fromContentViolation("limit.content_busy");
    expect(err).toBeInstanceOf(KbDomainError);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "content_validation_concurrency" } });
    expect((err as KbDomainError).headers).toEqual({ "Retry-After": "2" });
  });

  it("maps unavailable to a plain 503 without a kb code", () => {
    const err = fromContentViolation("limit.content_unavailable");
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err).not.toBeInstanceOf(KbDomainError);
    expect(err.getStatus()).toBe(503);
    expect(JSON.stringify(err.getResponse())).not.toContain("KB_");
  });

  it("maps complexity and size to 422 KB_LIMIT_EXCEEDED", () => {
    for (const rule of ["limit.content_complexity", "limit.content_size"] as const) {
      const err = fromContentViolation(rule);
      expect(err.getStatus()).toBe(422);
      expect(err.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { rule } });
    }
  });

  it("maps every other rule to KB_INVALID_CONTENT naming the rule and never echoing content", () => {
    const others = KB_CONTENT_RULES.filter((r) => !r.startsWith("limit."));
    expect(others.length).toBeGreaterThan(20);
    for (const rule of others) {
      const err = fromContentViolation(rule);
      expect(err.getStatus()).toBe(422);
      const body = err.getResponse() as { code: string; message: string; details: { rule: string } };
      expect(body.code).toBe("KB_INVALID_CONTENT");
      expect(body.details.rule).toBe(rule);
      expect(body.message.length).toBeGreaterThan(10);
    }
  });

  it("falls back to KB_INVALID_CONTENT for an unknown rule name without echoing it", () => {
    const err = fromContentViolation("not.a.rule<script>" as never);
    expect(err.getStatus()).toBe(422);
    expect(JSON.stringify(err.getResponse())).not.toContain("script");
  });
});
