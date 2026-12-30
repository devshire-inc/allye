import { INestApplication, CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import { MODULE_METADATA } from "@nestjs/common/constants";
import { ConfigService } from "@nestjs/config";
import { APP_GUARD } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { PlanLimitsService } from "../../../../common/plan-limits/plan-limits.service.js";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { McpDelegationGuard } from "../../../../access/permissions/guards/mcp-delegation.guard.js";
import { McpDelegationService } from "../../../../access/permissions/mcp-delegation.service.js";
import { TeamRequiredInterceptor } from "../../../../access/permissions/interceptors/team-required.interceptor.js";
import { PermissionsService } from "../../../../access/permissions/permissions.service.js";
import { createValidationPipe } from "../../../../common/http/api-error.js";
import { GlobalExceptionsFilter } from "../../../../common/http/exceptions.filter.js";
import { ResponseEnvelopeInterceptor } from "../../../../common/http/response.interceptor.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { KbAttachmentsRepository } from "../../../../modules/kb/attachments/attachments.repository.js";
import { KbObjectStorage } from "../../../../modules/kb/attachments/kb-object-storage.js";
import { MissionRefRepository } from "../../../../modules/kb/context/mission-ref.repository.js";
import { KbModule } from "../../../../modules/kb/kb.module.js";
import { KbRateLimiter } from "../../../../modules/kb/limits/kb-rate-limiter.js";
import { contentSha256 } from "../../../../modules/kb/pages/content-hash.js";
import { KbLinksRepository } from "../../../../modules/kb/links/kb-links.repository.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbSearchRepository } from "../../../../modules/kb/search/infrastructure/kb-search.repository.js";
import { KbTenantSettingsRepository } from "../../../../modules/kb/search/infrastructure/kb-tenant-settings.repository.js";
import { KbSpaceActivityRepository } from "../../../../modules/kb/spaces/kb-space-activity.repository.js";
import { KbSpacesRepository } from "../../../../modules/kb/spaces/kb-spaces.repository.js";
import { KbTrashRepository } from "../../../../modules/kb/trash/kb-trash.repository.js";
import { KbUsageRepository } from "../../../../modules/kb/usage/kb-usage.repository.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { KbRedactRepository } from "../../../../modules/kb/versions/redact.repository.js";
import { KbEmbedder } from "../../../../modules/kb/search/kb-embedder.js";

/**
 * Shared harness of the route x role matrix (ALY-42.15): the REAL kb controllers, services, resolver,
 * policy, principal service, validation pipe, exception filter and response envelope, with every
 * repository replaced by an in-memory world (no database). The world applies the tenant scoping the
 * SQL applies (lookups are by the caller's tenant id), so the cross-tenant rows prove what the
 * service layer adds on top (defensive tenant check, same error for every cause). The real SQL
 * parity of the policy is the database suite of ALY-42.16.
 *
 * SEQUENTIAL USE ONLY: the principal and the documentation permission set of the request in flight are
 * closure variables (the permission and membership stubs read them), so two concurrent requests would
 * see each other's identity. `call` throws when invoked while another call is pending: never use
 * Promise.all over it.
 */

export const T1 = "tenant-1";
export const T2 = "tenant-2";
export const TEAM = "team-1";

/**
 * A documentation_items permission set of a request: a named set below, or any `+` joined list of
 * actions (`select+insert`), or `none`. Personal access never depends on it (AC-45).
 */
export type DocsetKey = string;

export const DOCSETS: Record<string, string[]> = {
  full: ["select", "insert", "update", "delete"],
  none: [],
  select: ["select"],
  manage: ["manage"],
};

export function docsetActions(key: DocsetKey): string[] {
  return DOCSETS[key] ?? key.split("+").filter(Boolean);
}

export interface PrincipalDef {
  key: string;
  userId: string;
  tenantId: string;
  /** Holds an ACTIVE membership of the tenant (false: a valid token of someone who is not a member). */
  member: boolean;
  teamIds: string[];
  /** Non documentation permissions. */
  perms: string[];
  /** MCP delegation channel (same human user, `isMcpDelegation`); prefer `call(..., { mcp: true })`. */
  mcp?: boolean;
  /** `tenant_users.status` (default active). Anything else is an inactive member: nothing, personal space included. */
  membership?: "active" | "suspended" | "invited";
  /** `users.status` (default active). */
  userStatus?: "active" | "inactive";
}

/** Active tenant member with an active user: the only standing that gets any capability. */
export function isActive(p: PrincipalDef): boolean {
  return p.member && (p.membership ?? "active") === "active" && (p.userStatus ?? "active") === "active";
}

export const PRINCIPALS: Record<string, PrincipalDef> = {
  tenantAdmin: { key: "tenantAdmin", userId: "u-admin", tenantId: T1, member: true, teamIds: [], perms: ["projects:manage"] },
  projectAdmin: { key: "projectAdmin", userId: "u-padmin", tenantId: T1, member: true, teamIds: [TEAM], perms: ["projects:select", "projects:update", "projects:delete"] },
  editor: { key: "editor", userId: "u-editor", tenantId: T1, member: true, teamIds: [TEAM], perms: ["projects:select", "projects:update"] },
  memberNoEdit: { key: "memberNoEdit", userId: "u-member", tenantId: T1, member: true, teamIds: [TEAM], perms: ["projects:select"] },
  tenantMemberNotInProject: { key: "tenantMemberNotInProject", userId: "u-plain", tenantId: T1, member: true, teamIds: [], perms: ["projects:select"] },
  outsider: { key: "outsider", userId: "u-outsider", tenantId: T1, member: false, teamIds: [TEAM], perms: ["projects:manage"] },
  otherTenantUser: { key: "otherTenantUser", userId: "u-other-tenant", tenantId: T2, member: true, teamIds: [TEAM], perms: ["projects:manage"] },
  personalOwner: { key: "personalOwner", userId: "u-owner", tenantId: T1, member: true, teamIds: [], perms: [] },
  orphanedOwner: { key: "orphanedOwner", userId: "u-orphan", tenantId: T1, member: true, teamIds: [], perms: [] },
  // Project rights held WITHOUT team membership: a role permission alone never reads a project space.
  nonMemberEditor: { key: "nonMemberEditor", userId: "u-nm-editor", tenantId: T1, member: true, teamIds: [], perms: ["projects:select", "projects:update", "projects:delete"] },
  // Member of ANOTHER team with the same rights.
  otherTeamMember: { key: "otherTeamMember", userId: "u-other-team", tenantId: T1, member: true, teamIds: ["team-2"], perms: ["projects:select", "projects:update", "projects:delete"] },
  // Strongest rights everywhere, but the membership or the user is not active: nothing at all.
  suspendedMember: { key: "suspendedMember", userId: "u-suspended", tenantId: T1, member: true, membership: "suspended", teamIds: [TEAM], perms: ["projects:manage", "projects:select", "projects:update", "projects:delete"] },
  invitedUser: { key: "invitedUser", userId: "u-invited", tenantId: T1, member: true, membership: "invited", teamIds: [TEAM], perms: ["projects:manage", "projects:select", "projects:update", "projects:delete"] },
  deactivatedUser: { key: "deactivatedUser", userId: "u-deactivated", tenantId: T1, member: true, userStatus: "inactive", teamIds: [TEAM], perms: ["projects:manage", "projects:select", "projects:update", "projects:delete"] },
};

/** The names of the principals the matrix crosses (the delegated channel is a flag of `call`, not a principal). */
export const PRINCIPAL_KEYS = Object.keys(PRINCIPALS);

export type ScenarioKey =
  | "company"
  | "project"
  | "personalOwn"
  | "personalOrphaned"
  | "otherTenant"
  | "projectArchived"
  | "projectDeleted"
  | "teamDeleted"
  | "spaceDeleted";

export interface Scenario {
  key: ScenarioKey;
  kind: "company" | "project" | "personal";
  tenantId: string;
  spaceId: string;
  spaceKey: string;
  ownerUserId: string | null;
  orphaned: boolean;
  /** Project status archived (AC-04): reads work, writes and deletes are refused. */
  archived: boolean;
  /** The project row, its team or the space itself is soft-deleted (AC-04, D-20): unreadable for everyone. */
  projectDeleted: boolean;
  teamDeleted: boolean;
  spaceDeleted: boolean;
  pageId: string;
  shortId: string;
  trashedPageId: string;
  trashedShortId: string;
  attachmentId: string;
}

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const mk = (key: ScenarioKey, n: number, over: Partial<Scenario>): Scenario => ({
  key,
  kind: "company",
  tenantId: T1,
  spaceId: uuid(n * 100 + 1),
  spaceKey: "_company",
  ownerUserId: null,
  orphaned: false,
  archived: false,
  projectDeleted: false,
  teamDeleted: false,
  spaceDeleted: false,
  pageId: uuid(n * 100 + 2),
  shortId: ["k7Xp3mQ9ab", "m4Rt8nWz2c", "p6Hv5sBd3e", "q9Ck2xFg7h", "r3Jn6tLy4k", "s2Ab7cDe9F", "t8Gh3jKm4N", "u5Pq6rSt2V", "w3Xy9zAb7C"][n - 1]!,
  trashedPageId: uuid(n * 100 + 3),
  trashedShortId: ["A7Xp3mQ9ab", "B4Rt8nWz2c", "C6Hv5sBd3e", "D9Ck2xFg7h", "E3Jn6tLy4k", "F2Ab7cDe9G", "H8Gh3jKm4P", "J5Pq6rSt2W", "K3Xy9zAb7D"][n - 1]!,
  attachmentId: uuid(n * 100 + 4),
  ...over,
});

export const SCENARIOS: Record<ScenarioKey, Scenario> = {
  company: mk("company", 1, { kind: "company", spaceKey: "_company" }),
  project: mk("project", 2, { kind: "project", spaceKey: "ALY" }),
  personalOwn: mk("personalOwn", 3, { kind: "personal", spaceKey: "~me", ownerUserId: "u-owner" }),
  personalOrphaned: mk("personalOrphaned", 4, { kind: "personal", spaceKey: "~me", ownerUserId: "u-orphan", orphaned: true }),
  otherTenant: mk("otherTenant", 5, { kind: "company", tenantId: T2, spaceKey: "_company" }),
  projectArchived: mk("projectArchived", 6, { kind: "project", spaceKey: "ARC", archived: true }),
  projectDeleted: mk("projectDeleted", 7, { kind: "project", spaceKey: "PDEL", projectDeleted: true }),
  teamDeleted: mk("teamDeleted", 8, { kind: "project", spaceKey: "TDEL", teamDeleted: true }),
  spaceDeleted: mk("spaceDeleted", 9, { kind: "project", spaceKey: "SDEL", spaceDeleted: true }),
};

export const UNKNOWN_PAGE_ID = uuid(9001);
export const UNKNOWN_SHORT_ID = "z9Zz9Zz9Zz";
export const UNKNOWN_SPACE_ID = uuid(9002);
export const UNKNOWN_ATTACHMENT_ID = uuid(9003);
export const SPEC_ID = uuid(7001);
/** A pending upload of the company page, created by the tenant administrator (complete-upload paths). */
export const PENDING_ATTACHMENT_ID = uuid(7002);
/** Delete batch of every trashed page of the world: a UUID, as the purge body requires (ALY-158 AC-04, BR-03). */
export const KB_AUTHZ_TRASH_BATCH_ID = uuid(7003);
/** Revision-log fixtures of the company page (current revision 5): bases a stale save may carry. */
export const CURRENT_CONTENT_MD = "# Intro\nBody\n";
export const MERGE_BASE_REVISION = 3;
/** Base of a clean merge: the server deleted `Tail`, the client edits the heading. */
export const MERGE_BASE_MD = "# Intro\nBody\n\nTail\n";
export const CONFLICT_BASE_REVISION = 2;
/** Base of a conflict: the server changed `Oldbody` to `Body`, the client changes it too. */
export const CONFLICT_BASE_MD = "# Intro\nOldbody\n";
export const UNKNOWN_SPEC_ID = uuid(9004);

const NOW = new Date("2026-10-11T10:00:00.000Z");

const spaceRecord = (s: Scenario) => ({
  id: s.spaceId,
  projectKey: s.kind === "project" ? s.spaceKey : null,
  projectName: s.kind === "project" ? "Allye" : null,
  descriptor: {
    kind: s.kind,
    tenantId: s.tenantId,
    projectId: s.kind === "project" ? "project-1" : null,
    projectTeamId: s.kind === "project" ? TEAM : null,
    projectArchived: s.archived,
    projectDeleted: s.projectDeleted,
    teamDeleted: s.teamDeleted,
    ownerUserId: s.ownerUserId,
    orphanedAt: s.orphaned ? NOW : null,
    deletedAt: s.spaceDeleted ? NOW : null,
  },
});

const pageRecord = (s: Scenario, trashed: boolean) => ({
  id: trashed ? s.trashedPageId : s.pageId,
  tenantId: s.tenantId,
  spaceId: s.spaceId,
  parentId: null,
  position: "a0",
  shortId: trashed ? s.trashedShortId : s.shortId,
  title: trashed ? "Old notes" : "Deploy guide",
  contentMd: CURRENT_CONTENT_MD,
  version: 2,
  revision: 5,
  deletedAt: trashed ? NOW : null,
  createdBy: "u-editor",
  createdAt: NOW,
  updatedBy: "u-editor",
  updatedAt: NOW,
});

/** Every public method of a class as an async no-op, plus the given implementations. */
function stubOf(cls: { prototype: object }, impl: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of Object.getOwnPropertyNames(cls.prototype)) {
    if (name !== "constructor") out[name] = async () => undefined;
  }
  return Object.assign(out, impl);
}

