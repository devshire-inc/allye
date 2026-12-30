import { readFileSync, readdirSync } from "node:fs";
import { linkTargetsStub } from "../links/link-targets-stub.js";
import { join } from "node:path";
import { HttpException } from "@nestjs/common";
import * as guard from "../../../../../modules/kb/content-guard/index.js";
import { KbContentValidationGate } from "../../../../../modules/kb/content/content-validation-gate.js";
import { buildSourceContext } from "../../../../../modules/kb/context/source-context.js";
import { KB_LIMITS } from "../../../../../modules/kb/limits/kb-limits.js";
import { contentSha256 } from "../../../../../modules/kb/pages/content-hash.js";
import { KbPageResolver } from "../../../../../modules/kb/pages/kb-page-resolver.js";
import { KbSaveHookRegistry } from "../../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";
import { chunkPage } from "../../../../../modules/kb/search/chunker.js";
import { KbSectionsService } from "../../../../../modules/kb/sections/kb-sections.service.js";
import { KbVersionsService } from "../../../../../modules/kb/versions/kb-versions.service.js";
import { assertMatchesExample } from "../contract-examples.source.js";
import { FakeVersionsRepo } from "../versions/fake-versions-repo.js";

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
const RO = ["documentation_items:select"];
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

const PAGE = "# Guide\n\nintro\n\n## Setup\n\nsetup text\n\n## Usage\n\nusage text\n\n### Setup\n\ninner\n\n## Setup\n\nsecond setup\n\n# Appendix\n\nend\n";
const SETUP_SECTION = "## Setup\n\nsetup text\n\n";

