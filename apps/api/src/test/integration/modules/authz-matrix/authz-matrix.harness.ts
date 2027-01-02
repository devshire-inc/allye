import { applyRequestDefaults } from '../../../../config/request-defaults.js';
import { PAT_SCOPES } from '../../../../access/pat/pat-scopes.js';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { INestApplication, Provider, Type } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { ClientModule, ModuleAction, Prisma, PrismaClient } from '@prisma/client';
import { sign } from 'jsonwebtoken';
import { I18nModule } from 'nestjs-i18n';
import request from 'supertest';
import { appGlobalGuardProviders } from '../../../../app-global-guards.js';
import { AuthModule } from '../../../../access/auth/auth.module.js';
import { i18nOptions } from '../../../../i18n/i18n.options.js';
import { HookCredentialsModule } from '../../../../access/hook-credentials/hook-credentials.module.js';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { AccessGroupsModule } from '../../../../access/permissions/access-groups/access-groups.module.js';
import { TeamRequiredInterceptor } from '../../../../access/permissions/interceptors/team-required.interceptor.js';
import { PermissionsModule } from '../../../../access/permissions/permissions.module.js';
import { clearAllUserContext } from '../../../../common/cache/user-context.cache.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { PrismaExceptionFilter } from '../../../../common/http/prisma-exception.filter.js';
import { ResponseEnvelopeInterceptor } from '../../../../common/http/response.interceptor.js';
import { CorrelationMiddleware } from '../../../../common/logging/correlation.middleware.js';
import { ErrorLoggingFilter, LoggerModule, LoggingInterceptor } from '../../../../common/logging/index.js';
import { SecurityModule } from '../../../../common/security/security.module.js';
import { DatabaseModule } from '../../../../database/database.module.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { ApiCatalogModule } from '../../../../modules/api-catalog/api-catalog.module.js';
import { AuditInterceptor } from '../../../../modules/audit/interceptors/audit.interceptor.js';
import { AuditModule } from '../../../../modules/audit/audit.module.js';
import { CommentsModule } from '../../../../modules/comments/comments.module.js';
import { EmbeddingsModule } from '../../../../modules/embeddings/embeddings.module.js';
import { EpicsModule } from '../../../../modules/epics/epics.module.js';
import { KbEmbeddingBridgeModule } from '../../../../modules/kb-embedding-bridge/kb-embedding-bridge.module.js';
import { KbModule } from '../../../../modules/kb/kb.module.js';
import { LIVE_BUS_CONFIG } from '../../../../modules/live/live-bus.js';
import { LiveModule } from '../../../../modules/live/live.module.js';
import { MemoriesModule } from '../../../../modules/memories/memories.module.js';
import { OAuthModule } from '../../../../modules/oauth/oauth.module.js';
import { OAuthSigningKeysService } from '../../../../modules/oauth/oauth-signing-keys.service.js';
import { ProjectsModule } from '../../../../modules/projects/projects.module.js';
import { TASK_PROGRESS_NOTIFIER } from '../../../../modules/projects/shared/project-events.publisher.js';
import { SkillsModule } from '../../../../modules/skills/skills.module.js';
import { SpecsModule } from '../../../../modules/specs/specs.module.js';
import { StorageModule } from '../../../../modules/storage/storage.module.js';
import { TasksModule } from '../../../../modules/tasks/tasks.module.js';
import { TeamMembersModule } from '../../../../modules/team-members/team-members.module.js';
import { TeamsModule } from '../../../../modules/teams/teams.module.js';
import { TenantsModule } from '../../../../modules/tenants/tenants.module.js';
import { UsersModule } from '../../../../modules/users/users.module.js';
import { describeDb } from '../projects/projects-db.harness.js';

export { describeDb };

/*
 * ALY-95 authorization matrix harness (D-04, D-06, D-07, BR-01, BR-03, AC-11).
 *
 * A Nest testing module built from the domain modules under test (not the full AppModule: its boot needs the
 * OAuth Koa mount and a live bus), driven over HTTP with supertest. The REAL AuthGuard (real JwtService with the
 * setup.ts key, real PatService, real Prisma), PermissionsGuard, TenantSecurityGuard and TeamScopeGuard are never
 * stubbed, and the production globals (guards, interceptors, filters, validation pipe, response envelope) are
 * registered exactly as app.module.ts and main.ts do. Besides the live bus only two collaborators are replaced: the
 * service-bearer verification of OAuthSigningKeysService, which verifies a token signed with a throwaway RSA key
 * generated per test process (D-06), and SupabaseService.listMfaFactors, which answers that nobody has a factor.
 *
 * CI-ONLY for everything that touches the database: every use needs the disposable database
 * (DATABASE_URL = OAUTH_DATABASE_URL, loopback, name ending `_oauth_test`); the harness aborts before any write
 * otherwise. No secrets are written anywhere: PAT plaintext and tokens live in memory only.
 */

