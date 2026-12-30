import { SECTOR_ORDER } from "@/lib/memory-graph-v2/sectors";
import type { TMemoryImportance, TMemoryReaderParams, TMemoryScope } from "@/types/memory.types";

// Memories URL contract (ALY-127, D-15, BR-02). The reader keeps its state in the query string of `/memories`:
// `memory=<uuid>`, `new=1`, `q`, `sort`, `sectors`, `tags`, `imp`, `scope`, `lens=1`, `depth=1|2`. Every
// value is validated against its allow-list; an invalid one is ignored (never an error, never a 400 loop).
// A key that appears more than once is ambiguous and ignored. URLs are built with URLSearchParams only.
// Pure: no React, no router, so the lens spec and the legacy redirects share it.

export const MEMORIES_SORTS = ["updated", "created", "importance"] as const;
export type MemoriesSort = (typeof MEMORIES_SORTS)[number];
export const MEMORIES_IMPORTANCE = ["low", "medium", "high", "critical"] as const satisfies readonly TMemoryImportance[];
export const MEMORIES_SCOPES = ["personal", "team"] as const satisfies readonly TMemoryScope[];
export const MEMORY_SECTOR_IDS: readonly string[] = SECTOR_ORDER;

export const MAX_QUERY_LENGTH = 2000;
export const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MemoriesUrlState {
  memory?: string;
  creating: boolean;
  q?: string;
  sort: MemoriesSort;
  sectors: string[];
  tags: string[];
  imp?: TMemoryImportance;
  scope?: TMemoryScope;
  lens: boolean;
  depth: 1 | 2;
}

/** The single value of `key`, or undefined when absent or repeated. */
function single(params: URLSearchParams, key: string): string | undefined {
  const all = params.getAll(key);
  return all.length === 1 ? all[0] : undefined;
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined {
  return allowed.find((candidate) => candidate === value);
}

/** A UUID (lowercased) or undefined. */
export function parseUuid(value: string | null | undefined): string | undefined {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : undefined;
}

/** Trimmed text cut at 2000 characters (never inside a surrogate pair); undefined when empty. */
export function normalizeQuery(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  let text = value.trim();
  if (text.length > MAX_QUERY_LENGTH) {
    text = text.slice(0, MAX_QUERY_LENGTH);
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
    text = text.trim();
  }
  return text === "" ? undefined : text;
}

function csv(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(",").map((part) => part.trim()).filter((part) => part !== "");
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export function parseMemoriesSearch(params: URLSearchParams): MemoriesUrlState {
  const tags = unique(csv(single(params, "tags")).filter((tag) => tag.length <= MAX_TAG_LENGTH)).slice(0, MAX_TAGS);
  return {
    memory: parseUuid(single(params, "memory")),
    creating: single(params, "new") === "1",
    q: normalizeQuery(single(params, "q")),
    sort: oneOf(single(params, "sort"), MEMORIES_SORTS) ?? "updated",
    sectors: unique(csv(single(params, "sectors")).filter((s) => MEMORY_SECTOR_IDS.includes(s))),
    tags,
    imp: oneOf(single(params, "imp"), MEMORIES_IMPORTANCE),
    scope: oneOf(single(params, "scope"), MEMORIES_SCOPES),
    lens: single(params, "lens") === "1",
    depth: single(params, "depth") === "2" ? 2 : 1,
  };
}

const OWNED_KEYS = ["memory", "new", "q", "sort", "sectors", "tags", "imp", "scope", "lens", "depth"] as const;

/**
 * Writes `state` over `base`: the contract keys are rebuilt (defaults and empty values omitted), any other
 * param of `base` is kept. Returns a new URLSearchParams.
 */
export function serializeMemoriesState(state: Partial<MemoriesUrlState>, base?: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(base);
  for (const key of OWNED_KEYS) next.delete(key);
  const memory = parseUuid(state.memory);
  if (memory) next.set("memory", memory);
  if (state.creating) next.set("new", "1");
  const q = normalizeQuery(state.q);
  if (q) next.set("q", q);
  if (state.sort && state.sort !== "updated" && MEMORIES_SORTS.includes(state.sort)) next.set("sort", state.sort);
  const sectors = unique((state.sectors ?? []).filter((s) => MEMORY_SECTOR_IDS.includes(s)));
  if (sectors.length) next.set("sectors", sectors.join(","));
  const tags = unique((state.tags ?? []).map((t) => t.trim()).filter((t) => t !== "" && !t.includes(",")))
    .filter((t) => t.length <= MAX_TAG_LENGTH)
    .slice(0, MAX_TAGS);
  if (tags.length) next.set("tags", tags.join(","));
  if (state.imp && MEMORIES_IMPORTANCE.includes(state.imp)) next.set("imp", state.imp);
  if (state.scope && MEMORIES_SCOPES.includes(state.scope)) next.set("scope", state.scope);
  if (state.lens) next.set("lens", "1");
  if (state.depth === 2) next.set("depth", "2");
  return next;
}

const API_SORT: Record<MemoriesSort, NonNullable<TMemoryReaderParams["sort"]>> = {
  updated: "updatedAt",
  created: "createdAt",
  importance: "priority",
};

/** The list request for the URL state (always newest/highest first). */
export function toReaderParams(state: MemoriesUrlState): TMemoryReaderParams {
  const params: TMemoryReaderParams = { sort: API_SORT[state.sort], order: "desc" };
  if (state.q) params.query = state.q;
  if (state.sectors.length) params.sectors = state.sectors;
  if (state.tags.length) params.tags = state.tags;
  if (state.imp) params.importance = state.imp;
  if (state.scope) params.scope = state.scope;
  return params;
}

/** Number of active filters (sectors, tags, importance and scope each count once; search and sort do not). */
export function activeFilterCount(state: MemoriesUrlState): number {
  return (state.sectors.length ? 1 : 0) + (state.tags.length ? 1 : 0) + (state.imp ? 1 : 0) + (state.scope ? 1 : 0);
}

export const MEMORIES_PATH = "/memories";

/** `/memories` plus the query string for `state` (router-relative: works under BrowserRouter and HashRouter). */
export function memoriesHref(state: Partial<MemoriesUrlState>): string {
  const query = serializeMemoriesState(state).toString();
  return query ? `${MEMORIES_PATH}?${query}` : MEMORIES_PATH;
}

/**
 * Target of the legacy `/memories/<segment>` routes (browse, dashboard, graph-v2, unknown), for a
 * `<Navigate replace>`: `?search=` becomes `q`; a single valid `?root=<uuid>` of graph-v2 becomes
 * `memory=<uuid>&lens=1`. Everything else is dropped. The result is router-relative (no origin, no `#`), so
 * HashRouter keeps its hash route. Returns null for `/memories` and `/memories/graph`, which are not legacy routes.
 */
export function legacyRedirectTarget(pathname: string, search: string): string | null {
  const segments = pathname.split("/").filter((part) => part !== "");
  const at = segments.indexOf("memories");
  const segment = at >= 0 ? segments[at + 1] : undefined;
  if (segment === undefined || segment === "graph") return null;
  const params = new URLSearchParams(search);
  const state: Partial<MemoriesUrlState> = { q: normalizeQuery(single(params, "search")) };
  if (segment === "graph-v2") {
    const root = parseUuid(single(params, "root"));
    if (root) {
      state.memory = root;
      state.lens = true;
    }
  }
  return memoriesHref(state);
}
