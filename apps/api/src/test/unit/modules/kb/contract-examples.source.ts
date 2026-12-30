/**
 * One typed example of every response and error body of `kb.contract.ts` (D-06, AC-41). Test-side
 * source of `src/test/fixtures/kb/contract.json`; never imported by production code. Every example is annotated with its contract type, so a shape change that is not reflected
 * here fails the TypeScript build of the test; the contract test then compares the generated
 * `contract.json` with the committed copy, which the consumers copy verbatim.
 *
 * Values are fixed (no clocks, no randomness) so the fixture is byte-stable.
 */
import {
  KB_ROUTE_LIST,
  KbAttachment,
  KbAttachmentDeleteResult,
  KbBacklinkList,
  KbBlockConflictBody,
  KbCapabilities,
  KbCreateResult,
  KbDeleteResult,
  KbDiff,
  KbEmbeddingsSetting,
  KbErrorBodies,
  KbForbiddenBody,
  KbInvalidContentBody,
  KbLimitExceededBody,
  KbMergeResult,
  KbMutationResult,
  KbNotFoundBody,
  KbOutline,
  KbPage,
  KbPresence,
  KbPurgeResult,
  KbReportRow,
  KbRestoreTrashResult,
  KbRestoreVersionResult,
  KbSection,
  KbSessionCloseResult,
  KbSignedUrl,
  KbSignedUrlBatch,
  KbSpace,
  KbSpaceActivity,
  KbSpaceActivityQuery,
  KbSpaceList,
  KbSearchQuery,
  KbSearchResult,
  KbSpacesQuery,
  KbSpecPageList,
  KbStaleRevisionBody,
  KbTrashList,
  KbTree,
  KbUploadUrl,
  KbUsage,
  KbVersion,
  KbVersionList,
  KbRedactionResult,
  kbDelegatedRouteKeys,
} from "../../../../modules/kb/kb.contract.js";

const caps: KbCapabilities = { read: true, write: true, delete: false };
const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const PARENT_ID = "0c6d2a7e-8c35-4b0e-8a0e-4b8f7b1c9d02";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const USER_ID = "11111111-2222-4333-8444-555555555555";
const ATTACHMENT_ID = "7e7e7e7e-0000-4000-8000-00000000a001";
const SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const IDENTITY = {
  id: PAGE_ID,
  short_id: "k7Xp3mQ9ab",
  url_path: "/kb/ALY/deploy-guide-k7Xp3mQ9ab",
  space_kind: "project",
} as const;
const AT = "2026-10-11T12:00:00.000Z";

const space: KbSpace = {
  id: SPACE_ID,
  space_kind: "project",
  key: "ALY",
  name: "Allye",
  project_id: "99999999-0000-4000-8000-000000000009",
  project_key: "ALY",
  archived: false,
  capabilities: caps,
};

const mutation: KbMutationResult = { id: PAGE_ID, revision: 7, version: 3, updated_at: AT };

const page: KbPage = {
  ...IDENTITY,
  space_id: SPACE_ID,
  parent_id: PARENT_ID,
  title: "Deploy guide",
  content_md: "# Deploy guide\n\nRun the pipeline.\n",
  content_sha256: SHA,
  position: "a0",
  version: 3,
  revision: 7,
  canonical: true,
  created_by: USER_ID,
  updated_by: USER_ID,
  created_at: AT,
  updated_at: AT,
  deleted_at: null,
  capabilities: caps,
  copied_from: { short_id: "m2Nn8vRtYz", url_path: "/kb/_company/deploy-template-m2Nn8vRtYz" },
};

const attachment: KbAttachment = {
  id: ATTACHMENT_ID,
  page_id: PAGE_ID,
  status: "ready",
  mime_type: "image/png",
  size_bytes: 20480,
  width: 640,
  height: 480,
  sha256: SHA,
};

const signed: KbSignedUrl = {
  id: ATTACHMENT_ID,
  url: "https://storage.example.invalid/kb/object?token=signed",
  expires_at: AT,
};

