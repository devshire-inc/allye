import { HttpException } from "@nestjs/common";
import { validateContent } from "../../../../modules/kb/content-guard/content-guard.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { KbRateLimiter } from "../../../../modules/kb/limits/kb-rate-limiter.js";
import { contentSha256 } from "../../../../modules/kb/pages/content-hash.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbSaveEvent } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal, KbSpaceDescriptor } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbVersionsService } from "../../../../modules/kb/versions/kb-versions.service.js";
import {
  KbRedactService,
  REDACTION_PLACEHOLDER,
  parseNeedle,
  redactText,
} from "../../../../modules/kb/versions/redact.service.js";
import { FakeVersionsRepo } from "./versions/fake-versions-repo.js";

jest.mock("../../../../modules/kb/content-guard/index.js", () => {
  const actual = jest.requireActual("../../../../modules/kb/content-guard/index.js");
  return { ...actual, validateContentIsolated: jest.fn(async () => null), splitBlocksIsolated: jest.fn() };
});

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const SECRET = "hunter2-very-secret-token";
const ADMIN = ["documentation_items:manage"];
const EDITOR = ["documentation_items:select", "documentation_items:insert", "documentation_items:update"];
const READER = ["documentation_items:select"];
const principal = (perms: string[] = ADMIN, over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1", tenantId: "t1", teamIds: [], permissions: new Set(perms), active: true, ...over,
});
const company: KbSpaceDescriptor = {
  kind: "company", tenantId: "t1", projectId: null, projectTeamId: null, projectArchived: false,
  projectDeleted: false, teamDeleted: false, ownerUserId: null, orphanedAt: null, deletedAt: null,
};
const web = buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: [] } });
const T0 = Date.parse("2026-10-11T10:00:00Z");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const codeOf = (e: any) => e.getResponse().code as string;

