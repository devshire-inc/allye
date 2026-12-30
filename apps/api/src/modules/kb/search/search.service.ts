import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { isStorableText } from "../content/text-storable.js";
import { SPACE_KEY_PATTERN } from "../domain/short-id.js";
import type { KbSearchHit, KbSearchMode, KbSearchResult, KbSpaceKind } from "../kb.contract.js";
import { kbInvalidContent, kbLimitExceeded, kbNotFound } from "../kb.errors.js";
import { KbRateLimiter } from "../limits/kb-rate-limiter.js";
import { KbPageResolver } from "../pages/kb-page-resolver.js";
import { pageUrlPath, spaceKeyOf } from "../pages/kb-page-url.js";
import { KbPagesRepository } from "../pages/kb-pages.repository.js";
import { capabilitiesOf } from "../policy/kb-policy.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { projectTeamScope } from "../policy/project-team-scope.js";
import type { KbSpaceRecord } from "../spaces/kb-spaces.repository.js";
import { KB_COMPANY_SPACE_KEY, KB_PERSONAL_SPACE_KEY } from "../spaces/kb-spaces.service.js";
import { KbEmbeddingStateRepository } from "./infrastructure/kb-embedding-state.repository.js";
import { KbSearchQueryTooComplexError, KbSearchRepository, KbSearchRow } from "./infrastructure/kb-search.repository.js";
import { KbTenantSettingsRepository } from "./infrastructure/kb-tenant-settings.repository.js";
import { KbEmbedder } from "./kb-embedder.js";
import { KbEmbeddingConfig } from "./kb-embedding-config.js";
import { isQueryVector, KB_QUERY_VECTOR_DIMENSIONS, vectorLiteral } from "./vector-search.js";
import type { KbQueryVector } from "./vector-search.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Letters and decimal digits: what the `simple` parser keeps (superscripts and the like are dropped by it). */
const WORD_CHARACTER = /[\p{L}\p{Nd}]/u;
const SPACE_KINDS: readonly KbSpaceKind[] = ["company", "project", "personal"];
const MAX_REF_LENGTH = 64;
const MAX_QUERY_CHARS = 500;
/**
 * Terms plus `or` operators of one query. A cheap pre-filter only: the real bound on the cost of the
 * tsquery is its node count, checked in SQL (128, a specific 422 above it).
 */
const MAX_QUERY_TERMS = 32;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
/** AC-05: readable spaces bound as parameters; more than this is KB_LIMIT_EXCEEDED. */
const MAX_READABLE_SPACES = 500;
/** Upper bound of the query embedding call (ALY-48); a timeout is a port failure: full text only. */
export const KB_QUERY_EMBED_TIMEOUT_MS = 5_000;

/** Why the vector leg did not run for a request (logged as a code, never with content). */
type VectorSkip = "disabled" | "tenant_disabled" | "state_missing" | "unavailable" | "port_error" | "invalid_vector" | "model_mismatch";

/** Raw query-string values: the service interprets them (a bad value is a specific 422, never a 400). */
export interface KbSearchInput {
  q?: unknown;
  space?: unknown;
  space_kind?: unknown;
  project?: unknown;
  under_page?: unknown;
  include_personal?: unknown;
  limit?: unknown;
  /** ALY-155: narrows only the default readable-space resolution to that team's project spaces. */
  team_id?: unknown;
}

interface ParsedInput {
  text: string;
  /** False for an empty, punctuation-only or negation-only query and for any branch with no positive term. */
  hasPositiveTerm: boolean;
  limit: number;
  space: string | null;
  spaceKind: KbSpaceKind | null;
  project: string | null;
  underPage: string | null;
  includePersonal: boolean;
}

const invalidInput = () => kbInvalidContent("search.invalid_input", "Check the search parameters and try again.");

/**
 * Optional string parameter: absent (undefined, null or empty) is `null`. Query-string values reach the
 * service as strings (or arrays/objects for `a[]=`/`a[b]=` forms, which are refused).
 */
