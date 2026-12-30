import { randomUUID } from "node:crypto";
import { ForbiddenException, HttpException } from "@nestjs/common";
import { KbAttachmentCopier, rewriteAttachmentRefs, verifyRewrite } from "../../../../modules/kb/attachments/attachment-copy.js";
import { KbAttachmentQuota } from "../../../../modules/kb/attachments/attachment-quota.js";
import { KbAttachmentDownloadService } from "../../../../modules/kb/attachments/download.service.js";
import { kbObjectKey, KbStorageObjectMissing } from "../../../../modules/kb/attachments/kb-object-storage.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { extractAttachmentIds, validateContent } from "../../../../modules/kb/content-guard/index.js";
import { KbDomainError, fromContentViolation } from "../../../../modules/kb/kb.errors.js";
import { KbLimitsConfig } from "../../../../modules/kb/limits/kb-limits-config.js";
import { KbCopyService } from "../../../../modules/kb/pages/copy.service.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPageInsertConflict } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import { KB_INBOX_TITLE, KbCaptureService } from "../../../../modules/kb/personal/capture.service.js";
import type { KbPrincipal, KbSpaceDescriptor } from "../../../../modules/kb/policy/kb-policy.types.js";
import { FakeAttachmentsRepo, FakeStorage, Trace } from "./attachments/fakes.js";
import { KB_LIMIT_NAME_LIST, KB_RULE_NAME_LIST } from "../../../../modules/kb/kb.contract.js";

// ---------------------------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------------------------

const TENANT = "t1";
const OTHER_TENANT = "t2";
const ME = "u1";
const COMPANY_SPACE = "c0000000-0000-4000-8000-000000000001";
const PROJECT_SPACE = "c0000000-0000-4000-8000-000000000002";
const OTHER_SPACE = "c0000000-0000-4000-8000-000000000003";
const FOREIGN_SPACE = "c0000000-0000-4000-8000-000000000004";
const RO_SPACE = "c0000000-0000-4000-8000-000000000005";
const SOURCE = "d0000000-0000-4000-8000-000000000001";
const SOURCE_SHORT = "k7Xp3mQ9ab";

const WRITER = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
const READER = ["documentation_items:select"];

const principal = (perms: string[] = WRITER, over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: ME,
  tenantId: TENANT,
  teamIds: ["team-1"],
  permissions: new Set(perms),
  active: true,
  ...over,
});
const human = () => buildSourceContext({ user: { userId: ME, tenantId: TENANT, teamIds: ["team-1"] } });
const agent = () =>
  buildSourceContext({ user: { userId: ME, tenantId: TENANT, teamIds: ["team-1"], isMcpDelegation: true, clientId: "mcp-1" } });

interface SpaceRec {
  id: string;
  projectKey: string | null;
  projectName: string | null;
  descriptor: KbSpaceDescriptor;
}
interface PageRow {
  id: string;
  tenantId: string;
  spaceId: string;
  parentId: string | null;
  position: string;
  shortId: string;
  title: string;
  contentMd: string;
  version: number;
  revision: number;
  deletedAt: Date | null;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}
interface EventRow {
  pageId: string;
  type: string;
  actorId: string;
  source: string;
  toParentId: string | null;
  relatedPageId: string | null;
  version: number;
}

const companyDescriptor = (over: Partial<KbSpaceDescriptor> = {}): KbSpaceDescriptor => ({
  kind: "company",
  tenantId: TENANT,
  projectId: null,
  projectTeamId: null,
  projectArchived: false,
  projectDeleted: false,
  teamDeleted: false,
  ownerUserId: null,
  orphanedAt: null,
  deletedAt: null,
  ...over,
});

class Mutex {
  private tail: Promise<void> = Promise.resolve();
  acquire(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    const ready = this.tail.then(() => release);
    this.tail = this.tail.then(() => next);
    return ready;
  }
}

/** In-memory kb tables behind the repository surface the create path, the resolver, capture and copy use. */
class Store {
  spaces = new Map<string, SpaceRec>();
  pages = new Map<string, PageRow>();
  events: EventRow[] = [];
  inbox = new Map<string, string | null>();
  shortIds = 0;
  mutexes = new Map<string, Mutex>();
  lockTimeout = false;
  failAtHook: string | null = null;
  commits = 0;
  pageLookupFailure = false;
  failFinalFind = false;
  /** Rows an unknown-outcome commit "left behind" (the page exists even though the call errored). */
  persistOnFailure = false;

  constructor(
    readonly trace: Trace,
    readonly attachments: FakeAttachmentsRepo,
  ) {}

  addSpace(rec: SpaceRec): void {
    this.spaces.set(rec.id, rec);
  }

  addPage(over: Partial<PageRow> & { id: string }): PageRow {
    const row: PageRow = {
      tenantId: TENANT,
      spaceId: COMPANY_SPACE,
      parentId: null,
      position: "a0",
      shortId: `s${String(++this.shortIds).padStart(9, "x")}`.slice(0, 10),
      title: "Title",
      contentMd: "",
      version: 1,
      revision: 1,
      deletedAt: null,
      createdBy: ME,
      updatedBy: ME,
      createdAt: new Date("2026-10-11T10:00:00.000Z"),
      updatedAt: new Date("2026-10-11T10:00:00.000Z"),
      ...over,
    };
    this.pages.set(row.id, row);
    return row;
  }

  personalOf(owner: string): SpaceRec | undefined {
    return [...this.spaces.values()].find((s) => s.descriptor.kind === "personal" && s.descriptor.ownerUserId === owner);
  }

  live(spaceId: string, parentId: string | null): PageRow[] {
    return [...this.pages.values()].filter((p) => p.spaceId === spaceId && p.parentId === parentId && p.deletedAt === null);
  }
}

const rowToRecord = (p: PageRow, content: boolean) => ({ ...p, contentMd: content ? p.contentMd : null });

