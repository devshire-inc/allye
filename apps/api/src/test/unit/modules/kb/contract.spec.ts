import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import {
  KB_ROUTE_LIST,
  KB_ROUTES,
  KB_RULE_NAME_LIST,
  KbRouteName,
  KbSearchQuery,
  KbSpace,
  KbSpacesQuery,
  kbAllRouteKeys,
  kbDelegatedRouteKeys,
} from "../../../../modules/kb/kb.contract.js";
import {
  assertMatchesExample,
  buildContractFixture,
  diffAgainstExample,
  KB_ERROR_EXAMPLES,
  KB_INVALID_INPUT_EXAMPLES,
  KB_OPTIONAL_RESPONSE_KEYS,
  KB_RESPONSE_EXAMPLES,
  KbOptionalResponseKey,
} from "./contract-examples.source.js";
import { KB_ERROR_CODES, KB_ERROR_STATUS, KbDomainError, kbInvalidContent } from "../../../../modules/kb/kb.errors.js";
import { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbSpaceActivityService } from "../../../../modules/kb/spaces/kb-space-activity.service.js";
import { KbSpacesService } from "../../../../modules/kb/spaces/kb-spaces.service.js";
import { KbAttachmentsController } from "../../../../modules/kb/attachments/attachments.controller.js";
import { KbPagesController } from "../../../../modules/kb/pages/kb-pages.controller.js";
import { KbCopyController } from "../../../../modules/kb/pages/copy.controller.js";
import { KbCaptureController } from "../../../../modules/kb/personal/capture.controller.js";
import { KbUsageController } from "../../../../modules/kb/usage/kb-usage.controller.js";
import { KbTenantSettingsController } from "../../../../modules/kb/search/tenant-settings.controller.js";
import { KbSectionsController } from "../../../../modules/kb/sections/kb-sections.controller.js";
import { KbMoveController } from "../../../../modules/kb/move/move.controller.js";
import { KbTrashPurgeController } from "../../../../modules/kb/trash/trash-purge.controller.js";
import { KbTrashController } from "../../../../modules/kb/trash/trash.controller.js";
import { KbLinksController } from "../../../../modules/kb/links/kb-links.controller.js";
import { KbSearchController } from "../../../../modules/kb/search/search.controller.js";
import { KbPresenceController } from "../../../../modules/kb/presence/presence.controller.js";
import { KbVersionsController } from "../../../../modules/kb/versions/kb-versions.controller.js";
import { KbSpaceActivityController } from "../../../../modules/kb/spaces/kb-space-activity.controller.js";
import { KbSpacesController } from "../../../../modules/kb/spaces/kb-spaces.controller.js";
import { KbSpaceItem } from "../../../../modules/kb/spaces/kb-spaces.service.js";
import { parseMarkdown, validateContent } from "../../../../modules/kb/content-guard/index.js";
import { MARKDOWN_CORPUS } from "./markdown-corpus.source.js";

const FIXTURE_DIR = join(__dirname, "..", "..", "..", "fixtures", "kb");
const UPDATE = process.env.UPDATE_KB_FIXTURES === "1";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
// Compile-time: the contract and the service/error modules cannot drift apart.
const spaceShapeMatchesService: Equal<KbSpace, KbSpaceItem> = true;
// Compile-time (ALY-155 AC-14): `team_id` is an optional string on both KB reads that accept it.
const searchTeamIdIsOptionalString: Equal<KbSearchQuery["team_id"], string | undefined> = true;
const spacesTeamIdIsOptionalString: Equal<KbSpacesQuery["team_id"], string | undefined> = true;

const serialize = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function generated() {
  const contract = serialize(buildContractFixture());
  const corpus = serialize({
    corpus: "kb-markdown",
    corpus_version: 1,
    documents: MARKDOWN_CORPUS,
  });
  const manifest = serialize({
    manifest_version: 1,
    files: {
      "contract.json": { sha256: sha256(contract), bytes: Buffer.byteLength(contract) },
      "markdown-corpus.json": { sha256: sha256(corpus), bytes: Buffer.byteLength(corpus) },
    },
  });
  return { "contract.json": contract, "markdown-corpus.json": corpus, "manifest.json": manifest };
}