// ---------------------------------------------------------------------------------------------------------
// Safety
// ---------------------------------------------------------------------------------------------------------
const LOOPBACK_HOSTS = ['127.0.0.1', '::1', '[::1]', 'localhost'];

const ALLOWED_URL_PARAMS = new Set(['schema', 'connection_limit', 'pool_timeout', 'sslmode', 'connect_timeout', 'pgbouncer']);

/**
 * Throws unless DATABASE_URL points at a loopback server and a database named `*_oauth_test` (BR-01), carries no
 * connection parameter that could redirect the connection (`host`, `hostaddr`, `service`, ...: only an allowlist
 * of tuning keys is accepted), has a single `@` in its authority and a single path segment, and equals
 * OAUTH_DATABASE_URL (as scripts/oauth-v2/fixtures.cjs requires).
 */
export function assertDisposableDatabase(
  url: string | undefined = process.env.DATABASE_URL,
  oauthUrl: string | null | undefined = process.env.OAUTH_DATABASE_URL,
): void {
  const refuse = (why: string): never => {
    throw new Error(`authz-matrix: refusing a non-loopback or non-disposable database (${why})`);
  };
  let parsed: URL;
  try {
    parsed = new URL(url ?? '');
  } catch {
    throw new Error('authz-matrix: DATABASE_URL is missing or invalid; refusing to run');
  }
  if (!oauthUrl || oauthUrl !== url) refuse('OAUTH_DATABASE_URL must equal DATABASE_URL');
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) refuse('protocol');
  if (!LOOPBACK_HOSTS.includes(parsed.hostname)) refuse('host must be loopback');
  const authority = (url ?? '').replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0];
  if (authority.split('@').length > 2) refuse('ambiguous userinfo');
  for (const key of parsed.searchParams.keys()) {
    if (!ALLOWED_URL_PARAMS.has(key)) refuse(`connection parameter "${key}" is not allowed`);
  }
  if (!/^\/[a-z0-9_]+_oauth_test$/.test(parsed.pathname)) refuse('database name must be a single segment ending _oauth_test');
}

// ---------------------------------------------------------------------------------------------------------
// Environment pinning (D-07)
// ---------------------------------------------------------------------------------------------------------
export type EnvVars = Record<string, string | undefined>;