export const KB_RESPONSE_EXAMPLES = {
  KbSpaceList: { items: [space] } satisfies KbSpaceList,
  KbTree: {
    space_id: SPACE_ID,
    parent_id: null,
    depth: 2,
    capabilities: caps,
    nodes: [
      {
        ...IDENTITY,
        parent_id: null,
        title: "Deploy guide",
        position: "a0",
        has_children: true,
        version: 3,
        revision: 7,
        updated_at: AT,
      },
    ],
  } satisfies KbTree,
  KbPage: page,
  KbMutationResult: mutation,
  KbCreateResult: { ...mutation, ...IDENTITY } satisfies KbCreateResult,
  KbMergeResult: { ...mutation, merged: true } satisfies KbMergeResult,
  KbRestoreVersionResult: { ...mutation, created: true, restored_from: 2 } satisfies KbRestoreVersionResult,
  KbRestoreTrashResult: {
    ...mutation,
    restored_count: 3,
    delete_batch_id: "b4b4b4b4-0000-4000-8000-0000000000b4",
  } satisfies KbRestoreTrashResult,
  KbDeleteResult: {
    id: PAGE_ID,
    deleted_count: 3,
    delete_batch_id: "b4b4b4b4-0000-4000-8000-0000000000b4",
  } satisfies KbDeleteResult,
  KbPurgeResult: {
    id: PAGE_ID,
    delete_batch_id: "b4b4b4b4-0000-4000-8000-0000000000b4",
    purged_count: 3,
    remaining: false,
  } satisfies KbPurgeResult,
  KbDiff: {
    ...IDENTITY,
    from_version: 2,
    to_version: 3,
    items: [
      { type: "unchanged", from_index: 0, to_index: 0, text: null, from_text: null },
      { type: "changed", from_index: 1, to_index: 1, text: "Run the pipeline.\n", from_text: "Run it.\n" },
      { type: "added", from_index: null, to_index: 2, text: "Check the logs.\n", from_text: null },
      { type: "removed", from_index: 2, to_index: null, text: "Old note.\n", from_text: null },
    ],
  } satisfies KbDiff,
  KbOutline: {
    ...IDENTITY,
    revision: 7,
    headings: [
      { path: ["Deploy guide"], level: 1, index: 0 },
      { path: ["Deploy guide", "Rollback"], level: 2, index: 0 },
    ],
  } satisfies KbOutline,
  KbSection: {
    ...IDENTITY,
    revision: 7,
    path: ["Deploy guide", "Rollback"],
    index: 0,
    level: 2,
    text: "## Rollback\n\nRevert the release.\n",
    section_sha256: SHA,
  } satisfies KbSection,
  KbBacklinkList: {
    page_id: PAGE_ID,
    items: [{ ...IDENTITY, title: "Runbook", snippet: "See the deploy guide for the pipeline steps." }],
    next_cursor: null,
  } satisfies KbBacklinkList,
  KbSearchResult: {
    items: [
      {
        ...IDENTITY,
        space_key: "ALY",
        title: "Deploy guide",
        stale: false,
        breadcrumb: "Allye > Deploy guide > Rollback",
        heading_path: ["Rollback"],
        heading_index: 0,
        snippet: "Revert the release with the previous image tag.",
        rank: 0.0607927,
        mode: "fts",
      },
    ],
  } satisfies KbSearchResult,
  /**
   * The same route when the vector leg ran (ALY-48 AC-06): identical hit shape, `mode: "hybrid"` and
   * `rank` = the RRF score (here 1/61 + 1/62: first in the full-text leg, second in the vector leg).
   */
  KbSearchResultHybrid: {
    items: [
      {
        ...IDENTITY,
        space_key: "ALY",
        title: "Deploy guide",
        stale: false,
        breadcrumb: "Allye > Deploy guide > Rollback",
        heading_path: ["Rollback"],
        heading_index: 0,
        snippet: "Revert the release with the previous image tag.",
        rank: 0.0325224749,
        mode: "hybrid",
      },
    ],
  } satisfies KbSearchResult,
  KbSpecPageList: {
    spec_id: "5e5e5e5e-0000-4000-8000-0000000005e5",
    items: [{ ...IDENTITY, title: "Deploy guide", updated_at: AT, snippet: "Rollback rules follow @ALY-42 for every release." }],
    next_cursor: null,
  } satisfies KbSpecPageList,
  KbVersionList: {
    ...IDENTITY,
    items: [
      {
        version: 3,
        title: "Deploy guide",
        actor_id: USER_ID,
        source: "agent",
        actor_client: "claude-code",
        mission_ref: "ALY-42.4",
        started_at: AT,
        last_save_at: AT,
        closed_at: null,
        restored_from: null,
        redacted_at: null,
      },
    ],
    next_cursor: "3",
  } satisfies KbVersionList,
  KbVersion: {
    ...IDENTITY,
    version: 3,
    title: "Deploy guide",
    content_md: "# Deploy guide\n",
    actor_id: USER_ID,
    source: "human",
    actor_client: null,
    mission_ref: null,
    started_at: AT,
    last_save_at: AT,
    closed_at: AT,
    restored_from: null,
    redacted_at: null,
  } satisfies KbVersion,
  KbTrashList: {
    space_id: SPACE_ID,
    items: [
      {
        ...IDENTITY,
        title: "Old page",
        parent_id: null,
        deleted_at: AT,
        deleted_by: USER_ID,
        delete_batch_id: "b4b4b4b4-0000-4000-8000-0000000000b4",
      },
    ],
  } satisfies KbTrashList,
  KbSpaceActivity: {
    space_id: SPACE_ID,
    agent_updates_24h: 1,
    items: [
      {
        ...IDENTITY,
        title: "Deploy guide",
        updated_at: AT,
        actor_id: USER_ID,
        source: "agent",
        actor_client: "claude-code",
        mission_ref: "ALY-42.4",
      },
    ],
  } satisfies KbSpaceActivity,
  KbRedactionResult: {
    versions_changed: 2,
    page_changed: true,
    copies: [{ id: PARENT_ID, short_id: "m2Nn8vRtYz" }],
  } satisfies KbRedactionResult,
  KbSessionCloseResult: { id: PAGE_ID, closed: true, version: 3 } satisfies KbSessionCloseResult,
  KbPresence: {
    page_id: PAGE_ID,
    editors: [{ user_id: USER_ID, last_seen_at: AT }],
    ttl_seconds: 45,
  } satisfies KbPresence,
  KbUsage: {
    spaces: [
      {
        space_id: SPACE_ID,
        space_kind: "personal",
        key: "~me",
        owner_user_id: USER_ID,
        orphaned: false,
        page_count: 12,
        attachment_bytes: 1048576,
        attachment_count: 3,
        trashed_page_count: 1,
      },
    ],
    total_pages: 12,
    total_attachment_bytes: 1048576,
  } satisfies KbUsage,
  KbEmbeddingsSetting: { embeddings_enabled: true } satisfies KbEmbeddingsSetting,
  KbUploadUrl: {
    attachment_id: ATTACHMENT_ID,
    upload_url: "https://storage.example.invalid/kb/staging?token=staged",
    token: "staging-token",
    expires_at: AT,
  } satisfies KbUploadUrl,
  KbAttachment: attachment,
  KbSignedUrl: signed,
  KbSignedUrlBatch: { items: [signed] } satisfies KbSignedUrlBatch,
  KbAttachmentDeleteResult: { id: ATTACHMENT_ID } satisfies KbAttachmentDeleteResult,
  KbReportRow: {
    ...IDENTITY,
    legacy_id: "legacy-doc-42",
    status: "migrated",
    confidence: "high",
    reason: null,
  } satisfies KbReportRow,
} as const;

