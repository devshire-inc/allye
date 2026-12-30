import { INestApplication, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { I18nService } from "nestjs-i18n";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { MemoryScopeGuard } from "../../../../modules/memories/memory-scope.guard.js";
import { MemoriesController } from "../../../../modules/memories/memories.controller.js";
import { MemoriesService } from "../../../../modules/memories/memories.service.js";
import { SmartMemoryService } from "../../../../modules/memories/smart-memory.service.js";
import { MemoryGraphService } from "../../../../modules/memories/memory-graph.service.js";
import { MemorySkillLinkService } from "../../../../modules/memories/memory-skill-link.service.js";
import { RelocationService } from "../../../../modules/memories/relocation.service.js";
import { createMockI18nService } from "../../../mocks.js";

/**
 * TEMA-2043 — routing-level proof that the static GET /memories/graph
 * route (full visible graph) does not collide with GET /memories/:id
 * or GET /memories/:id/graph (BFS subgraph). The graph service is
 * mocked: what is under test here is the Nest router + ValidationPipe,
 * i.e. exactly the layer unit tests on controller methods cannot see.
 */
const GRAPH_ID = "3f000000-0000-4000-8000-000000000001";

describe("GET /memories/graph — route resolution (TEMA-2043)", () => {
  let app: INestApplication;
  let graphService: Record<string, jest.Mock>;
  let memoriesService: Record<string, jest.Mock>;

  const emptyGraph = {
    nodes: [],
    edges: [],
    stats: { totalNodes: 0, totalEdges: 0 },
  };

  // Shape produced by AuthGuard; reset per test (see beforeEach).
  const singleTeamUser = {
    userId: "user-1",
    tenantId: "tenant-1",
    teamId: "team-1",
    teamIds: ["team-1"],
  };
  let authUser: Record<string, unknown> = singleTeamUser;

  beforeAll(async () => {
    graphService = {
      getGraph: jest.fn(),
      getFullGraph: jest.fn(),
      getRelations: jest.fn(),
    };
    memoriesService = {
      get: jest.fn(),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [MemoriesController],
      providers: [
        { provide: MemoriesService, useValue: memoriesService },
        { provide: SmartMemoryService, useValue: {} },
        { provide: MemoryGraphService, useValue: graphService },
        { provide: MemorySkillLinkService, useValue: {} },
        { provide: RelocationService, useValue: {} },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    })
      .overrideGuard(MemoryScopeGuard).useValue({ canActivate: () => true })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          ctx.switchToHttp().getRequest().user = authUser;
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    authUser = singleTeamUser;
  });

  it("resolves /memories/graph to getFullGraph, never to findOne(:id)", async () => {
    graphService.getFullGraph.mockResolvedValue(emptyGraph);

    const res = await request(app.getHttpServer()).get("/memories/graph");

    expect(res.status).toBe(200);
    expect(graphService.getFullGraph).toHaveBeenCalledTimes(1);
    expect(memoriesService.get).not.toHaveBeenCalled();
  });

  it("transforms query params through FullGraphQueryDto before the service", async () => {
    graphService.getFullGraph.mockResolvedValue(emptyGraph);

    await request(app.getHttpServer()).get(
      "/memories/graph?sectors=decisions,incidents&min_strength=0.5&limit=10&include_invalidated=true",
    );

    expect(graphService.getFullGraph).toHaveBeenCalledWith(
      { userId: "user-1", visibleTeamIds: ["team-1"], tenantId: "tenant-1" },
      expect.objectContaining({
        sectors: ["decisions", "incidents"],
        min_strength: 0.5,
        limit: 10,
        include_invalidated: true,
      }),
    );
  });

  it("covers all the caller's teams when a multi-team caller sends no team header (ALY-24 AC-06)", async () => {
    // AuthGuard leaves teamId unset for multi-team callers without X-Team-Id.
    authUser = {
      userId: "user-1",
      tenantId: "tenant-1",
      teamIds: ["team-1", "team-2"],
    };
    graphService.getFullGraph.mockResolvedValue(emptyGraph);

    const res = await request(app.getHttpServer()).get("/memories/graph");

    expect(res.status).toBe(200);
    expect(graphService.getFullGraph).toHaveBeenCalledWith(
      { userId: "user-1", visibleTeamIds: ["team-1", "team-2"], tenantId: "tenant-1" },
      expect.anything(),
    );
  });

  it("covers only the active team when a multi-team caller selected one (ALY-24 AC-06)", async () => {
    authUser = {
      userId: "user-1",
      tenantId: "tenant-1",
      teamId: "team-2",
      teamIds: ["team-1", "team-2"],
    };
    graphService.getFullGraph.mockResolvedValue(emptyGraph);

    await request(app.getHttpServer()).get("/memories/graph");

    expect(graphService.getFullGraph).toHaveBeenCalledWith(
      { userId: "user-1", visibleTeamIds: ["team-2"], tenantId: "tenant-1" },
      expect.anything(),
    );
  });

  it("rejects an invalid sector with 400 at the pipe, before the service", async () => {
    const res = await request(app.getHttpServer()).get(
      "/memories/graph?sectors=bogus",
    );

    expect(res.status).toBe(400);
    expect(graphService.getFullGraph).not.toHaveBeenCalled();
  });

  it("still resolves /memories/:id/graph to the BFS getGraph with the id intact", async () => {
    graphService.getGraph.mockResolvedValue({
      rootMemoryId: GRAPH_ID,
      nodes: [],
      edges: [],
      stats: { totalNodes: 0, totalEdges: 0, maxDepthReached: 0 },
    });

    const res = await request(app.getHttpServer()).get(
      `/memories/${GRAPH_ID}/graph`,
    );

    expect(res.status).toBe(200);
    expect(graphService.getGraph).toHaveBeenCalledWith(
      "user-1",
      GRAPH_ID,
      expect.anything(),
      "team-1",
      { userId: "user-1", tenantId: "tenant-1", teamIds: ["team-1"] },
    );
    expect(graphService.getFullGraph).not.toHaveBeenCalled();
  });
});
