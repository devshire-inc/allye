import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { NAV_PERMISSIONS, useNavItems, type NavSection } from "@v2/access";
import { MATRIX_ROLES, V1_SIDEBAR, roleAuth, type MatrixRole } from "@v2/access/testing";

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));

function visibleFor(permissions: string[]) {
  mockUseAuth.mockReturnValue({ ...roleAuth("viewer"), permissions });
  return renderHook(() => useNavItems()).result.current;
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ALY-185: one Home entry (v1 'Dashboard') and no My Work entry; the rest is the v1 list.
// ALY-205: Live is a v2-only entry right after Home, open to every user.
const v2Titles = (titles: string[]) => titles.filter((t) => t !== "My Work").flatMap((t) => (t === "Dashboard" ? ["Home", "Live"] : [t]));
const v2Sidebar = (v1: (typeof V1_SIDEBAR)[MatrixRole]) => ({
  desktop: { primary: v2Titles(v1.desktop.primary), secondary: v1.desktop.secondary },
  mobile: { workspace: v2Titles(v1.mobile.workspace), tools: v1.mobile.tools, admin: v1.mobile.admin },
});

describe("nav permission map (AC-08)", () => {
  it.each(MATRIX_ROLES)("returns the v1 desktop and mobile sidebar items for %s", (role) => {
    mockUseAuth.mockReturnValue(roleAuth(role));
    const items = renderHook(() => useNavItems()).result.current;
    const titles = items.map((item) => item.title);
    const inSection = (section: NavSection) => items.filter((item) => item.section === section).map((item) => item.title);
    const v1 = v2Sidebar(V1_SIDEBAR[role]);

    // Same visible items for desktop and mobile, equal to each v1 sidebar.
    expect(titles).toEqual([...v1.desktop.primary, ...v1.desktop.secondary]);
    expect(titles).toEqual([...v1.mobile.workspace, ...v1.mobile.tools, ...v1.mobile.admin]);
    // Same grouping: mobile sections, and desktop primary = workspace + tools, secondary = admin.
    expect(inSection("workspace")).toEqual(v1.mobile.workspace);
    expect(inSection("tools")).toEqual(v1.mobile.tools);
    expect(inSection("admin")).toEqual(v1.mobile.admin);
    expect([...inSection("workspace"), ...inSection("tools")]).toEqual(v1.desktop.primary);
    expect(inSection("admin")).toEqual(v1.desktop.secondary);
  });

  it("copies the v1 urls and permission strings, with no Docs entry", () => {
    // components/layout/AppSidebar.tsx:69-87 and components/layout/MobileSidebar.tsx:46-64
    expect(NAV_PERMISSIONS.map((item) => [item.url, item.permission ?? null])).toEqual([
      ["/", null],
      ["/live", null],
      ["/projects", "projects:select"],
      ["/kb", null],
      ["/todos", null],
      ["/memories", null],
      ["/skills", "skills:select"],
      ["/team", "access_management:select"],
      ["/api-catalog", "api_catalog:select"],
    ]);
    expect(NAV_PERMISSIONS.some((item) => /docs/i.test(item.url) || /docs/i.test(item.title))).toBe(false);
  });

  it("keeps the ungated items (KB included) for a user without permissions", () => {
    expect(visibleFor([]).map((item) => item.title)).toEqual(["Home", "Live", "Knowledge base", "Todos", "Memories"]);
  });

  it("shows a gated item for exactly its permission", () => {
    expect(visibleFor(["access_management:select"]).map((item) => item.id)).toContain("team");
    expect(visibleFor(["access_management:insert"]).map((item) => item.id)).not.toContain("team");
  });
});