function optionalString(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw invalidInput();
  return value;
}

function parseBoolean(value: unknown): boolean {
  const text = optionalString(value);
  if (text === null || text === "false") return false;
  if (text === "true") return true;
  throw invalidInput();
}

/**
 * Shape of a websearch-style query, without interpreting more than the guard needs: a token is a run
 * of non-space characters or a quoted phrase; a leading `-` negates it; a bare `or` separates
 * branches; a token with no letter or digit is punctuation and counts for nothing. `matchesAll` is
 * true when some branch has no positive term (`-a or b` compiles to `!a | b`): the statement refuses
 * those too, this is the cheap short-circuit.
 */
function analyzeQuery(text: string): { terms: number; operators: number; matchesAll: boolean; hasPositive: boolean } {
  let terms = 0;
  let operators = 0;
  const branches: Array<{ tokens: number; positive: number }> = [{ tokens: 0, positive: 0 }];
  const n = text.length;
  let i = 0;
  while (i < n) {
    while (i < n && /\s/.test(text[i]!)) i += 1;
    if (i >= n) break;
    let negated = false;
    if (text[i] === "-" && i + 1 < n && !/\s/.test(text[i + 1]!)) {
      negated = true;
      i += 1;
    }
    let body: string;
    let quoted = false;
    if (text[i] === '"') {
      quoted = true;
      const close = text.indexOf('"', i + 1);
      const end = close < 0 ? n : close;
      body = text.slice(i + 1, end);
      i = close < 0 ? n : close + 1;
    } else {
      let j = i;
      while (j < n && !/\s/.test(text[j]!) && text[j] !== '"') j += 1;
      body = text.slice(i, j);
      i = j === i ? i + 1 : j;
    }
    if (!quoted && !negated && body.toLowerCase() === "or") {
      operators += 1;
      branches.push({ tokens: 0, positive: 0 });
      continue;
    }
    if (WORD_CHARACTER.test(body)) {
      terms += 1;
      const branch = branches[branches.length - 1]!;
      branch.tokens += 1;
      if (!negated) branch.positive += 1;
    }
  }
  const used = branches.filter((b) => b.tokens > 0);
  return {
    terms,
    operators,
    matchesAll: used.some((b) => b.positive === 0),
    hasPositive: used.length > 0 && used.some((b) => b.positive > 0),
  };
}

function parseInput(input: KbSearchInput): ParsedInput {
  const rawQuery = input.q;
  if (rawQuery !== undefined && rawQuery !== null && typeof rawQuery !== "string") throw invalidInput();
  const text = typeof rawQuery === "string" ? rawQuery.trim() : "";
  // 500 characters are 500 code points; 1000 UTF-16 units is the cheap bound before counting them.
  if (text.length > MAX_QUERY_CHARS * 2 || [...text].length > MAX_QUERY_CHARS) {
    throw kbLimitExceeded("search_query_length", { hint: "Shorten the query to 500 characters." });
  }

  let limit = DEFAULT_LIMIT;
  const rawLimit = optionalString(input.limit);
  if (rawLimit !== null) {
    if (!/^[0-9]{1,6}$/.test(rawLimit) || Number(rawLimit) < 1) throw invalidInput();
    if (Number(rawLimit) > MAX_LIMIT) throw kbLimitExceeded("search_limit", { hint: "Ask for at most 20 results." });
    limit = Number(rawLimit);
  }

  const kind = optionalString(input.space_kind);
  if (kind !== null && !SPACE_KINDS.includes(kind as KbSpaceKind)) throw invalidInput();
  const shape = analyzeQuery(text);
  if (shape.terms + shape.operators > MAX_QUERY_TERMS) throw invalidInput();
  return {
    text,
    hasPositiveTerm: shape.hasPositive && !shape.matchesAll,
    limit,
    space: optionalString(input.space),
    spaceKind: kind as KbSpaceKind | null,
    project: optionalString(input.project),
    underPage: optionalString(input.under_page),
    includePersonal: parseBoolean(input.include_personal),
  };
}