function buildRepository(store: Store) {
  const trace = store.trace;
  let txSeq = 0;
  const repo: any = {
    client: { __client: true },
    async transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const tx = {
        id: ++txSeq,
        releases: [] as Array<() => void>,
        $executeRaw: async (sql: { strings?: readonly string[]; sql?: string }) => {
          const text = (sql.strings ?? [sql.sql ?? ""]).join("?");
          if (text.includes("index_dirty_at")) trace.events.push("dirty");
          return 1;
        },
      };
      const snapshot = {
        pages: new Map([...store.pages].map(([k, v]) => [k, { ...v }])),
        events: store.events.map((e) => ({ ...e })),
        spaces: new Map(store.spaces),
        inbox: new Map(store.inbox),
        rows: new Map([...store.attachments.rows].map(([k, v]) => [k, { ...v }])),
      };
      trace.events.push("tx:begin");
      trace.inTx = true;
      try {
        const out = await fn(tx);
        store.commits += 1;
        trace.events.push("tx:commit");
        return out;
      } catch (error) {
        if (!store.persistOnFailure) {
          store.pages = snapshot.pages;
          store.events = snapshot.events;
          store.spaces = snapshot.spaces;
          store.inbox = snapshot.inbox;
          store.attachments.rows = snapshot.rows as typeof store.attachments.rows;
        }
        trace.events.push("tx:rollback");
        throw error;
      } finally {
        trace.inTx = false;
        for (const release of tx.releases) release();
      }
    },
    async findPage(tenantId: string, by: { id?: string; shortId?: string }, options: { includeContent?: boolean } = {}) {
      if (store.pageLookupFailure) throw new Error("db down");
      const row = [...store.pages.values()].find((p) => p.tenantId === tenantId && (by.id ? p.id === by.id : p.shortId === by.shortId));
      if (!row) return null;
      const space = store.spaces.get(row.spaceId);
      if (!space) return null;
      return { page: rowToRecord(row, options.includeContent === true), space };
    },
    async findSpaceById(_db: unknown, tenantId: string, id: string) {
      const space = store.spaces.get(id);
      return space && space.descriptor.tenantId === tenantId ? space : null;
    },
    async findSpaceByKey(tenantId: string, key: string) {
      if (key === "_company") return [...store.spaces.values()].find((s) => s.id === COMPANY_SPACE && s.descriptor.tenantId === tenantId) ?? null;
      return [...store.spaces.values()].find((s) => s.projectKey === key && s.descriptor.tenantId === tenantId) ?? null;
    },
    async findPersonalSpace(tenantId: string, owner: string) {
      const space = store.personalOf(owner);
      return space && space.descriptor.tenantId === tenantId ? space : null;
    },
    async ensureCompany() {
      return COMPANY_SPACE;
    },
    async ensurePersonal(_tx: unknown, tenantId: string, owner: string) {
      trace.events.push("ensurePersonal");
      const existing = store.personalOf(owner);
      if (existing) return existing.descriptor.orphanedAt ? null : existing.id;
      const id = randomUUID();
      store.addSpace({
        id,
        projectKey: null,
        projectName: null,
        descriptor: { ...companyDescriptor(), kind: "personal", tenantId, ownerUserId: owner },
      });
      return id;
    },
    async setLockTimeout() {
      /* noop */
    },
    async lockSpaceTree(tx: { releases: Array<() => void> }, spaceId: string) {
      if (store.lockTimeout) throw Object.assign(new Error("lock timeout"), { meta: { code: "55P03" } });
      let mutex = store.mutexes.get(spaceId);
      if (!mutex) store.mutexes.set(spaceId, (mutex = new Mutex()));
      tx.releases.push(await mutex.acquire());
      trace.events.push("lock:space");
    },
    async findPageRow(_tx: unknown, tenantId: string, id: string) {
      const p = store.pages.get(id);
      return p && p.tenantId === tenantId
        ? { id: p.id, spaceId: p.spaceId, parentId: p.parentId, position: p.position, deletedAt: p.deletedAt }
        : null;
    },
    async depthOf(_tx: unknown, _t: string, id: string) {
      let depth = 0;
      let cur: string | null = id;
      while (cur) {
        depth += 1;
        cur = store.pages.get(cur)?.parentId ?? null;
      }
      return depth;
    },
    async countLiveChildren(_tx: unknown, _t: string, spaceId: string, parentId: string) {
      return store.live(spaceId, parentId).length;
    },
    async countLivePages(_tx: unknown, _t: string, spaceId: string) {
      return [...store.pages.values()].filter((p) => p.spaceId === spaceId && p.deletedAt === null).length;
    },
    async countAllPages(_tx: unknown, _t: string, spaceId: string) {
      return [...store.pages.values()].filter((p) => p.spaceId === spaceId).length;
    },
    async lastPosition(_tx: unknown, _t: string, spaceId: string, parentId: string | null) {
      const positions = store.live(spaceId, parentId).map((p) => p.position).sort();
      return positions[positions.length - 1] ?? null;
    },
    async neighborPosition() {
      return null;
    },
    async listSiblingIds() {
      return [];
    },
    async renumberSiblings() {
      /* noop */
    },
    async insertPage(_tx: unknown, page: any) {
      if ([...store.pages.values()].some((p) => p.shortId === page.shortId)) return null;
      if (store.pages.has(page.id)) throw new KbPageInsertConflict();
      const now = new Date("2026-10-11T12:00:00.000Z");
      store.addPage({
        id: page.id,
        tenantId: page.tenantId,
        spaceId: page.spaceId,
        parentId: page.parentId,
        position: page.position,
        shortId: page.shortId,
        title: page.title,
        contentMd: page.contentMd,
        createdBy: page.actorId,
        updatedBy: page.actorId,
        createdAt: now,
        updatedAt: now,
      });
      trace.events.push("insertPage");
      return { createdAt: now, updatedAt: now };
    },
    async insertVersion() {
      /* noop */
    },
    async insertRevision() {
      /* noop */
    },
    async insertEvent(_tx: unknown, row: any) {
      trace.events.push(`event:${row.type}`);
      store.events.push({
        pageId: row.pageId,
        type: row.type,
        actorId: row.actorId,
        source: row.source,
        toParentId: row.toParentId,
        relatedPageId: row.relatedPageId ?? null,
        version: row.version,
      });
    },
    async findInboxPageId(_tx: unknown, _t: string, spaceId: string) {
      return store.inbox.get(spaceId) ?? null;
    },
    async setInboxPageId(_tx: unknown, args: { spaceId: string; expected: string | null; pageId: string }) {
      const current = store.inbox.get(args.spaceId) ?? null;
      if (current !== args.expected) throw new KbPageInsertConflict();
      store.inbox.set(args.spaceId, args.pageId);
    },
  };
  return repo;
}

/** The attachments repository fake plus the statements the copy added. */
class CopyAttachmentsRepo extends FakeAttachmentsRepo {
  peeks = 0;
  /** When set, the non-locking pre-check reads this instead of the live sums (a concurrent copy wins later). */
  peekTenantOverride: number | null = null;
  async peekTenantBytes(tenantId: string): Promise<number> {
    this.peeks += 1;
    if (this.peekTenantOverride !== null) return this.peekTenantOverride;
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId).reduce((n, r) => n + r.sizeBytes, 0) + this.bytesOutsideRows;
  }
  async peekPersonalBytes(tenantId: string, owner: string): Promise<number> {
    this.peeks += 1;
    return [...this.rows.values()]
      .filter((r) => r.tenantId === tenantId && this.personalOwnerOf.get(r.pageId) === owner)
      .reduce((n, r) => n + r.sizeBytes, 0);
  }
  async findByIds(tenantId: string, ids: readonly string[]) {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId && ids.includes(r.id)).map((r) => ({ ...r }));
  }
  async insertReadyCopy(_tx: unknown, i: any): Promise<void> {
    this.trace.events.push("insert:copy");
    this.rows.set(i.id, {
      id: i.id,
      tenantId: i.tenantId,
      pageId: i.pageId,
      status: "ready",
      mimeType: i.mimeType,
      sizeBytes: i.sizeBytes,
      width: i.width,
      height: i.height,
      sha256: i.sha256,
      stagingKey: null,
      storageKey: i.storageKey,
      tokenExpiresAt: null,
      expired: false,
      createdBy: i.createdBy,
      filename: i.filename,
    });
  }
}

const A1 = "11111111-1111-4111-8111-111111111111";
const A2 = "22222222-2222-4222-8222-222222222222";
const A3 = "33333333-3333-4333-8333-333333333333";
const B1 = "44444444-4444-4444-8444-444444444444";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