const forbidden: KbForbiddenBody = {
  code: "KB_FORBIDDEN",
  message: "You can read this resource but you do not have the right to change it.",
};
const notFound: KbNotFoundBody = {
  code: "KB_NOT_FOUND",
  message: "The requested knowledge base resource was not found.",
};
const stale: KbStaleRevisionBody = {
  code: "KB_STALE_REVISION",
  message: "The page changed since you loaded it. Reload the current content and apply your change to it.",
  details: { revision: 8, content_md: "# Deploy guide\n\nCurrent text.\n", content_sha256: SHA },
};
const conflict: KbBlockConflictBody = {
  code: "KB_BLOCK_CONFLICT",
  message: "The same block was changed on both sides. Resolve the listed conflicts against the current content and save again.",
  details: {
    revision: 8,
    content_md: "# Deploy guide\n\nTheirs.\n",
    content_sha256: SHA,
    conflicts: [{ base_index: 1, mine: "Mine.\n", theirs: "Theirs.\n", kind: "both_changed" }],
  },
};
const limit: KbLimitExceededBody = {
  code: "KB_LIMIT_EXCEEDED",
  message: 'The limit "content_size" was exceeded. Split or shorten the content and save again.',
  details: { limit: "content_size", rule: "limit.content_size" },
};
const invalid: KbInvalidContentBody = {
  code: "KB_INVALID_CONTENT",
  message: 'The content was rejected by the rule "content.link_target". Use plain Markdown, kb-attachment: images and allowed link targets only.',
  details: { rule: "content.link_target" },
};

