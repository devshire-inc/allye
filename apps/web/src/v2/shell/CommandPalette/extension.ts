import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";
import { useAuth } from "@/contexts/auth.context";
import { useTeamScope } from "@/hooks/use-active-team-id";
import { toCanonicalSuffix } from "@/lib/kb-url";
import { queryKeys } from "@/lib/query-keys";
import { scopeEnabled, withActiveTeam } from "@/lib/team-scope";
import { kbService } from "@/services/kb.service";
import type { KbSearchHit } from "@/types/kb.types";
import { readLastHarness } from "../connect/connect-prefs";
import { useShellNav } from "../nav-map";
import { fuzzyHits } from "./match";
import type { PaletteItem, PaletteSection } from "./types";

// KB search section of the palette (ALY-71.9, AC-09, D-02, BR-08). Same request as v1's KbCommandPalette
// (`kbService.search` under `queryKeys.kb.search`), read-only. Used only for the query it answers.

const KB_SEARCH_LIMIT = 10;
const KB_SEARCH_MAX_QUERY = 500;
/** After a rate-limit answer no search is sent for this long (v1 parity). */
export const KB_RATE_LIMIT_PAUSE_MS = 5000;
const KB_STALE_MS = 30_000;
export const KB_UNAVAILABLE_NOTICE = "Search unavailable";

// Control characters and C1 range, as v1 `safeKbPath`.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** In-app KB path of a hit (`/kb/...` only), or null. The section fragment is dropped: opens the page. */
export function kbHitPath(urlPath: unknown): string | null {
  if (typeof urlPath !== "string" || CONTROL.test(urlPath)) return null;
  return toCanonicalSuffix(urlPath);
}

function isRateLimited(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, status } = error as { code?: unknown; status?: unknown };
  return code === "KB_LIMIT_EXCEEDED" || status === 429;
}

function toItems(hits: KbSearchHit[], query: string): PaletteItem[] {
  const seen = new Set<string>();
  return hits.flatMap((hit, index): PaletteItem[] => {
    const href = kbHitPath(hit.url_path);
    if (!href || seen.has(href)) return [];
    seen.add(href);
    return [
      {
        id: `kb-${hit.id}-${index}`,
        kind: "kb",
        label: hit.title,
        sub: hit.breadcrumb || hit.space_key,
        href,
        tile: "¶",
        hits: fuzzyHits(hit.title, query) ?? [],
      },
    ];
  });
}

const NO_SECTIONS: PaletteSection[] = [];

// ACTIONS section (ALY-254.4, AC-25, D-16): shown when a query token and one of these words share a prefix (either
// way, so "conn" and "agents" both reach "connect"/"agent"). Local and instant: no network, no settled query.
const ACTION_KEYWORDS = ["connect", "agent", "setup", "mcp", "install", "oauth"] as const;

/** A token shorter than this is not treated as the start of a keyword ("a" is not "agent"). */
const MIN_PREFIX = 2;

/** True when some whitespace-separated token of `query` is a prefix (2+ chars) of an action keyword, or starts with one. */
export function matchesActionKeyword(query: string): boolean {
  return query
    .toLowerCase()
    .split(/\s+/)
    .some(
      (token) =>
        token !== "" && ACTION_KEYWORDS.some((word) => (token.length >= MIN_PREFIX && word.startsWith(token)) || token.startsWith(word)),
    );
}

const CONNECT_LABEL = "Connect agent";

/** The ACTIONS section for `query` on the page `where`, or none. Connect agent opens through `?connect=<last harness>`. */
export function actionSections(query: string, where: { pathname: string; search: string; hash: string }): PaletteSection[] {
  if (!matchesActionKeyword(query)) return NO_SECTIONS;
  const params = new URLSearchParams(where.search);
  params.set("connect", readLastHarness());
  const rows: Omit<PaletteItem, "hits">[] = [
    {
      id: "action-connect",
      kind: "action",
      label: CONNECT_LABEL,
      sub: "setup guide · status",
      href: `${where.pathname}?${params.toString()}${where.hash}`,
      glyph: "plug",
    },
    { id: "action-devices", kind: "action", label: "Settings › Devices", sub: "paired hooks", href: "/settings?tab=devices", glyph: "settings" },
    {
      id: "action-mcp-apps",
      kind: "action",
      label: "Settings › Security › Connected MCP applications",
      href: "/settings?tab=security",
      glyph: "settings",
    },
  ];
  return [{ id: "actions", label: "ACTIONS", items: rows.map((row) => ({ ...row, hits: fuzzyHits(row.label, query) ?? [] })) }];
}

/**
 * Extra sections appended after the built-in ones. `settledQuery` is the 71.8 debounced query: requests
 * go out only for it, and results show only while it equals `query` (a stale answer is never listed).
 * The cache key carries tenant/user/team, so a scope change can never surface another scope's hits.
 * The search takes the team of the team-scope store (ALY-156 AC-06) in both the request and the key, and
 * waits while that team is pending; company and personal notes stay included.
 */
export function usePaletteExtensionSections(query: string, settledQuery: string): PaletteSection[] {
  const { user, tenant, currentTeamId } = useAuth();
  const teamScope = useTeamScope();
  const nav = useShellNav();
  const { pathname, search: locationSearch, hash } = useLocation();
  const canKb = nav.some((group) => group.items.some((item) => item.id === "kb"));
  const [limited, setLimited] = useState(false);

  const params = withActiveTeam(
    { q: settledQuery.slice(0, KB_SEARCH_MAX_QUERY), include_personal: true, limit: KB_SEARCH_LIMIT },
    teamScope,
  );
  const scope = { tenant: tenant?.id ?? null, user: user?.id ?? null, team: currentTeamId ?? null };
  const search = useQuery({
    queryKey: queryKeys.kb.search({ ...params, scope }),
    queryFn: () => kbService.search(params),
    enabled: canKb && settledQuery !== "" && !limited && scopeEnabled(teamScope),
    retry: false,
    staleTime: KB_STALE_MS,
  });

  useEffect(() => {
    if (search.isError && isRateLimited(search.error)) setLimited(true);
  }, [search.isError, search.error, search.errorUpdatedAt]);
  useEffect(() => {
    if (!limited) return undefined;
    const timer = window.setTimeout(() => setLimited(false), KB_RATE_LIMIT_PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [limited]);
  // A cleared query or a new scope ends the pause.
  const scopeKey = `${scope.tenant}|${scope.user}|${scope.team}`;
  const cleared = query === "";
  useEffect(() => setLimited(false), [scopeKey, cleared]);

  const current = !cleared && query === settledQuery;
  const failed = search.isError || limited;
  const data = search.data;

  const notes = useMemo((): PaletteSection[] => {
    if (!canKb || !current) return NO_SECTIONS;
    if (failed) return [{ id: "kb", label: "NOTES", items: [], notice: KB_UNAVAILABLE_NOTICE }];
    const items = toItems(data ?? [], query);
    return items.length > 0 ? [{ id: "kb", label: "NOTES", items }] : NO_SECTIONS;
  }, [canKb, current, failed, data, query]);

  // Appended after the built-in sections and the notes; reads the last harness when the query or the page changes.
  return useMemo(() => {
    const actions = actionSections(query, { pathname, search: locationSearch, hash });
    return actions.length > 0 ? [...notes, ...actions] : notes;
  }, [notes, query, pathname, locationSearch, hash]);
}