export interface RepoCall {
  method: string;
  tenantId?: string;
}

export interface AuthzApp {
  app: INestApplication;
  /** Tenant ids the world was asked for, per repository lookup (AC-37: always the token's tenant). */
  lookups: RepoCall[];
  /** `METHOD /api/kb/<path>` of every request the delegation guard let through (AC-36). */
  delegated: string[];
  /** Failure injection into the world (an unexpected storage error with data in its message). */
  faults: { insertPage: Error | null };
  /** The staged object the next `complete` reads (null: nothing uploaded). */
  storage: { staged: Uint8Array | null };
  /** The revision log of the world (revision -> content): add an entry to make a stale save's base verifiable. */
  revisions: Map<number, string>;
  close(): Promise<void>;
  /**
   * Request as a principal (and documentation permission set) through the real HTTP stack. `mcp: true`
   * sends it through the MCP delegation channel as that same human user. Sequential use only.
   */
  call(principal: string, docset: DocsetKey, req: AuthzRequest, options?: { mcp?: boolean }): Promise<AuthzResponse>;
}

export interface AuthzRequest {
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS";
  path: string;
  query?: Record<string, string | string[]>;
  body?: unknown;
  /** Extra request headers; `x-test-pat: 1` authenticates the call as a personal access token (ALY-158 AC-09). */
  headers?: Record<string, string>;
}

