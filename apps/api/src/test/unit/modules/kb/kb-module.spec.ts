import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MODULE_METADATA } from "@nestjs/common/constants";
import { ArgumentsHost, HttpStatus, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PlanLimitsService } from "../../../../common/plan-limits/plan-limits.service.js";
import { safeHttpExceptionMessage } from "../../../../common/http/auth-boundary-error.js";
import { PrismaExceptionFilter } from "../../../../common/http/prisma-exception.filter.js";
import {
  isKbPath,
  isKbRequest,
  kbSafeParams,
  requestLogDetails,
  safeRequestPath,
} from "../../../../common/logging/redact-sensitive.js";
import { AUDITABLE_KEY } from "../../../../modules/audit/decorators/auditable.decorator.js";
import { MissionRefResolver } from "../../../../modules/kb/context/mission-ref.resolver.js";
import { SHORT_ID_ALPHABET } from "../../../../modules/kb/domain/short-id.js";
import { KbModule } from "../../../../modules/kb/kb.module.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { KbSpacesController } from "../../../../modules/kb/spaces/kb-spaces.controller.js";
import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { PermissionsService } from "../../../../access/permissions/permissions.service.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { EmbedStep } from "../../../../modules/kb/search/embed.step.js";
import { KbEmbedder } from "../../../../modules/kb/search/kb-embedder.js";
import { KbEmbeddingConfig } from "../../../../modules/kb/search/kb-embedding-config.js";
import { KbModelChangeDetector } from "../../../../modules/kb/search/model-change.js";
import { ReindexService } from "../../../../modules/kb/search/reindex.service.js";
import { KbTenantSettingsService } from "../../../../modules/kb/search/tenant-settings.service.js";

const KB_DIR = join(__dirname, "..", "..", "..", "..", "modules", "kb");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith(".ts") ? [full] : [];
  });
}

const controllersOfModule = () => Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, KbModule) as Array<new (...a: never[]) => unknown>;

