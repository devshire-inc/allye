import { randomUUID } from 'node:crypto';
import { TestingModuleBuilder } from '@nestjs/testing';
import { ClientModule, ModuleAction, Prisma, PrismaClient, TeamRole } from '@prisma/client';
import { PrismaService } from '../../../../database/prisma.service.js';
import { hasTestDatabase } from '../../../closed-database.js';

/**
 * Real-Postgres harness for memory tests (AC-33).
 *
 * The database URL comes from OAUTH_DATABASE_URL only; DATABASE_URL is never read, so a
 * production URL in the environment can never be used. CI points OAUTH_DATABASE_URL at a
 * disposable loopback *_oauth_test pgvector database whose schema comes from `prisma db push`:
 * there is no generated search_vector column, no HNSW index and no db/migrations, so specs call
 * setSearchVector and must not assume an index plan. Every context gets its own tenant id and
 * cleans up only that tenant.
 *
 * - search_vector is a plain column under db push: callers must re-run setSearchVector after any
 *   update of title or content, or full-text search sees the old text.
 * - The plan row 'memories-realdb-test-plan' is a shared global fixture (tenants need a plan_id).
 *   It is upserted, tolerant of concurrent creation, and deliberately left outside tenant cleanup.
 * - The query string of the URL is allowlisted, because connector parameters such as host or
 *   hostaddr would override the loopback authority that the guard checked.
 */

const PLAN_NAME = 'memories-realdb-test-plan';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', '::1', 'localhost']);
const TEST_DATABASE_NAME = /^[A-Za-z0-9_]+_test$/;
const ALLOWED_QUERY_PARAMS = new Set([
  'schema',
  'connection_limit',
  'connect_timeout',
  'pool_timeout',
  'sslmode',
  'statement_cache_size',
]);

/** OAUTH_DATABASE_URL when set; throws on a non-loopback host or a database not named *_test. */
export function memoryTestDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.OAUTH_DATABASE_URL;
  if (!value || !hasTestDatabase(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Refusing memory test database: OAUTH_DATABASE_URL is not a valid URL');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('Refusing memory test database: not a postgres URL');
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error('Refusing memory test database: host is not loopback');
  }
  if (!TEST_DATABASE_NAME.test(decodeURIComponent(url.pathname.slice(1)))) {
    throw new Error('Refusing memory test database: database name must end in _test');
  }
  // The Postgres connector lets query parameters such as host/hostaddr override the authority,
  // so only known-harmless parameters (exact, lower-case names) are accepted.
  for (const name of url.searchParams.keys()) {
    if (!ALLOWED_QUERY_PARAMS.has(name)) {
      throw new Error(`Refusing memory test database: query parameter "${name}" is not allowed`);
    }
  }
  return value;
}

export type MemoryDbMode = 'run' | 'fail' | 'skip';

/** URL set -> run; CI without URL -> fail; otherwise skip. Reads OAUTH_DATABASE_URL and CI only. */
export function memoryDbMode(env: NodeJS.ProcessEnv = process.env): MemoryDbMode {
  if (hasTestDatabase(env.OAUTH_DATABASE_URL)) return 'run';
  return env.CI ? 'fail' : 'skip';
}

export interface JestRegistrars {
  describe: jest.Describe;
  it: jest.It;
}

/** run -> describe; skip -> describe.skip; fail -> a describe whose only test fails (the real body never runs). */
export function describeFor(mode: MemoryDbMode, api: JestRegistrars = { describe, it }): jest.Describe {
  if (mode === 'run') return api.describe;
  if (mode === 'skip') return api.describe.skip;
  return ((name: string) =>
    api.describe(name, () => {
      api.it('requires OAUTH_DATABASE_URL in CI', () => {
        throw new Error('OAUTH_DATABASE_URL is required for memory real-DB tests in CI');
      });
    })) as unknown as jest.Describe;
}

export const describeMemoryDb: jest.Describe = describeFor(memoryDbMode());

export interface MemoryDbContext {
  prisma: PrismaClient;
  tenantId: string;
  /** A second, independent connection (same client on every call), for barrier and lock tests. */
  second(): PrismaClient;
  /** Deletes every row of this tenant (and its seeded users), then disconnects. Idempotent. */
  cleanup(): Promise<void>;
}

interface ContextState {
  userIds: string[];
  /** user id -> tenant_users id */
  tenantUserIds: Map<string, string>;
  seeded: boolean;
}

const contextState = new WeakMap<MemoryDbContext, ContextState>();