export interface AuthzResponse {
  status: number;
  body: any;
  headers: Record<string, string>;
}

interface Options {
  /** Extra global middleware/filters/interceptors (log capture). */
  configure?: (app: INestApplication) => void;
  extraProviders?: unknown[];
  /** Keep the real KbRateLimiter (limits from KB_RATE_* env read at build time) instead of the always-pass stub. */
  realRates?: boolean;
}

/** In-memory object storage: signed URLs and tokens are fixed, recognizable strings (log capture looks for them). */
export const FAKE_SIGNED_URL = "https://storage.example.test/signed/SIGNEDURLSECRET-1234567890";
export const FAKE_UPLOAD_TOKEN = "UPLOADTOKENSECRET-0987654321";
class FakeObjectStorage extends KbObjectStorage {
  staged: Uint8Array | null = null;
  protected async doCreateStagingUpload(): Promise<{ url: string; token: string }> {
    return { url: "https://storage.example.test/upload/UPLOADURLSECRET", token: FAKE_UPLOAD_TOKEN };
  }
  protected async doReadBounded(): Promise<{ bytes: Uint8Array; truncated: boolean } | null> {
    return this.staged ? { bytes: this.staged, truncated: false } : null;
  }
  protected async doPutVerified(): Promise<void> {}
  protected async doCopy(): Promise<void> {}
  protected async doContentTypeOf(): Promise<string | null> {
    return "image/png";
  }
  protected async doRemove(): Promise<void> {}
  protected async doCreateSignedReadUrl(): Promise<string> {
    return FAKE_SIGNED_URL;
  }
}