describe("kb.contract route table (AC-36, D-04)", () => {
  it("compiles with the service and error shapes (compile-time assertions)", () => {
    expect(spaceShapeMatchesService).toBe(true);
  });

  it("never lets a parameter route shadow a static route that follows it (same method)", () => {
    const segments = (path: string) => path.split("/");
    const shadows = (a: string, b: string) => {
      const sa = segments(a);
      const sb = segments(b);
      if (sa.length !== sb.length || a === b) return false;
      return sa.every((seg, i) => seg === sb[i] || seg.startsWith(":"));
    };
    const offenders: string[] = [];
    KB_ROUTE_LIST.forEach((early, i) => {
      for (const late of KB_ROUTE_LIST.slice(i + 1)) {
        if (early.method === late.method && shadows(early.path, late.path)) {
          offenders.push(`${early.method} ${early.path} shadows ${late.path}`);
        }
      }
    });
    expect(offenders).toEqual([]);
    const order = KB_ROUTE_LIST.map((r) => r.name);
    expect(order.indexOf("resolvePage")).toBeLessThan(order.indexOf("getPage"));
  });

  it("controllers and the route table agree (a handler without a row, or a row without a handler, fails)", () => {
    // Rows of slices not built yet; each later slice removes its rows from this set.
    const NOT_YET_IMPLEMENTED = new Set<string>(
      kbAllRouteKeys().filter(
        (key) =>
          ![
            "GET /api/kb/spaces",
            "GET /api/kb/spaces/:space/tree",
            "POST /api/kb/pages",
            "GET /api/kb/pages/resolve",
            "GET /api/kb/pages/:page",
            "PUT /api/kb/pages/:page",
            "GET /api/kb/usage",
            "GET /api/kb/pages/:page/versions",
            "GET /api/kb/pages/:page/versions/:version",
            "GET /api/kb/pages/:page/diff",
            "POST /api/kb/pages/:page/versions/:version/restore",
            "POST /api/kb/pages/:page/redact",
            "POST /api/kb/pages/:page/presence",
            "POST /api/kb/pages/:page/session/close",
            "POST /api/kb/pages/:page/move",
            "GET /api/kb/pages/:page/outline",
            "GET /api/kb/pages/:page/section",
            "PUT /api/kb/pages/:page/section",
            "DELETE /api/kb/pages/:page",
            "POST /api/kb/pages/:page/restore",
            "GET /api/kb/spaces/:space/trash",
            "GET /api/kb/spaces/:space/activity",
            "POST /api/kb/pages/:page/purge",
            "GET /api/kb/pages/:page/backlinks",
            "GET /api/kb/specs/:spec/pages",
            "GET /api/kb/search",
            "POST /api/kb/pages/:page/attachments/upload-url",
            "POST /api/kb/attachments/:attachment/complete",
            "GET /api/kb/attachments/:attachment/url",
            "POST /api/kb/pages/:page/attachments/sign",
            "DELETE /api/kb/attachments/:attachment",
            "POST /api/kb/pages/:page/copy",
            "POST /api/kb/personal/capture",
            "GET /api/kb/settings/embeddings",
            "PUT /api/kb/settings/embeddings",
          ].includes(key),
      ),
    );
    const controllers = [KbSpacesController, KbSpaceActivityController, KbPagesController, KbUsageController, KbVersionsController, KbPresenceController, KbMoveController, KbSectionsController, KbTrashController, KbTrashPurgeController, KbLinksController, KbSearchController, KbAttachmentsController, KbCopyController, KbCaptureController, KbTenantSettingsController];
    const handled = new Set<string>();
    for (const controller of controllers) {
      const base = Reflect.getMetadata(PATH_METADATA, controller) as string;
      expect(base).toBe("kb");
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = (controller.prototype as unknown as Record<string, object>)[name];
        const method = Reflect.getMetadata(METHOD_METADATA, handler);
        if (method === undefined) continue;
        const path = Reflect.getMetadata(PATH_METADATA, handler) as string;
        handled.add(`${RequestMethod[method]} /api/${base}/${path}`);
      }
    }
    const rows = new Set(kbAllRouteKeys());
    expect([...handled].filter((k) => !rows.has(k))).toEqual([]);
    expect([...rows].filter((k) => !handled.has(k) && !NOT_YET_IMPLEMENTED.has(k))).toEqual([]);
    expect([...NOT_YET_IMPLEMENTED].filter((k) => !rows.has(k) || handled.has(k))).toEqual([]);
  });

  it("assertMatchesExample compares key sets deeply against the contract examples", () => {
    const space = { ...KB_RESPONSE_EXAMPLES.KbSpaceList.items[0], name: null };
    expect(() => assertMatchesExample("KbSpaceList", { items: [space] })).not.toThrow();
    expect(diffAgainstExample("KbSpaceList", { items: [{ ...space, extra: 1 }] })).toEqual([
      "KbSpaceList.items[0].extra: unexpected",
    ]);
    const { key: _key, ...withoutKey } = space;
    expect(diffAgainstExample("KbSpaceList", { items: [withoutKey] })).toEqual(["KbSpaceList.items[0].key: missing"]);
    expect(diffAgainstExample("KbSpaceList", { items: [{ ...space, archived: "no" }] })).toEqual([
      "KbSpaceList.items[0].archived: expected boolean, got string",
    ]);
    expect(diffAgainstExample("KbNope", {})).toEqual(["unknown contract type KbNope"]);
  });

  it("only an allowlisted optional key may be absent from a body; every other absent key is still missing (ALY-54 D-03)", () => {
    expect(KB_OPTIONAL_RESPONSE_KEYS).toEqual(["KbPage.copied_from"]);
    expect(buildContractFixture().optional_response_keys).toEqual(["KbPage.copied_from"]);
    // Compile-time: only a key the contract declares optional can be listed (nullable is not optional).
    // @ts-expect-error a required key can never be allowlisted
    const requiredKey: KbOptionalResponseKey = "KbPage.deleted_at";
    expect(KB_OPTIONAL_RESPONSE_KEYS).not.toContain(requiredKey);
    const page = KB_RESPONSE_EXAMPLES.KbPage;
    expect(Object.keys(page.copied_from!).sort()).toEqual(["short_id", "url_path"]);
    const { copied_from: _copiedFrom, ...notACopy } = page;
    expect(diffAgainstExample("KbPage", page)).toEqual([]);
    expect(diffAgainstExample("KbPage", notACopy)).toEqual([]);
    const { title: _title, ...withoutTitle } = notACopy;
    expect(diffAgainstExample("KbPage", withoutTitle)).toEqual(["KbPage.title: missing"]);
    // Present, the optional key is still compared deeply (no id, both fields).
    expect(diffAgainstExample("KbPage", { ...page, copied_from: { short_id: "m2Nn8vRtYz" } })).toEqual([
      "KbPage.copied_from.url_path: missing",
    ]);
    expect(diffAgainstExample("KbPage", { ...page, copied_from: { ...page.copied_from, id: "x" } })).toEqual([
      "KbPage.copied_from.id: unexpected",
    ]);
  });

  it("has one unique name and one unique method+path per route, paths under kb without a prefix", () => {
    const names = KB_ROUTE_LIST.map((r) => r.name);
    expect(new Set(names).size).toBe(names.length);
    expect(Object.keys(KB_ROUTES).sort()).toEqual([...names].sort());
    const keys = kbAllRouteKeys();
    expect(new Set(keys).size).toBe(keys.length);
    for (const route of KB_ROUTE_LIST) {
      expect(route.path).toMatch(/^[a-z][a-z0-9/:_-]*$/);
      expect(route.path).not.toMatch(/^(api|kb)(\/|$)/);
      expect(route.path).not.toContain("?");
    }
  });

  it("covers every route family of the spec route list", () => {
    expect(Object.keys(KB_ROUTES).sort()).toEqual(
      [
        "attachmentUrl", "backlinks", "capture", "closeSession", "completeUpload", "copyPage", "createPage",
        "deleteAttachment", "deletePage", "diffVersions", "getPage", "getVersion", "listSpaces", "listTrash",
        "listVersions", "movePage", "outline", "presence", "readSection", "redact", "resolvePage", "restorePage",
        "restoreVersion", "savePage", "search", "signAttachments", "specPages", "tree", "uploadUrl", "usage", "writeSection",
        "embeddingsSetting", "updateEmbeddingsSetting",
        "purgePage", "spaceActivity",
      ].sort(),
    );
  });

  it("delegates exactly the routes behind the ALY-45 kb actions", () => {
    expect(kbDelegatedRouteKeys()).toEqual(
      [
        "GET /api/kb/spaces",
        "GET /api/kb/spaces/:space/tree",
        "GET /api/kb/pages/:page",
        "GET /api/kb/pages/:page/outline",
        "GET /api/kb/pages/:page/section",
        "POST /api/kb/pages",
        "PUT /api/kb/pages/:page",
        "PUT /api/kb/pages/:page/section",
        "POST /api/kb/pages/:page/move",
        "GET /api/kb/pages/:page/backlinks",
        "GET /api/kb/specs/:spec/pages",
        "GET /api/kb/search",
        "GET /api/kb/pages/:page/versions",
        "GET /api/kb/pages/:page/versions/:version",
        "POST /api/kb/pages/:page/versions/:version/restore",
      ].sort(),
    );
    const notDelegated = KB_ROUTE_LIST.filter((r) => !r.delegated).map((r) => r.name);
    for (const name of ["deletePage", "redact", "uploadUrl", "completeUpload", "attachmentUrl", "signAttachments", "deleteAttachment", "presence", "closeSession", "listTrash", "restorePage", "copyPage", "capture", "usage", "embeddingsSetting", "updateEmbeddingsSetting", "purgePage", "spaceActivity"]) {
      expect(notDelegated).toContain(name);
    }
  });

  it("lists only closed error codes and names its request and response types", () => {
    for (const route of KB_ROUTE_LIST) {
      for (const code of route.errors) expect(KB_ERROR_CODES).toContain(code);
      expect(route.responseType.length).toBeGreaterThan(0);
      for (const type of route.responseType.split(" | ")) {
        expect(Object.keys(KB_RESPONSE_EXAMPLES)).toContain(type);
      }
    }
  });

  it("every route that can fail has its error bodies exemplified", () => {
    expect(Object.keys(KB_ERROR_EXAMPLES).sort()).toEqual([...KB_ERROR_CODES].sort());
    for (const code of KB_ERROR_CODES) expect(KB_ERROR_EXAMPLES[code].code).toBe(code);
  });

  it("error statuses match kb.errors", () => {
    expect(buildContractFixture().error_status).toEqual(KB_ERROR_STATUS);
  });

  it("examples never leak ids into KB_NOT_FOUND and addressing carries short_id, url_path and space_kind (AC-50)", () => {
    expect(KB_ERROR_EXAMPLES.KB_NOT_FOUND).toEqual({ code: "KB_NOT_FOUND", message: expect.any(String) });
    for (const type of ["KbPage", "KbVersionList", "KbTrashList", "KbBacklinkList", "KbReportRow", "KbTree", "KbSearchResult", "KbSearchResultHybrid"] as const) {
      const json = JSON.stringify(KB_RESPONSE_EXAMPLES[type]);
      expect(json).toContain('"short_id"');
      expect(json).toContain('"url_path"');
      expect(json).toContain('"space_kind"');
    }
  });
});