/**
 * Full-text search of the knowledge base (ALY-43 BR-01, AC-05, AC-06, AC-07, AC-23, AC-24, D-30, D-33).
 *
 * Order of a request:
 *  1. Input validation (specific 422s: query length, term cap, limit, enums, malformed values, a
 *     malformed `team_id`). It runs BEFORE scope resolution on purpose and is not an oracle: it looks
 *     only at the request itself, so the answer is the same for every caller and says nothing about
 *     which space, project or page exists or is readable. The query text is never echoed.
 *  2. Scope resolution as the caller (`KB_NOT_FOUND`, identical for unknown, foreign, unreadable and
 *     orphaned; ALY-42 D-04).
 *  3. An empty 200, with no SQL and no budget, for a query without a positive word term (empty,
 *     punctuation only, negation only), an inactive caller or a personal space that does not exist yet.
 *  4. The readable spaces bound as parameters (cap 500, counted after the kind, personal and team
 *     rules). `team_id` (ALY-155 BR-01, BR-02, BR-03, D-03) narrows ONLY this default resolution to the
 *     project spaces of that team (none for a team the caller is not in); an explicit `space`,
 *     `project` or `under_page` wins and is resolved and authorized exactly as without it.
 *  5. The `searches` budget. It is spent AFTER scope and policy on purpose (ALY-42 D-04): a caller who
 *     cannot read a scope can neither burn the budget nor learn from it. The per-IP `@Throttle` of the
 *     controller stays as the coarse net.
 *  6. ONE statement under a 3 s `statement_timeout` whose WHERE carries the ACL (tenant, readable
 *     space ids, live page, live space, the read policy again, the personal opt-in). Nothing is
 *     filtered after the query. A cancelled statement is a content-free 503 with `Retry-After`.
 *
 * Hybrid (ALY-48 AC-04, AC-06, AC-07, AC-08, D-112): after the budget, when embeddings are active
 * (version configured, global flag on) and the tenant's `embeddings_enabled` (read uncached, tenant
 * from the principal only) and the persisted current model exists, the query is embedded through
 * `KbEmbedder.embedQuery` pinned to KB_EMBEDDING_VERSION. A port failure, a vector that is not 768
 * finite numbers, or a model/dimensions other than the persisted current makes the request full text
 * only (`mode: "fts"`): a query result never marks, writes or changes the current model. Otherwise the
 * repository runs the hybrid statement (both legs under the same ACL WHERE, RRF in SQL) and every hit
 * is `mode: "hybrid"` with the RRF score as `rank`. Disabled = zero port calls.
 *
 * Personal results are opt-in, in exactly three forms: `space_kind=personal`, `space=~me`,
 * `include_personal=true`. Any other scope that lands in the caller's own personal space (its UUID, an
 * `under_page` of one of its pages) resolves but returns no hit without one of them.
 * Hits can lag edits: the snippet and breadcrumb are those of the indexed chunk, `stale` tells so.
 * The query text and the content are never logged or echoed.
 */
@Injectable()
export class KbSearchService {
  constructor(
    private readonly resolver: KbPageResolver,
    private readonly pages: KbPagesRepository,
    private readonly repository: KbSearchRepository,
    private readonly limiter: KbRateLimiter,
    private readonly embedder: KbEmbedder,
    private readonly embeddingConfig: KbEmbeddingConfig,
    private readonly tenantSettings: KbTenantSettingsRepository,
    private readonly embeddingState: KbEmbeddingStateRepository,
  ) {}

