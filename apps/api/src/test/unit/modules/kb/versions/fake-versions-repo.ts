/**
 * In-memory model of KbVersionsRepository for the session engine tests: pages, version rows and the
 * revision log with the same rules as the SQL (one open row per page, idle measured from last_save_at).
 */
export interface FakeVersionRow {
  id: string;
  tenantId: string;
  pageId: string;
  version: number;
  title: string;
  contentMd: string;
  source: "human" | "agent" | "migration";
  actorId: string;
  actorClient: string | null;
  missionRef: string | null;
  startedAt: number;
  lastSaveAt: number;
  closedAt: number | null;
  restoredFrom: number | null;
  redactedAt: number | null;
}

export interface FakePage {
  id: string;
  tenantId: string;
  spaceId: string;
  title: string;
  contentMd: string;
  version: number;
  revision: number;
  deletedAt: Date | null;
  updatedBy: string;
  updatedAt: number;
}

export class FakeVersionsRepo {
  clock = Date.parse("2026-10-11T12:00:00.000Z");
  pages = new Map<string, FakePage>();
  versions: FakeVersionRow[] = [];
  revisions: Array<{ pageId: string; revision: number; contentSha256: string }> = [];
  calls: string[] = [];
  failNext: Array<{ code: string }> = [];
  private seq = 0;

  seedPage(over: Partial<FakePage> = {}): FakePage {
    const page: FakePage = {
      id: "page-1",
      tenantId: "t1",
      spaceId: "space-1",
      title: "T0",
      contentMd: "",
      version: 0,
      revision: 0,
      deletedAt: null,
      updatedBy: "u1",
      updatedAt: this.clock,
      ...over,
    };
    this.pages.set(page.id, page);
    return page;
  }

  advance(ms: number): void {
    this.clock += ms;
  }

  private maybeFail(): void {
    const next = this.failNext.shift();
    if (next) throw Object.assign(new Error("db"), { code: "P2010", meta: { code: next.code } });
  }

  lockPage = jest.fn(async (_tx: unknown, tenantId: string, pageId: string) => {
    this.calls.push("lockPage");
    this.maybeFail();
    const p = this.pages.get(pageId);
    if (!p || p.tenantId !== tenantId) return null;
    return { id: p.id, spaceId: p.spaceId, title: p.title, contentMd: p.contentMd, version: p.version, revision: p.revision, deletedAt: p.deletedAt, updatedAt: new Date(p.updatedAt) };
  });

  findOpenVersion = jest.fn(async (_tx: unknown, _tenantId: string, pageId: string) => {
    this.calls.push("findOpenVersion");
    const row = this.versions.find((v) => v.pageId === pageId && v.closedAt === null);
    if (!row) return null;
    return {
      id: row.id,
      version: row.version,
      source: row.source,
      actorId: row.actorId,
      actorClient: row.actorClient,
      missionRef: row.missionRef,
      idleMs: this.clock - row.lastSaveAt,
    };
  });

  hasOwnOpenVersion = jest.fn(
    async (_db: unknown, a: { tenantId: string; pageId: string; actorId: string; source: string }) => {
      this.calls.push("precheck");
      return this.versions.some(
        (v) => v.tenantId === a.tenantId && v.pageId === a.pageId && v.closedAt === null && v.actorId === a.actorId && v.source === a.source,
      );
    },
  );

  updateOpenVersion = jest.fn(async (_tx: unknown, id: string, title: string, contentMd: string) => {
    this.calls.push("updateOpenVersion");
    const row = this.versions.find((v) => v.id === id);
    if (!row || row.closedAt !== null) throw new Error("update of a closed row");
    row.title = title;
    row.contentMd = contentMd;
    row.lastSaveAt = this.clock;
  });

  closeVersion = jest.fn(async (_tx: unknown, id: string) => {
    this.calls.push("closeVersion");
    const row = this.versions.find((v) => v.id === id);
    if (!row || row.closedAt !== null) throw new Error("close of a closed row");
    row.closedAt = Math.min(row.lastSaveAt, this.clock);
  });