describe("KbModule boundaries (ALY-42.4)", () => {
  it("imports no module (globals only), so it cannot form a cycle with Projects or Users", () => {
    expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, KbModule) ?? []).toEqual([]);
  });

  it("no kb source imports llm, memories, embeddings, storage, projects or users modules", () => {
    const forbidden = /from\s+["'](?:\.\.\/)+(?:modules\/)?(llm|memories|embeddings|storage|projects|users)\//;
    const offenders = sourceFiles(KB_DIR).filter((file) => forbidden.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("the contract has no Nest or Prisma imports", () => {
    const text = readFileSync(join(KB_DIR, "kb.contract.ts"), "utf8");
    expect(text).not.toMatch(/from\s+["']@nestjs\//);
    expect(text).not.toMatch(/from\s+["']@prisma\//);
  });

  it("no kb source reads the active team (membership only, allowlist of zero)", () => {
    const offenders = sourceFiles(KB_DIR).filter((file) => /\buser\??\.teamId\b/.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("every kb controller injects KbPrincipalService and obtains the principal in every handler", () => {
    const controllerFiles = sourceFiles(KB_DIR).filter((f) => f.endsWith(".controller.ts"));
    expect(controllerFiles.length).toBeGreaterThan(0);
    for (const file of controllerFiles) {
      const text = readFileSync(file, "utf8");
      const handlers = (text.match(/^\s*@(Get|Post|Put|Patch|Delete)\(/gm) ?? []).length;
      const principals = (text.match(/\.fromRequest\(req\)/g) ?? []).length;
      expect({ file, injects: text.includes("KbPrincipalService") }).toEqual({ file, injects: true });
      expect({ file, covered: principals >= handlers && handlers > 0 }).toEqual({ file, covered: true });
      expect(text).not.toMatch(/Repository/); // controllers call services only
    }
    expect(controllersOfModule()).toContain(KbSpacesController);
    void KbPrincipalService;
  });

  it("no handler of a kb controller is @Auditable (history lives in kb_page_versions)", () => {
    for (const controller of controllersOfModule()) {
      const proto = (controller as { prototype: Record<string, unknown> }).prototype;
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === "constructor") continue;
        expect({ name, auditable: Reflect.getMetadata(AUDITABLE_KEY, proto[name] as object) !== undefined }).toEqual({
          name,
          auditable: false,
        });
      }
    }
  });

  it("MissionRefResolver stays a provider of the module", () => {
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, KbModule)).toContain(MissionRefResolver);
  });
});

describe("KbModule DI: the embed step resolves over a stub KbEmbedder (ALY-48.1, medic 48.1a)", () => {
  it("KbModule's providers + a stub KbEmbedder resolve EmbedStep and KbEmbeddingConfig, injected into the sweeper and the setting", async () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, KbModule) as unknown[];
    const embedder = { embedDocument: jest.fn(), embedQuery: jest.fn() };
    const moduleRef = await Test.createTestingModule({
      providers: [
        ...providers,
        { provide: PrismaService, useValue: {} },
        { provide: PermissionsService, useValue: {} },
        { provide: PlanLimitsService, useValue: { assertRoom: jest.fn(), assertRoomEarly: jest.fn() } },
        { provide: ConfigService, useValue: { get: (name: string) => ({ KB_EMBEDDING_VERSION: "v1" } as Record<string, string>)[name] } },
        { provide: KbEmbedder, useValue: embedder },
      ] as never,
    }).compile();
    const step = moduleRef.get(EmbedStep);
    expect(step).toBeInstanceOf(EmbedStep);
    expect(moduleRef.get(KbEmbeddingConfig).version()).toBe("v1");
    expect((step as unknown as { embedder: unknown }).embedder).toBe(embedder);
    expect((moduleRef.get(ReindexService) as unknown as { embed: unknown }).embed).toBe(step);
    expect((moduleRef.get(KbTenantSettingsService) as unknown as { embed: unknown }).embed).toBe(step);
  });

  it("ALY-48.3: the model-change detector is a KbModule provider injected into the embed step", async () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, KbModule) as unknown[];
    expect(providers).toContain(KbModelChangeDetector);
    const moduleRef = await Test.createTestingModule({
      providers: [
        ...providers,
        { provide: PrismaService, useValue: {} },
        { provide: PermissionsService, useValue: {} },
        { provide: PlanLimitsService, useValue: { assertRoom: jest.fn(), assertRoomEarly: jest.fn() } },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: KbEmbedder, useValue: { embedDocument: jest.fn(), embedQuery: jest.fn() } },
      ] as never,
    }).compile();
    expect((moduleRef.get(EmbedStep) as unknown as { detector: unknown }).detector).toBe(moduleRef.get(KbModelChangeDetector));
  });
});

describe("shared log helpers for /kb (AC-35, NFR-03)", () => {
  it.each([
    ["/api/kb", true],
    ["/api/kb/pages", true],
    ["/api/kb/pages?next=/x", true],
    ["/kb/spaces", true],
    ["/api/KB/pages", true],
    ["http://h/api/kb/spaces?q=x", true],
    ["/api/kbx", false],
    ["/api/skills/kb-foo", false],
    ["/api/work-items?next=/kb", false],
    ["http://h/api/work-items?next=/api/kb", false],
    ["", false],
  ])("isKbPath(%j) = %s", (url, expected) => {
    expect(isKbPath(url)).toBe(expected);
  });

  it("kbSafeParams keeps only id-shaped values", () => {
    expect(
      kbSafeParams({
        page: "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01",
        short: "k7Xp3mQ9ab",
        version: "12",
        space: "~me",
        title: "My secret plan",
      }),
    ).toEqual({
      page: "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01",
      short: "k7Xp3mQ9ab",
      version: "12",
      space: "~me",
      title: "[omitted]",
    });
  });

  it("the short-id param pattern accepts exactly the D-29 alphabet (cannot drift)", () => {
    const alphabet = new Set(SHORT_ID_ALPHABET);
    const everything = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    for (const ch of everything) {
      const kept = kbSafeParams({ p: ch.repeat(10) }).p === ch.repeat(10);
      // digits repeat as a 10-digit integer too; only letters isolate the short-id branch
      if (/[A-Za-z]/.test(ch)) expect({ ch, kept }).toEqual({ ch, kept: alphabet.has(ch) });
    }
    expect(kbSafeParams({ p: "k7Xp3mQ9ao" }).p).toBe("[omitted]"); // lowercase o is not in the alphabet
  });

  it("requestLogDetails drops the query for kb, also for absolute-form request targets", () => {
    const origin = requestLogDetails(
      { url: "/api/kb/pages/resolve?path=secret", path: "/api/kb/pages/resolve", params: {}, query: { path: "secret" } },
      "/api/kb/pages/resolve",
      10,
    );
    expect(origin).toEqual({ bodyBytes: 10, params: {} });
    const absolute = requestLogDetails(
      { url: "http://h/api/kb/spaces?q=secret", path: "/api/kb/spaces", params: {}, query: { q: "secret" } },
      "http://h/api/kb/spaces",
      0,
    );
    expect(absolute).not.toHaveProperty("query");
    const other = requestLogDetails({ url: "/api/specs", path: "/api/specs", params: {}, query: { a: "b" } }, "/api/specs", 3);
    expect(other).toHaveProperty("query");
  });

  it("safeRequestPath hides an unmatched absolute-form kb URL and keeps the template when matched", () => {
    expect(safeRequestPath({ url: "http://h/api/kb/my-title-k7Xp3mQ9ab?q=1", path: "/api/kb/my-title-k7Xp3mQ9ab" })).toBe(
      "/api/kb/[unmatched]",
    );
    expect(
      safeRequestPath({ url: "http://h/api/kb/pages/x", path: "/api/kb/pages/x", route: { path: "/api/kb/pages/:page" } }),
    ).toBe("/api/kb/pages/:page");
    expect(isKbRequest({ url: "http://h/api/kb/spaces", path: "/api/kb/spaces" })).toBe(true);
  });

  it("safeHttpExceptionMessage replaces Nest's URL echo for an unmatched absolute-form kb 404", () => {
    const err = new NotFoundException("Cannot GET http://h/api/kb/secret-slug");
    const request = { url: "http://h/api/kb/secret-slug", path: "/api/kb/secret-slug" };
    expect(safeHttpExceptionMessage(err, request)).toEqual({ statusCode: 404, message: "Not Found", error: "Not Found" });
    expect(JSON.stringify(safeHttpExceptionMessage(err, { url: "/api/skills/secret", path: "/api/skills/secret" }))).toContain(
      "secret",
    );
  });

  it("the Prisma filter logs the code only for an absolute-form kb request", () => {
    const filter = new PrismaExceptionFilter();
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      const req = { url: "http://h/api/kb/pages?x=1", path: "/api/kb/pages" };
      const host = { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as unknown as ArgumentsHost;
      const exception = new Prisma.PrismaClientKnownRequestError('data: { title: "SECRETTITLE" }', {
        code: "P2002",
        clientVersion: "test",
        meta: { title: "SECRETTITLE" },
      });
      filter.catch(exception, host);
      expect(res.status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
      expect(JSON.stringify(error.mock.calls)).toContain("P2002");
      expect(JSON.stringify(error.mock.calls)).not.toContain("SECRETTITLE");
    } finally {
      error.mockRestore();
    }
  });
});
