import { Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { Readable } from "node:stream";
import { LoggerService } from "../../common/logging/logger.service.js";
import { PrismaService } from "../../database/prisma.service.js";
import { StorageService } from "../storage/storage.service.js";
import { AccountRepository, type ExportPageArgs } from "./account.repository.js";
import { entriesByScope, getInventoryEntry, type InventoryEntry } from "./data-inventory.js";

export const EXPORT_DOCUMENT_VERSION = 1;
/** Rows read per query: memory stays bounded by one batch, whatever the size of the account (NFR-02). */
export const EXPORT_BATCH_SIZE = 500;
/** Per-request signed download URL lifetime for attachments (AC-16). */
export const EXPORT_URL_TTL_SECONDS = 60;
const SIGN_CONCURRENCY = 10;

export interface ExportDocument {
  meta: { exportedAt: string; userId: string; version: number; format: string; tenantIds: string[] };
  user: Record<string, unknown> | null;
  personal: Record<string, Record<string, unknown>[]>;
  tenant: Record<string, Record<string, unknown>[]>;
  attachments: ExportedAttachment[];
  counts: Record<string, number>;
}

export interface ExportedAttachment {
  id: string;
  source: "attachment" | "kb_attachment";
  filename: string;
  mimeType: string;
  sizeBytes: number;
  entityType?: string;
  entityId?: string;
  pageId?: string;
  createdAt: Date | string;
  downloadUrl: string | null;
  expiresInSeconds: number;
}

interface Scope {
  userId: string;
  tenantIds: string[];
  membershipIds: string[];
  profile: Record<string, unknown> | null;
}

type Where = Record<string, unknown>;

/**
 * Columns left out of the export in addition to the inventory's secret and vector columns: they identify another
 * person (D-95). The invitee address is only kept as a keyed hash, but it is still not the caller's data.
 */
const EXTRA_OMIT: Readonly<Record<string, readonly string[]>> = {
  InviteInvitation: ["invitee_email_hmac"],
  // Rows are keyed by a hash that may derive from the email; the remaining columns are enough for the caller.
  auth_bridge_entry: ["id"],
};

/** Tenant-scope models with no `tenant_id` column: the relation path to the tenant. */
const TENANT_PATHS: Readonly<Record<string, (ids: string[]) => Where>> = {
  TeamMember: (ids) => ({ team: { tenant_id: { in: ids } } }),
  SpecVersion: (ids) => ({ spec: { tenant_id: { in: ids } } }),
  SpecApproval: (ids) => ({ spec: { tenant_id: { in: ids } } }),
  SpecReviewer: (ids) => ({ spec: { tenant_id: { in: ids } } }),
  SpecAnchor: (ids) => ({ spec: { tenant_id: { in: ids } } }),
  SpecDependency: (ids) => ({ spec: { tenant_id: { in: ids } } }),
  SpecApp: (ids) => ({ spec: { tenant_id: { in: ids } } }),
  TaskDependency: (ids) => ({ task: { tenant_id: { in: ids } } }),
  ApiVersion: (ids) => ({ specification: { tenant_id: { in: ids } } }),
  ApiEnvironment: (ids) => ({ specification: { tenant_id: { in: ids } } }),
  ApiEndpointEmbedding: (ids) => ({ version: { specification: { tenant_id: { in: ids } } } }),
  ServiceResource: (ids) => ({ service: { tenant_id: { in: ids } } }),
  ServiceDependency: (ids) => ({ source_service: { tenant_id: { in: ids } } }),
  AiUsageDaily: (ids) => ({ scope: { in: ids } }),
  SkillRevision: (ids) => ({ skill: { tenant_id: { in: ids } } }),
  SkillDistribution: (ids) => ({ skill: { tenant_id: { in: ids } } }),
  SkillMaintainerGrantAudit: (ids) => ({ skill: { tenant_id: { in: ids } } }),
};

/** Extra narrowing of tenant rows to the caller's own authorship (other people's text is not the caller's data). */
const TENANT_AUTHOR_ONLY: Readonly<Record<string, string>> = { Comment: "created_by" };

/** User-scope models whose rows are not keyed by `user_id`. */
const USER_WHERE: Readonly<Record<string, (scope: Scope) => Where>> = {
  TenantUserAccessGroup: (s) => ({ user_id: { in: s.membershipIds } }),
  ConversationMessage: (s) => ({ conversation: { user_id: s.userId } }),
  OAuthProviderArtifact: (s) => ({ interaction_user_id: s.userId }),
  MemoryRelation: (s) => ({ created_by: s.userId }),
  MemorySkillLink: (s) => ({ created_by: s.userId }),
  SkillCorrelation: (s) => ({ created_by: s.userId }),
  InviteCode: (s) => ({ inviter_user_id: s.userId }),
  InviteInvitation: (s) => ({ inviter_user_id: s.userId }),
};

/** Models with their own section (attachments) or that are the profile itself. */
const OWN_SECTION = new Set(["User", "Attachment", "KbAttachment"]);
/** Never exported (BR-09): OAuth provider artifacts are session / grant material, whatever their columns are. */
const NOT_EXPORTED = new Set(["OAuthProviderArtifact"]);
const isGenericSection = (e: InventoryEntry) => EXPORTED_CLASSES.has(e.class) && !OWN_SECTION.has(e.model) && !NOT_EXPORTED.has(e.model);

/** JSON for the document: BigInt columns (agent_runs.last_seq) become strings; Decimal serializes itself (toJSON). */
export function exportJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v));
}
const EXPORTED_CLASSES = new Set(["delete", "anonymize", "export"]);

