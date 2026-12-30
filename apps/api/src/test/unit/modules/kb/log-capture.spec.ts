import { APP_FILTER, APP_INTERCEPTOR } from "@nestjs/core";
import { inspect } from "node:util";
import { Prisma } from "@prisma/client";
import { PrismaExceptionFilter } from "../../../../common/http/prisma-exception.filter.js";
import { ErrorLoggingFilter } from "../../../../common/logging/error-logging.filter.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { LoggingInterceptor } from "../../../../common/logging/logging.interceptor.js";
import { loggingConfig } from "../../../../common/logging/logging.config.js";
import {
  AuthzApp,
  AuthzRequest,
  AuthzResponse,
  buildAuthzApp,
  CURRENT_CONTENT_MD,
  FAKE_SIGNED_URL,
  FAKE_UPLOAD_TOKEN,
  PENDING_ATTACHMENT_ID,
  SCENARIOS,
} from "./authz-harness.js";

jest.setTimeout(30000);

/**
 * ALY-42.15, AC-35 / NFR-03: content-free logging for /kb, proven by a log-capture fixture.
 *
 * The REAL kb controllers and services run behind the real LoggingInterceptor, ErrorLoggingFilter,
 * GlobalExceptionsFilter and redact-sensitive helpers (same wiring as app.module + main.ts). Every
 * request carries markers in the places clients put content (body, title, filename, query, heading
 * path, needle, base_md, tokens, signed URLs) and the captured console/stdout/stderr output must not
 * contain a single one, on success and on every error path. Slow-operation logging is forced on, so
 * successful requests are logged too.
 */

const M = {
  title: "TITLEMARKERa7f3c91",
  content: "CONTENTMARKERb82d4e0",
  filename: "FILENAMEMARKERc19e7a2",
  needle: "NEEDLEMARKERd4408bf1",
  baseMd: "BASEMDMARKERe5519c03",
  heading: "HEADINGMARKERf6620d14",
  slug: "SLUGMARKER0a731e25",
  bearer: "BEARERMARKER1b842f36",
  extra: "EXTRAMARKER2c953047",
  secret: "ghp_" + "Zx9Qw3Er7Ty1Ui5Op2As4Df6Gh8Jk0Lm3Nb5", // looks like a GitHub token: rejected by the content guard
  fault: "FAULTMARKER3da64158",
  prismaMeta: "PRISMAMETAMARKER4eb75269",
  link: "LINKMARKER5fc8637a",
  rule: "RULEMARKER60d9748b",
};
const ALL_MARKERS = [...Object.values(M), FAKE_SIGNED_URL, "SIGNEDURLSECRET", FAKE_UPLOAD_TOKEN, "UPLOADURLSECRET"];

function captureOutput() {
  const lines: string[] = [];
  const push = (args: unknown[]) => lines.push(args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 10 }))).join(" "));
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
    jest.spyOn(console, m).mockImplementation((...args: unknown[]) => push(args)),
  );
  const out = jest.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    push([String(chunk)]);
    return true;
  }) as never);
  const err = jest.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    push([String(chunk)]);
    return true;
  }) as never);
  return {
    text: () => lines.join("\n"),
    count: () => lines.length,
    clear: () => (lines.length = 0),
    restore: () => [...spies, out, err].forEach((s) => s.mockRestore()),
  };
}