  async search(principal: KbPrincipal, input: KbSearchInput): Promise<KbSearchResult> {
    const started = Date.now();
    const parsed = parseInput(input);
    // null = no filter; validated with the other parameters, before any scope is resolved.
    const projectTeamIds = projectTeamScope(principal, input.team_id, invalidInput);

    // The only three opt-in forms; a scope that resolves to a personal space never turns it on.
    const optedIn = parsed.includePersonal || parsed.spaceKind === "personal" || parsed.space === KB_PERSONAL_SPACE_KEY;
    let emptyScope = false;
    let scopeIds: string[] | null = null;
    let subtreeRootId: string | null = null;
    const scoped = (space: KbSpaceRecord) => {
      if (space.descriptor.kind === "personal" && !optedIn) emptyScope = true;
      const ids = [space.id];
      scopeIds = scopeIds === null ? ids : scopeIds.filter((id) => ids.includes(id));
    };

    if (parsed.space !== null) {
      if (parsed.space === KB_PERSONAL_SPACE_KEY) {
        const own = principal.active ? await this.pages.findPersonalSpace(principal.tenantId, principal.userId) : null;
        if (!own) emptyScope = true;
        else scoped(this.readableOrThrow(principal, own));
      } else {
        scoped(this.readableOrThrow(principal, await this.findSpace(principal, parsed.space)));
      }
    }
    if (parsed.project !== null) {
      const id = await this.findProjectSpaceId(principal, parsed.project);
      const record = id === null ? null : await this.pages.findSpaceById(this.pages.client, principal.tenantId, id);
      scoped(this.readableOrThrow(principal, record));
    }
    if (parsed.underPage !== null) {
      const resolved = await this.resolver.resolveReadable(principal, parsed.underPage);
      if (resolved.page.deletedAt !== null) throw kbNotFound();
      subtreeRootId = resolved.page.id;
      scoped(resolved.space);
    }

    if (!principal.active || emptyScope || !parsed.hasPositiveTerm || !isStorableText(parsed.text)) {
      return { items: [] };
    }

    let spaceIds: string[];
    if (scopeIds !== null) {
      spaceIds = scopeIds;
    } else {
      // Without a filter the option key is omitted, so the call and its SQL are those of the previous release.
      spaceIds = await this.repository.readableSpaceIds(principal, {
        spaceKind: parsed.spaceKind,
        includePersonal: optedIn,
        ...(projectTeamIds === null ? {} : { projectTeamIds }),
      });
      if (spaceIds.length > MAX_READABLE_SPACES) {
        throw kbLimitExceeded("search_readable_spaces", { hint: "Narrow the search with space or project." });
      }
    }
    if (spaceIds.length === 0) return { items: [] };

    await this.limiter.consume({ tenantId: principal.tenantId, userId: principal.userId }, "searches");

    // The tsquery node-count preflight (> 128 nodes, or 0) runs in the search transaction, so a
    // query it refuses has already been embedded. Not computable here without an extra round trip
    // (quoted phrases expand to more nodes than the term count). The cost is bounded: at most one port
    // call per request, after scope, policy and the `searches` budget (60/min per user) were spent.
    const embedStarted = Date.now();
    const query = await this.queryVector(principal, parsed.text);
    const embedMs = Date.now() - embedStarted;
    const mode: KbSearchMode = query.vector === null ? "fts" : "hybrid";

    const sqlStarted = Date.now();
    let rows: KbSearchRow[];
    try {
      rows = await this.repository.search({
        tenantId: principal.tenantId,
        text: parsed.text,
        limit: parsed.limit,
        spaceIds,
        principal,
        spaceKind: parsed.spaceKind,
        includePersonal: optedIn,
        subtreeRootId,
        vector: query.vector,
      });
    } catch (error) {
      if (error instanceof KbSearchQueryTooComplexError) throw invalidInput();
      const sqlState = unavailableCode(error);
      if (sqlState !== null) {
        this.logTimeout(Date.now() - started, sqlState, mode);
        throw searchUnavailable();
      }
      throw error;
    }
    this.logSearch({
      mode,
      resultCount: rows.length,
      durationMs: Date.now() - started,
      embedMs,
      sqlMs: Date.now() - sqlStarted,
      vectorSkip: query.skip,
      scoped: scopeIds !== null,
      subtree: subtreeRootId !== null,
      spaceKind: parsed.spaceKind,
      includePersonal: optedIn,
      teamFiltered: projectTeamIds !== null && scopeIds === null,
    });
    return { items: rows.map((row) => toHit(row, mode)) };
  }