describe("team_id in the contract (ALY-155 AC-14, BR-04, D-07)", () => {
  const reader: KbPrincipal = {
    userId: "u1",
    tenantId: "t1",
    teamIds: ["aaaaaaaa-0000-4000-8000-00000000000a"],
    permissions: new Set(["documentation_items:select"]),
    active: true,
  };

  it("types team_id as an optional string on KbSearchQuery and KbSpacesQuery (compile-time assertions)", () => {
    expect(searchTeamIdIsOptionalString).toBe(true);
    expect(spacesTeamIdIsOptionalString).toBe(true);
  });

  it("listSpaces takes KbSpacesQuery and may answer KB_INVALID_CONTENT; search keeps its errors", () => {
    expect(KB_ROUTES.listSpaces.requestType).toBe("KbSpacesQuery");
    expect(KB_ROUTES.listSpaces.errors).toEqual(["KB_INVALID_CONTENT"]);
    expect(KB_ROUTES.search.requestType).toBe("KbSearchQuery");
    expect(KB_ROUTES.search.errors).toEqual(["KB_NOT_FOUND", "KB_INVALID_CONTENT", "KB_LIMIT_EXCEEDED"]);
    const row = buildContractFixture().routes.find((r) => r.name === "listSpaces")!;
    expect(row).toMatchObject({ request_type: "KbSpacesQuery", errors: ["KB_INVALID_CONTENT"] });
  });

  it("(a) every invalid-input example belongs to a KB route that lists KB_INVALID_CONTENT", () => {
    const names = Object.keys(KB_INVALID_INPUT_EXAMPLES);
    expect(names.sort()).toEqual(["listSpaces", "search", "spaceActivity"]);
    for (const name of names) {
      expect(Object.keys(KB_ROUTES)).toContain(name);
      expect(KB_ROUTES[name as KbRouteName].errors).toContain("KB_INVALID_CONTENT");
      for (const body of Object.values(KB_INVALID_INPUT_EXAMPLES[name as keyof typeof KB_INVALID_INPUT_EXAMPLES])) {
        expect(body.code).toBe("KB_INVALID_CONTENT");
      }
    }
    expect(Object.keys(KB_INVALID_INPUT_EXAMPLES.listSpaces)).toEqual(["team_id"]);
    expect(Object.keys(KB_INVALID_INPUT_EXAMPLES.search)).toEqual(["team_id"]);
    expect(Object.keys(KB_INVALID_INPUT_EXAMPLES.spaceActivity)).toEqual(["limit"]);
  });

  it("(b) every rule of an invalid-input example is a registered rule name", () => {
    const rules = Object.values(KB_INVALID_INPUT_EXAMPLES).flatMap((byParam) => Object.values(byParam).map((body) => body.details.rule));
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(KB_RULE_NAME_LIST as readonly string[]).toContain(rule);
  });

  it("(c) the listSpaces example is the real rejection of a malformed team_id, raised before any dependency is used", async () => {
    const error = await new KbSpacesService({} as never, {} as never).list(reader, { teamId: "nope" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(KbDomainError);
    expect((error as KbDomainError).getStatus()).toBe(KB_ERROR_STATUS.KB_INVALID_CONTENT);
    expect((error as KbDomainError).getResponse()).toStrictEqual(KB_INVALID_INPUT_EXAMPLES.listSpaces.team_id);
  });

  it("(d) the search example is the body of the search invalid-input rule", () => {
    expect(kbInvalidContent("search.invalid_input", "Check the search parameters and try again.").getResponse()).toStrictEqual(
      KB_INVALID_INPUT_EXAMPLES.search.team_id,
    );
  });

  it("(e) the spaceActivity example is the real rejection of a malformed limit, raised before any dependency is used (ALY-158 AC-14)", async () => {
    const error = await new KbSpaceActivityService({} as never, {} as never, {} as never).activity(reader, "_company", { limit: "0" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(KbDomainError);
    expect((error as KbDomainError).getStatus()).toBe(KB_ERROR_STATUS.KB_INVALID_CONTENT);
    expect((error as KbDomainError).getResponse()).toStrictEqual(KB_INVALID_INPUT_EXAMPLES.spaceActivity.limit);
  });

  it("is published as the trailing invalid_input_examples key; the one-per-code error examples are unchanged", () => {
    const fixture = buildContractFixture();
    expect(Object.keys(fixture).at(-1)).toBe("invalid_input_examples");
    expect(fixture.invalid_input_examples).toStrictEqual(KB_INVALID_INPUT_EXAMPLES);
    expect(fixture.errors.KB_INVALID_CONTENT.details).toEqual({ rule: "content.link_target" });
  });
});

describe("search modes (ALY-48 AC-06, AC-07)", () => {
  it("the hybrid example has exactly the full-text hit shape; only mode and the rank value differ", () => {
    const fts = KB_RESPONSE_EXAMPLES.KbSearchResult.items[0]!;
    const hybrid = KB_RESPONSE_EXAMPLES.KbSearchResultHybrid.items[0]!;
    expect(diffAgainstExample("KbSearchResult", KB_RESPONSE_EXAMPLES.KbSearchResultHybrid)).toEqual([]);
    expect(fts.mode).toBe("fts");
    expect(hybrid.mode).toBe("hybrid");
    expect({ ...hybrid, mode: fts.mode, rank: fts.rank }).toEqual(fts);
    expect(hybrid.rank).toBeCloseTo(1 / 61 + 1 / 62, 9);
  });

  it("every hit carries heading_index, a number or null, never omitted (ALY-54 AC-07, D-04)", () => {
    for (const type of ["KbSearchResult", "KbSearchResultHybrid"] as const) {
      const hit = KB_RESPONSE_EXAMPLES[type].items[0]! as unknown as Record<string, unknown>;
      expect(typeof hit.heading_index).toBe("number");
      const { heading_index: _index, ...withoutIndex } = hit;
      expect(diffAgainstExample("KbSearchResult", { items: [withoutIndex] })).toEqual(["KbSearchResult.items[0].heading_index: missing"]);
      // null: a chunk indexed before the column existed, until its backfill re-index
      expect(diffAgainstExample("KbSearchResult", { items: [{ ...hit, heading_index: null }] })).toEqual([]);
      expect(diffAgainstExample("KbSearchResult", { items: [{ ...hit, heading_index: "1" }] })).toEqual([
        "KbSearchResult.items[0].heading_index: expected number, got string",
      ]);
    }
    expect(KB_OPTIONAL_RESPONSE_KEYS).not.toContain("KbSearchHit.heading_index");
  });
});

describe("markdown corpus (AC-16, AC-41)", () => {
  it("has 30+ documents with unique ids covering the required features", () => {
    expect(MARKDOWN_CORPUS.length).toBeGreaterThanOrEqual(30);
    expect(new Set(MARKDOWN_CORPUS.map((d) => d.id)).size).toBe(MARKDOWN_CORPUS.length);
    const features = new Set(MARKDOWN_CORPUS.flatMap((d) => d.features));
    for (const f of ["crlf", "setext", "nested-list", "inner-fence", "table", "reference-definition", "front-matter", "zwj", "pt-br"]) {
      expect(features).toContain(f);
    }
    expect(new Set(MARKDOWN_CORPUS.map((d) => d.style))).toEqual(new Set(["agent", "editor"]));
  });

  it("every document is accepted by the content guard and splits losslessly", () => {
    for (const d of MARKDOWN_CORPUS) {
      expect({ id: d.id, violation: validateContent(d.markdown) }).toEqual({ id: d.id, violation: null });
      const blocks = parseMarkdown(d.markdown);
      expect({ id: d.id, joined: blocks.map((b) => b.raw).join("") }).toEqual({ id: d.id, joined: d.markdown });
    }
  });
});

describe("fixtures (D-06, AC-41)", () => {
  const files = generated();

  it("the manifest holds the sha256 of both fixtures", () => {
    const manifest = JSON.parse(files["manifest.json"]);
    expect(manifest.files["contract.json"].sha256).toBe(sha256(files["contract.json"]));
    expect(manifest.files["markdown-corpus.json"].sha256).toBe(sha256(files["markdown-corpus.json"]));
  });

  it.each(["contract.json", "markdown-corpus.json", "manifest.json"] as const)(
    "%s matches the committed file (regenerate with UPDATE_KB_FIXTURES=1)",
    (name) => {
      const path = join(FIXTURE_DIR, name);
      if (UPDATE) writeFileSync(path, files[name]);
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(files[name]);
    },
  );

  it("the committed manifest matches the committed files", () => {
    const manifest = JSON.parse(readFileSync(join(FIXTURE_DIR, "manifest.json"), "utf8"));
    for (const name of ["contract.json", "markdown-corpus.json"]) {
      expect(manifest.files[name].sha256).toBe(sha256(readFileSync(join(FIXTURE_DIR, name), "utf8")));
    }
  });
});