/** Sets (or unsets with undefined) the variables, runs fn, and restores the previous values in finally. */
export async function withEnv<T>(vars: EnvVars, fn: () => T | Promise<T>): Promise<T> {
  const previous: EnvVars = {};
  for (const [name, value] of Object.entries(vars)) {
    previous[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Production globals and parity (D-04)
// ---------------------------------------------------------------------------------------------------------
/** The APP_INTERCEPTOR / APP_FILTER / APP_GUARD providers of app.module.ts, in the same order. */
export function matrixGlobalProviders(): Provider[] {
  return [
    { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
    { provide: APP_FILTER, useClass: ErrorLoggingFilter },
    ...appGlobalGuardProviders(),
    { provide: APP_INTERCEPTOR, useClass: TeamRequiredInterceptor },
  ];
}

/** Minimal surface of the app that applyProductionGlobals touches (lets the parity test record the calls). */
export interface GlobalsTarget {
  set(name: string, value: unknown): unknown;
  use(...args: any[]): unknown;
  useGlobalPipes(...pipes: any[]): unknown;
  useGlobalInterceptors(...interceptors: any[]): unknown;
  useGlobalFilters(...filters: any[]): unknown;
  setGlobalPrefix(prefix: string, options?: any): unknown;
}

/** main.ts registrations: correlation middleware, request defaults, validation pipe, envelope, filters, `/api` prefix. */
export function applyProductionGlobals(app: GlobalsTarget): void {
  app.use(new CorrelationMiddleware().use);
  applyRequestDefaults(app as NestExpressApplication);
  app.useGlobalPipes(createValidationPipe());
  app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
  app.useGlobalFilters(new GlobalExceptionsFilter(), new PrismaExceptionFilter());
  app.setGlobalPrefix('api', { exclude: ['/health', '/docs'] });
}

// ---------------------------------------------------------------------------------------------------------
// MCP service bearer (D-06): the only stubbed collaborator, with a throwaway key
// ---------------------------------------------------------------------------------------------------------
const MCP_TEST_CONFIG = Object.freeze({
  issuer: 'http://127.0.0.1/oauth/v2',
  resources: ['http://127.0.0.1/mcp'] as readonly string[],
  internalResource: 'http://127.0.0.1/internal/mcp',
  serviceClientId: 'allye-mcp-internal',
});
const MCP_KID = 'authz-matrix-throwaway';
let mcpKeys: { privateKey: KeyObject; publicKey: KeyObject } | undefined;
function throwawayMcpKeys(): { privateKey: KeyObject; publicKey: KeyObject } {
  mcpKeys ??= generateKeyPairSync('rsa', { modulusLength: 2048 });
  return mcpKeys;
}

/** A service bearer signed with the throwaway key, shaped like the MCP service token the guard expects. */
export function mintMcpServiceBearer(): string {
  const token = sign(
    { scope: 'mcp:delegate', client_id: MCP_TEST_CONFIG.serviceClientId, jti: randomUUID() },
    throwawayMcpKeys().privateKey,
    {
      algorithm: 'RS256',
      keyid: MCP_KID,
      header: { alg: 'RS256', typ: 'at+jwt', kid: MCP_KID },
      issuer: MCP_TEST_CONFIG.issuer,
      audience: MCP_TEST_CONFIG.internalResource,
      subject: MCP_TEST_CONFIG.serviceClientId,
      expiresIn: 600,
      notBefore: 0,
    },
  );
  return `Bearer ${token}`;
}

/** Replaces ONLY verifyServiceBearer (and the static config) of OAuthSigningKeysService. */
function signingKeysStub() {
  const { verify } = require('jsonwebtoken') as typeof import('jsonwebtoken');
  const { AuthBoundaryError } = require('../../../../common/http/auth-boundary-error.js') as typeof import('../../../../common/http/auth-boundary-error.js');
  return {
    config: MCP_TEST_CONFIG,
    verifyServiceBearer(authorization: string) {
      try {
        const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization);
        if (!match) throw new Error();
        const claims = verify(match[1], throwawayMcpKeys().publicKey, {
          algorithms: ['RS256'],
          issuer: MCP_TEST_CONFIG.issuer,
          audience: MCP_TEST_CONFIG.internalResource,
        });
        if (typeof claims === 'string' || claims.scope !== 'mcp:delegate' || typeof claims.exp !== 'number') throw new Error();
        return {
          clientId: MCP_TEST_CONFIG.serviceClientId,
          resource: MCP_TEST_CONFIG.internalResource,
          scopes: ['mcp:delegate'],
          expiresAt: claims.exp,
        };
      } catch {
        throw new AuthBoundaryError('MCP_SERVICE_UNAUTHORIZED');
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// Testing module and app
// ---------------------------------------------------------------------------------------------------------
/** The domain modules under test (BR-04 list) plus what their wiring needs. AppModule is not imported. */
export const MATRIX_DOMAIN_MODULES: Type[] = [
  ProjectsModule, // projects + project-apps
  EpicsModule,
  SpecsModule,
  TasksModule,
  MemoriesModule,
  KbModule,
  CommentsModule,
  StorageModule,
  ApiCatalogModule,
  TeamsModule,
  TeamMembersModule,
  AccessGroupsModule,
  OAuthModule, // oauth grants
  SkillsModule,
  LiveModule, // ALY-257.7: GET /api/live/runs/:id/events
];
const MATRIX_SUPPORT_MODULES: Array<Type | any> = [
  // ignoreEnvFile: a local .env is never loaded by the matrix; the process env is the only source.
  ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
  // The throttler guard stays real; only the budget is raised so a full matrix does not trip it.
  ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 1_000_000 }]),
  SecurityModule,
  LoggerModule,
  DatabaseModule,
  I18nModule.forRoot(i18nOptions),
  AuthModule,
  PermissionsModule,
  AuditModule,
  UsersModule,
  TenantsModule,
  EmbeddingsModule,
  KbEmbeddingBridgeModule,
  HookCredentialsModule,
];

/** Compiles the module graph (no listen, no init): enough to prove the wiring resolves. */
export async function compileMatrixModule(): Promise<TestingModule> {
  return withEnv({ SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY ?? MATRIX_SUPABASE_PLACEHOLDER }, compileUnpinned);
}

/** Not a secret: only satisfies the "is configured" checks of SupabaseService. */
const MATRIX_SUPABASE_PLACEHOLDER = 'authz-matrix-placeholder-not-a-secret';

async function compileUnpinned(): Promise<TestingModule> {
  const moduleRef = await Test.createTestingModule({
    imports: [...MATRIX_SUPPORT_MODULES, ...MATRIX_DOMAIN_MODULES],
    providers: matrixGlobalProviders(),
  })
    .overrideProvider(LIVE_BUS_CONFIG)
    .useValue({ url: undefined, production: false })
    .overrideProvider(TASK_PROGRESS_NOTIFIER)
    .useValue({ onTaskStatusChanged: () => undefined })
    .overrideProvider(OAuthSigningKeysService)
    .useValue(signingKeysStub())
    .compile();
  // A sudo route reads the person's own factors (ALY-337); there is no sign-in provider here, and nobody has one.
  moduleRef.select(AuthModule).get(SupabaseService, { strict: true }).listMfaFactors = async () => ({ factors: [] });
  return moduleRef;
}

export interface AuthzMatrixApp {
  app: INestApplication;
  moduleRef: TestingModule;
  prisma: PrismaService;
  jwt: JwtService;
  /** supertest request over the app's HTTP server. */
  http(): ReturnType<typeof request>;
  close(): Promise<void>;
}

export async function createAuthzMatrixApp(): Promise<AuthzMatrixApp> {
  assertDisposableDatabase();
  // Pinned for the app lifetime (services read config lazily too); restored by close().
  const hadKey = Object.prototype.hasOwnProperty.call(process.env, 'SUPABASE_SERVICE_ROLE_KEY');
  const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_SERVICE_ROLE_KEY ??= MATRIX_SUPABASE_PLACEHOLDER;
  const restoreKey = () => {
    if (hadKey && previousKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
    else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  };
  let moduleRef: TestingModule;
  let app: NestExpressApplication;
  try {
    moduleRef = await compileMatrixModule();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    applyProductionGlobals(app);
    await app.init();
  } catch (error) {
    restoreKey();
    throw error;
  }
  return {
    app,
    moduleRef,
    prisma: moduleRef.get(PrismaService),
    jwt: moduleRef.get(JwtService),
    http: () => request(app.getHttpServer()),
    close: async () => {
      try {
        await app.close();
      } finally {
        restoreKey();
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// Seed: two tenants, two teams each, an admin and a select-only member per team
// ---------------------------------------------------------------------------------------------------------
export type TenantLabel = 'A' | 'B';
export type TeamLabel = 'T1' | 'T2';
export type MatrixRole = 'admin' | 'member';
export type PrincipalKind = 'jwt' | 'pat' | 'mcp';

export interface AuthzTenantSeed {
  label: TenantLabel;
  tenantId: string;
  teams: Record<TeamLabel, string>;
  /** `<team>:<role>` -> user id. */
  users: Record<`${TeamLabel}:${MatrixRole}`, string>;
  groups: Record<MatrixRole, string>;
}

export interface AuthzSeed {
  prefix: string;
  A: AuthzTenantSeed;
  B: AuthzTenantSeed;
  /** Users created by createRemovablePrincipal, cleaned with the seed. */
  extraUserIds: string[];
}

export const AUTHZ_PREFIX_FAMILY = 'authzm-';
const STALE_AFTER_MS = 60 * 60 * 1000;

function allActions(): ModuleAction[] {
  return Object.values(ModuleAction);
}
function allModules(): ClientModule[] {
  return Object.values(ClientModule);
}

async function createUserInTeam(
  prisma: PrismaClient,
  tenant: Pick<AuthzTenantSeed, 'tenantId' | 'groups' | 'teams'>,
  prefix: string,
  label: string,
  team: TeamLabel,
  role: MatrixRole,
): Promise<string> {
  const id = randomUUID();
  const email = `${prefix}-${label}@example.invalid`;
  await prisma.user.create({ data: { id, email, name: label, type: 'enterprise' } });
  const tenantUser = await prisma.tenantUser.create({ data: { tenant_id: tenant.tenantId, user_id: id, email, name: label } });
  await prisma.tenantUserAccessGroup.create({ data: { user_id: tenantUser.id, group_id: tenant.groups[role] } });
  await prisma.teamMember.create({ data: { user_id: id, team_id: tenant.teams[team], role: role === 'admin' ? 'admin' : 'member' } });
  return id;
}

async function seedTenant(prisma: PrismaClient, prefix: string, label: TenantLabel, planId: string): Promise<AuthzTenantSeed> {
  const tenantId = randomUUID();
  const ownerId = randomUUID();
  await prisma.user.create({ data: { id: ownerId, email: `${prefix}-${label}-owner@example.invalid`, name: `owner-${label}`, type: 'enterprise' } });
  await prisma.tenant.create({ data: { id: tenantId, user_id: ownerId, name: `${prefix}-${label}`, type: 'enterprise', plan_id: planId } });
  const teams = { T1: randomUUID(), T2: randomUUID() };
  await prisma.team.create({ data: { id: teams.T1, tenant_id: tenantId, name: `${prefix} ${label}1`, prefix: 'T1' } });
  await prisma.team.create({ data: { id: teams.T2, tenant_id: tenantId, name: `${prefix} ${label}2`, prefix: 'T2' } });
  const admin = await prisma.accessGroup.create({
    data: {
      tenant_id: tenantId,
      name: `${prefix}-admin`,
      group_permissions: { create: allModules().flatMap((module) => allActions().map((action) => ({ module, action }))) },
    },
  });
  const select = await prisma.accessGroup.create({
    data: {
      tenant_id: tenantId,
      name: `${prefix}-select`,
      group_permissions: { create: allModules().map((module) => ({ module, action: ModuleAction.select })) },
    },
  });
  const groups = { admin: admin.id, member: select.id };
  const tenant = { tenantId, groups, teams };
  const users = {
    'T1:admin': await createUserInTeam(prisma, tenant, prefix, `${label}-t1-admin`, 'T1', 'admin'),
    'T1:member': await createUserInTeam(prisma, tenant, prefix, `${label}-t1-member`, 'T1', 'member'),
    'T2:admin': await createUserInTeam(prisma, tenant, prefix, `${label}-t2-admin`, 'T2', 'admin'),
    'T2:member': await createUserInTeam(prisma, tenant, prefix, `${label}-t2-member`, 'T2', 'member'),
  };
  // The owner is a member of nothing: it exists only because tenants require an owner user.
  return { label, tenantId, teams, users, groups };
}

/**
 * Seeds tenants A and B (2 teams each; per team an admin with every module action and a member whose access group
 * has `select` only), after sweeping stale rows of earlier aborted runs (prefix family, older than one hour).
 */
export async function seedAuthzTenants(prisma: PrismaClient): Promise<AuthzSeed> {
  assertDisposableDatabase();
  await sweepStaleAuthzRows(prisma);
  const prefix = `${AUTHZ_PREFIX_FAMILY}${randomBytes(4).toString('hex')}`;
  const plan = await prisma.plan.upsert({
    where: { name: 'authz-matrix-test-plan' },
    update: {},
    create: { name: 'authz-matrix-test-plan', type: 'free' },
  });
  // The matrix exercises authorization, not plan limits (ALY-238): an unlimited plan keeps its many creates from hitting PLAN_LIMIT_REACHED.
  for (const feature_name of ['max_teams', 'max_members', 'max_projects', 'max_pats', 'storage_mb']) {
    await prisma.planFeature.upsert({
      where: { plan_id_feature_name: { plan_id: plan.id, feature_name } },
      update: { limit_value: null, is_enabled: true },
      create: { plan_id: plan.id, feature_name, limit_value: null, is_enabled: true },
    });
  }
  const seed: AuthzSeed = { prefix, A: undefined as never, B: undefined as never, extraUserIds: [] };
  try {
    seed.A = await seedTenant(prisma, prefix, 'A', plan.id);
    seed.B = await seedTenant(prisma, prefix, 'B', plan.id);
  } catch (error) {
    // A half-built seed must not leak rows: clean what exists by prefix, then rethrow.
    await purgeByPrefix(prisma, prefix);
    throw error;
  }
  return seed;
}

export function seedTenantIds(seed: AuthzSeed): string[] {
  return [seed.A.tenantId, seed.B.tenantId];
}

export function seedUserIds(seed: AuthzSeed): string[] {
  return [...Object.values(seed.A.users), ...Object.values(seed.B.users), ...seed.extraUserIds];
}

// ---------------------------------------------------------------------------------------------------------
// Cleanup (FK ordered) and stale sweep
// ---------------------------------------------------------------------------------------------------------
const IDENTITY_TABLES = new Set([
  'tenants',
  'tenant_users',
  'tenant_user_access_groups',
  'teams',
  'team_members',
  'access_groups',
  'access_group_permissions',
  'users',
]);

function quoteIdent(name: string): Prisma.Sql {
  return Prisma.raw(`"${name.replace(/"/g, '""')}"`);
}

/** Tables (public schema) that have the named column, from the catalog. */
async function tablesWithColumn(prisma: PrismaClient, column: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ table_name: string }>>(
    Prisma.sql`SELECT c.table_name FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.column_name = ${column} ORDER BY c.table_name`,
  );
  return rows.map((row) => row.table_name).filter((name) => !IDENTITY_TABLES.has(name));
}

/** Deletes `column = ANY(ids)` rows in every table that has it, re-running passes until FK order is satisfied. */
async function deleteByColumn(prisma: PrismaClient, column: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  let pending = await tablesWithColumn(prisma, column);
  for (let pass = 0; pass < 8 && pending.length > 0; pass += 1) {
    const failed: string[] = [];
    for (const table of pending) {
      try {
        await prisma.$executeRaw(Prisma.sql`DELETE FROM ${quoteIdent(table)} WHERE ${quoteIdent(column)}::text = ANY(${ids}::text[])`);
      } catch {
        failed.push(table);
      }
    }
    if (failed.length === pending.length && pass > 0) break;
    pending = failed;
  }
  if (pending.length > 0) throw new Error(`authz-matrix cleanup: could not delete by ${column} from ${pending.join(', ')}`);
}

/** Removes everything the given tenants, teams and users own, children first. */
export async function purgeAuthzRows(prisma: PrismaClient, tenantIds: string[], userIds: string[]): Promise<void> {
  assertDisposableDatabase();
  if (tenantIds.length === 0 && userIds.length === 0) return;
  const teamRows = await prisma.team.findMany({ where: { tenant_id: { in: tenantIds } }, select: { id: true } });
  const teamIds = teamRows.map((team) => team.id);
  // Children without a tenant/team/user column first (same order as the projects harness).
  const tasks = { task: { tenant_id: { in: tenantIds } } };
  const specs = { spec: { tenant_id: { in: tenantIds } } };
  await prisma.taskDependency.deleteMany({ where: tasks });
  await prisma.task.deleteMany({ where: { tenant_id: { in: tenantIds } } });
  await prisma.specApp.deleteMany({ where: specs });
  await prisma.specDependency.deleteMany({ where: specs });
  await prisma.specAnchor.deleteMany({ where: specs });
  await prisma.specReviewer.deleteMany({ where: specs });
  await prisma.specApproval.deleteMany({ where: specs });
  await prisma.specVersion.deleteMany({ where: specs });
  // MCP grants (artifacts first), PATs.
  await prisma.oAuthProviderArtifact.deleteMany({ where: { grant_id: { in: await grantIdsOf(prisma, userIds) } } });
  // Rows scoped by tenant, team or user in any table that carries the column (kb, memories, embeddings, comments, ...).
  await deleteByColumn(prisma, 'tenant_id', tenantIds);
  await deleteByColumn(prisma, 'team_id', teamIds);
  await deleteByColumn(prisma, 'user_id', userIds);
  // Identity rows.
  await prisma.teamMember.deleteMany({ where: { team: { tenant_id: { in: tenantIds } } } });
  await prisma.teamMember.deleteMany({ where: { user_id: { in: userIds } } });
  await prisma.tenantUserAccessGroup.deleteMany({ where: { user: { tenant_id: { in: tenantIds } } } });
  await prisma.accessGroupPermission.deleteMany({ where: { group: { tenant_id: { in: tenantIds } } } });
  await prisma.accessGroup.deleteMany({ where: { tenant_id: { in: tenantIds } } });
  await prisma.tenantUser.deleteMany({ where: { tenant_id: { in: tenantIds } } });
  await prisma.team.deleteMany({ where: { tenant_id: { in: tenantIds } } });
  await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

async function grantIdsOf(prisma: PrismaClient, userIds: string[]): Promise<string[]> {
  const grants = await prisma.oAuthGrant.findMany({ where: { user_id: { in: userIds } }, select: { id: true } });
  return grants.map((grant) => grant.id);
}

export async function cleanupAuthzSeed(prisma: PrismaClient, seed: AuthzSeed | undefined): Promise<void> {
  if (!seed) return;
  clearAllUserContext();
  const owners = await prisma.tenant.findMany({ where: { id: { in: seedTenantIds(seed) } }, select: { user_id: true } });
  await purgeAuthzRows(prisma, seedTenantIds(seed), [...seedUserIds(seed), ...owners.map((owner) => owner.user_id)]);
}

async function purgeByPrefix(prisma: PrismaClient, prefix: string, olderThan?: Date): Promise<void> {
  const created = olderThan ? { created_at: { lt: olderThan } } : {};
  const tenants = await prisma.tenant.findMany({ where: { name: { startsWith: prefix }, ...created }, select: { id: true } });
  const users = await prisma.user.findMany({ where: { email: { startsWith: prefix }, ...created }, select: { id: true } });
  await purgeAuthzRows(prisma, tenants.map((t) => t.id), users.map((u) => u.id));
}

/** Pre-run sweep keyed on the prefix family: leftovers of earlier aborted runs (older than an hour). */
export async function sweepStaleAuthzRows(prisma: PrismaClient): Promise<void> {
  assertDisposableDatabase();
  await purgeByPrefix(prisma, AUTHZ_PREFIX_FAMILY, new Date(Date.now() - STALE_AFTER_MS));
}

// ---------------------------------------------------------------------------------------------------------
// Principals and credentials (BR-03)
// ---------------------------------------------------------------------------------------------------------
export interface MatrixPrincipal {
  kind: PrincipalKind;
  userId: string;
  tenantId: string;
  teamId: string;
  role: MatrixRole;
  /** Headers to send: Authorization (+ X-Team-Id, + grant headers for mcp). In memory only. */
  headers: Record<string, string>;
  /** Same headers with overrides, e.g. `p.with({ 'x-team-id': otherTeam })`. */
  with(extra: Record<string, string>): Record<string, string>;
}

export interface PrincipalDeps {
  prisma: PrismaClient;
  jwt: JwtService;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function mintCredential(deps: PrincipalDeps, kind: PrincipalKind, userId: string, tenantId: string, email: string): Promise<Record<string, string>> {
  if (kind === 'jwt') {
    const token = await deps.jwt.sign({ sub: userId, email, tenantId, name: 'matrix' }, '15m');
    return { authorization: `Bearer ${token}` };
  }
  if (kind === 'pat') {
    const prefix = randomBytes(6).toString('hex');
    const token = `fnx_${prefix}.${randomBytes(16).toString('hex')}`;
    await deps.prisma.authPat.create({ data: { user_id: userId, tenant_id: tenantId, name: `authzm-${prefix}`, prefix, hash: sha256Hex(token), scopes: JSON.stringify(PAT_SCOPES) } });
    return { authorization: `Bearer ${token}` };
  }
  const grantId = await seedMcpGrant(deps.prisma, userId, tenantId);
  return {
    authorization: mintMcpServiceBearer(),
    'x-allye-grant-id': grantId,
    'x-allye-mcp-resource': MCP_TEST_CONFIG.resources[0],
  };
}

/**
 * Seeds an active OAuth grant for the user: the grant row plus the provider artifact that requireActive joins.
 * Minimal on purpose (D-06): scope `mcp:tools`, one hour, the stub's first MCP resource.
 */
export async function seedMcpGrant(prisma: PrismaClient, userId: string, tenantId: string): Promise<string> {
  const id = `authzm-grant-${randomBytes(8).toString('hex')}`;
  const now = new Date();
  const expires = new Date(now.getTime() + 60 * 60 * 1000);
  await prisma.oAuthGrant.create({
    data: {
      id,
      user_id: userId,
      tenant_id: tenantId,
      client_id: 'authzm-client',
      resource: MCP_TEST_CONFIG.resources[0],
      scopes: ['mcp:tools'],
      created_at: now,
      expires_at: expires,
    },
  });
  await prisma.oAuthProviderArtifact.create({
    data: { model: 'Grant', id_hash: sha256Hex(id), payload_ciphertext: 'authzm', expires_at: expires, grant_id: id },
  });
  return id;
}

function toPrincipal(kind: PrincipalKind, userId: string, tenantId: string, teamId: string, role: MatrixRole, credential: Record<string, string>): MatrixPrincipal {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(credential)) headers[name === 'authorization' ? 'Authorization' : name] = value;
  headers['x-team-id'] = teamId;
  return { kind, userId, tenantId, teamId, role, headers, with: (extra) => ({ ...headers, ...extra }) };
}

/** A seeded user (tenant A|B, team T1|T2, admin|member) with a fresh credential of the given kind. */
export async function principalFor(
  deps: PrincipalDeps,
  seed: AuthzSeed,
  tenant: TenantLabel,
  team: TeamLabel,
  role: MatrixRole,
  kind: PrincipalKind,
): Promise<MatrixPrincipal> {
  const t = seed[tenant];
  const userId = t.users[`${team}:${role}`];
  const email = `${seed.prefix}-${tenant}-${team.toLowerCase()}-${role}@example.invalid`;
  const credential = await mintCredential(deps, kind, userId, t.tenantId, email);
  return toPrincipal(kind, userId, t.tenantId, t.teams[team], role, credential);
}

/**
 * A brand-new member user (select-only or admin) whose credential is minted now, so a test can remove it afterwards
 * (removeTenantUserRow / removeTeamMemberRow / suspendUser) without touching the shared principals.
 */
export async function createRemovablePrincipal(
  deps: PrincipalDeps,
  seed: AuthzSeed,
  tenant: TenantLabel,
  team: TeamLabel,
  role: MatrixRole,
  kind: PrincipalKind,
): Promise<MatrixPrincipal> {
  const t = seed[tenant];
  const label = `${tenant}-${team.toLowerCase()}-removable-${randomBytes(3).toString('hex')}`;
  const userId = await createUserInTeam(deps.prisma, t, seed.prefix, label, team, role);
  seed.extraUserIds.push(userId);
  const credential = await mintCredential(deps, kind, userId, t.tenantId, `${seed.prefix}-${label}@example.invalid`);
  return toPrincipal(kind, userId, t.tenantId, t.teams[team], role, credential);
}

export async function removeTenantUserRow(prisma: PrismaClient, principal: MatrixPrincipal): Promise<void> {
  const rows = await prisma.tenantUser.findMany({ where: { tenant_id: principal.tenantId, user_id: principal.userId }, select: { id: true } });
  await prisma.tenantUserAccessGroup.deleteMany({ where: { user_id: { in: rows.map((row) => row.id) } } });
  await prisma.tenantUser.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
  clearAllUserContext();
}

export async function removeTeamMemberRow(prisma: PrismaClient, principal: MatrixPrincipal): Promise<void> {
  await prisma.teamMember.deleteMany({ where: { user_id: principal.userId, team_id: principal.teamId } });
  clearAllUserContext();
}

export async function suspendUser(prisma: PrismaClient, principal: MatrixPrincipal): Promise<void> {
  await prisma.user.update({ where: { id: principal.userId }, data: { status: 'suspended' } });
  clearAllUserContext();
}

export { clearAllUserContext };

// ---------------------------------------------------------------------------------------------------------
// Case registry and AC-11 guard
// ---------------------------------------------------------------------------------------------------------
/** `<domain>:<METHOD> <full /api path>`, e.g. `projects:GET /api/projects/:id`. */
export const CASE_ID_PATTERN = /^[a-z][a-z0-9-]*:(GET|POST|PUT|PATCH|DELETE) \/api\/\S*$/;

const executedCases = new Set<string>();

/** Records that a matrix case ran (call from the case, once its assertions executed). Returns the id. */
export function registerMatrixCase(id: string): string {
  if (!CASE_ID_PATTERN.test(id)) {
    throw new Error(`authz-matrix: case id "${id}" does not match <domain>:<METHOD> /api/<path>`);
  }
  executedCases.add(id);
  return id;
}

export function executedMatrixCaseIds(): string[] {
  return [...executedCases].sort();
}

export function resetMatrixCases(): void {
  executedCases.clear();
}

/** Where ALY-95.1 writes the route inventory. */
export const ROUTE_INVENTORY_PATH = join(__dirname, '../../../fixtures/route-inventory.json');

function collectCoverageIds(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectCoverageIds(item, out);
    return;
  }
  if (node === null || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'coverageIds' && Array.isArray(value)) {
      for (const id of value) if (typeof id === 'string') out.add(id);
    } else if (key === 'coverageId' && typeof value === 'string') {
      out.add(value);
    } else {
      collectCoverageIds(value, out);
    }
  }
}

/**
 * Coverage ids of the inventory, read lazily and tolerantly: every `coverageIds` array (and `coverageId` string)
 * found anywhere in the JSON; null or non-string values are ignored. `null` when the file does not exist yet
 * (ALY-95.1 produces it); an existing file with no ids yields an empty list.
 */
export function loadInventoryCoverageIds(path: string = ROUTE_INVENTORY_PATH): string[] | null {
  if (!existsSync(path)) return null;
  const ids = new Set<string>();
  collectCoverageIds(JSON.parse(readFileSync(path, 'utf8')), ids);
  return [...ids].sort();
}

export interface Ac11Input {
  ci: boolean;
  /** Case ids registered by this file's run. */
  executed: readonly string[];
  /** The file's `DECLARED_CASE_IDS`. */
  declared: readonly string[];
  /** Inventory coverage ids (all files); null = inventory file missing. */
  inventory: readonly string[] | null;
}

/**
 * AC-11 verdict for ONE matrix file. Always: the executed ids must equal the declared ids exactly (every difference
 * is named). Under CI also: at least one case ran, every declared id matches CASE_ID_PATTERN, and every declared id
 * is a coverageId of the inventory (the inventory ids that no file declares are the static census of ALY-95.2,
 * which compares the union of the declared ids with the inventory).
 */
export function ac11Violations({ ci, executed, declared, inventory }: Ac11Input): string[] {
  const problems: string[] = [];
  const ran = new Set(executed);
  const want = new Set(declared);
  const notRun = declared.filter((id) => !ran.has(id));
  const undeclared = executed.filter((id) => !want.has(id));
  if (notRun.length > 0) problems.push(`AC-11: declared cases that did not execute: ${notRun.join(', ')}`);
  if (undeclared.length > 0) problems.push(`AC-11: executed cases that are not declared: ${undeclared.join(', ')}`);
  if (!ci) return problems;
  if (executed.length === 0) problems.push('AC-11: zero matrix cases ran under CI');
  const malformed = declared.filter((id) => !CASE_ID_PATTERN.test(id));
  if (malformed.length > 0) problems.push(`AC-11: declared case ids that do not match <domain>:<METHOD> /api/<path>: ${malformed.join(', ')}`);
  if (inventory === null) {
    problems.push(`AC-11: route inventory not found at ${ROUTE_INVENTORY_PATH}`);
  } else {
    const known = new Set(inventory);
    const missing = declared.filter((id) => !known.has(id));
    if (missing.length > 0) problems.push(`AC-11: declared case ids that are not an inventory coverageId: ${missing.join(', ')}`);
  }
  return problems;
}

/**
 * Last test of every matrix file: `assertCasesExecuted(DECLARED_CASE_IDS)`.
 *
 * Declaration format (scanned statically by the ALY-95.2 census): each matrix file has exactly one top-level
 * `const DECLARED_CASE_IDS: readonly string[] = [ 'domain:GET /api/path', ... ];` of plain string literals, and a
 * given id is declared by exactly one file. Registered ids are `<label>:<METHOD> <full /api path>`; where two files
 * cover the same route the later file uses its own label (`bfla-projects:`, `mass-projects:`, ...).
 */
export function assertCasesExecuted(declared: readonly string[], options: { ci?: boolean; inventoryPath?: string } = {}): void {
  const problems = ac11Violations({
    ci: options.ci ?? Boolean(process.env.CI),
    executed: executedMatrixCaseIds(),
    declared,
    inventory: loadInventoryCoverageIds(options.inventoryPath),
  });
  if (problems.length > 0) throw new Error(problems.join('\n'));
}