  /**
   * The checked query vector, or why the vector leg does not run. Order (AC-04 first): configuration,
   * the tenant flag (uncached), the persisted current model; only then the port. Never throws: any
   * failure is full text only. Never marks or writes anything (D-112: query results never mark).
   */
  private async queryVector(principal: KbPrincipal, text: string): Promise<{ vector: KbQueryVector | null; skip: VectorSkip | null }> {
    const skip = (reason: VectorSkip) => ({ vector: null, skip: reason });
    const config = this.embeddingConfig;
    const version = config.version();
    if (!config.embeddingsActive() || version === null) return skip("disabled");
    let current: { model: string; dimensions: number } | null;
    try {
      if (((await this.tenantSettings.findEmbeddingsEnabled(principal.tenantId)) ?? true) === false) return skip("tenant_disabled");
      current = await this.embeddingState.readCurrent();
    } catch {
      return skip("unavailable");
    }
    if (!current) return skip("state_missing");
    let result: { vector: unknown; model: unknown; dimensions: unknown };
    try {
      result = await this.embedder.embedQuery(text, {
        version,
        tenantId: principal.tenantId,
        signal: AbortSignal.timeout(KB_QUERY_EMBED_TIMEOUT_MS),
      });
    } catch {
      return skip("port_error");
    }
    // 768 finite numbers, not all zero (a zero vector has no cosine direction).
    if (!result || result.dimensions !== KB_QUERY_VECTOR_DIMENSIONS || !isQueryVector(result.vector)) return skip("invalid_vector");
    if (result.model !== current.model || result.dimensions !== current.dimensions) return skip("model_mismatch");
    return { vector: { literal: vectorLiteral(result.vector), model: current.model, dimensions: current.dimensions }, skip: null };
  }

  /**
   * TEST ONLY (ALY-43.10 ACL differential). No HTTP route, no limiter, no policy, no personal
   * filter: the same statement as `search` over every live page of the tenant, so a test can compare
   * the scoped answer with what an unscoped answer holds. Never call it from a controller or a service.
   */
  async searchUnscopedForDifferential(tenantId: string, text: string, options: { limit?: number } = {}): Promise<KbSearchHit[]> {
    const rows = await this.repository.searchUnscopedForTest({
      tenantId,
      text: text.trim(),
      limit: options.limit ?? MAX_LIMIT,
    });
    return rows.map((row) => toHit(row, "fts"));
  }

  /** The caller can read the space or the answer is `KB_NOT_FOUND` (unknown, foreign, orphaned, no access). */
  private readableOrThrow(principal: KbPrincipal, space: KbSpaceRecord | null | undefined): KbSpaceRecord {
    if (!space || !capabilitiesOf(principal, space.descriptor).read) throw kbNotFound();
    return space;
  }

  /** Space UUID, `_company` or a project key, inside the tenant. Anything else never reaches the database. */
  private async findSpace(principal: KbPrincipal, ref: string): Promise<KbSpaceRecord | null> {
    if (!principal.active || ref.length > MAX_REF_LENGTH || !isStorableText(ref)) return null;
    if (UUID_PATTERN.test(ref)) return this.pages.findSpaceById(this.pages.client, principal.tenantId, ref.toLowerCase());
    if (ref !== KB_PERSONAL_SPACE_KEY && SPACE_KEY_PATTERN.test(ref)) return this.pages.findSpaceByKey(principal.tenantId, ref);
    return null;
  }