describe("KbSectionsService (D-05, D-09, AC-20, AC-21)", () => {
  let repo: FakeVersionsRepo;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pagesRepo: Record<string, any>;
  let service: KbSectionsService;
  let hooks: KbSaveHookRegistry;
  let hookRun: jest.SpyInstance;
  let gate: KbContentValidationGate;
  const tx = { $executeRaw: jest.fn(async () => 1) };

  const seed = (content: string, revision = 5) => {
    repo.pages.get(PAGE_ID)!.contentMd = content;
    repo.pages.get(PAGE_ID)!.revision = revision;
    repo.revisions.push({ pageId: PAGE_ID, revision, contentSha256: contentSha256(content) });
  };

  beforeEach(() => {
    repo = new FakeVersionsRepo();
    repo.seedPage({ id: PAGE_ID, version: 3, revision: 5, title: "Title", contentMd: PAGE });
    repo.revisions.push({ pageId: PAGE_ID, revision: 5, contentSha256: contentSha256(PAGE) });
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
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
      client: { __client: true },
    };
    hooks = new KbSaveHookRegistry();
    hookRun = jest.spyOn(hooks, "run").mockResolvedValue(undefined);
    gate = new KbContentValidationGate();
    const missionRefs = { withMissionRef: async (s: unknown) => s } as never;
    const resolver = new KbPageResolver(pagesRepo as never);
    const versions = new KbVersionsService(repo as never, pagesRepo as never, resolver, hooks, missionRefs, gate, linkTargetsStub);
    service = new KbSectionsService(versions, pagesRepo as never, resolver, missionRefs, gate, linkTargetsStub);
    validateIsolated.mockReset().mockResolvedValue(null);
    splitIsolated.mockReset().mockImplementation(syncSplit);
  });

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
  const write = (input: Record<string, unknown>, who: KbPrincipal = principal(), source = web) =>
    service.writeSection(who, source, PAGE_ID, input);
  const rule = (e: HttpException) => (body(e).details as { rule: string }).rule;

  describe("outline", () => {
    it("lists paths, levels and indexes with the revision and the page identity", async () => {
      const out = await service.outline(principal(), PAGE_ID);
      expect(out).toMatchObject({ id: PAGE_ID, short_id: SHORT, revision: 5 });
      expect(out.headings).toEqual([
        { path: ["Guide"], level: 1, index: 0 },
        { path: ["Guide", "Setup"], level: 2, index: 0 },
        { path: ["Guide", "Usage"], level: 2, index: 0 },
        { path: ["Guide", "Usage", "Setup"], level: 3, index: 0 },
        { path: ["Guide", "Setup"], level: 2, index: 1 },
        { path: ["Appendix"], level: 1, index: 0 },
      ]);
      assertMatchesExample("KbOutline", out);
    });

    it("accepts the short id and splits only in the isolated pool", async () => {
      await service.outline(principal(), SHORT);
      expect(splitIsolated).toHaveBeenCalledWith(PAGE);
    });

    it("an unreadable or unknown page is KB_NOT_FOUND", async () => {
      expect(body(await fails(service.outline(principal([]), PAGE_ID))).code).toBe("KB_NOT_FOUND");
      expect(body(await fails(service.outline(principal(), "nope"))).code).toBe("KB_NOT_FOUND");
    });

    it("an empty page has no headings and needs no split", async () => {
      seed("");
      const out = await service.outline(principal(), PAGE_ID);
      expect(out.headings).toEqual([]);
      expect(splitIsolated).not.toHaveBeenCalled();
    });

    it("a busy isolated pool is 429, never an empty outline", async () => {
      splitIsolated.mockResolvedValueOnce({ rule: "limit.content_busy" });
      expect((await fails(service.outline(principal(), PAGE_ID))).getStatus()).toBe(429);
    });
  });

  describe("outline budget and robustness", () => {
    it("a page whose heading paths exceed the response budget is KB_LIMIT_EXCEEDED outline_size", async () => {
      // 3,000 headings with up to 6 x 200 path characters each exceed 1.5M path characters
      const long = "x".repeat(199);
      const lines: string[] = [];
      for (let i = 0; i < 500; i += 1) {
        lines.push(`# ${long}a`, `## ${long}b`, `### ${long}c`, `#### ${long}d`, `##### ${long}e`, `###### ${long}${i}`);
      }
      const md = lines.join("\n\n") + "\n";
      seed(md);
      splitIsolated.mockImplementationOnce(async (m: string) => {
        const blocks: Array<{ type: string; start: number; end: number }> = [];
        let pos = 0;
        for (const part of m.split("\n\n")) {
          const end = Math.min(m.length, pos + part.length + 2);
          blocks.push({ type: "heading", start: pos, end });
          pos = end;
        }
        return { blocks };
      });
      const e = await fails(service.outline(principal(), PAGE_ID));
      expect(body(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "outline_size" } });
    });
  });

  describe("readSection", () => {
    it("returns the text from the heading line to the next heading of the same level, with its hash", async () => {
      const out = await service.readSection(principal(), PAGE_ID, { path: ["Guide", "Setup"] }).catch((e) => e);
      // two sections share this path: ambiguous without an index
      expect(body(out).code).toBe("KB_INVALID_CONTENT");
      const first = await service.readSection(principal(), PAGE_ID, { path: ["Guide", "Setup"], index: "0" });
      expect(first).toMatchObject({ revision: 5, path: ["Guide", "Setup"], index: 0, level: 2, text: SETUP_SECTION });
      expect(first.section_sha256).toBe(contentSha256(SETUP_SECTION));
      assertMatchesExample("KbSection", first);
    });

    it("includes deeper sub sections and stops at the end of the page", async () => {
      const usage = await service.readSection(principal(), PAGE_ID, { path: ["Guide", "Usage"] });
      expect(usage.text).toBe("## Usage\n\nusage text\n\n### Setup\n\ninner\n\n");
      const last = await service.readSection(principal(), PAGE_ID, { path: ["Appendix"] });
      expect(last.text).toBe("# Appendix\n\nend\n");
    });

    it("accepts a single path value and a numeric index", async () => {
      const out = await service.readSection(principal(), PAGE_ID, { path: "Appendix", index: 0 });
      expect(out.path).toEqual(["Appendix"]);
    });

    it("missing path, missing index and malformed input are KB_INVALID_CONTENT naming the rule", async () => {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ path: ["Nope"] }, "section.not_found"],
        [{ path: ["Guide", "Setup"], index: 2 }, "section.not_found"],
        [{ path: ["Guide", "Setup"] }, "section.ambiguous"],
        [{}, "section.invalid_input"],
        [{ path: [] }, "section.invalid_input"],
        [{ path: ["a", "b", "c", "d", "e", "f", "g"] }, "section.invalid_input"],
        [{ path: [1] }, "section.invalid_input"],
        [{ path: { 0: "x" } }, "section.invalid_input"],
        [{ path: ["Guide"], index: "-1" }, "section.invalid_input"],
        [{ path: ["Guide"], index: "1.5" }, "section.invalid_input"],
      ];
      for (const [query, expected] of cases) {
        const e = await fails(service.readSection(principal(), PAGE_ID, query));
        expect(body(e).code).toBe("KB_INVALID_CONTENT");
        expect(rule(e)).toBe(expected);
      }
    });

    it("an unreadable page is KB_NOT_FOUND before any path rule", async () => {
      const e = await fails(service.readSection(principal([]), PAGE_ID, {}));
      expect(body(e).code).toBe("KB_NOT_FOUND");
    });

    it("reads by plain text: inline markup in the heading does not appear in the path", async () => {
      seed("# **Bold** `code` [link](https://x.test)\n\ntext\n");
      const out = await service.readSection(principal(), PAGE_ID, { path: ["Bold code link"] });
      expect(out.text).toBe("# **Bold** `code` [link](https://x.test)\n\ntext\n");
    });

    it("accepts the heading path and index of every search chunk and returns the section that holds it (ALY-54 AC-07, D-04)", async () => {
      const long = "L".repeat(240);
      const content = [
        "#### Setup\n\nloose deep text\n\n",
        "# Guide\n\nintro\n\n",
        "## Setup\n\n",
        "## **Setup** &amp; run\n\nmarkup text\n\n",
        "## Setup\n\nsecond setup\n\n#### Detail\n\ndeep detail\n\n",
        "Setup\n---\n\nsetext setup\n\n",
        `## ${long}\n\nlong text\n\n`,
        `## ${long}\n\nlong again\n\n`,
        "#\n\n## Setup\n\nunder an empty heading\n\n",
        "# Guide\n\n## Setup\n\n" + "w".repeat(1200) + "\n\n" + "v".repeat(1200) + "\n",
      ].join("");
      seed(content);
      const chunks = chunkPage({ spaceName: "Company", ancestorTitles: [], pageTitle: "Title", contentMarkdown: content });
      const addressed = chunks.filter((c) => c.headingPath.length > 0);
      expect(addressed.map((c) => [c.headingPath, c.headingIndex])).toEqual([
        [["Guide"], 0],
        [["Guide", "Setup & run"], 0],
        // index 0 is the empty `## Setup` section: it has no chunk but counts
        [["Guide", "Setup"], 1],
        [["Guide", "Setup"], 2],
        [["Guide", "L".repeat(200)], 0],
        [["Guide", "L".repeat(200)], 1],
        [["", "Setup"], 0],
        // the second `# Guide` restarts nothing: the same path keeps counting, the split section shares 3
        [["Guide", "Setup"], 3],
        [["Guide", "Setup"], 3],
      ]);
      for (const chunk of addressed) {
        const section = await service.readSection(principal(), PAGE_ID, { path: chunk.headingPath, index: chunk.headingIndex });
        expect({ path: section.path, index: section.index }).toEqual({ path: chunk.headingPath, index: chunk.headingIndex });
        expect(section.text).toContain(chunk.text);
      }
      // the text before the first H1-H3 heading has no section: path [] and index 0
      expect(chunks[0]).toMatchObject({ headingPath: [], headingIndex: 0 });
      expect(chunks[0].text).toContain("loose deep text");
    });
  });

  describe("writeSection", () => {
    const hashOf = (text: string) => contentSha256(text);

    it("replaces the body of a section through the normal save path (AC-21)", async () => {
      const result = await write({
        path: ["Guide", "Setup"], index: 0, mode: "replace", text: "new setup\n",
        base_revision: 5, base_section_sha256: hashOf(SETUP_SECTION),
      });
      expect(result).toMatchObject({ id: PAGE_ID, revision: 6, version: 4 });
      expect(Object.keys(result).sort()).toEqual(["id", "revision", "updated_at", "version"]);
      assertMatchesExample("KbMutationResult", result);
      const expected = PAGE.replace(SETUP_SECTION, "## Setup\n\nnew setup\n\n");
      expect(repo.pages.get(PAGE_ID)!.contentMd).toBe(expected);
      expect(repo.pages.get(PAGE_ID)!.title).toBe("Title");
      expect(repo.revisions.find((r) => r.revision === 6)!.contentSha256).toBe(contentSha256(expected));
      expect(hookRun).toHaveBeenCalledWith(tx, expect.objectContaining({ kind: "section", revision: 6, contentMd: expected }));
      expect(repo.latest).toMatchObject({ source: "human", contentMd: expected });
    });

    it("runs the content guard on the SPLICED page and splits it in the pool", async () => {
      await write({ path: ["Appendix"], mode: "append", text: "more", base_revision: 5 });
      const expected = PAGE.replace("end\n", "end\n\nmore\n");
      expect(validateIsolated).toHaveBeenCalledWith(expected);
      expect(splitIsolated).toHaveBeenCalledWith(expected);
      expect(repo.pages.get(PAGE_ID)!.contentMd).toBe(expected);
    });

    it("append and prepend need base_revision only", async () => {
      await write({ path: ["Appendix"], mode: "prepend", text: "first", base_revision: 5 });
      expect(repo.pages.get(PAGE_ID)!.contentMd).toBe(PAGE.replace("# Appendix\n\nend\n", "# Appendix\n\nfirst\n\nend\n"));
    });

    it("an agent session writes with source agent", async () => {
      await write(
        { path: ["Appendix"], mode: "replace", text: "x", base_revision: 5, base_section_sha256: hashOf("# Appendix\n\nend\n") },
        principal(),
        agent,
      );
      expect(repo.latest).toMatchObject({ source: "agent" });
    });

    describe("revision and hash rules", () => {
      it("a base_revision that is not the current revision is KB_STALE_REVISION with the current page, even when older (AC-21)", async () => {
        for (const base_revision of [4, 6]) {
          const e = await fails(write({ path: ["Appendix"], mode: "append", text: "x", base_revision }));
          expect(e.getStatus()).toBe(409);
          expect(body(e)).toMatchObject({
            code: "KB_STALE_REVISION",
            details: { revision: 5, content_md: PAGE, content_sha256: contentSha256(PAGE) },
          });
        }
        assertMatchesExample("KB_STALE_REVISION", body(await fails(write({ path: ["Appendix"], mode: "append", text: "x", base_revision: 1 }))));
        nothingWritten();
        expect(validateIsolated).not.toHaveBeenCalled();
      });

      it("a stale revision is answered before the path is looked up", async () => {
        const e = await fails(write({ path: ["Missing"], mode: "append", text: "x", base_revision: 1 }));
        expect(body(e).code).toBe("KB_STALE_REVISION");
      });

      it("a replace with a wrong section hash is KB_STALE_REVISION", async () => {
        const e = await fails(
          write({ path: ["Appendix"], mode: "replace", text: "x", base_revision: 5, base_section_sha256: hashOf("# Appendix\n\nold\n") }),
        );
        expect(body(e)).toMatchObject({ code: "KB_STALE_REVISION", details: { revision: 5 } });
        nothingWritten();
      });

      it("a replace without base_section_sha256 is KB_INVALID_CONTENT for every source (D-09)", async () => {
        for (const source of [web, agent]) {
          const e = await fails(write({ path: ["Appendix"], mode: "replace", text: "x", base_revision: 5 }, principal(), source));
          expect(body(e).code).toBe("KB_INVALID_CONTENT");
          expect(rule(e)).toBe("section.base_section_sha256_required");
        }
        nothingWritten();
      });

      it("the section hash is the one of a read (normalization applied)", async () => {
        const read = await service.readSection(principal(), PAGE_ID, { path: ["Appendix"] });
        const crlfSha = contentSha256(read.text.replace(/\n/g, "  \r\n"));
        expect(crlfSha).toBe(read.section_sha256);
        await write({ path: ["Appendix"], mode: "replace", text: "x", base_revision: 5, base_section_sha256: read.section_sha256.toUpperCase() });
        expect(repo.pages.get(PAGE_ID)!.revision).toBe(6);
      });

      it("a page that moved between the read and the lock is KB_STALE_REVISION with the fresh state and nothing is written", async () => {
        const lock = repo.lockPage.getMockImplementation()!;
        repo.lockPage.mockImplementationOnce(async (...args: [unknown, string, string]) => {
          const p = repo.pages.get(PAGE_ID)!;
          p.contentMd = `${PAGE}extra\n`;
          p.revision = 6;
          return lock(...args);
        });
        const e = await fails(write({ path: ["Appendix"], mode: "append", text: "x", base_revision: 5 }));
        expect(body(e)).toMatchObject({ code: "KB_STALE_REVISION", details: { revision: 6, content_md: `${PAGE}extra\n` } });
        nothingWritten();
      });
    });

    describe("path and body rules", () => {
      it("a missing, ambiguous or malformed path is KB_INVALID_CONTENT", async () => {
        const cases: Array<[Record<string, unknown>, string]> = [
          [{ path: ["Nope"] }, "section.not_found"],
          [{ path: ["Guide", "Setup"] }, "section.ambiguous"],
          [{ path: ["Guide", "Setup"], index: 9 }, "section.not_found"],
          [{ path: [] }, "section.invalid_input"],
          [{ path: ["Guide"], index: -1 }, "section.invalid_input"],
        ];
        for (const [extra, expected] of cases) {
          const e = await fails(write({ mode: "append", text: "x", base_revision: 5, ...extra }));
          expect(body(e).code).toBe("KB_INVALID_CONTENT");
          expect(rule(e)).toBe(expected);
        }
        nothingWritten();
      });

      it("a duplicated path is addressed by index", async () => {
        await write({ path: ["Guide", "Setup"], index: 1, mode: "append", text: "added", base_revision: 5 });
        expect(repo.pages.get(PAGE_ID)!.contentMd).toBe(PAGE.replace("second setup\n\n", "second setup\n\nadded\n\n"));
      });

      it("a body with a heading of the same or a higher level is KB_INVALID_CONTENT", async () => {
        for (const text of ["## same\n", "# higher\n", "Setext\n---\n", "text\n\n## later\n"]) {
          const e = await fails(write({ path: ["Guide", "Usage"], mode: "append", text, base_revision: 5 }));
          expect(rule(e)).toBe("section.body_heading_level");
        }
        nothingWritten();
        expect(validateIsolated).not.toHaveBeenCalled();
      });

      it("a heading hidden behind NBSP or U+3000 after the hashes is still a heading of its level (AC-21)", async () => {
        for (const text of ["#\u00a0Same level\n", "##\u3000Same level\n"]) {
          const e = await fails(write({ path: ["Guide", "Usage"], mode: "append", text, base_revision: 5 }));
          expect(rule(e)).toBe("section.body_heading_level");
        }
        nothingWritten();
      });

      it("an append that would close a fence the page left open, or open one over the old body, is body_breaks_structure", async () => {
        seed("# T\n\nbody\n\n# A\n```\n# A\n");
        let e = await fails(write({ path: ["T"], mode: "append", text: "```", base_revision: 5 }));
        expect(rule(e)).toBe("section.body_breaks_structure");
        seed("# A\n\n## C\n\nx\n", 6);
        e = await fails(write({ path: ["A", "C"], mode: "prepend", text: "```\ncode", base_revision: 6 }));
        expect(rule(e)).toBe("section.body_breaks_structure");
        seed("# A\n\n```\nopen fence\n", 7);
        e = await fails(write({ path: ["A"], mode: "append", text: "more", base_revision: 7 }));
        expect(rule(e)).toBe("section.body_breaks_structure");
        expect(body(e)).toMatchObject({ message: expect.stringContaining("code fence") });
        seed("# A\n\n    indented\n", 8);
        e = await fails(write({ path: ["A"], mode: "append", text: "    more", base_revision: 8 }));
        expect(rule(e)).toBe("section.body_breaks_structure");
        expect(body(e)).toMatchObject({ message: expect.stringContaining("indented code") });
        nothingWritten();
      });

      it("whitespace-only append and prepend are noops (no revision)", async () => {
        for (const mode of ["append", "prepend"]) {
          const result = await write({ path: ["Appendix"], mode, text: " \n\t\n", base_revision: 5 });
          expect(result).toMatchObject({ revision: 5 });
        }
        nothingWritten();
      });

      it("a deeper heading in the body is accepted", async () => {
        await write({ path: ["Guide", "Usage"], mode: "append", text: "### deeper\n\ntext", base_revision: 5 });
        expect(repo.pages.get(PAGE_ID)!.revision).toBe(6);
      });

      it("a body that would swallow the following headings (unterminated fence) is KB_INVALID_CONTENT", async () => {
        const e = await fails(write({ path: ["Guide", "Usage"], mode: "append", text: "```\ncode", base_revision: 5 }));
        expect(rule(e)).toBe("section.body_breaks_structure");
        nothingWritten();
      });

      it("a heading line at the end of a quote or list in the body is not a section heading and is accepted", async () => {
        await write({ path: ["Appendix"], mode: "append", text: "> # quoted\n\n- # listed", base_revision: 5 });
        expect(repo.pages.get(PAGE_ID)!.revision).toBe(6);
      });
    });

    describe("shape, size and authorization order (D-04)", () => {
      it("a reader without write gets KB_FORBIDDEN before any shape error", async () => {
        const e = await fails(write({ mode: "bogus", base_revision: "x" }, principal(RO)));
        expect(body(e).code).toBe("KB_FORBIDDEN");
      });

      it("an unreadable page is KB_NOT_FOUND before KB_FORBIDDEN", async () => {
        const e = await fails(write({ path: ["Appendix"], mode: "append", text: "x", base_revision: 5 }, principal([])));
        expect(body(e).code).toBe("KB_NOT_FOUND");
      });

      it("a trashed page is page.trashed", async () => {
        repo.pages.get(PAGE_ID)!.deletedAt = new Date();
        const e = await fails(write({ path: ["Appendix"], mode: "append", text: "x", base_revision: 5 }));
        expect(rule(e)).toBe("page.trashed");
      });

      it("rejects an unusable mode, text and base_revision as section.invalid_input", async () => {
        const bad: Array<Record<string, unknown>> = [
          { path: ["Appendix"], mode: "delete", text: "x", base_revision: 5 },
          { path: ["Appendix"], mode: "append", text: 1, base_revision: 5 },
          { path: ["Appendix"], mode: "append", text: "x", base_revision: "5" },
          { path: ["Appendix"], mode: "append", text: "x", base_revision: 0 },
          { path: ["Appendix"], mode: "replace", text: "x", base_revision: 5, base_section_sha256: "zz" },
        ];
        for (const input of bad) {
          expect(rule(await fails(write(input)))).toBe("section.invalid_input");
        }
        nothingWritten();
      });

      it("a text above the content cap, or a spliced page above it, is KB_LIMIT_EXCEEDED content_size", async () => {
        let e = await fails(write({ path: ["Appendix"], mode: "append", text: "x".repeat(KB_LIMITS.contentChars + 1), base_revision: 5 }));
        expect(body(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "content_size" } });
        expect(splitIsolated).not.toHaveBeenCalled();

        const big = "# Big\n\n" + "y".repeat(KB_LIMITS.contentChars - 20) + "\n";
        seed(big, 6);
        // the sync parser refuses a document this shape; the pool answer is faked (offsets only)
        splitIsolated.mockImplementationOnce(async () => ({
          blocks: [{ type: "heading", start: 0, end: 7 }, { type: "paragraph", start: 7, end: big.length }],
        }));
        e = await fails(write({ path: ["Big"], mode: "append", text: "z".repeat(100), base_revision: 6 }));
        expect(body(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "content_size" } });
        nothingWritten();
      });

      it("NUL and lone surrogates in the text are content.unstorable_character", async () => {
        const e = await fails(write({ path: ["Appendix"], mode: "append", text: "a\u0000b", base_revision: 5 }));
        expect(rule(e)).toBe("content.unstorable_character");
      });

      it("a guard violation on the spliced page is KB_INVALID_CONTENT and nothing is written", async () => {
        validateIsolated.mockResolvedValueOnce({ rule: "content.html_block" });
        const e = await fails(write({ path: ["Appendix"], mode: "append", text: "<div>x</div>", base_revision: 5 }));
        expect(body(e)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "content.html_block" } });
        nothingWritten();
      });

      it("a busy or unavailable pool is 429 / 503 and nothing is written", async () => {
        splitIsolated.mockResolvedValueOnce({ rule: "limit.content_busy" });
        expect((await fails(write({ path: ["Appendix"], mode: "append", text: "x", base_revision: 5 }))).getStatus()).toBe(429);
        splitIsolated.mockResolvedValueOnce({ rule: "limit.content_unavailable" });
        expect((await fails(write({ path: ["Appendix"], mode: "append", text: "x", base_revision: 5 }))).getStatus()).toBe(503);
        nothingWritten();
      });

      it("a write that changes nothing answers the current state without a revision", async () => {
        const result = await write({ path: ["Appendix"], mode: "append", text: "", base_revision: 5 });
        expect(result).toMatchObject({ id: PAGE_ID, revision: 5, version: 3 });
        nothingWritten();
      });

      it("shares the per-user save slot with savePage: a third concurrent write is 429", async () => {
        const release: Array<() => void> = [];
        splitIsolated.mockImplementation(
          (md: string) => new Promise((resolve) => release.push(() => resolve(syncSplit(md)))),
        );
        const input = { path: ["Appendix"], mode: "append", text: "x", base_revision: 5 };
        const first = write(input);
        const second = write(input);
        await new Promise((r) => setImmediate(r));
        const third = await fails(write(input));
        expect(third.getStatus()).toBe(429);
        splitIsolated.mockImplementation(syncSplit);
        while (release.length > 0) release.shift()!();
        await Promise.allSettled([first, second]);
      });
    });
  });

  describe("request thread isolation", () => {
    it("the sections module never imports the Markdown parser or lexer", () => {
      const dir = join(__dirname, "..", "..", "..", "..", "..", "modules", "kb", "sections");
      const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
      expect(files.length).toBeGreaterThan(0);
      for (const f of files) {
        const text = readFileSync(join(dir, f), "utf8");
        expect(text).not.toMatch(/parseMarkdown|from "marked"|lexForRules|content-guard\/markdown/);
      }
    });
  });
});
