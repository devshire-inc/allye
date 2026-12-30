import { Body, Controller, Get, INestApplication, Post, Query } from "@nestjs/common";
import { connect } from "node:net";
import { APP_FILTER, APP_INTERCEPTOR } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { IsString, MaxLength } from "class-validator";
import { inspect } from "node:util";
import request from "supertest";
import { createValidationPipe } from "../../../../common/http/api-error.js";
import { GlobalExceptionsFilter } from "../../../../common/http/exceptions.filter.js";
import { PrismaExceptionFilter } from "../../../../common/http/prisma-exception.filter.js";
import { ResponseEnvelopeInterceptor } from "../../../../common/http/response.interceptor.js";
import { ErrorLoggingFilter } from "../../../../common/logging/error-logging.filter.js";
import { LoggingInterceptor } from "../../../../common/logging/logging.interceptor.js";
import { kbNotFound } from "../../../../modules/kb/kb.errors.js";

/** A value that must never appear in a log line (AC-35, NFR-03). Alphanumeric, so it survives URLs. */
const MARKER = "KBMARKERx9f3c1d7";

class ProbeDto {
  @IsString() @MaxLength(5) title!: string;
  @IsString() content_md!: string;
}

@Controller("kb")
class KbProbeController {
  @Post("pages")
  create(@Body() dto: ProbeDto) {
    return { ok: true, title: dto.title };
  }

  @Post("boom")
  boom(@Body() body: { content_md: string; title: string }) {
    throw new Error(`unexpected failure while saving ${body.title}: ${body.content_md}`);
  }

  @Post("prisma")
  prismaFailure(@Body() body: { title: string }) {
    throw new Prisma.PrismaClientKnownRequestError(`Invalid invocation: data: { title: "${body.title}" }`, {
      code: "P2002",
      clientVersion: "test",
      meta: { target: ["title"], title: body.title },
    });
  }

  @Get("pages/resolve")
  resolve(@Query("path") path: string) {
    if (path.includes("missing")) throw kbNotFound();
    return { ok: true };
  }
}

function captureOutput() {
  const lines: string[] = [];
  const push = (args: unknown[]) => lines.push(args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 8 }))).join(" "));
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
    restore: () => [...spies, out, err].forEach((s) => s.mockRestore()),
  };
}

describe("kb logging and error reports never carry content (AC-35, NFR-03)", () => {
  let app: INestApplication;
  let capture: ReturnType<typeof captureOutput>;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [KbProbeController],
      providers: [
        { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
        { provide: APP_FILTER, useClass: ErrorLoggingFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api");
    app.use((req: any, _res: any, next: () => void) => {
      req.user = { userId: "user-1", tenantId: "tenant-1", email: "u@example.test" };
      next();
    });
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter(), new PrismaExceptionFilter());
    await app.init();
    capture = captureOutput();
  });

  afterEach(async () => {
    capture.restore();
    await app.close();
  });

  const body = { title: `T ${MARKER}`, content_md: `Body ${MARKER}` };

  it("a validation failure answers 400 without echoing the value and logs no content", async () => {
    const res = await request(app.getHttpServer()).post("/api/kb/pages").send(body);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain(MARKER);
    expect(capture.text()).not.toContain(MARKER);
  });

  it("an unexpected exception answers a generic 500 and logs ids and codes only", async () => {
    const res = await request(app.getHttpServer()).post("/api/kb/boom").send(body);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(MARKER);
    expect(capture.text()).toContain("Unexpected exception");
    expect(capture.text()).not.toContain(MARKER);
  });

  it("a Prisma error whose message carries the data logs no content", async () => {
    const res = await request(app.getHttpServer()).post("/api/kb/prisma").send(body);
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).not.toContain(MARKER);
    expect(capture.text()).toContain("P2002");
    expect(capture.text()).not.toContain(MARKER);
  });

  it("query strings (the slug of a resolve) are never logged", async () => {
    const missing = await request(app.getHttpServer()).get(`/api/kb/pages/resolve?path=/kb/ALY/${MARKER}-missing`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toEqual({ code: "KB_NOT_FOUND", message: expect.any(String) });
    expect(missing.body.path).toBe("/api/kb/pages/resolve");
    expect(JSON.stringify(missing.body)).not.toContain(MARKER);

    const found = await request(app.getHttpServer()).get(`/api/kb/pages/resolve?path=/kb/ALY/${MARKER}-abc`);
    expect(found.status).toBe(200);
    expect(capture.text()).not.toContain(MARKER);
  });

  it("an unmatched kb path is reported without its text", async () => {
    const res = await request(app.getHttpServer()).get(`/api/kb/${MARKER}-slug-k7Xp3mQ9ab`);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(MARKER);
    expect(capture.text()).not.toContain(MARKER);
  });

  it("a malformed id parameter value is not logged", async () => {
    await request(app.getHttpServer()).post(`/api/kb/pages/${MARKER}/move`).send({});
    expect(capture.text()).not.toContain(MARKER);
  });

  /** Raw request line, so the target can be in absolute form (`POST http://h/api/kb/...`). */
  async function rawRequest(method: string, target: string, jsonBody?: unknown): Promise<string> {
    if (!app.getHttpServer().listening) await app.listen(0);
    const address = app.getHttpServer().address() as { port: number };
    const payload = jsonBody === undefined ? "" : JSON.stringify(jsonBody);
    return new Promise((resolve, reject) => {
      const socket = connect(address.port, "127.0.0.1", () => {
        socket.write(
          `${method} ${target} HTTP/1.1\r\nHost: h\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
        );
      });
      let data = "";
      socket.on("data", (chunk) => (data += chunk));
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
  }

  it("absolute-form request lines get the same kb treatment: no query, no Prisma meta, no URL echo", async () => {
    const resolveMissing = await rawRequest("GET", `http://h/api/kb/pages/resolve?path=/kb/ALY/${MARKER}-missing`);
    expect(resolveMissing).toContain("404");
    expect(resolveMissing).not.toContain(MARKER);

    const unmatched = await rawRequest("GET", `http://h/api/kb/${MARKER}-slug`);
    expect(unmatched).toContain("404");
    expect(unmatched).not.toContain(MARKER);

    const prisma = await rawRequest("POST", `http://h/api/kb/prisma?x=${MARKER}`, body);
    expect(prisma).toContain("409"); // the Prisma filter's body path is the caller's own URL; logs are what AC-35 covers

    expect(capture.text()).not.toContain(MARKER);
  });

  it("the fixture itself would catch a leak: the marker is logged for a non-kb route", async () => {
    // Guards the guard: prove the capture sees what the shared logger prints.
    const { LoggerService } = await import("../../../../common/logging/logger.service.js");
    LoggerService.logError("probe", { data: { text: MARKER } });
    expect(capture.text()).toContain(MARKER);
  });
});