  private async findProjectSpaceId(principal: KbPrincipal, ref: string): Promise<string | null> {
    if (!principal.active || ref.length > MAX_REF_LENGTH || !isStorableText(ref)) return null;
    const isKey = SPACE_KEY_PATTERN.test(ref) && ref !== KB_PERSONAL_SPACE_KEY && ref !== KB_COMPANY_SPACE_KEY;
    if (!UUID_PATTERN.test(ref) && !isKey) return null;
    return this.repository.findProjectSpaceId(principal.tenantId, UUID_PATTERN.test(ref) ? ref.toLowerCase() : ref);
  }

  private logTimeout(durationMs: number, errorCode: string, mode: KbSearchMode): void {
    try {
      LoggerService.logWarn("kb search cancelled by statement_timeout", {
        service: "KbSearchService",
        method: "search",
        data: { code: "KB_SEARCH_TIMEOUT", mode, duration_ms: durationMs, error_code: errorCode },
      });
    } catch {
      /* logging never changes the outcome */
    }
  }

  private logSearch(data: {
    mode: KbSearchMode;
    resultCount: number;
    durationMs: number;
    embedMs: number;
    sqlMs: number;
    vectorSkip: VectorSkip | null;
    scoped: boolean;
    subtree: boolean;
    spaceKind: KbSpaceKind | null;
    includePersonal: boolean;
    /** The team filter narrowed the default resolution (an explicit scope ignores it). Never the id. */
    teamFiltered: boolean;
  }): void {
    try {
      LoggerService.logInfo("kb search", {
        service: "KbSearchService",
        method: "search",
        data: {
          code: "KB_SEARCH",
          mode: data.mode,
          result_count: data.resultCount,
          duration_ms: data.durationMs,
          // Per-leg latency: the query embedding, then the one SQL statement (both legs and the fusion).
          embed_ms: data.embedMs,
          sql_ms: data.sqlMs,
          vector_skip: data.vectorSkip,
          scoped: data.scoped,
          under_page: data.subtree,
          space_kind: data.spaceKind,
          include_personal: data.includePersonal,
          team_filtered: data.teamFiltered,
        },
      });
    } catch {
      /* logging never changes the outcome */
    }
  }
}

/**
 * By code only, never by message: SQLSTATE 57014 (query_canceled, as the driver or Prisma's raw-query
 * error carries it) and P2028 (the transaction could not start in time or ran out of time under pool
 * pressure). Returns the code to log, or null for any other error.
 */
function unavailableCode(error: unknown): string | null {
  const e = error as { code?: unknown; meta?: { code?: unknown } } | null;
  for (const candidate of [e?.code, e?.meta?.code]) {
    if (candidate === "57014" || candidate === "P2028") return candidate;
  }
  return null;
}

/** 503 with `Retry-After` and no detail (the same shape the content guard answers when unavailable). */
function searchUnavailable(): ServiceUnavailableException {
  const err = new ServiceUnavailableException("Search is temporarily unavailable. Retry shortly.");
  (err as ServiceUnavailableException & { headers?: Record<string, string> }).headers = { "Retry-After": "5" };
  return err;
}

/** ALY-43 hit shape, one hit per chunk; in hybrid mode `rank` is the RRF score. */
function toHit(row: KbSearchRow, mode: KbSearchMode): KbSearchHit {
  const space = { descriptor: { kind: row.spaceKind }, projectKey: row.projectKey };
  return {
    id: row.pageId,
    short_id: row.shortId,
    url_path: pageUrlPath(space, row.title, row.shortId),
    space_kind: row.spaceKind,
    space_key: spaceKeyOf(space),
    title: row.title,
    stale: row.stale,
    breadcrumb: row.breadcrumb,
    heading_path: row.headingPath,
    heading_index: row.headingIndex,
    snippet: row.snippet,
    rank: row.rank,
    mode,
  };
}
