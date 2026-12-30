import { INestApplication, Logger, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { I18nService } from "nestjs-i18n";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { MemoryScopeGuard } from "../../../../modules/memories/memory-scope.guard.js";
import { TeamRequiredInterceptor } from "../../../../access/permissions/interceptors/team-required.interceptor.js";
import { ResponseEnvelopeInterceptor } from "../../../../common/http/response.interceptor.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { MemoriesController } from "../../../../modules/memories/memories.controller.js";
import { MemoriesService } from "../../../../modules/memories/memories.service.js";
import { PlanLimitsService } from "../../../../common/plan-limits/plan-limits.service.js";
import { SmartMemoryService } from "../../../../modules/memories/smart-memory.service.js";
import { MemoryGraphService } from "../../../../modules/memories/memory-graph.service.js";
import { SkillsService } from "../../../../modules/skills/skills.service.js";
import { MemorySkillLinkService } from "../../../../modules/memories/memory-skill-link.service.js";
import { RelationClassifierService } from "../../../../modules/memories/relation-classifier.service.js";
import { ConflictResolverService } from "../../../../modules/memories/conflict-resolver.service.js";
import { SectorClassifierService } from "../../../../modules/memories/sector-classifier.service.js";
import { inferSectorFromTags } from "../../../../modules/memories/sector-heuristics.js";
import { MemoriesRepository } from "../../../../modules/memories/infrastructure/memories.repository.js";
import { MemoryRelationsRepository } from "../../../../modules/memories/infrastructure/memory-relations.repository.js";
import { MemorySkillLinksRepository } from "../../../../modules/memories/infrastructure/memory-skill-links.repository.js";
import { RelocationService } from "../../../../modules/memories/relocation.service.js";
import { EmbeddingsService } from "../../../../modules/embeddings/embeddings.service.js";
import { EmbeddingsRepository } from "../../../../modules/embeddings/infrastructure/embeddings.repository.js";
import { LLM_PORT, LlmError } from "../../../../modules/llm/ports/llm.port.js";
import { EMBEDDING_PORT } from "../../../../modules/llm/ports/embedding.port.js";
import { RerankerService } from "../../../../modules/memories/retrieval/reranker.service.js";
import { ConfigService } from "@nestjs/config";
import {
  createFakeEmbeddingPort,
  createFakeLlmPort,
  createMockI18nService,
} from "../../../mocks.js";

// ─── Canonical identities ────────────────────────────────────────────────

export const USER_A = "11111111-1111-4111-8111-111111111111";
export const USER_B = "22222222-2222-4222-8222-222222222222";
export const TEAM_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const TEAM_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
/** A team USER_A is NOT a member of. */
export const TEAM_OTHER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
export const TENANT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

export interface TestIdentity {
  userId: string;
  tenantId: string;
  /** Membership-validated active team, as AuthGuard resolves it. */
  teamId?: string;
  teamIds: string[];
  /** Set by AuthGuard's memory-route hook when a foreign X-Team-Id was ignored (AC-26). */
  rejectedTeamId?: string;
}

/** USER_A as a multi-team user without an active team selected. */
export const identityWithoutTeam = (): TestIdentity => ({
  userId: USER_A,
  tenantId: TENANT_ID,
  teamId: undefined,
  teamIds: [TEAM_1, TEAM_2],
});

/** USER_A without any team membership (ALY-24 AC-04). */
export const identityWithNoTeams = (): TestIdentity => ({
  userId: USER_A,
  tenantId: TENANT_ID,
  teamId: undefined,
  teamIds: [],
});

/** USER_A with TEAM_1 active (X-Team-Id resolved by AuthGuard). */
export const identityWithTeam1 = (): TestIdentity => ({
  userId: USER_A,
  tenantId: TENANT_ID,
  teamId: TEAM_1,
  teamIds: [TEAM_1, TEAM_2],
});

// ─── Memory fixtures (the fake vector-search table) ──────────────────────

export interface MemoryFixtureRow {
  id: string;
  title: string;
  tags: string[];
  sector: string;
  scope: "personal" | "team";
  user_id: string;
  team_id: string | null;
  similarity: number;
}

export const mPersonalA: MemoryFixtureRow = {
  id: "3f000000-0000-4000-8000-000000000001",
  title: "Personal knowledge of user A",
  tags: ["knowledge"],
  sector: "knowledge",
  scope: "personal",
  user_id: USER_A,
  team_id: null,
  similarity: 0.82,
};

export const mPersonalAPref: MemoryFixtureRow = {
  id: "3f000000-0000-4000-8000-000000000002",
  title: "Preference of user A",
  tags: ["preference"],
  sector: "preferences",
  scope: "personal",
  user_id: USER_A,
  team_id: null,
  similarity: 0.8,
};

export const mPersonalB: MemoryFixtureRow = {
  id: "3f000000-0000-4000-8000-000000000003",
  title: "Personal memory of ANOTHER user (must never leak)",
  tags: ["knowledge"],
  sector: "knowledge",
  scope: "personal",
  user_id: USER_B,
  team_id: null,
  similarity: 0.9,
};

export const mTeam1: MemoryFixtureRow = {
  id: "3f000000-0000-4000-8000-000000000004",
  title: "Decision of team 1",
  tags: ["decision"],
  sector: "decisions",
  scope: "team",
  user_id: USER_B,
  team_id: TEAM_1,
  similarity: 0.85,
};

export const mTeam2: MemoryFixtureRow = {
  id: "3f000000-0000-4000-8000-000000000005",
  title: "Decision of ANOTHER team (must never leak)",
  tags: ["decision"],
  sector: "decisions",
  scope: "team",
  user_id: USER_B,
  team_id: TEAM_2,
  similarity: 0.88,
};

/** Team memory of a team USER_A is not in (opt-in; not in ALL_FIXTURES). */
export const mTeamOther: MemoryFixtureRow = {
  id: "3f000000-0000-4000-8000-000000000006",
  title: "Memory of a team the caller is NOT in (must never leak)",
  tags: ["knowledge"],
  sector: "knowledge",
  scope: "team",
  user_id: USER_B,
  team_id: TEAM_OTHER,
  similarity: 0.87,
};

export const ALL_FIXTURES: MemoryFixtureRow[] = [
  mPersonalA,
  mPersonalAPref,
  mPersonalB,
  mTeam1,
  mTeam2,
];

// ─── Fake Prisma boundary ────────────────────────────────────────────────

/**
 * The union predicate of embeddings.repository.ts, re-applied in memory
 * over the fixture table using the ACTUAL bind values the production SQL
 * was built with. This makes non-leakage assertions behavioral (what the
 * HTTP response contains) instead of purely textual.
 *
 * Bind order is coupled to the `${}` order of the candidate queries (the
 * callers below normalise it to): [0]=userId, [1]=team bind, [2]=sector
 * (the query vector is a bound `[..]` text parameter since ALY-36.22; the
 * fake drops it from the list before applying the predicate). The team bind
 * is the visible team set (text[], `team_id = ANY(...)`) for the search
 * query and the scalar active team for the save dedup query (ALY-24).
 */
function applyUnionPredicate(
  rows: MemoryFixtureRow[],
  values: unknown[],
): MemoryFixtureRow[] {
  const [userId, teamBind, sector] = values as [
    string,
    readonly string[] | string | null,
    string | null,
  ];
  const teamIds: readonly string[] = Array.isArray(teamBind)
    ? teamBind
    : teamBind === null
      ? []
      : [teamBind as string];
  return rows.filter(
    (r) =>
      ((r.scope === "personal" && r.user_id === userId) ||
        (r.scope === "team" && r.team_id !== null && teamIds.includes(r.team_id))) &&
      (sector == null || r.sector === sector),
  );
}

const toLightRow = (r: MemoryFixtureRow) => ({
  id: r.id,
  title: r.title,
  tags: r.tags,
  priority_score: 0.5,
  sector: r.sector,
  scope: r.scope,
  similarity: r.similarity,
  created_at: new Date("2026-06-01T00:00:00Z"),
  updated_at: new Date("2026-06-01T00:00:00Z"),
});

const toDedupRow = (r: MemoryFixtureRow) => ({
  id: r.id,
  table: "memories",
  title: r.title,
  content: "content",
  sector: r.sector,
  scope: r.scope,
  similarity: r.similarity,
});

/** Content the fake stores for a fixture (hydration assertions). */
export const fixtureContent = (r: Pick<MemoryFixtureRow, "id">): string =>
  `content of ${r.id}`;

/** A neighbour row as findNeighborsForMemories returns it (ALY-24.2). */
export interface NeighbourFixtureRow {
  hit_id: string;
  relation_id: string;
  relation_type: string;
  strength: number;
  direction: "outgoing" | "incoming";
  peer_id: string;
  peer_title: string;
}

type MemoryWhere = {
  id?: { in?: string[] };
  user_id?: string;
  scope?: string;
  team_id?: string | null | { in?: string[] };
  OR?: MemoryWhere[];
};

/**
 * Minimal evaluator for the Prisma `where` shapes MemoriesRepository's
 * id lookups build (findManyByIds / findManyByIdsScoped), so hydration
 * leakage assertions are behavioral (ALY-24.2).
 */
function matchesWhere(r: MemoryFixtureRow, where: MemoryWhere): boolean {
  if (where.id?.in && !where.id.in.includes(r.id)) return false;
  if (where.user_id !== undefined && r.user_id !== where.user_id) return false;
  if (where.scope !== undefined && r.scope !== where.scope) return false;
  if (where.team_id !== undefined) {
    const t = where.team_id;
    if (t === null || typeof t === "string") {
      if (r.team_id !== t) return false;
    } else if (t.in && (r.team_id === null || !t.in.includes(r.team_id))) {
      return false;
    }
  }
  if (where.OR && !where.OR.some((w) => matchesWhere(r, w))) return false;
  return true;
}

/** A bound query vector: the `[a,b,...]` text that is cast with ::vector (ALY-36.22). */
const isBoundVectorText = (v: unknown): boolean => typeof v === "string" && /^\[-?[\d.]/.test(v);

interface RawCall {
  sqlText: string;
  values: unknown[];
}

function parseRawCall(first: unknown, rest: unknown[]): RawCall {
  // Tagged-template style: prisma.$queryRaw`...` (autoLinkSkills)
  if (Array.isArray(first)) {
    return { sqlText: first.join("?"), values: rest };
  }
  // Prisma.sql object style: prisma.$queryRaw(Prisma.sql`...`)
  const sqlObj = first as { sql?: string; strings?: string[]; values?: unknown[] };
  return {
    sqlText: sqlObj.sql ?? sqlObj.strings?.join("?") ?? String(first),
    values: sqlObj.values ?? [],
  };
}

export function createPrismaFake(searchFixtures: MemoryFixtureRow[]) {
  const state = {
    /** Rows visible to the vector SEARCH query (searchMemoriesLight). */
    searchFixtures,
    /** Rows visible to the save DEDUP query (searchSimilarMemories). */
    dedupFixtures: [] as MemoryFixtureRow[],
    /** Rows returned by the related-neighbour query (opt-in). */
    neighbourRows: [] as NeighbourFixtureRow[],
    /**
     * Rows written by the raw `INSERT INTO memories` of the save path
     * (ALY-36.11 replaced `memory.create`), keyed by column name. Literal
     * (non-bound) values such as `NOW()` are kept as their SQL text.
     */
    inserts: [] as Array<Record<string, unknown>>,
  };

  const $queryRaw = jest.fn(async (first: unknown, ...rest: unknown[]) => {
    const { sqlText, values } = parseRawCall(first, rest);
    if (sqlText.includes("INSERT INTO memories")) {
      // The raw insert of ALY-36.11: columns and VALUES are parallel lists,
      // each bound entry is a `?` (optionally cast) taking the next value.
      const columns = /INSERT INTO memories \(([^)]*)\)/s
        .exec(sqlText)![1]
        .split(",")
        .map((c) => c.trim());
      const entries = /VALUES \((.*)\)\s*RETURNING/s
        .exec(sqlText)![1]
        .split(/,\s*(?![^()]*\))/)
        .map((e) => e.trim());
      let next = 0;
      const row: Record<string, unknown> = {};
      columns.forEach((column, i) => {
        row[column] = entries[i].startsWith("?") ? values[next++] : entries[i];
      });
      state.inserts.push(row);
      // RETURNING hands back `timestamp(3)` columns as Date, like Prisma.
      const asDate = (v: unknown) => new Date(String(v));
      return [
        {
          ...row,
          created_at: asDate(row.created_at),
          updated_at: asDate(row.updated_at),
          last_accessed: asDate(row.last_accessed),
        },
      ];
    }
    if (sqlText.includes("peer_title")) {
      // findNeighborsForMemories (ALY-36.5): the hit side and the peer side
      // both go through the shared fragment. Bind order per direction is
      // [callerId, hitTeamIds, tenantId?, callerId, peerTeamIds, tenantId?,
      // hitIds]; the arrays therefore appear as [hitTeams, peerTeams, hitIds].
      const callerId = values[0] as string;
      const [hitTeams, peerTeams, hitIds] = values.filter(Array.isArray) as string[][];
      const byId = new Map(state.searchFixtures.map((r) => [r.id, r]));
      const sees = (id: string, teams: string[]) => {
        const row = byId.get(id);
        return row !== undefined && applyUnionPredicate([row], [callerId, teams, null]).length === 1;
      };
      return state.neighbourRows.filter(
        (n) =>
          hitIds.includes(n.hit_id) &&
          sees(n.hit_id, hitTeams) &&
          sees(n.peer_id, peerTeams),
      );
    }
    if (!sqlText.includes("FROM memories")) {
      return []; // autoLinkSkills / anything else
    }
    // ALY-36.22: the query vector is one bound `[a,b,...]` text value per `::vector`
    // use. Drop it so the legacy positions ([userId, teams, ...]) below still hold.
    const binds0 = values.filter((v) => !isBoundVectorText(v));
    if (sqlText.includes("m.id = ANY(")) {
      // findManyByIdsScoped (ALY-36 shared fragment): binds are
      // [ids, userId, visibleTeamIds, tenantId?].
      const [ids, callerId, teamIds] = values as [string[], string, string[]];
      const visible = applyUnionPredicate(
        state.searchFixtures.filter((r) => ids.includes(r.id)),
        [callerId, teamIds, null],
      );
      return visible.map((r) => ({
        ...toLightRow(r),
        user_id: r.user_id,
        team_id: r.team_id,
        pinned: false,
        ...(sqlText.includes("m.content") ? { content: fixtureContent(r) } : {}),
      }));
    }
    // The dedup query selects `'memories' as table`; the light search
    // selects `priority_score`.
    if (sqlText.includes("'memories' as table")) {
      return applyUnionPredicate(state.dedupFixtures, binds0).map(toDedupRow);
    }
    // searchMemoriesLight / searchMemoriesFts (ALY-36.17): the shared fragment
    // binds [callerId, teamIds, tenantId?], then the sector (twice) and the rest.
    const [callerId, teamIds, ...binds] = binds0 as [string, string[], ...unknown[]];
    const sector = binds[sqlText.includes("m.tenant_id =") ? 1 : 0] as string | null;
    return applyUnionPredicate(state.searchFixtures, [callerId, teamIds, sector]).map(toLightRow);
  });

  const prisma = {
    $queryRaw,
    $executeRaw: jest.fn(async () => 1),
    memory: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "3f000000-0000-4000-8000-00000000c4ea",
        created_at: new Date("2026-07-01T00:00:00Z"),
        updated_at: new Date("2026-07-01T00:00:00Z"),
        ...data,
      })),
      findMany: jest.fn(
        async (args?: { where?: MemoryWhere; select?: { content?: boolean } }) =>
          args?.where?.id?.in
            ? state.searchFixtures
                .filter((r) => matchesWhere(r, args.where!))
                .map((r) => ({
                  ...toLightRow(r),
                  user_id: r.user_id,
                  team_id: r.team_id,
                  pinned: false,
                  ...(args.select?.content ? { content: fixtureContent(r) } : {}),
                }))
            : [],
      ),
      findFirst: jest.fn(async () => null),
      update: jest.fn(),
    },
    memoryRelation: {
      create: jest.fn(),
      findMany: jest.fn(async () => []),
    },
    tenantUser: {
      // The save path only hits this when ctx.tenantId is missing —
      // reaching it in a test means the context threading regressed.
      findFirst: jest.fn(async () => {
        throw new Error(
          "tenantUser.findFirst reached: ctx.tenantId was not threaded to MemoriesRepository.create",
        );
      }),
    },
    team: {
      // Only queried by TeamRequiredInterceptor when it is ABOUT TO
      // throw the 422 — loud data instead of a TypeError if that regresses.
      findMany: jest.fn(async () => [
        { id: TEAM_1, name: "Team One", prefix: "T1" },
        { id: TEAM_2, name: "Team Two", prefix: "T2" },
      ]),
    },
  };

  // TEMA-2138: the save path inserts inside an interactive transaction that
  // first takes an advisory lock. The fake runs the callback against itself —
  // `memory.findFirst` returning null means "no byte-identical twin", so
  // these scope specs keep exercising the create branch.
  (prisma as Record<string, unknown>).$transaction = jest.fn(
    async (cb: (tx: unknown) => Promise<unknown>) => cb(prisma),
  );

  return { prisma, state };
}