interface Harness {
  store: Store;
  trace: Trace;
  storage: FakeStorage;
  attachments: CopyAttachmentsRepo;
  repository: any;
  hooks: KbSaveHookRegistry;
  hookEvents: Array<{ pageId: string; kind: string; contentMd: string; links: unknown; source: string }>;
  pages: KbPagesService;
  copy: KbCopyService;
  capture: KbCaptureService;
  resolver: KbPageResolver;
  rates: { consume: jest.Mock };
  linkPrepare: jest.Mock;
  gateExtract: jest.Mock;
  limits: KbLimitsConfig;
  download: KbAttachmentDownloadService;
}

function build(): Harness {
  const trace: Trace = { events: [], inTx: false };
  const attachments = new CopyAttachmentsRepo(trace);
  const store = new Store(trace, attachments);
  const storage = new FakeStorage(trace);
  const repository = buildRepository(store);
  const hooks = new KbSaveHookRegistry();
  const hookEvents: Harness["hookEvents"] = [];
  hooks.register({
    name: "recorder",
    async run(_tx, event) {
      trace.events.push("hooks");
      hookEvents.push({ pageId: event.pageId, kind: event.kind, contentMd: event.contentMd, links: event.links, source: event.source.source });
      if (store.failAtHook === "after") throw new KbDomainError("KB_LIMIT_EXCEEDED", "cap", { details: { limit: "agent_creates_per_day" } });
    },
  });
  const resolver = new KbPageResolver(repository);
  const gateExtract = jest.fn(async (_p: unknown, md: string) => extractAttachmentIds(md));
  const gate: any = {
    validate: jest.fn(async (_p: unknown, md: string) => {
      const violation = validateContent(md);
      if (violation) throw fromContentViolation(violation.rule);
    }),
    extractAttachmentIds: gateExtract,
  };
  const linkPrepare = jest.fn(async (author: KbPrincipal, text: string) => {
    trace.events.push(`links:prepare${trace.inTx ? ":IN_TX" : ""}`);
    return { pageIds: [], specIds: [], author, text };
  });
  const rates = { consume: jest.fn(async () => undefined) };
  // the optional byte caps as an operator sets them (ALY-342 D-10)
  const caps: Record<string, number> = { KB_LIMIT_TENANT_ATTACHMENT_BYTES: 5 * 1024 ** 3, KB_LIMIT_PERSONAL_ATTACHMENT_BYTES: 500 * 1024 ** 2 };
  const limits = new KbLimitsConfig({ get: (name: string) => caps[name] } as never);
  const pages = new KbPagesService(
    repository,
    resolver,
    hooks,
    { withMissionRef: jest.fn(async (s: unknown) => s) } as any,
    gate,
    { prepare: linkPrepare } as any,
    rates as any,
    limits,
  );
  const quota = new KbAttachmentQuota(attachments as any, limits);
  const copier = new KbAttachmentCopier(resolver, attachments as any, quota, storage, gate, limits);
  const copy = new KbCopyService(pages, resolver, repository, copier, rates as any);
  const capture = new KbCaptureService(pages, repository);
  const download = new KbAttachmentDownloadService(resolver, attachments as any, storage, rates as any);

  store.addSpace({ id: COMPANY_SPACE, projectKey: null, projectName: null, descriptor: companyDescriptor() });
  store.addSpace({ id: OTHER_SPACE, projectKey: "OTH", projectName: "Other", descriptor: companyDescriptor({ kind: "project", projectId: "p-oth", projectTeamId: "team-1" }) });
  store.addSpace({ id: PROJECT_SPACE, projectKey: "ALY", projectName: "Allye", descriptor: companyDescriptor({ kind: "project", projectId: "p-1", projectTeamId: "team-1" }) });
  store.addSpace({
    id: FOREIGN_SPACE,
    projectKey: null,
    projectName: null,
    descriptor: companyDescriptor({ tenantId: OTHER_TENANT }),
  });
  store.addSpace({ id: RO_SPACE, projectKey: "ROX", projectName: "Read only", descriptor: companyDescriptor({ kind: "project", projectId: "p-ro", projectTeamId: "team-1", projectArchived: true }) });

  return { store, trace, storage, attachments, repository, hooks, hookEvents, pages, copy, capture, resolver, rates, linkPrepare, gateExtract, limits, download };
}

async function rejection(promise: Promise<unknown>): Promise<HttpException> {
  try {
    await promise;
  } catch (error) {
    return error as HttpException;
  }
  throw new Error("expected a rejection");
}
const bodyOf = (e: HttpException) => e.getResponse() as { code: string; message: string; details?: Record<string, unknown> };

/** A ready attachment of `pageId` with its object in storage (written the way the server writes ready objects). */
function seedAttachment(h: Harness, pageId: string, id: string, over: Record<string, unknown> = {}): void {
  const scope = { tenantId: TENANT, pageId };
  const key = kbObjectKey(scope, "ready", id);
  h.storage.put(key, PNG, (over.contentType as string) ?? "image/png");
  h.attachments.rows.set(id, {
    id,
    tenantId: TENANT,
    pageId,
    status: "ready",
    mimeType: "image/png",
    sizeBytes: 1000,
    width: 10,
    height: 10,
    sha256: "a".repeat(64),
    stagingKey: null,
    storageKey: key,
    tokenExpiresAt: null,
    expired: false,
    createdBy: ME,
    filename: `${id.slice(0, 4)}.png`,
    ...over,
  } as never);
}

const md = (...ids: string[]) => ids.map((id) => `![img](kb-attachment:${id})`).join("\n\n");

// ---------------------------------------------------------------------------------------------
// capture
// ---------------------------------------------------------------------------------------------

