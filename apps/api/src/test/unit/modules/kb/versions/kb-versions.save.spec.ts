import { HttpException } from "@nestjs/common";
import { linkTargetsStub } from "../links/link-targets-stub.js";
import * as guard from "../../../../../modules/kb/content-guard/index.js";
import { KbContentValidationGate } from "../../../../../modules/kb/content/content-validation-gate.js";
import { buildSourceContext } from "../../../../../modules/kb/context/source-context.js";
import { KB_LIMITS } from "../../../../../modules/kb/limits/kb-limits.js";
import { contentSha256 } from "../../../../../modules/kb/pages/content-hash.js";
import { KbPageResolver } from "../../../../../modules/kb/pages/kb-page-resolver.js";
import { KbSaveHookRegistry } from "../../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";
import { KbVersionsService } from "../../../../../modules/kb/versions/kb-versions.service.js";
import { assertMatchesExample } from "../contract-examples.source.js";
import { FakeVersionsRepo } from "./fake-versions-repo.js";

jest.mock("../../../../../modules/kb/content-guard/index.js", () => {
  const actual = jest.requireActual("../../../../../modules/kb/content-guard/index.js");
  return { ...actual, validateContentIsolated: jest.fn(async () => null), splitBlocksIsolated: jest.fn(), __realParse: actual.parseMarkdown };
});
const syncSplit = async (md: string) => ({
  blocks: (guard as unknown as { __realParse: (m: string) => Array<{ type: string; start: number; end: number }> })
    .__realParse(md)
    .map((b) => ({ type: b.type, start: b.start, end: b.end })),
});
const validateIsolated = guard.validateContentIsolated as jest.Mock;
const splitIsolated = guard.splitBlocksIsolated as unknown as jest.Mock;

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const RW = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
const principal = (perms: string[] = RW, userId = "u1"): KbPrincipal => ({
  userId, tenantId: "t1", teamIds: [], permissions: new Set(perms), active: true,
});
const descriptor = {
  kind: "company" as const, tenantId: "t1", projectId: null, projectTeamId: null, projectArchived: false,
  projectDeleted: false, teamDeleted: false, ownerUserId: null, orphanedAt: null, deletedAt: null,
};
const space = { id: SPACE_ID, projectKey: null, projectName: null, descriptor };
const web = buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: [] } });
const agent = buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: [], isMcpDelegation: true, clientId: "claude-code" } });
const doc = (...blocks: string[]) => `${blocks.join("\n\n")}\n`;

const [AL, BR, CH, DE] = ["alpha", "bravo", "charlie", "delta"];
const BASE = doc(AL, BR, CH, DE); // revision 3
const CURRENT = doc(AL, BR, CH, `${DE} v2`); // revision 5, saved by someone else after BASE