// ─── Test app factory ────────────────────────────────────────────────────

export interface MemoryScopeTestHarness {
  app: INestApplication;
  prisma: ReturnType<typeof createPrismaFake>["prisma"];
  fixtureState: ReturnType<typeof createPrismaFake>["state"];
  identity: { current: TestIdentity };
  embedSpy: jest.SpyInstance;
  /** First `$queryRaw` call rendered as text (bind placeholders as ?). */
  queryText: (callIndex?: number) => string;
  /** Bound values of a raw call WITHOUT the bound query vector(s) (positions as before ALY-36.22). */
  queryValues: (callIndex?: number) => unknown[];
  /** The bound `[a,b,...]` vector texts of a raw call (one per ::vector use). */
  queryVectors: (callIndex?: number) => string[];
}

function noKeyLlmPort() {
  const port = createFakeLlmPort();
  port.generateJson.mockRejectedValue(
    new LlmError("ConfigError", { reason: "missing_api_key" }),
  );
  return port;
}

/**
 * Boots MemoriesController with the REAL SmartMemoryService, sector
 * heuristics, EmbeddingsService/Repository (production SQL) and HTTP
 * pipeline (ValidationPipe + ResponseEnvelopeInterceptor +
 * TeamRequiredInterceptor, mirroring main.ts). Only the lowest
 * boundaries are faked: PrismaService and the Gemini embedding call.
 */