interface Section {
  key: string;
  entry: InventoryEntry;
  where: Where;
}

/**
 * Account data export (ALY-245.6, LGPD access / portability; D-94, D-95, NFR-02, NFR-03). One JSON document, built
 * from the data inventory: the caller's own rows of every user-scope model, plus the content of the tenants the caller
 * SOLELY owns (the same single-member rule as the deletion), plus attachment metadata with a per-request signed
 * download URL (no binaries). Secret and vector columns of the registry are never selected (and stripped again before
 * writing); other people's personal data is left out. Rows are read in batches and written to the response as they
 * come, so memory stays bounded by one batch. Nothing is logged but ids and counts.
 */
@Injectable()
export class AccountExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: AccountRepository,
    private readonly storage: StorageService,
  ) {}

  /** Resolves the caller's scope first (404 before any byte is sent) and returns the streamed document. */
  async open(userId: string, now: Date = new Date()): Promise<{ filename: string; stream: Readable }> {
    const scope = await this.loadScope(userId);
    const stamp = now.toISOString().slice(0, 10);
    return {
      filename: `allye-export-${userId}-${stamp}.json`,
      stream: Readable.from(this.chunks(scope, now), { objectMode: false }),
    };
  }

  /** The whole document as an object (tests and small tools); the endpoint streams `open()` instead. */
  async build(userId: string, now: Date = new Date()): Promise<ExportDocument> {
    const { stream } = await this.open(userId, now);
    let text = "";
    for await (const chunk of stream) text += chunk.toString();
    return JSON.parse(text) as ExportDocument;
  }

  private async loadScope(userId: string): Promise<Scope> {
    const identity = await this.repository.loadIdentity(this.prisma, userId);
    if (!identity || identity.status === "deleted") throw new NotFoundException("users.not_found");
    const userEntry = getInventoryEntry("User")!;
    const [tenantIds, membershipIds, profile] = await Promise.all([
      this.repository.findSolelyOwnedTenantIds(this.prisma, userId),
      this.repository.findMembershipIds(this.prisma, userId),
      this.repository.readPage(this.prisma, this.pageArgs(userEntry, { id: userId })),
    ]);
    return { userId, tenantIds, membershipIds, profile: profile[0] ? this.clean(userEntry, profile[0]) : null };
  }

  private sections(scope: Scope): { personal: Section[]; tenant: Section[] } {
    const personal = entriesByScope("user")
      .filter(isGenericSection)
      .map((entry) => ({ key: entry.table, entry, where: userWhere(entry.model, scope) }));
    const tenant =
      scope.tenantIds.length === 0
        ? []
        : entriesByScope("tenant")
            .filter(isGenericSection)
            .map((entry) => ({ key: entry.table, entry, where: tenantWhere(entry.model, scope) }));
    return { personal, tenant };
  }

  private async *chunks(scope: Scope, now: Date): AsyncGenerator<string> {
    const counts: Record<string, number> = {};
    const { personal, tenant } = this.sections(scope);
    const meta = {
      exportedAt: now.toISOString(),
      userId: scope.userId,
      version: EXPORT_DOCUMENT_VERSION,
      format: "allye-account-export",
      tenantIds: scope.tenantIds,
    };

    counts.users = scope.profile ? 1 : 0;
    yield `{"meta":${exportJson(meta)},"user":${exportJson(scope.profile)}`;

    yield `,"personal":{`;
    yield* this.group(personal, counts);
    yield `},"tenant":{`;
    let first = true;
    if (scope.tenantIds.length > 0) {
      const tenants = await this.repository.readTenants(this.prisma, scope.tenantIds);
      counts.tenants = tenants.length;
      yield `"tenants":${exportJson(tenants)}`;
      first = false;
    }
    yield* this.group(tenant, counts, first);
    yield `},"attachments":[`;
    yield* this.attachments(scope, counts);
    yield `],"counts":${exportJson(counts)}}`;

    LoggerService.logInfo("account_export_built", {
      user: { id: scope.userId },
      data: { tenantIds: scope.tenantIds, counts },
    });
  }

  private async *group(sections: Section[], counts: Record<string, number>, first = true): AsyncGenerator<string> {
    let isFirst = first;
    for (const section of sections) {
      yield `${isFirst ? "" : ","}${JSON.stringify(section.key)}:[`;
      isFirst = false;
      let rows = 0;
      for await (const batch of this.batches(section.entry, section.where)) {
        yield `${rows > 0 ? "," : ""}${batch.map((row) => exportJson(this.clean(section.entry, row))).join(",")}`;
        rows += batch.length;
      }
      counts[section.key] = rows;
      yield "]";
    }
  }

  private async *attachments(scope: Scope, counts: Record<string, number>): AsyncGenerator<string> {
    if (scope.tenantIds.length === 0) return;
    const inTenants = { tenant_id: { in: scope.tenantIds } };
    let total = 0;
    for (const source of ["attachment", "kb_attachment"] as const) {
      const entry = getInventoryEntry(source === "attachment" ? "Attachment" : "KbAttachment")!;
      const where: Where = source === "attachment" ? inTenants : { ...inTenants, storage_key: { not: null } };
      for await (const batch of this.batches(entry, where, source === "attachment" ? ATTACHMENT_FIELDS : KB_ATTACHMENT_FIELDS)) {
        const items: ExportedAttachment[] = [];
        for (let i = 0; i < batch.length; i += SIGN_CONCURRENCY) {
          const slice = batch.slice(i, i + SIGN_CONCURRENCY);
          items.push(...(await Promise.all(slice.map((row) => this.describeAttachment(source, row)))));
        }
        yield `${total > 0 ? "," : ""}${items.map((item) => exportJson(item)).join(",")}`;
        total += items.length;
      }
    }
    counts.attachments = total;
  }

  private async describeAttachment(source: "attachment" | "kb_attachment", row: Record<string, unknown>): Promise<ExportedAttachment> {
    const path = String(source === "attachment" ? row.storage_path : row.storage_key);
    const url = await this.storage.signDownloadUrl(source === "attachment" ? "uploads" : "kb", path, EXPORT_URL_TTL_SECONDS);
    const base = {
      id: String(row.id),
      source,
      filename: String(row.filename),
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      createdAt: row.created_at as Date | string,
      downloadUrl: url,
      expiresInSeconds: EXPORT_URL_TTL_SECONDS,
    };
    return source === "attachment"
      ? { ...base, entityType: String(row.entity_type), entityId: String(row.entity_id) }
      : { ...base, pageId: String(row.page_id) };
  }

  /** Batches of EXPORT_BATCH_SIZE rows in primary-key order; the select never names a secret or vector column. */
  private async *batches(entry: InventoryEntry, where: Where, only?: readonly string[]): AsyncGenerator<Record<string, unknown>[]> {
    const args = this.pageArgs(entry, where, only);
    let cursor: Record<string, unknown> | undefined;
    for (let offset = 0; ; ) {
      const rows = await this.repository.readPage(this.prisma, { ...args, take: EXPORT_BATCH_SIZE, cursor, skip: cursor ? 1 : offset });
      if (rows.length > 0) yield rows;
      if (rows.length < EXPORT_BATCH_SIZE) return;
      const last = rows[rows.length - 1];
      if (args.cursorField) cursor = { [args.cursorField]: last[args.cursorField] };
      else offset += rows.length;
    }
  }

  private pageArgs(entry: InventoryEntry, where: Where, only?: readonly string[]): ExportPageArgs {
    const model = modelOf(entry.model);
    const omit = omittedColumns(entry);
    const select: Record<string, true> = {};
    for (const field of model.fields) {
      if (field.kind !== "scalar" && field.kind !== "enum") continue;
      if (omit.has(field.name)) continue;
      if (only && !only.includes(field.name)) continue;
      select[field.name] = true;
    }
    const pk = model.fields.filter((f) => f.isId).map((f) => f.name);
    const keys = pk.length > 0 ? pk : (model.primaryKey?.fields ?? []).map(String);
    return {
      model: entry.model,
      where,
      select,
      orderBy: keys.map((k) => ({ [k]: "asc" as const })),
      cursorField: keys.length === 1 && !omit.has(keys[0]) ? keys[0] : undefined,
      take: EXPORT_BATCH_SIZE,
    };
  }

  /** Second line of defense: drops secret, vector and other-people columns even if a select ever let one through. */
  private clean(entry: InventoryEntry, row: Record<string, unknown>): Record<string, unknown> {
    const omit = omittedColumns(entry);
    return Object.fromEntries(Object.entries(row).filter(([key]) => !omit.has(key)));
  }
}