describe("kb logging never carries content, titles, filenames, needles, tokens or signed URLs (AC-35)", () => {
  let h: AuthzApp;
  let capture: ReturnType<typeof captureOutput>;
  const slowBefore = loggingConfig.slowOperationThresholdMs;

  beforeAll(async () => {
    loggingConfig.slowOperationThresholdMs = -1; // every request is logged, successes included
    h = await buildAuthzApp({
      extraProviders: [
        { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
        { provide: APP_FILTER, useClass: ErrorLoggingFilter },
      ],
      configure: (app) => app.useGlobalFilters(new PrismaExceptionFilter()),
    });
  });
  afterAll(async () => {
    loggingConfig.slowOperationThresholdMs = slowBefore;
    await h.close();
  });
  beforeEach(() => {
    capture = captureOutput();
  });
  afterEach(() => {
    capture.restore();
    h.faults.insertPage = null;
  });

  const company = SCENARIOS.company;
  const project = SCENARIOS.project;

  async function send(req: AuthzRequest, principal = "tenantAdmin", docset = "full", options: { mcp?: boolean } = {}): Promise<AuthzResponse> {
    const res = await h.call(principal, docset, req, options);
    // Nothing of what was sent comes back in an error body either.
    if (res.status >= 400) {
      const echoed = ALL_MARKERS.filter((m) => JSON.stringify(res.body).includes(m));
      expect({ status: res.status, echoed }).toEqual({ status: res.status, echoed: [] });
    }
    return res;
  }

  const leaks = () => ALL_MARKERS.filter((m) => capture.text().includes(m));

  it("the fixture would catch a leak: a marker passed to the shared logger is captured", () => {
    LoggerService.logError("probe", { data: { text: M.content } });
    expect(capture.text()).toContain(M.content);
  });

  it("create with secret-looking content: 422 without the value; the title, content and token never reach a log", async () => {
    const res = await send({
      method: "POST",
      path: "/kb/pages",
      body: { space: company.spaceId, title: M.title, content_md: `${M.content}\n\ntoken ${M.secret}\n` },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.message.code).toBe("KB_INVALID_CONTENT");
    expect(capture.count()).toBeGreaterThan(0);
    expect(capture.text()).toContain("/api/kb/pages");
    expect(leaks()).toEqual([]);
    expect(capture.text()).not.toContain(M.secret);
    expect(capture.text()).not.toContain("Zx9Qw3Er7Ty1");
  });

  it("a successful create and a successful save are logged without the page text", async () => {
    const created = await send({ method: "POST", path: "/kb/pages", body: { space: company.spaceId, title: M.title, content_md: M.content } });
    expect(created.status).toBe(201);
    const saved = await send({
      method: "PUT",
      path: `/kb/pages/${company.pageId}`,
      body: { title: M.title, content_md: `# ${M.heading}\n${M.content}\n`, base_revision: 5 },
    });
    expect(saved.status).toBe(200);
    expect(capture.count()).toBeGreaterThan(0);
    expect(leaks()).toEqual([]);
  });

  it("a stale save whose changes touch different blocks MERGES (200 merged:true) and logs no base_md, title or content", async () => {
    // Revision 7 of the page in the revision log: the base the client edited, carrying a marker in the block the server deleted.
    h.revisions.set(7, `# Intro\nBody\n\nTail ${M.baseMd}\n`);
    const res = await send({
      method: "PUT",
      path: `/kb/pages/${company.pageId}`,
      body: { content_md: `# Intro ${M.content}\nBody\n\nTail ${M.baseMd}\n`, base_revision: 7, base_md: `# Intro\nBody\n\nTail ${M.baseMd}\n` },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ merged: true, revision: expect.any(Number) });
    expect(capture.count()).toBeGreaterThan(0);
    expect(leaks()).toEqual([]);
  });

  it("a stale save whose changes collide answers 409 KB_BLOCK_CONFLICT; the conflict text stays in the response, never in a log", async () => {
    h.revisions.set(8, `# Intro\nOldbody ${M.baseMd}\n`);
    const res = await h.call("tenantAdmin", "full", {
      method: "PUT",
      path: `/kb/pages/${company.pageId}`,
      body: { content_md: `# Intro\nMine ${M.content}\n`, base_revision: 8, base_md: `# Intro\nOldbody ${M.baseMd}\n` },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.message.code).toBe("KB_BLOCK_CONFLICT");
    expect(res.body.error.message.details.conflicts).toEqual([
      { base_index: 2, kind: "both_inserted", mine: `Mine ${M.content}\n`, theirs: "Body\n" },
    ]);
    expect(res.body.error.message.details.content_md).toBe(CURRENT_CONTENT_MD);
    expect(capture.count()).toBeGreaterThan(0);
    expect(capture.text()).toMatch(/409/);
    expect(leaks()).toEqual([]);
  });

  it("a stale save without base_md answers KB_STALE_REVISION (the current content stays in the response only)", async () => {
    const res = await h.call("tenantAdmin", "full", {
      method: "PUT",
      path: `/kb/pages/${company.pageId}`,
      body: { title: M.title, content_md: `${M.content}\n`, base_revision: 2 },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatchObject({ code: "KB_STALE_REVISION", details: { revision: 5, content_md: CURRENT_CONTENT_MD } });
    expect(capture.text()).not.toContain("Body"); // the page's own content (the response's `details`) is not logged either
    expect(capture.count()).toBeGreaterThan(0);
    expect(leaks()).toEqual([]);
  });

  it("an agent whole-page write without base_content_sha256 is 422 save.base_content_sha256_required and logs nothing of the write", async () => {
    const res = await send(
      { method: "PUT", path: `/kb/pages/${project.pageId}`, body: { title: M.title, content_md: `${M.content}\n`, base_revision: 5 } },
      "editor",
      "full",
      { mcp: true },
    );
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "save.base_content_sha256_required" } });
    expect(capture.count()).toBeGreaterThan(0);
    expect(leaks()).toEqual([]);
  });

  it.each([
    ["an HTML tag", `<script>alert("${M.rule}")</script>`, "content."],
    ["a bidirectional control character", `before \u202E${M.rule} after`, "content."],
    ["two consecutive ZWJ", `a\u200D\u200D${M.rule}`, "content."],
    ["a link target outside the allowlist", `[click](javascript:${M.link}/${M.rule})`, "content."],
    ["an image that is not a kb attachment", `![x](https://tracker.example.test/${M.link}.png)`, "content."],
  ])("content rejection (%s): 422 KB_INVALID_CONTENT names the rule and echoes none of the text, in the response or a log", async (_label, content, rulePrefix) => {
    const res = await send({ method: "POST", path: "/kb/pages", body: { space: company.spaceId, title: M.title, content_md: content } });
    expect(res.status).toBe(422);
    expect(res.body.error.message.code).toBe("KB_INVALID_CONTENT");
    expect(res.body.error.message.details.rule).toEqual(expect.stringMatching(new RegExp(`^${rulePrefix.replace(".", "\\.")}`)));
    expect(capture.count()).toBeGreaterThan(0);
    expect(leaks()).toEqual([]);
  });

  it("a title with an invisible character is refused without echoing it", async () => {
    const res = await send({ method: "POST", path: "/kb/pages", body: { space: company.spaceId, title: `${M.title}\u200B`, content_md: "x" } });
    expect(res.status).toBe(422);
    expect(res.body.error.message.details.rule).toEqual(expect.stringMatching(/^title\./));
    expect(leaks()).toEqual([]);
  });

  it("redact: the needle is never logged, on success or when refused", async () => {
    const ok = await send({ method: "POST", path: `/kb/pages/${company.pageId}/redact`, body: { text: `${M.needle}-${M.needle}` } });
    expect(ok.status).toBe(200);
    const denied = await send({ method: "POST", path: `/kb/pages/${project.pageId}/redact`, body: { text: `${M.needle}-${M.needle}` } }, "editor");
    expect(denied.status).toBe(403);
    const unknown = await send({ method: "POST", path: "/kb/pages/00000000-0000-4000-8000-000000009999/redact", body: { text: `${M.needle}-${M.needle}` } });
    expect(unknown.status).toBe(404);
    const tooShort = await send({ method: "POST", path: `/kb/pages/${company.pageId}/redact`, body: { text: M.needle.slice(0, 4) } });
    expect(tooShort.status).toBe(422);
    expect(tooShort.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "version.invalid_input" } });
    expect(capture.count()).toBeGreaterThan(0);
    expect(leaks()).toEqual([]);
  });

  it("upload: the filename, the staging token and the signed upload url are never logged; neither is the signed read url", async () => {
    const up = await send({
      method: "POST",
      path: `/kb/pages/${company.pageId}/attachments/upload-url`,
      body: { filename: `${M.filename}.png`, mime_type: "image/png", size_bytes: 1024 },
    });
    expect(up.status).toBe(200);
    expect(up.body.data.token).toBe(FAKE_UPLOAD_TOKEN); // the response carries it; logs must not
    const bad = await send({
      method: "POST",
      path: `/kb/pages/${company.pageId}/attachments/upload-url`,
      body: { filename: `${M.filename}.exe`, mime_type: "application/x-msdownload", size_bytes: 1024 },
    });
    expect(bad.status).toBe(422);
    expect(bad.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "attachment.type_not_allowed" } });
    const signed = await send({ method: "GET", path: `/kb/attachments/${company.attachmentId}/url` });
    expect(signed.status).toBe(200);
    expect(signed.body.data.url).toBe(FAKE_SIGNED_URL);
    const batch = await send({ method: "POST", path: `/kb/pages/${company.pageId}/attachments/sign`, body: { attachment_ids: [company.attachmentId] } });
    expect(batch.status).toBe(200);
    expect(capture.count()).toBeGreaterThan(0);
    expect(leaks()).toEqual([]);
  });

  it("completing an upload whose bytes do not match the declaration: 422 and no token, filename or object text in a log", async () => {
    h.storage.staged = new TextEncoder().encode(`not a png ${M.content}`);
    try {
      const res = await send({ method: "POST", path: `/kb/attachments/${PENDING_ATTACHMENT_ID}/complete` });
      expect(res.status).toBe(422);
      expect(res.body.error.message.code).toBe("KB_INVALID_CONTENT");
      expect(res.body.error.message.details.rule).toEqual(expect.stringMatching(/^attachment\./));
      expect(capture.count()).toBeGreaterThan(0);
      expect(leaks()).toEqual([]);
    } finally {
      h.storage.staged = null;
    }
  });

  it("a Prisma error whose message and meta carry the data answers 429 contention and logs ids and codes only", async () => {
    h.faults.insertPage = new Prisma.PrismaClientKnownRequestError(`Invalid invocation: data: { title: "${M.fault}", content_md: "${M.content}" }`, {
      code: "P2002",
      clientVersion: "test",
      meta: { target: ["title", M.prismaMeta], title: M.fault },
    });
    const res = await h.call("tenantAdmin", "full", { method: "POST", path: "/kb/pages", body: { space: company.spaceId, title: M.fault, content_md: M.content } });
    // A unique violation on the page insert is the retry-then-contention path of the space write (429), not a 500.
    expect(res.status).toBe(429);
    expect(res.body.error.message).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "space_write_contention" } });
    expect(JSON.stringify(res.body)).not.toContain(M.fault);
    expect(JSON.stringify(res.body)).not.toContain(M.prismaMeta);
    expect(capture.count()).toBeGreaterThan(0);
    expect([...ALL_MARKERS, M.prismaMeta].filter((m) => capture.text().includes(m))).toEqual([]);
  });

  it("another Prisma error code (raw query failure) with data in message and meta: status pinned, nothing logged", async () => {
    h.faults.insertPage = new Prisma.PrismaClientKnownRequestError(`Raw query failed: INSERT ... VALUES ('${M.fault}', '${M.content}')`, {
      code: "P2010",
      clientVersion: "test",
      meta: { code: "22021", message: `invalid byte sequence ${M.prismaMeta}`, target: [M.prismaMeta] },
    });
    const res = await h.call("tenantAdmin", "full", { method: "POST", path: "/kb/pages", body: { space: company.spaceId, title: M.fault, content_md: M.content } });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(M.fault);
    expect(JSON.stringify(res.body)).not.toContain(M.prismaMeta);
    expect(capture.text()).toContain("Unexpected exception");
    expect([...ALL_MARKERS, M.prismaMeta].filter((m) => capture.text().includes(m))).toEqual([]);
  });

  it("capture: the note's title and text are never logged", async () => {
    const ok = await send({ method: "POST", path: "/kb/personal/capture", body: { title: M.title, content_md: M.content } }, "personalOwner", "none");
    expect(ok.status).toBe(201);
    const refused = await send({ method: "POST", path: "/kb/personal/capture", body: { title: M.title, content_md: M.content } }, "orphanedOwner");
    expect(refused.status).toBe(404);
    expect(capture.count()).toBeGreaterThan(0);
    expect(leaks()).toEqual([]);
  });

  it("query strings, slugs and heading paths are never logged (resolve, section read and write, diff, versions)", async () => {
    const resolve = await send({ method: "GET", path: "/kb/pages/resolve", query: { path: `/kb/ALY/${M.slug}-${company.shortId}` } });
    expect(resolve.status).toBe(200);
    const missing = await send({ method: "GET", path: "/kb/pages/resolve", query: { path: `/kb/ALY/${M.slug}-${M.extra}` } });
    expect(missing.status).toBe(404);
    const section = await send({ method: "GET", path: `/kb/pages/${company.pageId}/section`, query: { path: [M.heading, M.extra] } });
    expect(section.status).toBe(422);
    expect(section.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "section.not_found" } });
    const write = await send({
      method: "PUT",
      path: `/kb/pages/${project.pageId}/section`,
      body: { path: [M.heading], mode: "append", text: M.content, base_revision: 5 },
    }, "memberNoEdit");
    expect(write.status).toBe(403);
    const diff = await send({ method: "GET", path: `/kb/pages/${company.pageId}/diff`, query: { from: M.extra, to: "2" } });
    expect(diff.status).toBe(404);
    expect(diff.body.error.message.code).toBe("KB_NOT_FOUND");
    expect(capture.count()).toBeGreaterThan(0);
    expect(leaks()).toEqual([]);
  });

  it("validation failures answer without the values and log none", async () => {
    const res = await send({
      method: "POST",
      path: "/kb/pages",
      body: { space: company.spaceId, title: { nested: M.title }, content_md: { nested: M.content }, mission_ref: M.extra },
    });
    expect(res.status).toBe(400);
    const extra = await send({ method: "POST", path: "/kb/pages", body: { space: company.spaceId, title: "x", unexpected_field: M.content } });
    expect(extra.status).toBe(400);
    const nonStringSpace = await send({ method: "POST", path: "/kb/pages", body: { space: [M.extra], title: M.title } });
    expect(nonStringSpace.status).toBe(400);
    expect(capture.count()).toBeGreaterThan(0);
    expect(leaks()).toEqual([]);
  });

  it("an unexpected failure with data in its message answers a generic 500 and logs ids and codes only", async () => {
    h.faults.insertPage = new Error(`insert failed for title "${M.fault}" with content "${M.content}" token ${M.secret}`);
    const res = await h.call("tenantAdmin", "full", {
      method: "POST",
      path: "/kb/pages",
      body: { space: company.spaceId, title: M.fault, content_md: M.content },
    });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(M.fault);
    expect(JSON.stringify(res.body)).not.toContain(M.content);
    expect(capture.count()).toBeGreaterThan(0);
    expect(capture.text()).toContain("Unexpected exception");
    expect(leaks()).toEqual([]);
    expect(capture.text()).not.toContain(M.fault);
    expect(capture.text()).not.toContain(M.secret);
  });

  it("the Authorization header and the user's tokens are never logged", async () => {
    const res = await h.call("tenantAdmin", "full", { method: "GET", path: `/kb/pages/${company.pageId}` });
    expect(res.status).toBe(200);
    const agent = await h.call("editor", "full", { method: "DELETE", path: `/kb/pages/${company.pageId}` }, { mcp: true });
    expect(agent.status).toBe(403);
    expect(capture.text()).not.toContain("Bearer t");
    expect(capture.text()).not.toContain(M.bearer);
    expect(capture.count()).toBeGreaterThan(0);
  });

  it("an unmatched /kb path is reported without its text, with and without a query", async () => {
    const res = await h.call("tenantAdmin", "full", { method: "GET", path: `/kb/${M.slug}/${M.extra}`, query: { q: M.content } });
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(M.slug);
    expect(leaks()).toEqual([]);
  });
});

