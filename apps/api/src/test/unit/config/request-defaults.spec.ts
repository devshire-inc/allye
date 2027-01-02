import { Body, Controller, Get, INestApplication, Post, Query } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { applyJsonBodyLimit } from "../../../config/body-parser.js";
import { applyRequestDefaults } from "../../../config/request-defaults.js";

@Controller("echo")
class EchoController {
  @Get()
  query(@Query() query: unknown) {
    return { query };
  }

  @Post()
  body(@Body() body: unknown) {
    return { body };
  }
}

describe("request defaults", () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [EchoController] }).compile();
    const nest = moduleRef.createNestApplication<NestExpressApplication>();
    applyRequestDefaults(nest);
    applyJsonBodyLimit(nest, "1mb");
    app = nest;
    await app.init();
  });
  afterAll(async () => app.close());

  it("parses brackets of the query string into arrays and objects", async () => {
    const res = await request(app.getHttpServer()).get("/echo?tags[]=a&tags[]=b&page[size]=5&q=x&q=y").expect(200);
    expect(res.body.query).toEqual({ tags: ["a", "b"], page: { size: "5" }, q: ["x", "y"] });
  });

  it("gives an empty object for a request without a body or with a body that no parser reads", async () => {
    const http = app.getHttpServer();
    expect((await request(http).post("/echo").expect(201)).body).toEqual({ body: {} });
    expect((await request(http).post("/echo").type("text").send("hello").expect(201)).body).toEqual({ body: {} });
  });

  it("keeps the body that a parser read", async () => {
    const http = app.getHttpServer();
    expect((await request(http).post("/echo").send({ a: 1 }).expect(201)).body).toEqual({ body: { a: 1 } });
    expect((await request(http).post("/echo").type("form").send("a[b]=1").expect(201)).body).toEqual({ body: { a: { b: "1" } } });
  });

  it("main.ts applies them after the OAuth provider, which reads its own bodies, and before the body parsers", () => {
    const main = readFileSync(join(__dirname, "../../../main.ts"), "utf8");
    const provider = main.indexOf("app.get(OAuthProviderService).mount(");
    const defaults = main.indexOf("applyRequestDefaults(app)");
    expect(provider).toBeGreaterThan(-1);
    expect(defaults).toBeGreaterThan(provider);
    expect(main.indexOf("applyIngestBodyLimit(app)")).toBeGreaterThan(defaults);
  });
});