export async function createMemoryDbContext(env: NodeJS.ProcessEnv = process.env): Promise<MemoryDbContext> {
  const datasourceUrl = memoryTestDatabaseUrl(env);
  if (!datasourceUrl) throw new Error('OAUTH_DATABASE_URL is required for memory real-DB tests');
  const prisma = new PrismaClient({ datasourceUrl });
  const clients: PrismaClient[] = [prisma];
  let secondClient: PrismaClient | undefined;
  let cleaned = false;
  const state: ContextState = { userIds: [], tenantUserIds: new Map(), seeded: false };
  const tenantId = randomUUID();

  const ctx: MemoryDbContext = {
    prisma,
    tenantId,
    second() {
      if (!secondClient) {
        secondClient = new PrismaClient({ datasourceUrl });
        clients.push(secondClient);
      }
      return secondClient;
    },
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      let failure: unknown;
      try {
        await deleteTenantRows(prisma, tenantId, state.userIds);
      } catch (error) {
        failure = error;
      }
      // Every client is disconnected even when the deletes or another disconnect fail.
      const results = await Promise.allSettled(clients.map((client) => client.$disconnect()));
      if (failure) throw failure;
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (rejected) throw rejected.reason;
    },
  };
  contextState.set(ctx, state);
  return ctx;
}

