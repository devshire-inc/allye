import { useMemo } from "react";
import { useNavItems } from "@v2/access";
import type { GlyphName } from "@v2/assets/icons/glyphs";
import { ROUTE_IDS, ROUTE_PATTERNS, type RouteId } from "@v2/switch/route-ids";

// Shell nav map (ALY-71.3, BR-01, D-04). Grouping, glyphs and routes only: visibility and titles come from
// @v2/access `useNavItems` (NAV_PERMISSIONS, the v1 strings), joined here by item id.

export type NavGroupId = "work" | "knowledge" | "workspace";

interface NavEntry {
  id: string;
  glyph: GlyphName;
  /** The route id whose first pattern is the destination. Todos keeps its v1 screen path (D-04). */
  routeId: RouteId;
  /** Route ids that make this destination current (a project's pages keep Projects current). */
  currentFor: readonly RouteId[];
}

export interface NavGroupDef {
  id: NavGroupId;
  label: string;
  entries: readonly NavEntry[];
}

const R = ROUTE_IDS;

export const NAV_GROUPS: readonly NavGroupDef[] = [
  {
    id: "work",
    label: "// WORK",
    entries: [
      { id: "dashboard", glyph: "dashboard", routeId: R.dashboard, currentFor: [R.dashboard] },
      { id: "live", glyph: "live", routeId: R.live, currentFor: [R.live] },
      { id: "projects", glyph: "projects", routeId: R.projects, currentFor: [R.projects, R.project, R.epic, R.spec, R.task] },
      { id: "todos", glyph: "todos", routeId: R.todos, currentFor: [R.todos] },
    ],
  },
  {
    id: "knowledge",
    label: "// KNOWLEDGE",
    entries: [
      { id: "kb", glyph: "kb", routeId: R.kb, currentFor: [R.kb] },
      { id: "memories", glyph: "memories", routeId: R.memories, currentFor: [R.memories] },
      { id: "skills", glyph: "skills", routeId: R.skills, currentFor: [R.skills] },
    ],
  },
  {
    id: "workspace",
    label: "// WORKSPACE",
    entries: [
      { id: "team", glyph: "team", routeId: R.team, currentFor: [R.team] },
      {
        id: "api-catalog",
        glyph: "api",
        routeId: R.apiCatalog,
        currentFor: [R.apiCatalog, R.apiCatalogManage, R.apiCatalogView, R.apiCatalogEdit],
      },
    ],
  },
];

/** Fallback and suffix of every document title (index.html carries the same "Allye"). */
export const APP_TITLE = "Allye";

// Static title per route id (ALY-121.2, BR-02): never a project, page or user name, so the tab title
// cannot leak an entity title or an email. A route id without a row (auth, redirects) keeps APP_TITLE.
const ROUTE_TITLES: Readonly<Partial<Record<RouteId, string>>> = {
  [R.dashboard]: "Home",
  [R.myWork]: "My Work",
  [R.projects]: "Projects",
  [R.project]: "Projects",
  [R.epic]: "Projects",
  [R.spec]: "Projects",
  [R.task]: "Projects",
  [R.kb]: "Knowledge base",
  [R.todos]: "Todos",
  [R.live]: "Live",
  [R.memories]: "Memories",
  [R.skills]: "Skills",
  [R.team]: "Team",
  [R.settings]: "Settings",
  [R.organization]: "Organization",
  [R.apiCatalog]: "API Catalog",
  [R.apiCatalogManage]: "API Catalog",
  [R.apiCatalogView]: "API Catalog",
  [R.apiCatalogEdit]: "API Catalog",
  [R.notFound]: "Page not found",
};

/** `<Title> · Allye` for a mapped route id, plain "Allye" otherwise. */
export function routeDocumentTitle(routeId: RouteId): string {
  const title = ROUTE_TITLES[routeId];
  return title ? `${title} · ${APP_TITLE}` : APP_TITLE;
}

export interface ShellNavItem {
  id: string;
  title: string;
  glyph: GlyphName;
  path: string;
  currentFor: readonly RouteId[];
}

export interface ShellNavGroup {
  id: NavGroupId;
  label: string;
  items: ShellNavItem[];
}

/** Groups with only the items the user may see; empty groups are omitted. */
export function useShellNav(): ShellNavGroup[] {
  const visible = useNavItems();
  return useMemo(() => {
    const byId = new Map(visible.map((item) => [item.id, item]));
    return NAV_GROUPS.map((group) => ({
      id: group.id,
      label: group.label,
      items: group.entries.flatMap((entry): ShellNavItem[] => {
        const source = byId.get(entry.id);
        if (!source) return [];
        return [
          { id: entry.id, title: source.title, glyph: entry.glyph, path: ROUTE_PATTERNS[entry.routeId][0], currentFor: entry.currentFor },
        ];
      }),
    })).filter((group) => group.items.length > 0);
  }, [visible]);
}