export async function createMemoryScopeTestApp(
  searchFixtures: MemoryFixtureRow[] = ALL_FIXTURES,
): Promise<MemoryScopeTestHarness> {
  const { prisma, state } = createPrismaFake(searchFixtures);
  const identity = { current: identityWithTeam1() };

  jest.spyOn(Logger.prototype, "warn").mockImplementation();
  jest.spyOn(Logger.prototype, "log").mockImplementation();
  jest.spyOn(Logger.prototype, "debug").mockImplementation();

  const moduleRef = await Test.createTestingModule({
    controllers: [MemoriesController],
    providers: [
      SmartMemoryService,
      MemoriesService,
      MemoryGraphService,
      MemorySkillLinkService,
      RelationClassifierService,
      ConflictResolverService,
      {
        provide: SectorClassifierService,
        useValue: {
          classifySector: jest.fn(async (input: { tags?: string[] }) => ({
            sector: inferSectorFromTags(input.tags),
            confidence: 0,
            source: "fallback",
          })),
        },
      },
      MemoriesRepository,
      MemoryRelationsRepository,
      MemorySkillLinksRepository,
      // The skills module's view rule is not under test here (skill-link-exposure.spec.ts).
      { provide: SkillsService, useValue: { canReadSkill: jest.fn().mockResolvedValue(true) } },
      RelocationService,
      EmbeddingsService,
      EmbeddingsRepository,
      RerankerService,
      { provide: PrismaService, useValue: prisma },
      { provide: PlanLimitsService, useValue: { assertRoom: jest.fn() } },
      // ALY-37.3: port fakes replace the SDK/limiter. The LLM port has no key
      // (ConfigError), so the classifiers take their deterministic fallbacks as
      // they did with GOOGLE_AI_API_KEY unset; embeddings are spied below.
      { provide: LLM_PORT, useValue: noKeyLlmPort() },
      { provide: EMBEDDING_PORT, useValue: createFakeEmbeddingPort() },
      // HYBRID_SEARCH_ENABLED stays unset (off) — this harness exercises
      // the pre-TEMA-2098 vector-only search() path.
      { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
      { provide: I18nService, useValue: createMockI18nService() },
    ],
  })
    .overrideGuard(MemoryScopeGuard).useValue({ canActivate: () => true })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (ctx: any) => {
        // Same shape AuthGuard puts on req.user (auth.guard.ts ~105-112).
        const { rejectedTeamId, ...user } = identity.current;
        const req = ctx.switchToHttp().getRequest();
        req.user = user;
        req.rejectedTeamId = rejectedTeamId;
        return true;
      },
    })
    .compile();

  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );
  app.useGlobalInterceptors(
    new ResponseEnvelopeInterceptor(),
    new TeamRequiredInterceptor(prisma as unknown as PrismaService),
  );
  await app.init();

  const embeddingsService = moduleRef.get(EmbeddingsService);
  const embedSpy = jest
    .spyOn(embeddingsService, "generateEmbedding")
    .mockResolvedValue({
      embedding: Array.from({ length: 768 }, (_, i) => (i + 1) / 1000),
      model: "gemini-embedding-001",
      dimensions: 768,
    });
  // ALY-37.3: embedQuery no longer routes through generateEmbedding (one shared
  // private implementation), so the memory-search seam is stubbed to the same
  // spy: embedSpy keeps counting every embedding, document or query.
  jest
    .spyOn(embeddingsService, "embedQuery")
    .mockImplementation(async (text: string) => (await embeddingsService.generateEmbedding(text)).embedding);

  const rawCall = (callIndex: number): RawCall => {
    const call = prisma.$queryRaw.mock.calls[callIndex];
    if (!call) {
      throw new Error(`$queryRaw was not called ${callIndex + 1} time(s)`);
    }
    return parseRawCall(call[0], call.slice(1));
  };

  return {
    app,
    prisma,
    fixtureState: state,
    identity,
    embedSpy,
    queryText: (callIndex = 0) => rawCall(callIndex).sqlText,
    queryValues: (callIndex = 0) => rawCall(callIndex).values.filter((v) => !isBoundVectorText(v)),
    queryVectors: (callIndex = 0) => rawCall(callIndex).values.filter(isBoundVectorText) as string[],
  };
}