describe("KbVersionsService.savePage (revision log, block merge, BR-05, BR-16, AC-11 to AC-16, AC-60)", () => {
  let repo: FakeVersionsRepo;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pagesRepo: Record<string, any>;
  let service: KbVersionsService;
  let hooks: KbSaveHookRegistry;
  let hookRun: jest.SpyInstance;
  let gate: KbContentValidationGate;
  let events: string[];
  const tx = { $executeRaw: jest.fn(async () => 1) };

  const build = () => {
    service = new KbVersionsService(
      repo as never,
      pagesRepo as never,
      new KbPageResolver(pagesRepo as never),
      hooks,
      { withMissionRef: async (s: unknown) => s } as never,
      gate, linkTargetsStub,
    );
  };

  beforeEach(() => {
    events = [];
    repo = new FakeVersionsRepo();
    repo.seedPage({ id: PAGE_ID, version: 3, revision: 5, title: "Title", contentMd: CURRENT });
    repo.revisions.push(
      { pageId: PAGE_ID, revision: 3, contentSha256: contentSha256(BASE) },
      { pageId: PAGE_ID, revision: 4, contentSha256: contentSha256(doc(AL, BR, CH, `${DE} v1`)) },
      { pageId: PAGE_ID, revision: 5, contentSha256: contentSha256(CURRENT) },
    );
    (repo as unknown as { client: unknown }).client = { __client: true };
    pagesRepo = {
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) => {
        const p = repo.pages.get(PAGE_ID)!;
        return by.id === PAGE_ID || by.shortId === SHORT
          ? {
              page: {
                id: PAGE_ID, tenantId: "t1", spaceId: SPACE_ID, parentId: null, position: "a0", shortId: SHORT,
                title: p.title, contentMd: p.contentMd, version: p.version, revision: p.revision, deletedAt: p.deletedAt,
                createdBy: "u1", createdAt: new Date(), updatedBy: "u1", updatedAt: new Date(),
              },
              space,
            }
          : null;
      }),
      findSpaceById: jest.fn(async () => space),
      setLockTimeout: jest.fn(async () => undefined),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => {
        events.push("tx:start");
        try {
          return await fn(tx);
        } finally {
          events.push("tx:end");
        }
      }),
      client: { __client: true },
    };
    hooks = new KbSaveHookRegistry();
    hookRun = jest.spyOn(hooks, "run").mockResolvedValue(undefined);
    gate = new KbContentValidationGate();
    build();
    validateIsolated.mockReset().mockImplementation(async () => {
      events.push("pool:validate");
      return null;
    });
    splitIsolated.mockReset().mockImplementation(async (md: string) => {
      events.push("pool:split");
      return syncSplit(md);
    });
  });

  const save = (body: Record<string, unknown>, who: KbPrincipal = principal(), source = web) =>
    service.savePage(who, source, PAGE_ID, body);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fails = async (p: Promise<unknown>): Promise<any> => {
    const e: any = await p.catch((x) => x);
    expect(e).toBeInstanceOf(HttpException);
    return e;
  };
  const body = (e: HttpException) => e.getResponse() as { code: string; message: string; details?: Record<string, unknown> };
  const nothingWritten = () => {
    expect(repo.updatePage).not.toHaveBeenCalled();
    expect(repo.insertVersion).not.toHaveBeenCalled();
    expect(repo.insertRevision).not.toHaveBeenCalled();
  };
  /** Moves the page between the read and the lock (the next lockPage call sees `content` at `revision`). */
  const moveBeforeLock = (content: string, revision: number, title?: string) => {
    const lock = repo.lockPage.getMockImplementation()!;
    repo.lockPage.mockImplementationOnce(async (...args: [unknown, string, string]) => {
      const p = repo.pages.get(PAGE_ID)!;
      p.contentMd = content;
      p.revision = revision;
      if (title !== undefined) p.title = title;
      repo.revisions.push({ pageId: PAGE_ID, revision, contentSha256: contentSha256(content) });
      return lock(...args);
    });
  };

  describe("a save of the current revision", () => {
    it("overwrites, writes version and revision-log row in the same transaction and returns the mutation shape", async () => {
      const result = await save({ base_revision: 5, title: "New", content_md: doc(AL, "zulu") });
      expect(result).toMatchObject({ id: PAGE_ID, revision: 6, version: 4 });
      expect(result).not.toHaveProperty("merged");
      expect(repo.pages.get(PAGE_ID)).toMatchObject({ title: "New", contentMd: doc(AL, "zulu"), revision: 6 });
      expect(repo.revisions.find((r) => r.revision === 6)).toEqual({
        pageId: PAGE_ID, revision: 6, contentSha256: contentSha256(doc(AL, "zulu")),
      });
      expect(hookRun).toHaveBeenCalledWith(tx, expect.objectContaining({ kind: "save", revision: 6, contentMd: doc(AL, "zulu") }));
      assertMatchesExample("KbMutationResult", result);
    });

    it("a title-only save keeps the content", async () => {
      await save({ base_revision: 5, title: "Only title" });
      expect(repo.pages.get(PAGE_ID)).toMatchObject({ title: "Only title", contentMd: CURRENT, revision: 6 });
    });

    it("validates the content with the isolated guard before writing", async () => {
      validateIsolated.mockResolvedValueOnce({ rule: "content.html_block" });
      const e = await fails(save({ base_revision: 5, content_md: "<div>x</div>" }));
      expect(body(e)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "content.html_block" } });
      nothingWritten();
    });
  });

  describe("a stale save (AC-11 to AC-15)", () => {
    it("merges a stale save that touches different blocks, in the saver's session, and answers merged: true", async () => {
      const result = await save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) });
      expect(result).toMatchObject({ id: PAGE_ID, revision: 6, merged: true });
      expect(repo.pages.get(PAGE_ID)!.contentMd).toBe(doc(`${AL} v1`, BR, CH, `${DE} v2`));
      expect(repo.latest).toMatchObject({ actorId: "u1", source: "human", contentMd: doc(`${AL} v1`, BR, CH, `${DE} v2`) });
      expect(repo.revisions.find((r) => r.revision === 6)!.contentSha256).toBe(contentSha256(doc(`${AL} v1`, BR, CH, `${DE} v2`)));
      assertMatchesExample("KbMergeResult", result);
    });

    it("splits only in the isolated pool and runs the content guard on the MERGED text", async () => {
      await save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) });
      expect(splitIsolated).toHaveBeenCalled();
      expect(validateIsolated).toHaveBeenCalledTimes(1);
      expect(validateIsolated).toHaveBeenCalledWith(doc(`${AL} v1`, BR, CH, `${DE} v2`));
    });

    it("a guard violation on the merged text is KB_INVALID_CONTENT and nothing is saved", async () => {
      validateIsolated.mockResolvedValueOnce({ rule: "content.unused_reference" });
      const e = await fails(save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) }));
      expect(body(e)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "content.unused_reference" } });
      nothingWritten();
    });

    it("answers KB_BLOCK_CONFLICT with the conflicts, the current content and revision, and saves nothing (AC-12)", async () => {
      const e = await fails(save({ base_revision: 3, base_md: BASE, content_md: doc(AL, BR, CH, `${DE} mine`) }));
      expect(e.getStatus()).toBe(409);
      expect(body(e)).toMatchObject({
        code: "KB_BLOCK_CONFLICT",
        details: {
          revision: 5,
          content_md: CURRENT,
          content_sha256: contentSha256(CURRENT),
          conflicts: [{ base_index: 3, mine: `${DE} mine\n`, theirs: `${DE} v2\n`, kind: "both_changed" }],
        },
      });
      assertMatchesExample("KB_BLOCK_CONFLICT", body(e));
      nothingWritten();
    });

    it("a stale save without base_md is KB_STALE_REVISION with the current content and revision (AC-15)", async () => {
      const e = await fails(save({ base_revision: 3, content_md: "mine" }));
      expect(e.getStatus()).toBe(409);
      expect(body(e)).toMatchObject({
        code: "KB_STALE_REVISION",
        details: { revision: 5, content_md: CURRENT, content_sha256: contentSha256(CURRENT) },
      });
      assertMatchesExample("KB_STALE_REVISION", body(e));
      nothingWritten();
    });

    it("a base_md that does not hash to the log entry of base_revision is KB_STALE_REVISION (AC-14)", async () => {
      const e = await fails(save({ base_revision: 3, base_md: doc(AL, BR, CH, "forged"), content_md: doc("x") }));
      expect(body(e).code).toBe("KB_STALE_REVISION");
      nothingWritten();
    });

    it("an unknown or pruned revision is KB_STALE_REVISION (AC-14)", async () => {
      for (const base_revision of [1, 2, 99]) {
        const e = await fails(save({ base_revision, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) }));
        expect(body(e)).toMatchObject({ code: "KB_STALE_REVISION", details: { revision: 5 } });
      }
      nothingWritten();
    });

    it("base_md is compared after newline and trailing-space normalization, and the server bytes win", async () => {
      const crlf = BASE.replace(/\n/g, "  \r\n");
      const result = await save({ base_revision: 3, base_md: crlf, content_md: doc(`${AL} v1`, BR, CH, DE) });
      expect(result).toMatchObject({ merged: true });
      expect(repo.pages.get(PAGE_ID)!.contentMd).toBe(doc(`${AL} v1`, BR, CH, `${DE} v2`));
    });

    it("a base_md above the content cap is KB_LIMIT_EXCEEDED before any work (AC-14)", async () => {
      const e = await fails(save({ base_revision: 3, base_md: "x".repeat(KB_LIMITS.contentChars + 1), content_md: "y" }));
      expect(body(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "base_md_size" } });
      expect(splitIsolated).not.toHaveBeenCalled();
      nothingWritten();
    });

    it("more than 5,000 blocks is KB_LIMIT_EXCEEDED (AC-14)", async () => {
      const many = Array.from({ length: 5001 }, (_, i) => `block number ${i}`);
      const e = await fails(save({ base_revision: 3, base_md: BASE, content_md: doc(...many) }));
      expect(body(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "block_count" } });
      nothingWritten();
    });

    it("a busy or unavailable isolated pool is 429 / 503, never a merge result", async () => {
      splitIsolated.mockResolvedValueOnce({ rule: "limit.content_busy" });
      const busy = await fails(save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) }));
      expect(busy.getStatus()).toBe(429);
      splitIsolated.mockResolvedValueOnce({ rule: "limit.content_unavailable" });
      const down = await fails(save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) }));
      expect(down.getStatus()).toBe(503);
      nothingWritten();
    });

    it("a stitched text that would not split back into the planned blocks is KB_STALE_REVISION (unmergeable)", async () => {
      let calls = 0;
      splitIsolated.mockReset().mockImplementation(async (md: string) => {
        calls += 1;
        if (calls === 4) return { blocks: [{ type: "paragraph", start: 0, end: md.length }] }; // the verification split
        return syncSplit(md);
      });
      const e = await fails(save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) }));
      expect(body(e)).toMatchObject({ code: "KB_STALE_REVISION", details: { revision: 5, content_md: CURRENT } });
      nothingWritten();
    });
  });

  describe("the page lock", () => {
    it("never calls the pool, the merge or the guard while the transaction is open", async () => {
      await save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) });
      const start = events.indexOf("tx:start");
      const end = events.indexOf("tx:end");
      expect(start).toBeGreaterThan(0);
      expect(events.slice(start, end)).toEqual(["tx:start"]);
      expect(events.filter((e) => e.startsWith("pool:")).length).toBeGreaterThanOrEqual(5); // 4 splits + guard
    });

    it("a page that moved between read and lock aborts the transaction, then decides again outside it", async () => {
      moveBeforeLock(doc(`${AL} theirs`, BR, CH, `${DE} v2`), 6);
      const e = await fails(save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} mine`, BR, CH, DE) }));
      expect(body(e)).toMatchObject({
        code: "KB_BLOCK_CONFLICT",
        details: { revision: 6, conflicts: [{ base_index: 0, mine: `${AL} mine`, theirs: `${AL} theirs`, kind: "both_changed" }] },
      });
      nothingWritten();
      // the redo ran outside any transaction
      let open = false;
      for (const ev of events) {
        if (ev === "tx:start") open = true;
        else if (ev === "tx:end") open = false;
        else expect({ ev, open }).toEqual({ ev, open: false });
      }
    });

    it("merges against the fresh page on the second round when that is still mergeable", async () => {
      moveBeforeLock(doc(AL, BR, `${CH} v1`, `${DE} v2`), 6);
      const result = await save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) });
      expect(result).toMatchObject({ merged: true, revision: 7 });
      expect(repo.pages.get(PAGE_ID)!.contentMd).toBe(doc(`${AL} v1`, BR, `${CH} v1`, `${DE} v2`));
      expect(validateIsolated).toHaveBeenLastCalledWith(doc(`${AL} v1`, BR, `${CH} v1`, `${DE} v2`));
    });

    it("a page that keeps moving is KB_STALE_REVISION with the fresh content after two rounds", async () => {
      moveBeforeLock(doc(AL, BR, `${CH} v1`, DE), 6);
      moveBeforeLock(doc(AL, BR, `${CH} v1`, `${DE} v3`), 7);
      const e = await fails(save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) }));
      expect(body(e)).toMatchObject({ code: "KB_STALE_REVISION", details: { revision: 7 } });
      nothingWritten();
    });

    it("a rename that landed between read and lock is seen by the lock comparison", async () => {
      moveBeforeLock(CURRENT, 5, "Renamed by someone");
      const result = await save({ base_revision: 5, content_md: doc(AL, "zulu") });
      expect(result).toMatchObject({ revision: 6 });
      expect(repo.pages.get(PAGE_ID)!.title).toBe("Renamed by someone");
    });
  });

  describe("title and no-op (A2, A3)", () => {
    it("a stale save without base_title keeps the current title (no revert of a rename)", async () => {
      repo.pages.get(PAGE_ID)!.title = "Renamed";
      await save({ base_revision: 3, base_md: BASE, title: "Title", content_md: doc(`${AL} v1`, BR, CH, DE) });
      expect(repo.pages.get(PAGE_ID)!.title).toBe("Renamed");
    });

    it("with base_title: mine applies when the current title is still the base title, else the current one stays", async () => {
      await save({ base_revision: 3, base_md: BASE, base_title: "Title", title: "Mine", content_md: doc(`${AL} v1`, BR, CH, DE) });
      expect(repo.pages.get(PAGE_ID)!.title).toBe("Mine");
      // unchanged by me while theirs renamed
      repo.pages.get(PAGE_ID)!.title = "Theirs";
      const rev = repo.pages.get(PAGE_ID)!.revision;
      repo.revisions.push({ pageId: PAGE_ID, revision: 3, contentSha256: contentSha256(BASE) });
      await save({ base_revision: rev, title: "Theirs", content_md: "plain" });
      expect(repo.pages.get(PAGE_ID)!.title).toBe("Theirs");
    });

    it("both renamed differently is KB_STALE_REVISION with the current page", async () => {
      repo.pages.get(PAGE_ID)!.title = "Theirs";
      const e = await fails(save({ base_revision: 3, base_md: BASE, base_title: "Title", title: "Mine", content_md: doc(`${AL} v1`, BR, CH, DE) }));
      expect(body(e)).toMatchObject({ code: "KB_STALE_REVISION", details: { revision: 5 } });
      nothingWritten();
    });

    it("a stale title-only save needs base_title; with it the three-way applies", async () => {
      const e = await fails(save({ base_revision: 3, title: "Mine" }));
      expect(body(e).code).toBe("KB_STALE_REVISION");
      await expect(save({ base_revision: 3, base_title: "Title", title: "Mine" })).resolves.toMatchObject({ merged: true, revision: 6 });
      expect(repo.pages.get(PAGE_ID)).toMatchObject({ title: "Mine", contentMd: CURRENT });
    });

    it("a stale save whose merge equals the page is a no-op, so a resend writes nothing (F3)", async () => {
      const req = { base_revision: 3, base_md: BASE, content_md: doc(AL, BR, CH, `${DE} v2`) }; // equals CURRENT
      const result = await save(req);
      expect(result).toMatchObject({ revision: 5, merged: true });
      nothingWritten();
      expect(hookRun).not.toHaveBeenCalled();
      // an actual merge, then the same request again
      const first = await save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) });
      expect(first).toMatchObject({ revision: 6, merged: true });
      const again = await save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) });
      expect(again).toMatchObject({ revision: 6, merged: true });
      expect(repo.updatePage).toHaveBeenCalledTimes(1);
    });

    it("a stale save whose title differs but has no base_title succeeds and the title is ignored", async () => {
      const result = await save({ base_revision: 3, base_md: BASE, title: "Ignored", content_md: doc(`${AL} v1`, BR, CH, DE) });
      expect(result).toMatchObject({ merged: true });
      expect(repo.pages.get(PAGE_ID)!.title).toBe("Title");
    });

    it("a stale save that changes nothing writes nothing and answers the current state", async () => {
      const result = await save({ base_revision: 3, base_md: BASE, content_md: BASE });
      expect(result).toMatchObject({ id: PAGE_ID, revision: 5, version: 3, merged: true });
      nothingWritten();
      expect(hookRun).not.toHaveBeenCalled();
      expect(validateIsolated).not.toHaveBeenCalled();
    });
  });

  describe("agent whole-page writes (BR-16, AC-60, D-09)", () => {
    it("require base_content_sha256: KB_INVALID_CONTENT when missing, before any revision check", async () => {
      const e = await fails(save({ base_revision: 1, content_md: "x" }, principal(), agent));
      expect(body(e)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "save.base_content_sha256_required" } });
      nothingWritten();
    });

    it("accept the matching hash of the current revision", async () => {
      const result = await save({ base_revision: 5, content_md: doc(AL, "agent"), base_content_sha256: contentSha256(CURRENT) }, principal(), agent);
      expect(result).toMatchObject({ revision: 6 });
      expect(repo.latest).toMatchObject({ source: "agent", actorClient: "claude-code" });
    });

    it("a hash that differs from the log entry of base_revision is KB_STALE_REVISION", async () => {
      const e = await fails(save({ base_revision: 5, content_md: "x", base_content_sha256: contentSha256("other") }, principal(), agent));
      expect(body(e)).toMatchObject({ code: "KB_STALE_REVISION", details: { revision: 5, content_md: CURRENT } });
      const stale = await fails(save({ base_revision: 3, content_md: "x", base_content_sha256: contentSha256(CURRENT) }, principal(), agent));
      expect(body(stale).code).toBe("KB_STALE_REVISION");
      nothingWritten();
    });

    it("a stale agent write with the right hash of its base and base_md merges (one log lookup)", async () => {
      const result = await save(
        { base_revision: 3, base_md: BASE, base_content_sha256: contentSha256(BASE), content_md: doc(`${AL} v1`, BR, CH, DE) },
        principal(),
        agent,
      );
      expect(result).toMatchObject({ merged: true });
      expect(repo.findRevisionSha).toHaveBeenCalledTimes(1);
    });

    it("a title-only agent write needs no content hash", async () => {
      await expect(save({ base_revision: 5, title: "Renamed" }, principal(), agent)).resolves.toMatchObject({ revision: 6 });
    });

    it("a human may send base_content_sha256 and it is verified too", async () => {
      const e = await fails(save({ base_revision: 5, content_md: "x", base_content_sha256: "0".repeat(64) }));
      expect(body(e).code).toBe("KB_STALE_REVISION");
    });
  });

  describe("authorization order, trash and input", () => {
    it("unreadable page is 404, a reader gets 403, both before the shape and revision checks", async () => {
      const missing = await fails(service.savePage(principal([]), web, PAGE_ID, { base_revision: "x" }));
      expect(missing.getStatus()).toBe(404);
      const reader = await fails(save({ base_revision: "x" }, principal(["documentation_items:select"])));
      expect(body(reader).code).toBe("KB_FORBIDDEN");
      const stale = await fails(save({ base_revision: 1, content_md: "x" }, principal(["documentation_items:select"])));
      expect(body(stale).code).toBe("KB_FORBIDDEN");
      nothingWritten();
    });

    it("rejects a missing or malformed base_revision, an empty save and a malformed hash", async () => {
      for (const bad of [
        { content_md: "x" },
        { base_revision: 0, content_md: "x" },
        { base_revision: 1.5, content_md: "x" },
        { base_revision: "5", content_md: "x" },
        { base_revision: 5 },
        { base_revision: 5, content_md: "x", base_content_sha256: "zz" },
        { base_revision: 5, content_md: 7 },
      ]) {
        const e = await fails(save(bad as never));
        expect({ bad, rule: body(e).details?.rule }).toEqual({ bad, rule: "save.invalid_input" });
      }
      nothingWritten();
    });

    it("rejects content above the cap with KB_LIMIT_EXCEEDED content_size", async () => {
      const e = await fails(save({ base_revision: 5, content_md: "x".repeat(KB_LIMITS.contentChars + 1) }));
      expect(body(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "content_size" } });
    });

    it("a trashed page is answered page.trashed before any shape check, pool call or merge", async () => {
      repo.pages.get(PAGE_ID)!.deletedAt = new Date();
      const e = await fails(save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) }));
      expect(body(e)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.trashed" } });
      expect(events).toEqual([]);
      const malformed = await fails(save({ base_revision: "x" }));
      expect(body(malformed).details?.rule).toBe("page.trashed");
      nothingWritten();
    });
  });

  describe("per-user weight", () => {
    const release = () => {
      let open!: () => void;
      const wait = new Promise<void>((resolve) => (open = resolve));
      return { wait, open };
    };

    const flush = async (times = 5) => {
      for (let i = 0; i < times; i += 1) await new Promise((r) => setImmediate(r));
    };

    it("two overlapping stale saves of one user both land: the second merge waits for the first outside any transaction (D-01, AC-01)", async () => {
      const hold = release();
      let splits = 0;
      splitIsolated.mockReset().mockImplementation(async (md: string) => {
        splits += 1;
        events.push("pool:split");
        await hold.wait;
        return syncSplit(md);
      });
      // the page lock: one transaction at a time
      const runTx = pagesRepo.transaction.getMockImplementation() as (fn: (t: unknown) => unknown) => Promise<unknown>;
      let lock: Promise<unknown> = Promise.resolve();
      pagesRepo.transaction.mockImplementation((fn: (t: unknown) => unknown) => {
        const run = lock.then(() => runTx(fn));
        lock = run.catch(() => undefined);
        return run;
      });
      const first = save({ base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) });
      await flush();
      const second = save({ base_revision: 3, base_md: BASE, content_md: doc(AL, `${BR} v1`, CH, DE) });
      await flush();
      // the first merge holds the user's slot (its first split is in flight); the second waits for it, holding no transaction
      expect(splits).toBe(1);
      expect(events).not.toContain("tx:start");
      hold.open();
      const results = await Promise.allSettled([first, second]);
      expect(results.map((r) => (r.status === "rejected" ? body(r.reason as HttpException) : r.status))).toEqual(["fulfilled", "fulfilled"]);
      // both changes landed through the lock: the loser decided again against the winner's revision
      expect(repo.pages.get(PAGE_ID)).toMatchObject({ contentMd: doc(`${AL} v1`, `${BR} v1`, CH, `${DE} v2`), revision: 7 });
      expect(repo.updatePage).toHaveBeenCalledTimes(2);
    });

    it("merges are capped instance-wide (2 across users): the third is 429 and never queued", async () => {
      const hold = release();
      splitIsolated.mockReset().mockImplementation(async (md: string) => {
        await hold.wait;
        return syncSplit(md);
      });
      const req = { base_revision: 3, base_md: BASE, content_md: doc(`${AL} v1`, BR, CH, DE) };
      const first = save(req, principal(RW, "u1"));
      const second = save(req, principal(RW, "u2"));
      await new Promise((r) => setImmediate(r));
      const third = await fails(save(req, principal(RW, "u3")));
      expect(third.getStatus()).toBe(429);
      expect(body(third)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "content_validation_concurrency" } });
      hold.open();
      await Promise.allSettled([first, second]);
    });

    it("a third savePage of one user in flight is 429; slots are released afterwards", async () => {
      const hold = release();
      validateIsolated.mockReset().mockImplementation(async () => {
        await hold.wait;
        return null;
      });
      const body1 = { base_revision: 5, content_md: doc(AL, "one") };
      const a = save(body1);
      const b = save(body1);
      await new Promise((r) => setImmediate(r));
      const c = await fails(save(body1));
      expect(c.getStatus()).toBe(429);
      hold.open();
      await Promise.allSettled([a, b]);
      validateIsolated.mockReset().mockResolvedValue(null);
      repo.pages.get(PAGE_ID)!.revision = 5;
      await expect(save({ base_revision: repo.pages.get(PAGE_ID)!.revision, content_md: doc(AL, "again") })).resolves.toBeDefined();
    });
  });
});