@Injectable()
class HarnessAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    // Same as the real AuthGuard: a verified MCP delegation is never re-resolved.
    if (req.mcpDelegation?.isMcpDelegation === true) return true;
    const def = PRINCIPALS[String(req.headers["x-test-principal"] ?? "")];
    if (!def) return false;
    req.user = {
      userId: def.userId,
      tenantId: def.tenantId,
      teamId: def.teamIds[0],
      teamIds: def.teamIds,
      isMcpDelegation: def.mcp === true,
      ...(def.mcp ? { grantId: "grant-1", clientId: "claude-code", scopes: ["mcp:tools"] } : {}),
      // Same shape as the real AuthGuard: a personal access token is the same user with `isPat: true`.
      ...(req.headers["x-test-pat"] === "1" ? { isPat: true } : {}),
    };
    return true;
  }
}

export async function buildAuthzApp(options: Options = {}): Promise<AuthzApp> {
  const lookups: RepoCall[] = [];
  const scenarios = Object.values(SCENARIOS);
  let currentDocset: DocsetKey = "full";
  let currentPrincipal = "";
  const delegated: string[] = [];
  const faults: { insertPage: Error | null } = { insertPage: null };
  // Every repository call that can carry a tenant is recorded with the tenant it was given. Calls by row
  // id inside a transaction the service already scoped (`TENANTLESS`) record nothing.
  const TENANTLESS = new Set([
    "transaction", "setLockTimeout", "lockSpaceTree", "closeVersion", "updateOpenVersion", "pruneRevisions",
    "timestampsInPast", "versionExists", "lockPage", "tryLockPage", "tryLockSpaceTree", "enablePurgeFlag",
    "setStatementTimeout", "deletePending", "tombstonePending", "markReady", "listSiblingIds", "renumberSiblings",
    "setParentAndPosition", "insertEvent", "insertRevision", "insertVersion", "restoreRoot", "restoreDescendants",
    "softDeleteSubtree", "collectBatch", "positionTaken", "loadForHooks", "deleteRevisionLog", "deleteChunks",
    "deleteSubtreeChunks", "listReadableCopies", "redactVersionRows", "updatePage", "ensurePersonal", "ensureCompany",
    "lastPosition", "neighborPosition", "lockSpaceTree", "setInboxPageId", "findInboxPageId",
  ]);
  const tenantOf = (args: unknown[]): string | undefined => {
    for (const a of args) {
      if (typeof a === "string" && /^tenant-\d+$/.test(a)) return a;
      if (a && typeof a === "object" && typeof (a as { tenantId?: unknown }).tenantId === "string") return (a as { tenantId: string }).tenantId;
    }
    return undefined;
  };
  const traced = (repo: string, stub: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(stub)) {
      if (typeof value !== "function" || TENANTLESS.has(name)) {
        out[name] = value;
        continue;
      }
      out[name] = (...args: unknown[]) => {
        lookups.push({ method: `${repo}.${name}`, tenantId: tenantOf(args) });
        return (value as (...a: unknown[]) => unknown)(...args);
      };
    }
    return out;
  };
  const storage = new FakeObjectStorage();
  // Revision log of every page: revision -> normalized content (a stale save's `base_md` must hash to it).
  const revisions = new Map<number, string>([
    [5, CURRENT_CONTENT_MD],
    [MERGE_BASE_REVISION, MERGE_BASE_MD],
    [CONFLICT_BASE_REVISION, CONFLICT_BASE_MD],
  ]);

  // A personal space "created" by an ensure write: stateless (id derived from the owner), so nothing
  // leaks between requests and the listing oracle stays the scenario table.
  const owners = [...new Set(Object.values(PRINCIPALS).map((p) => p.userId))];
  const ensuredId = (ownerUserId: string) => uuid(8100 + owners.indexOf(ownerUserId));
  const ensuredSpace = (tenantId: string, id: string) => {
    const owner = owners.find((o) => ensuredId(o) === id);
    const def = Object.values(PRINCIPALS).find((p) => p.userId === owner);
    if (!owner || !def || def.tenantId !== tenantId) return null;
    return spaceRecord({ ...SCENARIOS.personalOwn, spaceId: id, ownerUserId: owner, tenantId });
  };
  const spaceById = (tenantId: string, id: string) => {
    const s = scenarios.find((x) => x.spaceId === id && x.tenantId === tenantId);
    return s ? spaceRecord(s) : ensuredSpace(tenantId, id);
  };
  const created = new Map<string, { id: string; tenantId: string; spaceId: string; parentId: string | null; position: string; title: string; contentMd: string; deletedAt: Date | null }>();
  const pageById = (tenantId: string, id: string) => {
    for (const s of scenarios) {
      if (s.tenantId !== tenantId) continue;
      for (const trashed of [false, true]) {
        const page = pageRecord(s, trashed);
        if (page.id === id) return page;
      }
    }
    return null;
  };
  const pagesRepo = stubOf(KbPagesRepository, {
    client: {},
    transaction: async (fn: (tx: unknown) => unknown) => fn({ $executeRaw: async () => 1, $queryRaw: async () => [] }),
    findPage: async (tenantId: string, by: { id?: string; shortId?: string }) => {
      for (const s of scenarios) {
        if (s.tenantId !== tenantId) continue;
        for (const trashed of [false, true]) {
          const page = pageRecord(s, trashed);
          if ((by.id && by.id === page.id) || (by.shortId && by.shortId === page.shortId)) {
            return { page, space: spaceRecord(s) };
          }
        }
      }
      return null;
    },
    findSpaceById: async (_db: unknown, tenantId: string, id: string) => {
      return spaceById(tenantId, id);
    },
    findSpaceByKey: async (tenantId: string, key: string) => {
      const s = scenarios.find((x) => x.tenantId === tenantId && x.kind !== "personal" && x.spaceKey === key);
      return s ? spaceRecord(s) : null;
    },
    findPersonalSpace: async (tenantId: string, ownerUserId: string) => {
      const s = scenarios.find((x) => x.tenantId === tenantId && x.kind === "personal" && x.ownerUserId === ownerUserId);
      return s ? spaceRecord(s) : null;
    },
    ensurePersonal: async (_db: unknown, tenantId: string, ownerUserId: string) => {
      const s = scenarios.find((x) => x.tenantId === tenantId && x.kind === "personal" && x.ownerUserId === ownerUserId);
      return s ? s.spaceId : ensuredId(ownerUserId);
    },
    ensureCompany: async (_db: unknown, tenantId: string) => scenarios.find((x) => x.tenantId === tenantId && x.kind === "company")?.spaceId ?? null,
    findPageRow: async (_tx: unknown, tenantId: string, id: string) => {
      const row = pageById(tenantId, id) ?? created.get(id);
      return row ? { id: row.id, spaceId: row.spaceId, parentId: row.parentId, position: row.position, deletedAt: row.deletedAt } : null;
    },
    lockPageForMove: async (_tx: unknown, tenantId: string, id: string) => {
      const row = pageById(tenantId, id);
      return row
        ? { id: row.id, spaceId: row.spaceId, parentId: row.parentId, position: row.position, title: row.title, contentMd: row.contentMd, version: row.version, revision: row.revision, deletedAt: row.deletedAt, updatedAt: row.updatedAt }
        : null;
    },
    setParentAndPosition: async () => true,
    subtreeHeight: async () => 1,
    countLivePages: async () => 0,
    countAllPages: async () => 0,
    countLiveChildren: async () => 0,
    depthOf: async () => 1,
    lastPosition: async () => null,
    neighborPosition: async () => null,
    insertPage: async (_tx: unknown, page: { id: string; tenantId: string; spaceId: string; parentId: string | null; position: string; title: string; contentMd: string }) => {
      if (faults.insertPage) throw faults.insertPage;
      created.set(page.id, { ...page, deletedAt: null });
      return { createdAt: NOW, updatedAt: NOW };
    },
    listTree: async () => [],
    findInboxPageId: async () => null,
  });

  const attachmentRecord = (s: Scenario, over: Record<string, unknown> = {}) => ({
    id: s.attachmentId,
    tenantId: s.tenantId,
    pageId: s.pageId,
    status: "ready",
    mimeType: "image/png",
    sizeBytes: 100,
    width: 10,
    height: 10,
    sha256: "a".repeat(64),
    stagingKey: null,
    storageKey: `kb/${s.tenantId}/${s.pageId}/ready/${s.attachmentId}`,
    tokenExpiresAt: null,
    expired: false,
    createdBy: "u-editor",
    filename: "diagram.png",
    ...over,
  });
  const attachmentsRepo = stubOf(KbAttachmentsRepository, {
    findById: async (tenantId: string, id: string) => {
      if (tenantId === T1 && id === PENDING_ATTACHMENT_ID) {
        return attachmentRecord(SCENARIOS.company, {
          id,
          status: "pending",
          width: null,
          height: null,
          sha256: null,
          storageKey: null,
          stagingKey: `kb/${T1}/${SCENARIOS.company.pageId}/staging/${id}`,
          createdBy: "u-admin",
          tokenExpiresAt: new Date(Date.now() + 600_000),
        });
      }
      const s = scenarios.find((x) => x.tenantId === tenantId && x.attachmentId === id);
      if (!s) return null;
      return attachmentRecord(s);
    },
    findOfPage: async (tenantId: string, pageId: string, ids: string[]) => {
      const s = scenarios.find((x) => x.tenantId === tenantId && x.pageId === pageId);
      return s ? ids.filter((id) => id === s.attachmentId).map(() => attachmentRecord(s)) : [];
    },
    transaction: async (fn: (tx: unknown) => unknown) => fn({ $executeRaw: async () => 1, $queryRaw: async () => [] }),
    deleteStalePending: async () => [],
    sumTenantBytes: async () => 0,
    peekTenantBytes: async () => 0,
    peekPersonalBytes: async () => 0,
    sumPersonalBytes: async () => 0,
    countPageAttachments: async () => 0,
    sumCreatorPendingBytes: async () => 0,
    insertPending: async (_tx: unknown, input: { id: string; tenantId: string; pageId: string; stagingKey: string; filename: string; mimeType: string; sizeBytes: number; createdBy: string }) => ({
      id: input.id, tenantId: input.tenantId, pageId: input.pageId, status: "pending", mimeType: input.mimeType, sizeBytes: input.sizeBytes,
      width: null, height: null, sha256: null, stagingKey: input.stagingKey, storageKey: null,
      tokenExpiresAt: new Date(Date.now() + 600_000), expired: false, createdBy: input.createdBy, filename: input.filename,
    }),
    deleteReady: async (tenantId: string, id: string) => {
      const s = scenarios.find((x) => x.tenantId === tenantId && x.attachmentId === id);
      return s ? attachmentRecord(s) : null;
    },
  });

  const spacesRepo = stubOf(KbSpacesRepository, {
    // A superset on purpose: the SQL filter is not under test here; the service must re-apply canRead.
    listReadable: async (principal: { tenantId: string }) => scenarios.filter((s) => s.tenantId === principal.tenantId).map(spaceRecord),
    findPersonal: async (tenantId: string, ownerUserId: string) => {
      const s = scenarios.find((x) => x.tenantId === tenantId && x.kind === "personal" && x.ownerUserId === ownerUserId);
      return s ? spaceRecord(s) : null;
    },
    findById: async (tenantId: string, id: string) => spaceById(tenantId, id),
  });

  const linksRepo = stubOf(KbLinksRepository, {
    resolvePageIds: async () => [],
    resolveSpecIds: async () => [],
    findReadableSpec: async (principal: { tenantId: string; teamIds: string[]; permissions: Set<string> }, by: { id?: string }) =>
      by.id === SPEC_ID && principal.tenantId === T1 && (principal.teamIds.includes(TEAM) || principal.permissions.has("projects:manage"))
        ? { id: SPEC_ID, key: "ALY-42" }
        : null,
    listSpecPages: async () => [],
    listBacklinks: async () => [],
  });

  const versionRow = (tenantId: string, pageId: string, version: number) => ({
    id: `v-${pageId}-${version}`, tenantId, pageId, version, title: "Deploy guide", contentMd: "# Intro\nOld body\n",
    source: "human", actorId: "u-editor", actorClient: null, missionRef: null, startedAt: NOW, lastSaveAt: NOW,
    closedAt: NOW, restoredFrom: null, redactedAt: null,
  });
  const permissions = {
    getPermissionsAsStrings: async (userId: string) => {
      const def = Object.values(PRINCIPALS).find((p) => p.userId === userId);
      return [...(def?.perms ?? []), ...docsetActions(currentDocset).map((a) => `documentation_items:${a}`)];
    },
  };
  const prisma = {
    $queryRaw: async () => [],
    $executeRaw: async () => 0,
    tenantUser: {
      // Honors the status filters of the real query: tenant_users.status and users.status.
      findFirst: async (args: { where: { user_id: string; tenant_id: string; status?: string; user?: { status?: string } } }) => {
        const { where } = args;
        const def = Object.values(PRINCIPALS).find((p) => p.userId === where.user_id && p.tenantId === where.tenant_id);
        if (!def?.member) return null;
        if (where.status !== undefined && where.status !== (def.membership ?? "active")) return null;
        if (where.user?.status !== undefined && where.user.status !== (def.userStatus ?? "active")) return null;
        return { id: `tu-${def.key}` };
      },
    },
    team: { findMany: async () => [] },
  };

  const providers = (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, KbModule) as unknown[]).slice();
  const controllers = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, KbModule) as never[];
  let builder = Test.createTestingModule({
    controllers,
    providers: [
      ...(providers as never[]),
      // KbEmbedder comes from the @Global bridge module in the application; no route may reach the port here.
      {
        provide: KbEmbedder,
        useValue: {
          embedDocument: async () => {
            throw new Error("authz harness: KbEmbedder.embedDocument must not be called");
          },
          embedQuery: async () => {
            throw new Error("authz harness: KbEmbedder.embedQuery must not be called");
          },
        },
      },
      ...((options.extraProviders ?? []) as never[]),
      { provide: PlanLimitsService, useValue: { assertRoom: jest.fn(), assertRoomEarly: jest.fn(), resolveLimit: jest.fn(async () => null) } },
      {
        provide: McpDelegationService,
        useValue: {
          isCandidate: (_authorization: unknown, headers: Record<string, unknown>) => headers["x-test-mcp"] === "1",
          authenticateService: () => ({ clientId: "mcp-service" }),
          resolveVerified: async (args: { method: string; route: string }) => {
            delegated.push(`${args.method} ${args.route}`);
            const def = PRINCIPALS[currentPrincipal]!;
            return {
              userId: def.userId, tenantId: def.tenantId, teamId: def.teamIds[0], teamIds: def.teamIds,
              grantId: "grant-1", clientId: "claude-code", resource: "https://mcp.example.test/mcp",
              scopes: ["mcp:tools"], isMcpDelegation: true,
            };
          },
        },
      },
      { provide: APP_GUARD, useClass: McpDelegationGuard },
      { provide: ConfigService, useValue: { get: (key: string, fallback?: unknown) => process.env[key] ?? fallback } },
      { provide: PermissionsService, useValue: permissions },
      { provide: PrismaService, useValue: prisma },
    ],
  })
    .overrideProvider(KbPagesRepository).useValue(traced("pages", pagesRepo))
    .overrideProvider(KbAttachmentsRepository).useValue(traced("attachments", attachmentsRepo))
    .overrideProvider(KbSpacesRepository).useValue(traced("spaces", spacesRepo))
    .overrideProvider(KbLinksRepository).useValue(traced("links", linksRepo))
    .overrideProvider(KbSearchRepository).useValue(
      traced("search", stubOf(KbSearchRepository, { readableSpaceIds: async () => [], findProjectSpaceId: async () => null, search: async () => [] })),
    )
    .overrideProvider(KbTrashRepository).useValue(
      traced("trash", stubOf(KbTrashRepository, {
        client: {},
        listTrashRoots: async () => [],
        lockPageRow: async (_tx: unknown, tenantId: string, id: string) => {
          const row = pageById(tenantId, id);
          return row
            ? { id: row.id, spaceId: row.spaceId, parentId: row.parentId, position: row.position, title: row.title, contentMd: row.contentMd, version: row.version, revision: row.revision, updatedAt: row.updatedAt, deletedAt: row.deletedAt, deleteBatchId: row.deletedAt ? KB_AUTHZ_TRASH_BATCH_ID : null }
            : null;
        },
        // Purge on demand (ALY-158): every trashed page is the root of its own one-row batch, so an allowed
        // purge deletes that one row in its first slice and answers 200.
        isBatchRoot: async () => true,
        collectBatchSlice: async (_tx: unknown, a: { rootId: string }) => [{ id: a.rootId, lvl: 1 }],
        reparentOtherBatchChildren: async () => 0,
        deletePages: async (_tx: unknown, a: { ids: readonly string[] }) => a.ids.length,
        softDeleteSubtree: async () => 1,
        collectBatch: async (_tx: unknown, a: { rootId: string }) => [{ id: a.rootId, lvl: 1 }],
        positionTaken: async () => false,
        restoreRoot: async () => true,
        restoreDescendants: async () => 0,
        loadForHooks: async (_tx: unknown, tenantId: string, ids: string[]) =>
          ids.map((id) => pageById(tenantId, id)).filter(Boolean).map((r) => ({ id: r!.id, title: r!.title, contentMd: r!.contentMd, version: r!.version, revision: r!.revision })),
      })),
    )
    .overrideProvider(KbSpaceActivityRepository).useValue(
      traced("activity", stubOf(KbSpaceActivityRepository, { client: {}, listRecent: async () => ({ items: [], agentUpdates24h: 0 }) })),
    )
    .overrideProvider(KbUsageRepository).useValue(traced("usage", stubOf(KbUsageRepository, { aggregate: async (tenantId: string) => (tenantId ? [] : []) })))
    .overrideProvider(KbTenantSettingsRepository).useValue(
      traced("settings", stubOf(KbTenantSettingsRepository, {
        transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
        findEmbeddingsEnabled: async () => null,
        nullTenantVectors: async () => 0,
      })),
    )
    .overrideProvider(KbVersionsRepository).useValue(
      traced("versions", stubOf(KbVersionsRepository, {
        client: {},
        lockPage: async (_tx: unknown, tenantId: string, id: string) => {
          const row = pageById(tenantId, id);
          return row ? { id: row.id, spaceId: row.spaceId, title: row.title, contentMd: row.contentMd, version: row.version, revision: row.revision, deletedAt: row.deletedAt, updatedAt: row.updatedAt } : null;
        },
        findOpenVersion: async () => null,
        hasOwnOpenVersion: async () => false,
        updatePage: async () => ({ version: 3, revision: 6, updatedAt: NOW }),
        findVersionRow: async (_db: unknown, tenantId: string, pageId: string, version: number) =>
          pageById(tenantId, pageId) && (version === 1 || version === 2) ? versionRow(tenantId, pageId, version) : null,
        listVersions: async (_db: unknown, a: { tenantId: string; pageId: string }) =>
          pageById(a.tenantId, a.pageId) ? [2, 1].map((v) => versionRow(a.tenantId, a.pageId, v)) : [],
        redactVersionRows: async () => ({ ids: [], complete: true }),
        findRevisionSha: async (_db: unknown, _tenantId: string, _pageId: string, revision: number) => {
          const md = revisions.get(revision);
          return md === undefined ? null : contentSha256(md);
        },
      })),
    )
    .overrideProvider(KbRedactRepository).useValue(traced("redact", stubOf(KbRedactRepository, { listReadableCopies: async () => [] })))
    .overrideProvider(MissionRefRepository).useValue(stubOf(MissionRefRepository))
    .overrideProvider(KbObjectStorage).useValue(storage)
    .overrideGuard(AuthGuard)
    .useClass(HarnessAuthGuard);
  if (!options.realRates) builder = builder.overrideProvider(KbRateLimiter).useValue(stubOf(KbRateLimiter));

  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix("api");
  app.use((req: any, _res: unknown, next: () => void) => {
    currentDocset = String(req.headers["x-test-docset"] ?? "full") as DocsetKey;
    currentPrincipal = String(req.headers["x-test-principal"] ?? "");
    next();
  });
  app.useGlobalPipes(createValidationPipe());
  app.useGlobalInterceptors(new TeamRequiredInterceptor(prisma as unknown as PrismaService), new ResponseEnvelopeInterceptor());
  app.useGlobalFilters(new GlobalExceptionsFilter());
  options.configure?.(app);
  await app.init();

  const server = app.getHttpServer();
  let busy = false;
  return {
    app,
    lookups,
    delegated,
    faults,
    storage,
    revisions,
    close: () => app.close(),
    async call(principal, docset, req, options = {}) {
      if (busy) throw new Error("AuthzApp.call is not reentrant: principal and docset are closure variables, use it sequentially");
      busy = true;
      try {
        let r = request(server)[req.method.toLowerCase() as "get"](`/api${req.path}`)
          .set("Authorization", "Bearer t")
          .set("x-test-principal", principal)
          .set("x-test-docset", docset);
        if (options.mcp || PRINCIPALS[principal]?.mcp) {
          r = r.set("x-test-mcp", "1").set("x-allye-grant-id", "grant-1").set("x-allye-mcp-resource", "https://mcp.example.test/mcp");
        }
        for (const [name, value] of Object.entries(req.headers ?? {})) r = r.set(name, value);
        if (req.query) r = r.query(req.query);
        if (req.body !== undefined) r = r.send(req.body as object);
        const res = await r;
        return { status: res.status, body: res.body, headers: res.headers as Record<string, string> };
      } finally {
        busy = false;
      }
    },
  };
}