export const KB_ERROR_EXAMPLES: KbErrorBodies = {
  KB_FORBIDDEN: forbidden,
  KB_NOT_FOUND: notFound,
  KB_BLOCK_CONFLICT: conflict,
  KB_STALE_REVISION: stale,
  KB_LIMIT_EXCEEDED: limit,
  KB_INVALID_CONTENT: invalid,
};

/** Invalid-input examples per route and query parameter, the parameter names checked against the request type. */
type KbInvalidInputExamples = {
  listSpaces: { [K in keyof KbSpacesQuery]?: KbInvalidContentBody };
  search: { [K in keyof KbSearchQuery]?: KbInvalidContentBody };
  spaceActivity: { [K in keyof KbSpaceActivityQuery]?: KbInvalidContentBody };
};

/**
 * ALY-155 AC-14: the exact `KB_INVALID_CONTENT` body of a malformed `team_id` on each route that takes
 * it (the search one is its generic `search.invalid_input` rule); ALY-158: a malformed activity `limit`.
 * Additive: `KB_ERROR_EXAMPLES` keeps one example per code; this map is published as the trailing
 * `invalid_input_examples` key of contract.json.
 */
export const KB_INVALID_INPUT_EXAMPLES = {
  listSpaces: {
    team_id: {
      code: "KB_INVALID_CONTENT",
      message: 'The content was rejected by the rule "spaces.invalid_input". Check the team_id parameter and try again.',
      details: { rule: "spaces.invalid_input" },
    },
  },
  search: {
    team_id: {
      code: "KB_INVALID_CONTENT",
      message: 'The content was rejected by the rule "search.invalid_input". Check the search parameters and try again.',
      details: { rule: "search.invalid_input" },
    },
  },
  spaceActivity: {
    limit: {
      code: "KB_INVALID_CONTENT",
      message: 'The content was rejected by the rule "spaces.invalid_input". Check the limit parameter and try again.',
      details: { rule: "spaces.invalid_input" },
    },
  },
} satisfies KbInvalidInputExamples;

/** HTTP status of every code (also stated in D-04); 429 is the explicit rate-limit variant of KB_LIMIT_EXCEEDED. */
export const KB_ERROR_STATUS_EXAMPLES = {
  KB_FORBIDDEN: 403,
  KB_NOT_FOUND: 404,
  KB_BLOCK_CONFLICT: 409,
  KB_STALE_REVISION: 409,
  KB_LIMIT_EXCEEDED: 422,
  KB_INVALID_CONTENT: 422,
} as const;