describe("personal Inbox capture (AC-59, D-123)", () => {
  let h: Harness;
  beforeEach(() => {
    h = build();
  });

  it("ensures the personal space and the Inbox, then creates the note under it through the create path", async () => {
    const out = await h.capture.capture(principal(READER), human(), { title: "Idea", content_md: "# Body\n\ntext" });

    const space = h.store.personalOf(ME)!;
    expect(space).toBeDefined();
    const inboxId = h.store.inbox.get(space.id)!;
    const inbox = h.store.pages.get(inboxId)!;
    expect(inbox).toMatchObject({ title: KB_INBOX_TITLE, parentId: null, spaceId: space.id, deletedAt: null });
    const note = h.store.pages.get(out.id)!;
    expect(note).toMatchObject({ title: "Idea", contentMd: "# Body\n\ntext", parentId: inboxId, spaceId: space.id });
    expect(out).toMatchObject({ revision: 1, version: 1, space_kind: "personal" });
    expect(out.short_id).toMatch(/^[2-9A-HJ-NP-Za-km-np-z]{10}$/);
    expect(out.url_path).toBe(`/kb/~me/idea-${out.short_id}`);
    // the Inbox and the note each have one `created` event and went through the hooks
    expect(h.store.events.filter((e) => e.type === "created").map((e) => e.pageId)).toEqual([inboxId, out.id]);
    expect(h.hookEvents.map((e) => e.pageId)).toEqual([inboxId, out.id]);
    expect(h.hookEvents.every((e) => e.links !== undefined && e.kind === "create")).toBe(true);
  });

  it("charges the creates rate once, after authorization, and prepares links outside the transaction", async () => {
    await h.capture.capture(principal(READER), human(), { content_md: "see [x](kb-page:abcdefghjk)" });
    expect(h.rates.consume).toHaveBeenCalledTimes(1);
    expect(h.rates.consume).toHaveBeenCalledWith(expect.objectContaining({ userId: ME }), "creates", expect.objectContaining({ source: "human" }));
    expect(h.linkPrepare).toHaveBeenCalledWith(expect.anything(), "see [x](kb-page:abcdefghjk)", { source: "human" });
    // links were prepared before the transaction began (no isolated work under the lock)
    const events = h.trace.events;
    expect(events.indexOf("links:prepare")).toBeGreaterThan(-1);
    expect(events.indexOf("links:prepare")).toBeLessThan(events.indexOf("tx:begin"));
    expect(events).not.toContain("links:prepare:IN_TX");
  });

  it("defaults the title to empty and reuses the Inbox of the next capture (idempotent)", async () => {
    const first = await h.capture.capture(principal(READER), human(), { content_md: "one" });
    const second = await h.capture.capture(principal(READER), human(), { title: "Two", content_md: "two" });
    expect(h.store.pages.get(first.id)!.title).toBe("");
    const space = h.store.personalOf(ME)!;
    const inboxes = [...h.store.pages.values()].filter((p) => p.title === KB_INBOX_TITLE);
    expect(inboxes).toHaveLength(1);
    expect(h.store.pages.get(second.id)!.parentId).toBe(inboxes[0].id);
    expect(h.store.inbox.get(space.id)).toBe(inboxes[0].id);
  });

  it("recreates the Inbox when it was trashed and when it was purged", async () => {
    const first = await h.capture.capture(principal(READER), human(), { content_md: "one" });
    const space = h.store.personalOf(ME)!;
    const oldInbox = h.store.inbox.get(space.id)!;
    h.store.pages.get(oldInbox)!.deletedAt = new Date();

    const second = await h.capture.capture(principal(READER), human(), { content_md: "two" });
    const newInbox = h.store.inbox.get(space.id)!;
    expect(newInbox).not.toBe(oldInbox);
    expect(h.store.pages.get(second.id)!.parentId).toBe(newInbox);
    expect(h.store.pages.get(first.id)!.parentId).toBe(oldInbox);

    // purged: the row is gone and the database trigger nulled the reference
    h.store.pages.delete(newInbox);
    h.store.inbox.set(space.id, null);
    const third = await h.capture.capture(principal(READER), human(), { content_md: "three" });
    const thirdInbox = h.store.inbox.get(space.id)!;
    expect(thirdInbox).not.toBe(newInbox);
    expect(h.store.pages.get(third.id)!.parentId).toBe(thirdInbox);
  });

  it("is idempotent under concurrent calls: one personal space, one Inbox, every note under it", async () => {
    // two in flight is the per-user create slot of one instance; two rounds of two
    const results = [
      ...(await Promise.all([0, 1].map((i) => h.capture.capture(principal(READER), human(), { title: `n${i}`, content_md: `c${i}` })))),
      ...(await Promise.all([2, 3].map((i) => h.capture.capture(principal(READER), human(), { title: `n${i}`, content_md: `c${i}` })))),
    ];
    const spaces = [...h.store.spaces.values()].filter((s) => s.descriptor.kind === "personal");
    expect(spaces).toHaveLength(1);
    const inboxes = [...h.store.pages.values()].filter((p) => p.title === KB_INBOX_TITLE);
    expect(inboxes).toHaveLength(1);
    for (const r of results) expect(h.store.pages.get(r.id)!.parentId).toBe(inboxes[0].id);
  });

  it("answers KB_LIMIT_EXCEEDED children_per_parent telling to file notes out of a full Inbox, creating nothing", async () => {
    await h.capture.capture(principal(READER), human(), { content_md: "first" });
    const space = h.store.personalOf(ME)!;
    const inboxId = h.store.inbox.get(space.id)!;
    for (let i = 0; i < 499; i++) h.store.addPage({ id: randomUUID(), spaceId: space.id, parentId: inboxId, position: `b${i}` });
    const before = h.store.pages.size;
    const e = await rejection(h.capture.capture(principal(READER), human(), { content_md: "one too many" }));
    expect(e.getStatus()).toBe(422);
    expect(bodyOf(e).code).toBe("KB_LIMIT_EXCEEDED");
    expect(bodyOf(e).details).toMatchObject({ limit: "children_per_parent" });
    expect(bodyOf(e).message).toContain("File notes out of the Inbox");
    expect(h.store.pages.size).toBe(before);
  });

  it("applies the content rules (html, secrets) and saves nothing", async () => {
    const e = await rejection(h.capture.capture(principal(READER), human(), { content_md: "<script>alert(1)</script>" }));
    expect(bodyOf(e).code).toBe("KB_INVALID_CONTENT");
    expect(e.getStatus()).toBe(422);
    expect(h.store.pages.size).toBe(0);
    expect(h.store.personalOf(ME)).toBeUndefined();
  });

  it("refuses an orphaned personal space and an inactive member with KB_NOT_FOUND", async () => {
    h.store.addSpace({
      id: "e0000000-0000-4000-8000-000000000009",
      projectKey: null,
      projectName: null,
      descriptor: { ...companyDescriptor(), kind: "personal", ownerUserId: ME, orphanedAt: new Date() },
    });
    const orphaned = await rejection(h.capture.capture(principal(READER), human(), { content_md: "x" }));
    expect(orphaned.getStatus()).toBe(404);
    expect(bodyOf(orphaned)).toEqual({ code: "KB_NOT_FOUND", message: expect.any(String) });
    const inactive = await rejection(h.capture.capture(principal(READER, { active: false }), human(), { content_md: "x" }));
    expect(inactive.getStatus()).toBe(404);
    expect(h.store.pages.size).toBe(0);
  });

  it("a member with no module permission can capture (personal space never consults a module permission)", async () => {
    const out = await h.capture.capture(principal([]), human(), { content_md: "x" });
    expect(h.store.pages.has(out.id)).toBe(true);
  });

  it("rolls the whole Inbox and note back when a hook refuses", async () => {
    h.store.failAtHook = "after";
    const e = await rejection(h.capture.capture(principal(READER), human(), { content_md: "x" }));
    expect(bodyOf(e).code).toBe("KB_LIMIT_EXCEEDED");
    expect(h.store.pages.size).toBe(0);
    expect([...h.store.inbox.values()].filter(Boolean)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// attachment rewrite
// ---------------------------------------------------------------------------------------------

describe("attachment reference rewrite (AC-58)", () => {
  const map = new Map([
    [A1, A2],
    [B1, A3],
  ]);

  it("rewrites every literal reference, in any scheme or id case, and nothing else", () => {
    const text = `![a](kb-attachment:${A1}) [b](KB-ATTACHMENT:${B1.toUpperCase()}) https://x.test/kb-attachment:${A1} ${A1}`;
    // a boundary before the scheme is required: URL paths and longer schemes are not references
    expect(rewriteAttachmentRefs(text, map)).toBe(
      `![a](kb-attachment:${A2}) [b](KB-ATTACHMENT:${A3}) https://x.test/kb-attachment:${A1} ${A1}`,
    );
  });

  it("never replaces a partial id or an id that is not in the map", () => {
    const unknown = "99999999-9999-4999-8999-999999999999";
    expect(rewriteAttachmentRefs(`[x](kb-attachment:${unknown}) [y](kb-attachment:${A1}0)`, map)).toBe(
      `[x](kb-attachment:${unknown}) [y](kb-attachment:${A1}0)`,
    );
  });

  it("verifyRewrite requires exactly the new ids", () => {
    expect(verifyRewrite([A2, A3], [A3, A2])).toBe(true);
    expect(verifyRewrite([A2], [A2, A3])).toBe(false);
    expect(verifyRewrite([A2, A1], [A2, A3])).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// copy
// ---------------------------------------------------------------------------------------------

describe("copy to space (AC-58, BR-17, D-122)", () => {
  let h: Harness;
  beforeEach(() => {
    h = build();
    h.store.addPage({ id: SOURCE, shortId: SOURCE_SHORT, spaceId: PROJECT_SPACE, title: "Runbook", contentMd: "# Runbook\n\nsteps" });
  });

  const copyToCompany = (over: Partial<KbPrincipal> = {}, perms = WRITER) =>
    h.copy.copy(principal(perms, over), human(), SOURCE, { space: COMPANY_SPACE });

  describe("without attachments", () => {
    it("creates a new page (new short id, version 1) with the current title and content through the create path", async () => {
      const out = await copyToCompany();
      const copy = h.store.pages.get(out.id)!;
      expect(out.id).not.toBe(SOURCE);
      expect(out.short_id).not.toBe(SOURCE_SHORT);
      expect(copy).toMatchObject({ title: "Runbook", contentMd: "# Runbook\n\nsteps", spaceId: COMPANY_SPACE, parentId: null });
      expect(out).toMatchObject({ version: 1, revision: 1, space_kind: "company" });
      // source unchanged
      expect(h.store.pages.get(SOURCE)).toMatchObject({ title: "Runbook", contentMd: "# Runbook\n\nsteps", revision: 1 });
      // exactly one `created` event, the hooks ran with links, plus copied_from (page = COPY, related = SOURCE)
      expect(h.store.events.filter((e) => e.pageId === out.id).map((e) => e.type)).toEqual(["created", "copied_from"]);
      expect(h.store.events.find((e) => e.type === "copied_from")).toMatchObject({ pageId: out.id, relatedPageId: SOURCE, actorId: ME, source: "human", version: 1 });
      expect(h.hookEvents).toEqual([expect.objectContaining({ pageId: out.id, kind: "create", source: "human" })]);
      expect(h.hookEvents[0].links).toBeDefined();
      expect(h.rates.consume).toHaveBeenCalledTimes(1);
      expect(h.storage.copiedTo).toEqual([]);
      // AC-56: marked for reindexing in the same transaction
      expect(h.trace.events.filter((e) => e === "dirty")).toHaveLength(1);
      expect(h.trace.events.indexOf("dirty")).toBeLessThan(h.trace.events.indexOf("tx:commit"));
    });

    it("copies under a parent of the target space and within the same space", async () => {
      const parent = h.store.addPage({ id: randomUUID(), spaceId: OTHER_SPACE, title: "Parent" });
      const out = await h.copy.copy(principal(), human(), SOURCE, { space: OTHER_SPACE, parent: parent.id });
      expect(h.store.pages.get(out.id)!.parentId).toBe(parent.id);
      const same = await h.copy.copy(principal(), human(), SOURCE_SHORT, { space: PROJECT_SPACE });
      expect(h.store.pages.get(same.id)!.spaceId).toBe(PROJECT_SPACE);
    });

    it("copies to the personal space, ensuring it", async () => {
      const out = await h.copy.copy(principal(READER), human(), SOURCE, { space: "~me" });
      const personal = h.store.personalOf(ME)!;
      expect(h.store.pages.get(out.id)!.spaceId).toBe(personal.id);
      expect(out.space_kind).toBe("personal");
    });

    it("prepares links on the final text and passes the channel (agent source counted by the create path)", async () => {
      await h.copy.copy(principal(), agent(), SOURCE, { space: COMPANY_SPACE });
      expect(h.linkPrepare).toHaveBeenCalledWith(expect.anything(), "# Runbook\n\nsteps", { source: "agent" });
      expect(h.hookEvents[0]).toMatchObject({ kind: "create", source: "agent" });
      expect(h.rates.consume).toHaveBeenCalledWith(expect.anything(), "creates", expect.objectContaining({ source: "agent" }));
    });
  });

  describe("authorization (D-04) and uniform answers", () => {
    it("is KB_NOT_FOUND for an unreadable or unknown source, creating nothing", async () => {
      h.store.addPage({ id: "d0000000-0000-4000-8000-000000000042", spaceId: FOREIGN_SPACE, tenantId: OTHER_TENANT });
      const noRead = await rejection(h.copy.copy(principal([]), human(), SOURCE, { space: "~me" }));
      const unknown = await rejection(h.copy.copy(principal(), human(), randomUUID(), { space: COMPANY_SPACE }));
      const foreign = await rejection(h.copy.copy(principal(), human(), "d0000000-0000-4000-8000-000000000042", { space: COMPANY_SPACE }));
      for (const e of [noRead, unknown, foreign]) {
        expect(e.getStatus()).toBe(404);
        expect(bodyOf(e)).toEqual({ code: "KB_NOT_FOUND", message: expect.any(String) });
      }
      expect(h.store.pages.size).toBe(2); // the source and the foreign page of the fixture
    });

    it("is KB_NOT_FOUND for a target space of another tenant or an unknown one, KB_FORBIDDEN for a read-only target", async () => {
      const foreign = await rejection(h.copy.copy(principal(), human(), SOURCE, { space: FOREIGN_SPACE }));
      const unknown = await rejection(h.copy.copy(principal(), human(), SOURCE, { space: randomUUID() }));
      expect(foreign.getStatus()).toBe(404);
      expect(unknown.getStatus()).toBe(404);
      expect(bodyOf(foreign)).toEqual(bodyOf(unknown));
      // a reader of the company space cannot write there
      const forbidden = await rejection(h.copy.copy(principal(READER), human(), SOURCE, { space: COMPANY_SPACE }));
      expect(forbidden.getStatus()).toBe(403);
      expect(bodyOf(forbidden).code).toBe("KB_FORBIDDEN");
      // an archived project's space is read-only
      const archived = await rejection(h.copy.copy(principal(), human(), SOURCE, { space: RO_SPACE }));
      expect(bodyOf(archived).code).toBe("KB_FORBIDDEN");
      expect(h.store.pages.size).toBe(1);
      expect(h.storage.copiedTo).toEqual([]);
    });

    it("never copies a trashed source and ignores a parent that is not in the target", async () => {
      h.store.pages.get(SOURCE)!.deletedAt = new Date();
      expect((await rejection(copyToCompany())).getStatus()).toBe(404);
      h.store.pages.get(SOURCE)!.deletedAt = null;
      const parent = h.store.addPage({ id: randomUUID(), spaceId: PROJECT_SPACE });
      const e = await rejection(h.copy.copy(principal(), human(), SOURCE, { space: COMPANY_SPACE, parent: parent.id }));
      expect(bodyOf(e)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.parent_other_space" } });
    });

    it("does not touch the attachment pipeline before the target is authorized", async () => {
      h.store.pages.get(SOURCE)!.contentMd = md(A1);
      seedAttachment(h, SOURCE, A1);
      const e = await rejection(h.copy.copy(principal(READER), human(), SOURCE, { space: COMPANY_SPACE }));
      expect(e.getStatus()).toBe(403);
      expect(h.gateExtract).not.toHaveBeenCalled();
      expect(h.storage.copiedTo).toEqual([]);
    });
  });

  describe("with attachments", () => {
    beforeEach(() => {
      h.store.pages.get(SOURCE)!.contentMd = `# Runbook\n\n${md(A1)}\n\nand [file](kb-attachment:${A2})`;
      seedAttachment(h, SOURCE, A1);
      seedAttachment(h, SOURCE, A2, { mimeType: "application/pdf", contentType: "application/pdf", sizeBytes: 2000, filename: "doc.pdf" });
    });

    it("duplicates every attachment under the target page prefix BEFORE the transaction and rewrites the ids", async () => {
      const out = await copyToCompany();
      const copy = h.store.pages.get(out.id)!;
      const newIds = extractAttachmentIds(copy.contentMd);
      expect(newIds).toHaveLength(2);
      expect(newIds).not.toContain(A1);
      expect(newIds).not.toContain(A2);
      expect(copy.contentMd).not.toContain(A1);
      expect(copy.contentMd).not.toContain(A2);
      // own rows, ready, owned by the new page, same facts, keys under the target prefix
      for (const id of newIds) {
        const row = h.attachments.rows.get(id)!;
        expect(row).toMatchObject({ pageId: out.id, status: "ready", tenantId: TENANT, createdBy: ME });
        expect(row.storageKey).toBe(kbObjectKey({ tenantId: TENANT, pageId: out.id }, "ready", id));
        expect(h.storage.objects.has(row.storageKey!)).toBe(true);
      }
      expect(h.attachments.rows.get(newIds[0])).toMatchObject({ mimeType: "image/png", sizeBytes: 1000, sha256: "a".repeat(64) });
      expect(h.attachments.rows.get(newIds[1])).toMatchObject({ mimeType: "application/pdf", sizeBytes: 2000, filename: "doc.pdf" });
      // storage copies and type assertions happen outside any transaction; quota lock inside, after the space lock
      const ev = h.trace.events;
      expect(ev.filter((e) => e.startsWith("storage:copy"))).toEqual(["storage:copy", "storage:copy"]);
      expect(ev.some((e) => e.endsWith(":IN_TX"))).toBe(false);
      expect(ev.indexOf("storage:copy")).toBeLessThan(ev.indexOf("tx:begin"));
      expect(ev.indexOf("lock:space")).toBeLessThan(ev.indexOf("lock:t1"));
      expect(ev.indexOf("lock:t1")).toBeLessThan(ev.indexOf("insert:copy"));
      expect(ev.indexOf("insert:copy")).toBeLessThan(ev.indexOf("hooks"));
      // the source rows and objects stay
      expect(h.attachments.rows.get(A1)!.pageId).toBe(SOURCE);
      expect(h.storage.objects.has(kbObjectKey({ tenantId: TENANT, pageId: SOURCE }, "ready", A1))).toBe(true);
    });

    it("prepares links on the REWRITTEN text and creates the page with it (hooks see the same text)", async () => {
      const out = await copyToCompany();
      const copy = h.store.pages.get(out.id)!;
      expect(h.linkPrepare).toHaveBeenCalledTimes(1);
      expect(h.linkPrepare.mock.calls[0][1]).toBe(copy.contentMd);
      expect(h.hookEvents[0].contentMd).toBe(copy.contentMd);
      expect(h.hookEvents[0].links).toBeDefined();
    });

    it("spends one more unit of the creates rate for a copy with attachments", async () => {
      await copyToCompany();
      expect(h.rates.consume.mock.calls.filter((c) => c[1] === "creates")).toHaveLength(2);
    });

    it("a reader of the target can sign every copied attachment (and none of the source ids)", async () => {
      const out = await copyToCompany();
      const newIds = extractAttachmentIds(h.store.pages.get(out.id)!.contentMd);
      const reader = principal(READER);
      const signed = await h.download.signBatch({ tenantId: TENANT, userId: ME }, async () => reader, out.id, { attachment_ids: newIds });
      expect(signed.items.map((i) => i.id)).toEqual(newIds);
      for (const item of signed.items) {
        expect(item.url).toContain(`kb/${TENANT}/${out.id}/ready/${item.id}`);
      }
      // the copied ids do not exist on the source page
      const e = await rejection(h.download.signBatch({ tenantId: TENANT, userId: ME }, async () => reader, SOURCE, { attachment_ids: newIds }));
      expect(e.getStatus()).toBe(404);
    });

    it("purging the source leaves the copy and its images intact (rows and objects are separate)", async () => {
      const out = await copyToCompany();
      const newIds = extractAttachmentIds(h.store.pages.get(out.id)!.contentMd);
      // what the attachments purge contributor does for the source page
      for (const id of [A1, A2]) {
        h.attachments.rows.delete(id);
        h.storage.objects.delete(kbObjectKey({ tenantId: TENANT, pageId: SOURCE }, "ready", id));
      }
      h.store.pages.delete(SOURCE);
      for (const id of newIds) {
        expect(h.attachments.rows.get(id)).toMatchObject({ status: "ready", pageId: out.id });
        expect(h.storage.objects.has(h.attachments.rows.get(id)!.storageKey!)).toBe(true);
      }
    });

    const bigPersonalRow = () => {
      const personalOwnerPage = h.store.addPage({ id: randomUUID(), spaceId: PROJECT_SPACE });
      h.attachments.personalOwnerOf.set(personalOwnerPage.id, ME);
      h.attachments.rows.set("f0000000-0000-4000-8000-0000000000aa", {
        id: "f0000000-0000-4000-8000-0000000000aa",
        tenantId: TENANT,
        pageId: personalOwnerPage.id,
        status: "ready",
        mimeType: "image/png",
        sizeBytes: 500 * 1024 ** 2 - 2000,
        width: null,
        height: null,
        sha256: "b".repeat(64),
        stagingKey: null,
        storageKey: "kb/x",
        tokenExpiresAt: null,
        expired: false,
        createdBy: ME,
        filename: "big.png",
      } as never);
    };

    it("the non-locking pre-check refuses a copy that cannot fit BEFORE any object is copied (tenant and personal)", async () => {
      h.attachments.bytesOutsideRows = 5 * 1024 ** 3 - 2500; // room for 2,500 more bytes: the 3,000 duplicated do not fit
      const tenantFull = await rejection(copyToCompany());
      expect(bodyOf(tenantFull)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "tenant_attachment_storage" } });
      expect(h.attachments.peeks).toBeGreaterThan(0);
      expect(h.storage.copiedTo).toEqual([]);
      expect(h.trace.events.filter((e) => e.startsWith("storage:copy"))).toEqual([]);
      expect(h.trace.events).not.toContain("tx:begin");
      expect(h.store.pages.size).toBe(1);
      expect([...h.attachments.rows.keys()].sort()).toEqual([A1, A2].sort());

      h.attachments.bytesOutsideRows = 0;
      bigPersonalRow();
      const personalFull = await rejection(h.copy.copy(principal(READER), human(), SOURCE, { space: "~me" }));
      expect(bodyOf(personalFull)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "personal_attachment_storage" } });
      expect(h.storage.copiedTo).toEqual([]);
    });

    it("ALY-342: a full files total of the plan refuses the copy before any object is copied", async () => {
      const full = new ForbiddenException({ code: "PLAN_LIMIT_REACHED" });
      const plan = { resolveLimit: async () => null, assertRoomEarly: jest.fn().mockRejectedValue(full), assertRoom: jest.fn() };
      const quota = new KbAttachmentQuota(h.attachments as any, h.limits, plan as any);
      Object.assign((h.copy as any).copier, { quota });

      expect(await rejection(copyToCompany())).toBe(full);
      expect(plan.assertRoomEarly).toHaveBeenCalledWith({ tenantId: TENANT, feature: "storage_mb", increment: 3000 });
      expect(h.storage.copiedTo).toEqual([]);
      expect(h.trace.events).not.toContain("tx:begin");
    });

    it("the locked check stays the authority: a pre-check that passed is overruled when a concurrent copy won, and the copies are deleted", async () => {
      h.attachments.bytesOutsideRows = 5 * 1024 ** 3 - 2500;
      h.attachments.peekTenantOverride = 0; // the unlocked read still saw room
      const e = await rejection(copyToCompany());
      expect(bodyOf(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "tenant_attachment_storage" } });
      expect(h.storage.copiedTo).toHaveLength(2);
      for (const key of h.storage.copiedTo) expect(h.storage.objects.has(key)).toBe(false);
      expect(h.store.pages.size).toBe(1);
      expect([...h.attachments.rows.keys()].sort()).toEqual([A1, A2].sort());
      expect(h.trace.events).toContain("tx:rollback");

      // the personal cap, also decided under the lock
      h.attachments.bytesOutsideRows = 0;
      h.attachments.peekTenantOverride = null;
      h.storage.copiedTo.length = 0;
      bigPersonalRow();
      const peekPersonal = jest.spyOn(h.attachments, "peekPersonalBytes").mockResolvedValue(0);
      const personalFull = await rejection(h.copy.copy(principal(READER), human(), SOURCE, { space: "~me" }));
      expect(bodyOf(personalFull)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "personal_attachment_storage" } });
      expect(peekPersonal).toHaveBeenCalled();
      expect(h.storage.copiedTo).toHaveLength(2);
    });

    it("a source object that vanished before the copy is attachment.copy_unavailable (422), a storage outage stays 503", async () => {
      h.storage.objects.delete(kbObjectKey({ tenantId: TENANT, pageId: SOURCE }, "ready", A2));
      const gone = await rejection(copyToCompany());
      expect(gone.getStatus()).toBe(422);
      expect(bodyOf(gone)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "attachment.copy_unavailable" } });
      // the first object that was already copied is removed again
      for (const key of h.storage.copiedTo) expect(h.storage.objects.has(key)).toBe(false);
      expect(h.store.pages.size).toBe(1);

      seedAttachment(h, SOURCE, A2, { mimeType: "application/pdf", contentType: "application/pdf", sizeBytes: 2000, filename: "doc.pdf" });
      h.storage.failCopy = true;
      const down = await rejection(copyToCompany());
      expect(down.getStatus()).toBe(503);
    });

    it("copies the attachments into the caller's personal space, which is ensured by the same transaction", async () => {
      const personal = h.store.personalOf(ME);
      expect(personal).toBeUndefined();
      const out = await h.copy.copy(principal(READER), human(), SOURCE, { space: "~me" });
      expect(extractAttachmentIds(h.store.pages.get(out.id)!.contentMd)).toHaveLength(2);
    });

    it("refuses with attachment.copy_unavailable (nothing created, no storage I/O) for every reference that is not a ready, readable attachment", async () => {
      const otherPrivate = h.store.addPage({ id: randomUUID(), spaceId: FOREIGN_SPACE, tenantId: OTHER_TENANT });
      const trashed = h.store.addPage({ id: randomUUID(), spaceId: PROJECT_SPACE, deletedAt: new Date() });
      const unreadableOwnPage = h.store.addPage({ id: randomUUID(), spaceId: "e0000000-0000-4000-8000-0000000000ee" });
      h.store.addSpace({
        id: "e0000000-0000-4000-8000-0000000000ee",
        projectKey: null,
        projectName: null,
        descriptor: { ...companyDescriptor(), kind: "personal", ownerUserId: "someone-else" },
      });
      const cases: Array<[string, () => void]> = [
        ["unknown id", () => undefined],
        ["pending", () => seedAttachment(h, SOURCE, A3, { status: "pending", storageKey: null })],
        ["another tenant", () => seedAttachment(h, otherPrivate.id, A3, { tenantId: OTHER_TENANT })],
        ["page the caller cannot read", () => seedAttachment(h, unreadableOwnPage.id, A3)],
        ["page in the trash (reader cannot see it)", () => seedAttachment(h, trashed.id, A3)],
        ["wrong storage key", () => seedAttachment(h, SOURCE, A3, { storageKey: "kb/elsewhere" })],
        ["type outside the allowlist", () => seedAttachment(h, SOURCE, A3, { mimeType: "image/svg+xml" })],
      ];
      for (const [name, arrange] of cases) {
        h.attachments.rows.delete(A3);
        arrange();
        h.store.pages.get(SOURCE)!.contentMd = `${md(A1)}\n\n${md(A3)}`;
        const e = await rejection(h.copy.copy(principal(READER), human(), SOURCE, { space: "~me" }));
        expect({ name, status: e.getStatus(), body: bodyOf(e) }).toEqual({
          name,
          status: 422,
          body: expect.objectContaining({ code: "KB_INVALID_CONTENT", details: { rule: "attachment.copy_unavailable" } }),
        });
      }
      expect(h.store.pages.size).toBe(1 + 3); // source + the three helper pages
      expect(h.storage.copiedTo).toEqual([]);
      expect(h.store.personalOf(ME)).toBeUndefined();
    });

    it.each([
      ["a percent-encoded hyphen inside the id", (id: string) => `![x](kb-attachment:${id.replace(/-/g, "%2D")})`],
      ["a percent-encoded scheme", (id: string) => `![x](kb%2Dattachment:${id})`],
      ["blanks inside the id", (id: string) => `![x](kb-attachment:${id.slice(0, 8)}%09${id.slice(8, 13)}%20${id.slice(13)})`],
    ])("refuses %s with attachment.copy_unsupported_reference and creates nothing", async (_name, spell) => {
      h.store.pages.get(SOURCE)!.contentMd = spell(A1);
      // the guard accepts this spelling, so it is a real reference to the source's attachment
      expect(extractAttachmentIds(spell(A1))).toEqual([A1]);
      const e = await rejection(copyToCompany());
      expect(bodyOf(e)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "attachment.copy_unsupported_reference" } });
      expect(h.store.pages.size).toBe(1);
      expect(h.storage.copiedTo).toEqual([]);
    });

    it("rewrites upper-case spellings of the scheme and the id", async () => {
      h.store.pages.get(SOURCE)!.contentMd = `![x](KB-ATTACHMENT:${A1.toUpperCase()}) and ![y](kb-attachment:${A1})`;
      const out = await copyToCompany();
      const ids = extractAttachmentIds(h.store.pages.get(out.id)!.contentMd);
      expect(ids).toHaveLength(1);
      expect(ids[0]).not.toBe(A1);
    });

    it("leaves a fenced id that is not a reference of the content unchanged, and pins that a fenced MAPPED id is rewritten as text (accepted: ids only, no offsets)", async () => {
      // A2 appears only inside a fence: it is not a reference, so it is not copied and not rewritten.
      h.store.pages.get(SOURCE)!.contentMd = `${md(A1)}\n\n\`\`\`\n![x](kb-attachment:${A2})\n\`\`\``;
      const out = await copyToCompany();
      const text = h.store.pages.get(out.id)!.contentMd;
      expect(extractAttachmentIds(text)).toHaveLength(1);
      expect(text).toContain(`\`\`\`\n![x](kb-attachment:${A2})\n\`\`\``);
      expect(h.storage.copiedTo).toHaveLength(1);

      // A1 is a real reference AND spelled inside a fence: the literal replace rewrites the fenced text too.
      h.store.pages.get(SOURCE)!.contentMd = `${md(A1)}\n\n\`\`\`\nkb-attachment:${A1}\n\`\`\``;
      const out2 = await copyToCompany();
      const text2 = h.store.pages.get(out2.id)!.contentMd;
      const [newId] = extractAttachmentIds(text2);
      expect(newId).not.toBe(A1);
      expect(text2).not.toContain(A1);
      expect(text2).toContain(`\`\`\`\nkb-attachment:${newId}\n\`\`\``);
    });

    it("refuses more attachments than a page holds before copying anything", async () => {
      const many = Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);
      h.store.pages.get(SOURCE)!.contentMd = md(...many);
      const e = await rejection(copyToCompany());
      expect(bodyOf(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "attachments_per_page" } });
      expect(h.storage.copiedTo).toEqual([]);
    });

    it("re-applies the content rules to the rewritten text (a hostile source is refused)", async () => {
      h.store.pages.get(SOURCE)!.contentMd = `${md(A1)}\n\n<script>x</script>`;
      const e = await rejection(copyToCompany());
      expect(bodyOf(e).code).toBe("KB_INVALID_CONTENT");
      expect(h.storage.copiedTo).toEqual([]);
      expect(h.store.pages.size).toBe(1);
    });

    describe("rollback and compensation at every step", () => {
      const noObjectsLeft = (kept: string[]) => {
        const left = [...h.storage.objects.keys()].filter((k) => !kept.includes(k));
        expect(left).toEqual([]);
      };
      const sourceKeys = () =>
        [A1, A2].map((id) => kbObjectKey({ tenantId: TENANT, pageId: SOURCE }, "ready", id));

      it("deletes the objects already copied when a later object copy fails", async () => {
        let n = 0;
        const original = (h.storage as any).doCopy.bind(h.storage);
        (h.storage as any).doCopy = async (from: string, to: string) => {
          if (++n === 2) throw new Error("boom");
          return original(from, to);
        };
        const e = await rejection(copyToCompany());
        expect(e.getStatus()).toBe(503);
        expect(h.store.pages.size).toBe(1);
        expect(h.attachments.rows.size).toBe(2);
        noObjectsLeft(sourceKeys());
        expect(h.store.commits).toBe(0);
      });

      it("deletes every copy when the Content-Type of a copy differs from the verified type", async () => {
        h.storage.contentTypeOverride = "application/octet-stream";
        const e = await rejection(copyToCompany());
        expect(bodyOf(e)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "attachment.copy_unavailable" } });
        noObjectsLeft(sourceKeys());
        expect(h.store.pages.size).toBe(1);
      });

      it("fails closed when the adapter cannot tell the type", async () => {
        h.storage.contentTypeOverride = null;
        const e = await rejection(copyToCompany());
        expect(bodyOf(e).code).toBe("KB_INVALID_CONTENT");
        noObjectsLeft(sourceKeys());
      });

      it("deletes the copies when the space lock times out (429) and when a hook refuses after the rows", async () => {
        h.store.lockTimeout = true;
        const timeout = await rejection(copyToCompany());
        expect(timeout.getStatus()).toBe(429);
        noObjectsLeft(sourceKeys());
        h.store.lockTimeout = false;

        h.store.failAtHook = "after";
        const capped = await rejection(copyToCompany());
        expect(bodyOf(capped)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "agent_creates_per_day" } });
        expect(h.store.pages.size).toBe(1);
        // the rows of the rolled back transaction are gone too
        expect([...h.attachments.rows.keys()].sort()).toEqual([A1, A2].sort());
        expect(h.store.events.filter((e) => e.type === "copied_from")).toEqual([]);
        noObjectsLeft(sourceKeys());
      });

      it("never deletes the objects of a page that exists after an error of unknown outcome", async () => {
        h.store.persistOnFailure = true;
        h.store.failAtHook = "after";
        const e = await rejection(copyToCompany());
        expect(e.getStatus()).toBe(422);
        expect(h.storage.copiedTo).toHaveLength(2);
        for (const key of h.storage.copiedTo) expect(h.storage.objects.has(key)).toBe(true);
      });

      it("keeps the objects, logging only, when the existence probe itself fails", async () => {
        h.store.failAtHook = "after";
        const original = h.repository.findPage;
        h.repository.findPage = async (...args: unknown[]) => {
          // the lookups before the transaction resolve; the probe after the rollback throws
          if (h.trace.events.includes("tx:rollback")) throw new Error("db down");
          return original(...args);
        };
        const e = await rejection(copyToCompany());
        expect(bodyOf(e).code).toBe("KB_LIMIT_EXCEEDED");
        expect(h.storage.copiedTo.every((key) => h.storage.objects.has(key))).toBe(true);
      });
    });
  });

  describe("in flight", () => {
    it("allows one copy per caller at a time (429 concurrent_writes)", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const original = h.rates.consume.getMockImplementation()!;
      h.rates.consume.mockImplementationOnce(async () => {
        await gate;
      });
      void original;
      const first = copyToCompany();
      await Promise.resolve();
      await new Promise((r) => setImmediate(r));
      const second = await rejection(copyToCompany());
      expect(second.getStatus()).toBe(429);
      expect(bodyOf(second)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "concurrent_writes" } });
      release();
      await first;
      // another caller is not held back
      await expect(h.copy.copy(principal(WRITER, { userId: "u2" }), buildSourceContext({ user: { userId: "u2", tenantId: TENANT, teamIds: [] } }), SOURCE, { space: COMPANY_SPACE })).resolves.toBeDefined();
    });
  });
});

describe("registries", () => {
  it("lists the rule and limit names of capture and copy", () => {
    expect(KB_RULE_NAME_LIST).toEqual(expect.arrayContaining(["attachment.copy_unavailable", "attachment.copy_unsupported_reference"]));
    expect(KB_LIMIT_NAME_LIST).toEqual(expect.arrayContaining(["children_per_parent", "attachments_per_page", "concurrent_writes"]));
  });
});