  insertVersion = jest.fn(
    async (
      _tx: unknown,
      v: {
        tenantId: string;
        pageId: string;
        version: number;
        title: string;
        contentMd: string;
        source: "human" | "agent" | "migration";
        actorId: string;
        actorClient: string | null;
        missionRef: string | null;
        closed: boolean;
        restoredFrom: number | null;
      },
    ) => {
      this.calls.push("insertVersion");
      this.maybeFail();
      if (this.versions.some((r) => r.pageId === v.pageId && r.version === v.version)) {
        throw Object.assign(new Error("dup"), { code: "P2002" });
      }
      if (!v.closed && this.versions.some((r) => r.pageId === v.pageId && r.closedAt === null)) {
        throw Object.assign(new Error("open dup"), { code: "P2002" });
      }
      this.seq += 1;
      this.versions.push({
        id: `v-${this.seq}`,
        tenantId: v.tenantId,
        pageId: v.pageId,
        version: v.version,
        title: v.title,
        contentMd: v.contentMd,
        source: v.source,
        actorId: v.actorId,
        actorClient: v.actorClient,
        missionRef: v.missionRef,
        startedAt: this.clock,
        lastSaveAt: this.clock,
        closedAt: v.closed ? this.clock : null,
        restoredFrom: v.restoredFrom,
        redactedAt: null,
      });
    },
  );

  updatePage = jest.fn(
    async (_tx: unknown, a: { tenantId: string; pageId: string; title: string; contentMd: string; version: number; actorId: string }) => {
      this.calls.push("updatePage");
      const p = this.pages.get(a.pageId)!;
      p.title = a.title;
      p.contentMd = a.contentMd;
      p.version = a.version;
      p.revision += 1;
      p.updatedBy = a.actorId;
      p.updatedAt = this.clock;
      return { version: p.version, revision: p.revision, updatedAt: new Date(this.clock) };
    },
  );

  insertRevision = jest.fn(async (_tx: unknown, r: { pageId: string; revision: number; contentSha256: string }) => {
    this.calls.push("insertRevision");
    this.revisions.push({ pageId: r.pageId, revision: r.revision, contentSha256: r.contentSha256 });
  });

  findRevisionSha = jest.fn(async (_db: unknown, _tenantId: string, pageId: string, revision: number) => {
    this.calls.push("findRevisionSha");
    return this.revisions.find((r) => r.pageId === pageId && r.revision === revision)?.contentSha256 ?? null;
  });

  pruneRevisions = jest.fn(async (_tx: unknown, pageId: string, keep: number) => {
    this.calls.push("pruneRevisions");
    const mine = this.revisions.filter((r) => r.pageId === pageId).sort((a, b) => b.revision - a.revision);
    const drop = new Set(mine.slice(keep).map((r) => r.revision));
    this.revisions = this.revisions.filter((r) => r.pageId !== pageId || !drop.has(r.revision));
  });

  findVersionRow = jest.fn(async (_db: unknown, tenantId: string, pageId: string, version: number) => {
    const row = this.versions.find((v) => v.tenantId === tenantId && v.pageId === pageId && v.version === version);
    return row
      ? {
          ...row,
          startedAt: new Date(row.startedAt),
          lastSaveAt: new Date(row.lastSaveAt),
          closedAt: row.closedAt === null ? null : new Date(row.closedAt),
          redactedAt: row.redactedAt === null ? null : new Date(row.redactedAt),
        }
      : null;
  });

  versionExists = jest.fn(async (_tx: unknown, pageId: string, version: number) =>
    this.versions.some((v) => v.pageId === pageId && v.version === version),
  );

  timestampsInPast = jest.fn(async (_tx: unknown, dates: Date[]) => dates.every((d) => d.getTime() <= this.clock));

  insertImportedVersion = jest.fn(async (_tx: unknown, v: Record<string, unknown> & { pageId: string; version: number }) => {
    this.calls.push("insertImportedVersion");
    this.seq += 1;
    this.versions.push({
      id: `v-${this.seq}`,
      tenantId: v.tenantId as string,
      pageId: v.pageId,
      version: v.version,
      title: v.title as string,
      contentMd: v.contentMd as string,
      source: "migration",
      actorId: v.actorId as string,
      actorClient: null,
      missionRef: null,
      startedAt: (v.startedAt as Date).getTime(),
      lastSaveAt: (v.lastSaveAt as Date).getTime(),
      closedAt: (v.closedAt as Date).getTime(),
      restoredFrom: null,
      redactedAt: null,
    });
  });

  get latest(): FakeVersionRow | undefined {
    return [...this.versions].sort((a, b) => b.version - a.version)[0];
  }
}