/** Keys of `T` declared optional (`key?:`): a required key, nullable or not, is never one. */
type OptionalKeys<T> = Exclude<{ [K in keyof T]: T extends Record<K, T[K]> ? never : K }[keyof T], undefined>;
type ResponseExamples = typeof KB_RESPONSE_EXAMPLES;
/** `"<ResponseType>.<key>"` for every key the contract declares optional on a response type. */
export type KbOptionalResponseKey = {
  [T in keyof ResponseExamples & string]: `${T}.${OptionalKeys<ResponseExamples[T]> & string}`;
}[keyof ResponseExamples & string];

/**
 * ALY-54 D-03: the only top-level response keys a body may OMIT although its example shows them (the
 * conformance diff then skips the `missing` for them; present, they are still compared deeply). Typed
 * so that only a key the contract declares optional can be listed. Published in `contract.json`.
 */
export const KB_OPTIONAL_RESPONSE_KEYS: readonly KbOptionalResponseKey[] = ["KbPage.copied_from"];

/** Structure written to `src/test/fixtures/kb/contract.json`. */
export function buildContractFixture() {
  return {
    contract: "kb",
    contract_version: 1,
    api_prefix: "/api/kb",
    routes: KB_ROUTE_LIST.map((r) => ({
      name: r.name,
      method: r.method,
      path: r.path,
      delegated: r.delegated,
      request_type: r.requestType,
      response_type: r.responseType,
      errors: [...r.errors],
    })),
    delegated_route_keys: kbDelegatedRouteKeys(),
    error_status: KB_ERROR_STATUS_EXAMPLES,
    responses: KB_RESPONSE_EXAMPLES,
    optional_response_keys: KB_OPTIONAL_RESPONSE_KEYS,
    errors: KB_ERROR_EXAMPLES,
    invalid_input_examples: KB_INVALID_INPUT_EXAMPLES,
  };
}

/**
 * AC-41 runtime conformance: deep key-set comparison of a real response body against the contract
 * example of its type. Returns the list of differences (empty when it conforms). A `null` in the body
 * is accepted anywhere (nullable fields), a `null` in the example accepts any value, arrays are
 * compared element by element against the first example element. A key of
 * `KB_OPTIONAL_RESPONSE_KEYS` may be absent (ALY-54 D-03); any other absent key is `missing`.
 */
export function diffAgainstExample(typeName: string, body: unknown): string[] {
  const table = { ...KB_RESPONSE_EXAMPLES, ...KB_ERROR_EXAMPLES } as Record<string, unknown>;
  if (!(typeName in table)) return [`unknown contract type ${typeName}`];
  const optional = new Set<string>(KB_OPTIONAL_RESPONSE_KEYS);
  const problems: string[] = [];
  const walk = (example: unknown, actual: unknown, path: string): void => {
    if (actual === null || example === null) return;
    if (Array.isArray(example)) {
      if (!Array.isArray(actual)) return void problems.push(`${path}: expected array`);
      if (example.length > 0) actual.forEach((item, i) => walk(example[0], item, `${path}[${i}]`));
      return;
    }
    if (typeof example === "object") {
      if (typeof actual !== "object" || Array.isArray(actual)) return void problems.push(`${path}: expected object`);
      const want = Object.keys(example as object);
      const have = Object.keys(actual as object);
      for (const key of want) {
        if (!have.includes(key) && !optional.has(`${path}.${key}`)) problems.push(`${path}.${key}: missing`);
      }
      for (const key of have) if (!want.includes(key)) problems.push(`${path}.${key}: unexpected`);
      for (const key of want) {
        if (have.includes(key)) walk((example as Record<string, unknown>)[key], (actual as Record<string, unknown>)[key], `${path}.${key}`);
      }
      return;
    }
    if (typeof example !== typeof actual) problems.push(`${path}: expected ${typeof example}, got ${typeof actual}`);
  };
  walk(table[typeName], body, typeName);
  return problems;
}

export function assertMatchesExample(typeName: string, body: unknown): void {
  const problems = diffAgainstExample(typeName, body);
  if (problems.length > 0) throw new Error(`response does not match the kb contract: ${problems.join("; ")}`);
}