describe("KbRedactService (AC-25, D-125)", () => {
  let repo: FakeVersionsRepo;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pagesRepo: Record<string, any>;
  let service: KbRedactService;
  let versionsService: KbVersionsService;
  let descriptor: KbSpaceDescriptor;
  let hookEvents: KbSaveEvent[];
  let events: Array<Record<string, unknown>>;
  let order: string[];
  let chunkDeletes: number;
  let subtreeDeletes: number;
  let revisionLogDeletes: number;
  let incomplete: boolean;
  let prepare: jest.Mock;
  let copies: Array<{ id: string; shortId: string }>;
  let rates: KbRateLimiter;
  let logged: unknown[];
  const tx = {
    $executeRaw: jest.fn(async (q?: { strings?: readonly string[]; sql?: string }) => {
      if (String(q?.strings?.join("?") ?? q?.sql ?? "").includes("WITH RECURSIVE subtree")) order?.push("markSubtreeDirty");
      return 1;
    }),
    $queryRaw: jest.fn(async () => []),
  };

  const row = (version: number, title: string, contentMd: string, over: Record<string, unknown> = {}) => {
    repo.versions.push({
      id: `v${version}`, tenantId: "t1", pageId: PAGE_ID, version, title, contentMd, source: "human", actorId: "u1",
      actorClient: null, missionRef: null, startedAt: T0 + version * 1000, lastSaveAt: T0 + version * 1000,
      closedAt: T0 + version * 1000, restoredFrom: null, redactedAt: null, ...over,
    } as never);
  };

  const build = (pageOver: Record<string, unknown> = {}) => {
    repo.pages.clear();
    repo.seedPage({
      id: PAGE_ID, version: 3, revision: 5, title: "Runbook", contentMd: `token ${SECRET} end\n`, ...pageOver,
    });
  };

  beforeEach(() => {
    order = [];
    events = [];
    hookEvents = [];
    chunkDeletes = 0;
    subtreeDeletes = 0;
    revisionLogDeletes = 0;
    incomplete = false;
    copies = [];
    logged = [];
    descriptor = { ...company };
    repo = new FakeVersionsRepo();
    build();
    row(1, "Old title", `first ${SECRET}\n`);
    row(2, "Runbook", `second ${SECRET} and ${SECRET}\n`);
    row(3, "Runbook", `token ${SECRET} end\n`, { closedAt: null });
    repo.revisions.push(
      { pageId: PAGE_ID, revision: 4, contentSha256: contentSha256(`second ${SECRET} and ${SECRET}\n`) },
      { pageId: PAGE_ID, revision: 5, contentSha256: contentSha256(`token ${SECRET} end\n`) },
    );

    const lock = repo.lockPage;
    repo.lockPage = jest.fn(async (...a: Parameters<typeof lock>) => {
      order.push("lockPage");
      return lock(...a);
    }) as never;
    (repo as unknown as { redactVersionRows: jest.Mock }).redactVersionRows = jest.fn(
      async (_tx: unknown, a: { pageId: string; needle: string; replacement: string }) => {
        order.push("redactVersionRows");
        const ids: string[] = [];
        for (const v of repo.versions) {
          if (v.pageId !== a.pageId || v.closedAt === null) continue;
          if (!v.contentMd.includes(a.needle) && !v.title.includes(a.needle)) continue;
          v.contentMd = v.contentMd.split(a.needle).join(a.replacement);
          v.title = v.title.split(a.needle).join(a.replacement);
          v.redactedAt = Math.max(repo.clock, (v.redactedAt ?? 0) + 1);
          ids.push(v.id);
        }
        return { ids, complete: !incomplete };
      },
    );
    (repo as unknown as { client: unknown }).client = { __client: true };

    pagesRepo = {
      client: {},
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) => {
        const p = repo.pages.get(PAGE_ID)!;
        if (by.id !== PAGE_ID && by.shortId !== SHORT) return null;
        return {
          page: {
            id: PAGE_ID, tenantId: "t1", spaceId: SPACE_ID, parentId: null, position: "a0", shortId: SHORT,
            title: p.title, contentMd: p.contentMd, version: p.version, revision: p.revision, deletedAt: p.deletedAt,
            createdBy: "u1", createdAt: new Date(), updatedBy: "u1", updatedAt: new Date(),
          },
          space: { id: SPACE_ID, projectKey: null, projectName: null, descriptor },
        };
      }),
      findSpaceById: jest.fn(async () => ({ id: SPACE_ID, projectKey: null, projectName: null, descriptor })),
      setLockTimeout: jest.fn(async () => undefined),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => {
        order.push("tx");
        return fn(tx);
      }),
      insertEvent: jest.fn(async (_tx: unknown, e: Record<string, unknown>) => {
        order.push("event");
        events.push(e);
      }),
    };
    const redactRepo = {
      deleteRevisionLog: jest.fn(async (_tx: unknown, _t: string, pageId: string) => {
        order.push("deleteRevisionLog");
        revisionLogDeletes += 1;
        repo.revisions = repo.revisions.filter((r) => r.pageId !== pageId);
        return 2;
      }),
      deleteChunks: jest.fn(async () => {
        order.push("deleteChunks");
        chunkDeletes += 1;
        return 3;
      }),
      listReadableCopies: jest.fn(async () => copies),
      setStatementTimeout: jest.fn(async (_tx: unknown, ms: number) => {
        order.push(`statementTimeout:${ms}`);
      }),
      deleteSubtreeChunks: jest.fn(async () => {
        order.push("deleteSubtreeChunks");
        subtreeDeletes += 1;
        return 5;
      }),
    };
    prepare = jest.fn(async (author: KbPrincipal) => {
      order.push("prepare");
      return { pageIds: [], specIds: [], author };
    });
    const hooks = new KbSaveHookRegistry();
    hooks.register({
      name: "recorder",
      run: async (_tx, event) => {
        order.push(`hook:${event.kind}`);
        hookEvents.push(event);
      },
    });
    const resolver = new KbPageResolver(pagesRepo as never);
    versionsService = new KbVersionsService(
      repo as never, pagesRepo as never, resolver, hooks, { withMissionRef: async (s: unknown) => s } as never,
      undefined, { prepare } as never,
    );
    rates = new KbRateLimiter();
    const consume = rates.consume.bind(rates);
    jest.spyOn(rates, "consume").mockImplementation(async (...a: Parameters<typeof consume>) => {
      order.push(`rate:${String(a[1])}:${(a[2] as { weight?: number } | undefined)?.weight}`);
      return consume(...a);
    });
    service = new KbRedactService(
      repo as never, versionsService, pagesRepo as never, resolver, redactRepo as never, { prepare } as never, rates,
    );
    for (const m of ["logInfo", "logError", "logWarn", "logDebug"] as const) {
      jest.spyOn(LoggerService, m).mockImplementation(((...a: unknown[]) => {
        logged.push(a);
      }) as never);
    }
  });

  afterEach(() => jest.restoreAllMocks());

  const run = (text: unknown = SECRET, p: KbPrincipal = principal()) => service.redact(p, web, PAGE_ID, { text });
  const everything = () =>
    JSON.stringify({ logged, events, hooks: hookEvents.map((e) => ({ ...e, source: undefined })), order, calls: repo.calls });

  describe("replacement across the page and every version", () => {
    it("redacts title and content of the page and of every version, bumps the revision and records its hash", async () => {
      const result = await run();
      expect(result).toEqual({ versions_changed: 3, page_changed: true, copies: [] });
      const rows = repo.versions.map((v) => ({ v: v.version, t: v.title, c: v.contentMd }));
      for (const r of rows) {
        expect(r.c).not.toContain(SECRET);
        expect(r.t).not.toContain(SECRET);
      }
      expect(rows[0].c).toBe(`first ${REDACTION_PLACEHOLDER}\n`);
      expect(rows[1].c).toBe(`second ${REDACTION_PLACEHOLDER} and ${REDACTION_PLACEHOLDER}\n`);
      const page = repo.pages.get(PAGE_ID)!;
      expect(page.contentMd).toBe(`token ${REDACTION_PLACEHOLDER} end\n`);
      expect(page.revision).toBe(6);
      expect(page.version).toBe(3);
      // the open row held the current text: it is closed, redacted and still the latest version
      expect(repo.versions[2].closedAt).not.toBeNull();
      expect(repo.versions[2].contentMd).toBe(page.contentMd);
    });

    it("sets a new redacted_at on each changed row and leaves unchanged rows alone", async () => {
      row(4, "Clean", "no secret here\n");
      repo.pages.get(PAGE_ID)!.version = 4;
      await run();
      expect(repo.versions.filter((v) => v.redactedAt !== null).map((v) => v.version)).toEqual([1, 2, 3]);
      expect(repo.versions.find((v) => v.version === 4)!.redactedAt).toBeNull();
    });

    it("replaces the needle in a title and bumps the revision for a title-only change", async () => {
      build({ title: `Notes ${SECRET}`, contentMd: "clean\n", version: 1, revision: 2 });
      repo.versions = [];
      row(1, `Notes ${SECRET}`, "clean\n", { closedAt: null });
      repo.revisions = [];
      const result = await run();
      expect(result).toMatchObject({ versions_changed: 1, page_changed: true });
      expect(repo.pages.get(PAGE_ID)!.title).toBe(`Notes ${REDACTION_PLACEHOLDER}`);
      expect(repo.pages.get(PAGE_ID)!.revision).toBe(3);
      expect(hookEvents[0].links).toBeDefined();
    });

    it("title change: deletes the chunks of the whole live subtree and marks it dirty; content-only change keeps page-only deletion", async () => {
      build({ title: `Notes ${SECRET}`, contentMd: "clean\n", version: 1, revision: 2 });
      repo.versions = [];
      row(1, `Notes ${SECRET}`, "clean\n", { closedAt: null });
      tx.$executeRaw.mockClear();
      await run();
      expect(subtreeDeletes).toBe(1);
      expect(chunkDeletes).toBe(0);
      const sql = tx.$executeRaw.mock.calls.map((c) => String((c as unknown as [{ sql?: string; strings?: string[] }])[0]?.strings?.join("?") ?? (c as unknown as [{ sql?: string }])[0]?.sql ?? ""));
      expect(sql.some((s) => s.includes("WITH RECURSIVE subtree"))).toBe(true); // markSubtreeDirty

      build();
      row(1, "Runbook", `x ${SECRET}\n`);
      subtreeDeletes = 0;
      chunkDeletes = 0;
      await run();
      expect(subtreeDeletes).toBe(0);
      expect(chunkDeletes).toBe(1);
    });

    it("title change: the subtree is marked dirty BEFORE its chunks are deleted (descendant row locks first)", async () => {
      build({ title: `Notes ${SECRET}`, contentMd: "clean\n", version: 1, revision: 2 });
      repo.versions = [];
      row(1, `Notes ${SECRET}`, "clean\n", { closedAt: null });
      await run();
      expect(order).toContain("markSubtreeDirty");
      expect(order.indexOf("markSubtreeDirty")).toBeLessThan(order.indexOf("deleteSubtreeChunks"));
    });

    it("sets a 25 s statement_timeout in the transaction before any lock or write", async () => {
      await run();
      const at = (s: string) => order.indexOf(s);
      expect(at("statementTimeout:25000")).toBeGreaterThan(at("tx"));
      expect(at("statementTimeout:25000")).toBeLessThan(at("lockPage"));
    });

    it("a statement-timeout cancel (57014) answers the content-free 429 contention", async () => {
      repo.failNext.push({ code: "57014" });
      const e = await run().catch((x) => x);
      expect(e.getStatus()).toBe(429);
      expect(e.getResponse().details.limit).toBe("space_write_contention");
    });

    // A deadlock (40P01) is retried by runWrite first and only then reaches the same mapping.
    it.each([["55P03"]])("a lock timeout (%s) answers the content-free 429 contention", async (code) => {
      repo.failNext.push({ code });
      const e = await run().catch((x) => x);
      expect(e.getStatus()).toBe(429);
      expect(e.getResponse().details.limit).toBe("space_write_contention");
    });

    it("redacting a whole link target leaves a page the guard still accepts and links no navigable target", async () => {
      const url = "https://host.example/very/secret-path";
      const md = `See [doc](${url}) and ![i](${url}).\n`;
      build({ contentMd: md });
      repo.versions = [];
      row(1, "Runbook", md, { closedAt: null });
      await run(url);
      const redacted = repo.pages.get(PAGE_ID)!.contentMd;
      expect(redacted).toBe(`See [doc](${REDACTION_PLACEHOLDER}) and ![i](${REDACTION_PLACEHOLDER}).\n`);
      expect(validateContent(redacted)).toBeNull();
      expect(prepare.mock.calls[0][1]).toBe(redacted);
    });

    it("answers zeros and writes nothing when the string is nowhere", async () => {
      const result = await run("absent-string-123");
      expect(result).toEqual({ versions_changed: 0, page_changed: false, copies: [] });
      expect(order).not.toContain("deleteRevisionLog");
      expect(order).not.toContain("event");
      expect(chunkDeletes).toBe(0);
      expect(repo.pages.get(PAGE_ID)!.revision).toBe(5);
      expect(repo.versions[2].closedAt).toBeNull();
      expect(repo.revisions).toHaveLength(2);
    });

    it("redacts history only (page clean) without a revision bump, still clearing the log and the chunks", async () => {
      build({ contentMd: "clean now\n", title: "Runbook", revision: 7 });
      repo.versions[2].contentMd = "clean now\n";
      await run();
      expect(result_page().revision).toBe(7);
      expect(hookEvents).toEqual([]);
      expect(repo.versions[0].contentMd).not.toContain(SECRET);
      expect(revisionLogDeletes).toBe(1);
      expect(chunkDeletes).toBe(1);
      expect(events).toHaveLength(1);
      expect(repo.revisions).toEqual([]);
      function result_page() {
        return repo.pages.get(PAGE_ID)!;
      }
    });
  });

  describe("locks, links and ordering", () => {
    it("prepares the links OUTSIDE the transaction, then locks the page BEFORE touching version rows", async () => {
      await run();
      const at = (s: string) => order.indexOf(s);
      expect(at("prepare")).toBeGreaterThanOrEqual(0);
      expect(at("prepare")).toBeLessThan(at("tx"));
      expect(at("tx")).toBeLessThan(at("lockPage"));
      expect(at("lockPage")).toBeLessThan(at("redactVersionRows"));
      expect(at("redactVersionRows")).toBeLessThan(at("deleteRevisionLog"));
      expect(at("deleteRevisionLog")).toBeLessThan(at("hook:redact"));
      expect(at("hook:redact")).toBeLessThan(at("deleteChunks"));
      expect(at("deleteChunks")).toBeLessThan(at("event"));
      // no space-tree lock is taken: the redaction changes no tree field
      expect(pagesRepo.lockSpaceTree).toBeUndefined();
    });

    it("passes the targets of the REDACTED text as the links of the redact event, kind redact, no content in the event row", async () => {
      await run();
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(prepare.mock.calls[0][1]).toBe(`token ${REDACTION_PLACEHOLDER} end\n`);
      expect(hookEvents).toHaveLength(1);
      expect(hookEvents[0]).toMatchObject({ kind: "redact", pageId: PAGE_ID, revision: 6, sessionClosed: true });
      expect(hookEvents[0].links).toMatchObject({ pageIds: [], specIds: [] });
      expect(hookEvents[0].contentMd).not.toContain(SECRET);
      expect(events).toEqual([
        expect.objectContaining({ type: "redacted", pageId: PAGE_ID, actorId: "u1", source: "human", version: 3 }),
      ]);
      expect(Object.keys(events[0]).sort()).toEqual(["actorId", "id", "pageId", "source", "tenantId", "toParentId", "type", "version"]);
    });

    it("replaces the revision log: no hash of the old content survives, the new revision's hash is logged", async () => {
      await run();
      expect(repo.revisions).toEqual([
        { pageId: PAGE_ID, revision: 6, contentSha256: contentSha256(`token ${REDACTION_PLACEHOLDER} end\n`) },
      ]);
    });

    it("redoes the decision once when the page moved between the read and the lock", async () => {
      let moved = false;
      prepare.mockImplementation(async (author: KbPrincipal) => {
        order.push("prepare");
        if (!moved) {
          moved = true;
          const p = repo.pages.get(PAGE_ID)!;
          p.contentMd = `${p.contentMd}more ${SECRET}\n`;
          p.revision += 1;
          repo.versions[2].contentMd = p.contentMd;
        }
        return { pageIds: [], specIds: [], author };
      });
      const result = await run();
      expect(result.page_changed).toBe(true);
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(prepare.mock.calls[1][1]).toBe(`token ${REDACTION_PLACEHOLDER} end\nmore ${REDACTION_PLACEHOLDER}\n`);
      expect(repo.pages.get(PAGE_ID)!.contentMd).not.toContain(SECRET);
      // the first lock found a moved page: nothing was written in that round
      expect(order.filter((s) => s === "deleteRevisionLog")).toHaveLength(1);
    });

    it("answers a content-free 429 when the page keeps moving", async () => {
      prepare.mockImplementation(async (author: KbPrincipal) => {
        const p = repo.pages.get(PAGE_ID)!;
        p.revision += 1;
        return { pageIds: [], specIds: [], author };
      });
      const e = await run().catch((x) => x);
      expect(e).toBeInstanceOf(HttpException);
      expect(e.getStatus()).toBe(429);
      expect(e.getResponse().details.limit).toBe("space_write_contention");
      expect(JSON.stringify(e.getResponse())).not.toContain(SECRET);
      expect(order).not.toContain("deleteRevisionLog");
    });

    it("treats complete:false of the version primitive as a failure: 422, no revision, no event, no log change", async () => {
      incomplete = true;
      const e = await run().catch((x) => x);
      expect(e.getStatus()).toBe(422);
      expect(codeOf(e)).toBe("KB_LIMIT_EXCEEDED");
      expect(e.getResponse().details.limit).toBe("content_complexity");
      expect(order).not.toContain("deleteRevisionLog");
      expect(order).not.toContain("hook:redact");
      expect(order).not.toContain("event");
      expect(repo.pages.get(PAGE_ID)!.revision).toBe(5);
      expect(JSON.stringify(e.getResponse())).not.toContain(SECRET);
    });

    it("fails before any write when the page text itself cannot be cleaned within the bounded passes", async () => {
      const needle = `█${"b".repeat(7)}`;
      build({ contentMd: `${needle}${"b".repeat(7 * 8)}\n` });
      const e = await run(needle).catch((x) => x);
      expect(codeOf(e)).toBe("KB_LIMIT_EXCEEDED");
      expect(order).not.toContain("tx");
    });
  });

  describe("authorization order (D-04) and rates", () => {
    it("404 for an unreadable or unknown page, whatever the string", async () => {
      const stranger = principal(ADMIN, { tenantId: "t2" });
      expect(codeOf(await service.redact(stranger, web, PAGE_ID, { text: "x" }).catch((x) => x))).toBe("KB_NOT_FOUND");
      expect(codeOf(await service.redact(principal([]), web, PAGE_ID, { text: "x" }).catch((x) => x))).toBe("KB_NOT_FOUND");
      expect(codeOf(await service.redact(principal(), web, "nope", { text: "x" }).catch((x) => x))).toBe("KB_NOT_FOUND");
    });

    it("403 for a reader and for an editor without delete, before the rate and before the string is judged", async () => {
      for (const perms of [READER, EDITOR]) {
        const e = await run("short", principal(perms)).catch((x) => x);
        expect(e.getStatus()).toBe(403);
        expect(codeOf(e)).toBe("KB_FORBIDDEN");
      }
      expect(order.filter((s) => s.startsWith("rate:"))).toEqual([]);
      expect(order).not.toContain("tx");
    });

    it("charges the deletes bucket (weight 2) after authorization and before any lock or pool work", async () => {
      await run();
      const at = (s: string) => order.indexOf(s);
      expect(at("rate:deletes:2")).toBeGreaterThanOrEqual(0);
      expect(at("rate:deletes:2")).toBeLessThan(at("prepare"));
      expect(at("rate:deletes:2")).toBeLessThan(at("lockPage"));
    });

    it("validates the string AFTER authorization: 422 KB_INVALID_CONTENT, never echoing it", async () => {
      const bad: unknown[] = [
        undefined, 12345, null, "short", "x".repeat(1001), `${"a".repeat(8)}\u0000`, " ".repeat(10), `abcdefgh${REDACTION_PLACEHOLDER}`, "\ud800".repeat(9),
      ];
      for (const text of bad) {
        const e = await service.redact(principal(), web, PAGE_ID, { text }).catch((x) => x);
        expect(e.getStatus()).toBe(422);
        expect(codeOf(e)).toBe("KB_INVALID_CONTENT");
        expect(JSON.stringify(e.getResponse())).not.toContain("aaaaaaaa");
      }
      expect(order).not.toContain("tx");
    });

    it("accepts exactly 8 and exactly 1,000 code points (astral characters count once)", () => {
      expect(parseNeedle("abcdefgh")).toBe("abcdefgh");
      expect(parseNeedle("a".repeat(1000))).toHaveLength(1000);
      expect(parseNeedle("\u{1F600}".repeat(8))).toHaveLength(16);
      expect(() => parseNeedle("\u{1F600}".repeat(7))).toThrow();
      expect(() => parseNeedle("a".repeat(1001))).toThrow();
    });

    it("lets the owner of a personal space redact and refuses an archived project (writes are refused there)", async () => {
      descriptor = { ...company, kind: "personal", ownerUserId: "u1" };
      expect((await run(SECRET, principal([]))).page_changed).toBe(true);

      build();
      descriptor = {
        ...company, kind: "project", projectId: "p1", projectTeamId: "team-1", projectArchived: true,
      };
      const e = await run(SECRET, principal(ADMIN.concat(["projects:manage"]), { teamIds: ["team-1"] })).catch((x) => x);
      expect(e.getStatus()).toBe(403);
    });

    it("redacts a trashed page for a caller who can delete, and hides it from one who cannot write", async () => {
      repo.pages.get(PAGE_ID)!.deletedAt = new Date("2026-10-01T00:00:00Z");
      expect((await run()).page_changed).toBe(true);
      expect(hookEvents[0].kind).toBe("redact");
      build();
      repo.pages.get(PAGE_ID)!.deletedAt = new Date("2026-10-01T00:00:00Z");
      expect(codeOf(await run(SECRET, principal(READER)).catch((x) => x))).toBe("KB_NOT_FOUND");
    });

    it("re-checks the policy under the lock (the role was lost between the read and the lock)", async () => {
      pagesRepo.findSpaceById.mockImplementationOnce(async () => ({
        id: SPACE_ID, projectKey: null, projectName: null, descriptor: { ...company, deletedAt: new Date() },
      }));
      expect(codeOf(await run().catch((x) => x))).toBe("KB_NOT_FOUND");
      expect(order).not.toContain("redactVersionRows");
    });

    it("allows one redaction in flight per caller (429 concurrent_writes), then frees the slot", async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      prepare.mockImplementationOnce(async (author: KbPrincipal) => {
        await gate;
        return { pageIds: [], specIds: [], author };
      });
      const first = run();
      await new Promise((r) => setImmediate(r));
      const second = await run().catch((x) => x);
      expect(second.getStatus()).toBe(429);
      expect(second.getResponse().details.limit).toBe("concurrent_writes");
      release();
      await first;
      expect((await run("absent-string-123")).versions_changed).toBe(0);
    });
  });

  describe("copies (D-125) and the never-logged string", () => {
    it("lists the readable copies in the answer, bounded and ACL filtered by the repository", async () => {
      copies = [{ id: "c1", shortId: "s1" }, { id: "c2", shortId: "s2" }];
      const result = await run();
      expect(result.copies).toEqual([{ id: "c1", short_id: "s1" }, { id: "c2", short_id: "s2" }]);
    });

    it("never puts the string in a log line, an event, a hook event, an error or the answer", async () => {
      const ok = await run();
      for (const text of ["short", `${SECRET}\u0000`]) await run(text).catch(() => undefined);
      incomplete = true;
      build();
      const err = await run().catch((x) => x);
      await run(SECRET, principal(READER)).catch(() => undefined);
      const dump = everything() + JSON.stringify(ok) + JSON.stringify(err.getResponse()) + String(err.message);
      expect(dump).not.toContain(SECRET);
      expect(dump).not.toContain("hunter2");
      expect(logged.length).toBeGreaterThan(0);
    });
  });

  describe("restore versus redaction", () => {
    it("a restore of a version redacted first is refused (version.redacted), never resurrecting the string", async () => {
      await run();
      const e = await versionsService.restoreVersion(principal(), web, PAGE_ID, "1").catch((x) => x);
      expect(e.getStatus()).toBe(422);
      expect(e.getResponse().details.rule).toBe("version.redacted");
      expect(repo.pages.get(PAGE_ID)!.contentMd).not.toContain(SECRET);
    });
  });

  describe("redactText", () => {
    it("replaces every occurrence literally", () => {
      expect(redactText("a.b.c.d.e.f.g.h x a.b.c.d.e.f.g.h", "a.b.c.d.e.f.g.h")).toEqual({
        text: `${REDACTION_PLACEHOLDER} x ${REDACTION_PLACEHOLDER}`,
        complete: true,
      });
    });

    it("never grows a text (placeholder = minimum needle length) and reports a needle it cannot remove", () => {
      const needle = `█${"b".repeat(7)}`;
      const text = needle + "b".repeat(7 * 8);
      const out = redactText(text, needle);
      expect(out.complete).toBe(false);
      expect(out.text.length).toBeLessThanOrEqual(text.length);
    });
  });
});
