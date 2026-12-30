import { useEffect, useMemo, useRef, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { useCan } from "@v2/access";
import { useAuth } from "@/contexts/auth.context";
import { useTeamScope } from "@/hooks/use-active-team-id";
import { useProjects } from "@/hooks/use-projects";
import { useSpecs } from "@/hooks/use-specs";
import { KB_RECENT_LIMIT, getKbIds, kbPrefsTeamId } from "@/lib/kb-local-prefs";
import { toCanonicalSuffix } from "@/lib/kb-url";
import { queryKeys } from "@/lib/query-keys";
import { projectPath, specPath } from "@/lib/projects/routes";
import { kbService } from "@/services/kb.service";
import { paletteStore } from "../palette-store";
import { useShellNav } from "../nav-map";
import { usePaletteExtensionSections } from "./extension";
import { fuzzyHits, matchScore } from "./match";
import type { PaletteItem, PaletteSection } from "./types";

export const PALETTE_DEBOUNCE_MS = 200;
const GROUP_LIMIT = 5;
const SPEC_FETCH_LIMIT = 20;

/** Trailing-edge debounce; an empty value settles immediately so clearing never shows stale results. */
function useSettled(value: string, scopeKey: string): string {
  const [settled, setSettled] = useState("");
  useEffect(() => {
    if (value === "") {
      setSettled("");
      return undefined;
    }
    const timer = window.setTimeout(() => setSettled(value), PALETTE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [value, scopeKey]);
  // A new user/team starts from nothing: whatever settled before belongs to the previous scope.
  const scopeRef = useRef(scopeKey);
  useEffect(() => {
    if (scopeRef.current !== scopeKey) {
      scopeRef.current = scopeKey;
      setSettled("");
    }
  }, [scopeKey]);
  return value === "" ? "" : settled;
}

interface Ranked {
  item: PaletteItem;
  score: number;
}

const top = (ranked: Ranked[]): PaletteItem[] =>
  ranked.sort((a, b) => a.score - b.score).slice(0, GROUP_LIMIT).map((r) => r.item);

/**
 * Sections of the palette for `query` (D-02, BR-08): navigation (permitted destinations only), recents
 * (KB local prefs of this user and tenant), projects and specs of the current team. Responses are only
 * used for the query they answer (`settled === query`), and a team or user change clears the palette
 * and the results of the previous scope.
 */
export function usePaletteSections(open: boolean, rawQuery: string): PaletteSection[] {
  const { user, tenant, currentTeamId } = useAuth();
  const userId = user?.id ?? null;
  const tenantId = tenant?.id ?? null;
  const scopeKey = `${tenantId ?? ""}|${userId ?? ""}|${currentTeamId ?? ""}`;
  const query = rawQuery.trim();
  const settled = useSettled(query, scopeKey).trim();
  const current = settled === query;

  // Team switch / sign-out: close, clear the query, discard (BR-08).
  const lastScope = useRef(scopeKey);
  useEffect(() => {
    if (lastScope.current === scopeKey) return;
    lastScope.current = scopeKey;
    paletteStore.reset();
  }, [scopeKey]);

  const nav = useShellNav();
  const canProjects = useCan("nav.projects-tree");
  const canKb = nav.some((group) => group.items.some((item) => item.id === "kb"));

  // Recents: the KB local list only (scoped to user, tenant and the store's team, ALY-156 BR-08), titles
  // through the page query.
  const kbTeamId = kbPrefsTeamId(useTeamScope());
  const recentIds = useMemo(
    () =>
      open && query === "" && canKb && userId
        ? getKbIds({ tenantId, userId, teamId: kbTeamId }, "recent").slice(0, KB_RECENT_LIMIT)
        : [],
    // `open` re-reads the list every time the palette is shown.
    [open, query, canKb, tenantId, userId, kbTeamId],
  );
  const recentQueries = useQueries({
    queries: recentIds.map((id) => ({
      queryKey: queryKeys.kb.page(id),
      queryFn: () => kbService.getPage(id),
      retry: false,
    })),
  });

  const lazy = open && canProjects && query !== "";
  const projects = useProjects(
    { ...(currentTeamId ? { team_id: currentTeamId } : {}), status: "active" },
    { enabled: lazy },
  );
  // useSpecs adds the store's team and waits while it is pending (ALY-156 D-03, D-16): no team_id here.
  const specs = useSpecs({ q: settled, limit: SPEC_FETCH_LIMIT }, { enabled: lazy && settled !== "" });
  const extension = usePaletteExtensionSections(query, settled);

  return useMemo(() => {
    if (!open) return [];
    const sections: PaletteSection[] = [];

    if (query === "") {
      const items = recentQueries.flatMap((result, index): PaletteItem[] => {
        const page = result.data;
        const href = page ? toCanonicalSuffix(page.url_path) : null;
        if (!page || !href) return [];
        return [{ id: `recent-${recentIds[index]}`, kind: "recent", label: page.title, sub: "Knowledge base", href, tile: "¶", hits: [] }];
      });
      if (items.length > 0) sections.push({ id: "recent", label: "RECENT", items });
    }

    const navRanked: Ranked[] = nav.flatMap((group) =>
      group.items.flatMap((item): Ranked[] => {
        const hits = fuzzyHits(item.title, query);
        if (!hits) return [];
        return [
          {
            item: { id: `nav-${item.id}`, kind: "nav", label: item.title, sub: group.label.replace("// ", ""), href: item.path, glyph: item.glyph, hits },
            score: matchScore(hits),
          },
        ];
      }),
    );
    const navItems = query === "" ? navRanked.map((r) => r.item) : top(navRanked);
    if (navItems.length > 0) sections.push({ id: "nav", label: "NAVIGATE", items: navItems });

    if (query !== "" && canProjects) {
      const teamProjects = (projects.data ?? []).filter((p) => !currentTeamId || p.team.id === currentTeamId);
      const projectRanked = teamProjects.flatMap((p): Ranked[] => {
        const hits = fuzzyHits(p.name, query);
        const keyHit = fuzzyHits(p.key, query);
        if (!hits && !keyHit) return [];
        return [
          {
            item: {
              id: `project-${p.id}`,
              kind: "project",
              label: p.name,
              sub: `${p.key} · ${p.specs_count} specs`,
              href: projectPath(p.key),
              tile: p.key.slice(0, 3),
              hits: hits ?? [],
              teamId: p.team.id,
            },
            score: hits ? matchScore(hits) : 99,
          },
        ];
      });
      const projectItems = top(projectRanked);
      if (projectItems.length > 0) sections.push({ id: "projects", label: "PROJECTS", items: projectItems });

      if (current) {
        const byId = new Map(teamProjects.map((p) => [p.id, p]));
        const specRanked = (specs.data ?? []).flatMap((s): Ranked[] => {
          const project = byId.get(s.project_id);
          if (!project) return [];
          const hits = fuzzyHits(s.title, query);
          const keyHit = fuzzyHits(s.key, query);
          // The API already filtered by `q`: keep what it returned even when the fuzzy highlight misses.
          return [
            {
              item: {
                id: `spec-${s.id}`,
                kind: "spec",
                label: s.title,
                sub: `${s.key} · ${s.status.replace("_", " ")}`,
                href: specPath(project.key, s.key),
                tile: s.key.split("-").pop() ?? s.key,
                hits: hits ?? [],
                teamId: project.team.id,
              },
              score: hits ? matchScore(hits) : keyHit ? 50 : 99,
            },
          ];
        });
        const specItems = top(specRanked);
        if (specItems.length > 0) sections.push({ id: "specs", label: "SPECS", items: specItems });
      }
    }

    // Extra sections (KB search, ALY-71.9) are appended here.
    return [...sections, ...extension.filter((s) => s.items.length > 0 || s.notice)];
  }, [open, query, nav, canProjects, projects.data, specs.data, current, currentTeamId, recentQueries, recentIds, extension]);
}

/** Items in display order (keyboard navigation order). */
export function flattenSections(sections: PaletteSection[]): PaletteItem[] {
  return sections.flatMap((s) => s.items);
}