async function deleteTenantRows(prisma: PrismaClient, tenant_id: string, userIds: string[]): Promise<void> {
  const ownMemory: Prisma.MemoryWhereInput = { OR: [{ tenant_id }, { user_id: { in: userIds } }] };
  const ownSkill: Prisma.SkillWhereInput = { OR: [{ tenant_id }, { author_id: { in: userIds } }] };
  await prisma.memorySkillLink.deleteMany({ where: { OR: [{ memory: ownMemory }, { skill: ownSkill }] } });
  await prisma.memoryRelation.deleteMany({ where: { OR: [{ source: ownMemory }, { target: ownMemory }] } });
  await prisma.memory.deleteMany({ where: ownMemory });
  await deleteSkillGraph(prisma, ownSkill, userIds);
  await prisma.skillCorrelation.deleteMany({ where: { OR: [{ skill_a: ownSkill }, { skill_b: ownSkill }] } });
  await prisma.skill.deleteMany({ where: ownSkill });
  await prisma.activityEvent.deleteMany({ where: { tenant_id } });
  await prisma.sseEvent.deleteMany({ where: { tenant_id } });
  await prisma.userTenantSettings.deleteMany({ where: { tenant_id } });
  await prisma.teamMember.deleteMany({ where: { OR: [{ team: { tenant_id } }, { user_id: { in: userIds } }] } });
  await prisma.tenantUserAccessGroup.deleteMany({ where: { user: { tenant_id } } });
  await prisma.accessGroupPermission.deleteMany({ where: { group: { tenant_id } } });
  await prisma.accessGroup.deleteMany({ where: { tenant_id } });
  await prisma.tenantUser.deleteMany({ where: { tenant_id } });
  await prisma.team.deleteMany({ where: { tenant_id } });
  await prisma.tenant.deleteMany({ where: { id: tenant_id } });
  if (userIds.length > 0) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

/**
 * Removes the onDelete: Restrict children of the tenant's skills (revisions and their integrity,
 * findings, artifacts and files; submissions; distributions; maintainer audits) and the
 * approved_revision / forked_from / forked_from_revision references, so the skills can be deleted.
 */
async function deleteSkillGraph(prisma: PrismaClient, ownSkill: Prisma.SkillWhereInput, userIds: string[]): Promise<void> {
  const ownRevision: Prisma.SkillRevisionWhereInput = { skill: ownSkill };
  await prisma.skill.updateMany({
    where: ownSkill,
    data: { approved_revision_id: null, forked_from_id: null, forked_from_revision_id: null },
  });
  await prisma.skill.updateMany({ where: { forked_from: ownSkill }, data: { forked_from_id: null } });
  await prisma.skill.updateMany({ where: { forked_from_revision: ownRevision }, data: { forked_from_revision_id: null } });
  await prisma.skillDistribution.deleteMany({ where: { skill: ownSkill } });
  await prisma.skillSubmission.deleteMany({
    where: { OR: [{ skill: ownSkill }, { submitter_id: { in: userIds } }, { decided_by: { in: userIds } }] },
  });
  await prisma.skillMaintainerGrantAudit.deleteMany({
    where: { OR: [{ skill: ownSkill }, { maintainer_user_id: { in: userIds } }, { actor_user_id: { in: userIds } }] },
  });
  await prisma.skillMaintainerGrant.deleteMany({
    where: {
      OR: [{ skill: ownSkill }, { user_id: { in: userIds } }, { granted_by: { in: userIds } }, { revoked_by: { in: userIds } }],
    },
  });
  await prisma.skillRevisionRiskFinding.deleteMany({ where: { integrity: { revision: ownRevision } } });
  await prisma.skillRevisionIntegrity.deleteMany({ where: { revision: ownRevision } });
  await prisma.skillRevisionArtifactFile.deleteMany({ where: { artifact: { revision: ownRevision } } });
  await prisma.skillRevisionArtifact.deleteMany({ where: { revision: ownRevision } });
  await prisma.skillRevision.deleteMany({ where: ownRevision });
}

export interface MemoryTenantSpec {
  /** Labels; the first user owns the tenant. */
  users: string[];
  teams: string[];
  memberships: Array<{ user: string; team: string; role?: TeamRole }>;
}

export interface MemorySeed {
  tenantId: string;
  /** label -> user id */
  users: Record<string, string>;
  /** label -> team id */
  teams: Record<string, string>;
}

/** Creates the tenant of ctx with fresh random-uuid users (and tenant_users), teams and memberships. */
export async function seedMemoryTenant(ctx: MemoryDbContext, spec: MemoryTenantSpec): Promise<MemorySeed> {
  const state = contextState.get(ctx);
  if (!state) throw new Error('seedMemoryTenant needs a context from createMemoryDbContext');
  if (state.seeded) throw new Error('The tenant of this context is already seeded');
  if (spec.users.length === 0) throw new Error('seedMemoryTenant needs at least one user (the tenant owner)');
  state.seeded = true;

  const { prisma, tenantId } = ctx;
  const run = randomUUID().slice(0, 8);
  const seed: MemorySeed = { tenantId, users: {}, teams: {} };
  const email = (label: string) => `memories-${label}-${run}@example.invalid`;

  for (const label of spec.users) {
    const id = randomUUID();
    state.userIds.push(id);
    seed.users[label] = id;
    await prisma.user.create({ data: { id, email: email(label), name: label, type: 'enterprise' } });
  }
  const plan = await upsertSharedPlan(prisma);
  await prisma.tenant.create({
    data: { id: tenantId, user_id: seed.users[spec.users[0]], name: `Memories ${run}`, type: 'enterprise', plan_id: plan.id },
  });
  for (const label of spec.users) {
    const tenantUser = await prisma.tenantUser.create({
      data: { tenant_id: tenantId, user_id: seed.users[label], email: email(label), name: label },
    });
    state.tenantUserIds.set(seed.users[label], tenantUser.id);
  }
  for (const [index, label] of spec.teams.entries()) {
    const id = randomUUID();
    seed.teams[label] = id;
    await prisma.team.create({ data: { id, tenant_id: tenantId, name: label, prefix: `M${index}${run.slice(0, 6)}` } });
  }
  for (const membership of spec.memberships) {
    const user_id = seed.users[membership.user];
    const team_id = seed.teams[membership.team];
    if (!user_id || !team_id) throw new Error(`Unknown membership ${membership.user} -> ${membership.team}`);
    await prisma.teamMember.create({ data: { user_id, team_id, role: membership.role ?? TeamRole.member } });
  }
  return seed;
}

/** The shared plan row (global fixture, never cleaned up). Tolerates a concurrent create (P2002). */
async function upsertSharedPlan(prisma: PrismaClient): Promise<{ id: string }> {
  try {
    return await prisma.plan.upsert({ where: { name: PLAN_NAME }, update: {}, create: { name: PLAN_NAME, type: 'free' } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return prisma.plan.findUniqueOrThrow({ where: { name: PLAN_NAME } });
    }
    throw error;
  }
}

export interface MemoryAccessGroupSpec {
  name: string;
  permissions: Array<{ module: ClientModule; action: ModuleAction }>;
  /** Labels of users seeded by seedMemoryTenant on the same context. */
  members: string[];
}

/** Creates a tenant-scoped access group with granted permission rows and assigns it to seeded users. Returns its id. */
export async function seedMemoryAccessGroup(
  ctx: MemoryDbContext,
  seed: MemorySeed,
  spec: MemoryAccessGroupSpec,
): Promise<string> {
  const state = contextState.get(ctx);
  if (!state?.seeded || seed.tenantId !== ctx.tenantId) {
    throw new Error('seedMemoryAccessGroup needs the seed of this context (call seedMemoryTenant first)');
  }
  const tenantUserIds = spec.members.map((label) => {
    const tenantUserId = state.tenantUserIds.get(seed.users[label]);
    if (!tenantUserId) throw new Error(`Unknown access group member ${label}`);
    return tenantUserId;
  });
  const group = await ctx.prisma.accessGroup.create({
    data: {
      tenant_id: ctx.tenantId,
      name: spec.name,
      group_permissions: { create: spec.permissions.map(({ module, action }) => ({ module, action })) },
    },
  });
  for (const user_id of tenantUserIds) {
    await ctx.prisma.tenantUserAccessGroup.create({ data: { user_id, group_id: group.id } });
  }
  return group.id;
}

export interface MemoryRowInput {
  id?: string;
  user_id: string;
  content: string;
  title?: string | null;
  tags?: string[];
  team_id?: string | null;
  scope?: string;
  sector?: string;
  priority_score?: number;
  pinned?: boolean;
  archived_at?: Date | null;
  invalidated_at?: Date | null;
  invalidated_by?: string | null;
  created_at?: Date;
  updated_at?: Date;
  /** Default now(). */
  last_accessed?: Date;
  /** Default 0. */
  access_count?: number;
  /** Default null. */
  embedded_at?: Date | null;
  /** Default 'gemini-embedding-001' (the column default). */
  embedding_model?: string | null;
  /** 768 numbers; bound as a parameter and cast to vector. */
  embedding?: number[];
}

/** UTC wall time as text: the zone suffix is ignored by a timestamp cast, matching Prisma's UTC reads. */
function utc(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

/** Inserts a memory of ctx's tenant with raw SQL (the vector is a bound parameter). Returns its id. */
export async function insertMemoryRow(ctx: MemoryDbContext, row: MemoryRowInput): Promise<string> {
  const id = row.id ?? randomUUID();
  if (row.embedding && !row.embedding.every((value) => Number.isFinite(value))) {
    throw new Error('insertMemoryRow: embedding must contain only finite numbers');
  }
  const vector = row.embedding ? `[${row.embedding.join(',')}]` : null;
  const now = new Date();
  await ctx.prisma.$executeRaw`
    INSERT INTO memories (
      id, user_id, tenant_id, team_id, title, content, tags, scope, sector,
      priority_score, pinned, archived_at, invalidated_at, invalidated_by, created_at, updated_at, last_accessed,
      access_count, embedded_at, embedding_model, embedding
    ) VALUES (
      ${id}, ${row.user_id}, ${ctx.tenantId}, ${row.team_id ?? null}, ${row.title ?? null}, ${row.content},
      ${row.tags ?? []}::text[], ${row.scope ?? 'personal'}, ${row.sector ?? 'knowledge'},
      ${row.priority_score ?? 0.5}, ${row.pinned ?? false},
      ${utc(row.archived_at ?? null)}::timestamp(3), ${utc(row.invalidated_at ?? null)}::timestamp(3), ${row.invalidated_by ?? null},
      ${utc(row.created_at ?? now)}::timestamp(3), ${utc(row.updated_at ?? row.created_at ?? now)}::timestamp(3),
      ${utc(row.last_accessed ?? now)}::timestamp(3), ${row.access_count ?? 0}::int, ${utc(row.embedded_at ?? null)}::timestamp(3),
      ${row.embedding_model === undefined ? 'gemini-embedding-001' : row.embedding_model}, ${vector}::vector
    )`;
  return id;
}

/**
 * Fills search_vector with the production expression (to_tsvector('simple', title || ' ' || content)).
 * No-op where the column is generated (databases built from db/migrations).
 */
export async function setSearchVector(ctx: MemoryDbContext, id: string): Promise<void> {
  const [column] = await ctx.prisma.$queryRaw<Array<{ is_generated: string }>>`
    SELECT is_generated FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'memories' AND column_name = 'search_vector'`;
  if (column?.is_generated === 'ALWAYS') return;
  await ctx.prisma.$executeRaw`
    UPDATE memories
       SET search_vector = to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(content, ''))
     WHERE id = ${id} AND tenant_id = ${ctx.tenantId}`;
}

/** Makes Nest providers that inject PrismaService use ctx.prisma. */
export function overridePrismaWith(builder: TestingModuleBuilder, ctx: MemoryDbContext): TestingModuleBuilder {
  return builder.overrideProvider(PrismaService).useValue(ctx.prisma);
}