const ATTACHMENT_FIELDS = ["id", "entity_type", "entity_id", "storage_path", "filename", "mime_type", "size_bytes", "created_at"] as const;
const KB_ATTACHMENT_FIELDS = ["id", "page_id", "storage_key", "filename", "mime_type", "size_bytes", "created_at"] as const;

function omittedColumns(entry: InventoryEntry): Set<string> {
  return new Set([...entry.secretColumns, ...entry.vectorColumns, ...(EXTRA_OMIT[entry.model] ?? [])]);
}

function modelOf(name: string) {
  const model = Prisma.dmmf.datamodel.models.find((m) => m.name === name);
  if (!model) throw new Error(`Export: model ${name} is not in the Prisma schema`);
  return model;
}

function userWhere(model: string, scope: Scope): Where {
  const custom = USER_WHERE[model];
  return custom ? custom(scope) : { user_id: scope.userId };
}

/** Exported for the schema-shape test: every tenant-scope model must be reachable from a tenant id. */
export function tenantWhere(model: string, scope: Pick<Scope, "userId" | "tenantIds">): Where {
  const path = TENANT_PATHS[model];
  const where: Where = path ? path(scope.tenantIds) : { tenant_id: { in: scope.tenantIds } };
  const author = TENANT_AUTHOR_ONLY[model];
  return author ? { ...where, [author]: scope.userId } : where;
}

export function exportedTenantModels(): string[] {
  return entriesByScope("tenant")
    .filter(isGenericSection)
    .map((e) => e.model);
}

export function exportedPersonalModels(): string[] {
  return entriesByScope("user")
    .filter(isGenericSection)
    .map((e) => e.model);
}

export function hasTenantPath(model: string): boolean {
  return model in TENANT_PATHS || modelOf(model).fields.some((f) => f.name === "tenant_id");
}