describe("kb logging on a rate limit (429) with the real KbRateLimiter (AC-35, AC-34)", () => {
  let h: AuthzApp;
  let capture: ReturnType<typeof captureOutput>;
  const slowBefore = loggingConfig.slowOperationThresholdMs;
  const envBefore = process.env.KB_RATE_CREATES_PER_MINUTE;

  beforeAll(async () => {
    loggingConfig.slowOperationThresholdMs = -1;
    process.env.KB_RATE_CREATES_PER_MINUTE = "1"; // one page create per user per minute: the second is 429
    h = await buildAuthzApp({
      realRates: true,
      extraProviders: [
        { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
        { provide: APP_FILTER, useClass: ErrorLoggingFilter },
      ],
    });
  });
  afterAll(async () => {
    loggingConfig.slowOperationThresholdMs = slowBefore;
    if (envBefore === undefined) delete process.env.KB_RATE_CREATES_PER_MINUTE;
    else process.env.KB_RATE_CREATES_PER_MINUTE = envBefore;
    await h.close();
  });
  beforeEach(() => {
    capture = captureOutput();
  });
  afterEach(() => capture.restore());

  it("the second create of the minute is 429 KB_LIMIT_EXCEEDED naming the limit with Retry-After, and nothing of the page is logged", async () => {
    const body = { space: SCENARIOS.company.spaceId, title: M.title, content_md: M.content };
    const first = await h.call("tenantAdmin", "full", { method: "POST", path: "/kb/pages", body });
    expect(first.status).toBe(201);
    const second = await h.call("tenantAdmin", "full", { method: "POST", path: "/kb/pages", body });
    expect(second.status).toBe(429);
    expect(second.body.error.message).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "creates_per_minute" } });
    expect(Number(second.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(second.body)).not.toContain(M.title);
    expect(capture.count()).toBeGreaterThan(0);
    expect(capture.text()).toMatch(/429/);
    expect(ALL_MARKERS.filter((m) => capture.text().includes(m))).toEqual([]);
  });
});
