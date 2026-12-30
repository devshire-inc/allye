import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GATE_MATRIX, caseAuth, caseSurface, runRoleMatrix, type GateMatrixCase } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { renderWithProviders } from "@/test/render";
import type { TSkill } from "@/types/skills.types";

import type { SkillDetailProps } from "../contracts";

/**
 * Role matrix, render side (ALY-75.8, AC-09, BR-06): Edit (skill.edit) and Move to trash (skill.trash) follow
 * the LOADED detail's capabilities for every role; History stays ungated.
 */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
const mobile = vi.hoisted(() => ({ value: false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mobile.value }));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
const svc = vi.hoisted(() => ({ listRevisions: vi.fn() }));
vi.mock("@/services/skills.service", () => ({ skillsService: svc }));

import { SkillDetail } from "../SkillDetail";

const base = {
  id: "s1", name: "Alpha skill", slug: "alpha", description: "d", content: "# Body", scope: "personal", category: "testing",
  version: "1.0.0", authorId: "u1", isActive: true, sourceType: "custom", sourceRepo: null, sourcePath: null, sourceCommit: null,
  sourceUrl: null, importedAt: null, supportedAgents: [], createdAt: "2026-01-02T00:00:00Z", updatedAt: "2026-01-03T00:00:00Z",
} as unknown as TSkill;

// Scenario → what the detail receives: loaded, loading with a snapshot, or load error with a loaded version.
function detailProps(c: GateMatrixCase): Partial<SkillDetailProps> {
  const capabilities = c.context?.skillCapabilities ?? undefined;
  const skill = { ...base, capabilities } as TSkill;
  if (c.scenario.startsWith("detail loading")) return { skill, isLoading: true };
  if (c.scenario.startsWith("load error")) return { skill, loadError: { title: "Failed", isUnexpected: false } };
  return { skill };
}

async function shown(c: GateMatrixCase, role: Parameters<typeof caseAuth>[1], gate: "skill.edit" | "skill.trash") {
  auth.current = { ...caseAuth(c, role), user: { id: "u1", name: "T" } };
  mobile.value = caseSurface(c) === "mobile";
  const p: SkillDetailProps = {
    skill: base, draft: { name: "", description: "", content: "", category: "testing", scope: "personal" },
    saveState: "idle", isLoading: false, isMobile: false, contentDirty: false, onEdit: vi.fn(), onContentChange: vi.fn(), onContentSave: vi.fn(), onContentDiscard: vi.fn(),
    onBack: vi.fn(), onRetry: vi.fn(), onRestore: vi.fn(), onTrash: vi.fn(), ...detailProps(c),
  };
  const view = renderWithProviders(
    <ConfirmProvider>
      <SkillDetail {...p} />
    </ConfirmProvider>,
  );
  let visible: boolean;
  if (gate === "skill.edit") {
    visible = screen.queryByRole("button", { name: "Edit details" }) !== null;
  } else {
    await userEvent.click(screen.getByRole("button", { name: "More skill actions" }));
    const menu = await screen.findByRole("menu");
    visible = within(menu).queryByRole("menuitem", { name: "Move to trash" }) !== null;
  }
  view.unmount();
  return visible ? "render" : "hidden";
}

describe("Skills detail role matrix (render)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    svc.listRevisions.mockResolvedValue([]);
  });

  for (const gate of ["skill.edit", "skill.trash"] as const) {
    it(`${gate} follows the loaded capabilities for every role`, async () => {
      const cases = GATE_MATRIX.filter((c) => c.gate === gate);
      expect(cases.length).toBeGreaterThan(0);
      const results: ReturnType<typeof runRoleMatrix> = [];
      for (const c of cases) {
        for (const r of runRoleMatrix([c], () => "pending")) results.push({ ...r, actual: await shown(c, r.role, gate) });
      }
      expect(results.filter((r) => r.actual !== r.expected)).toEqual([]);
    });
  }

  it("History is offered to every role", async () => {
    const c = GATE_MATRIX.find((x) => x.gate === "skill.edit" && x.scenario === "only view")!;
    for (const r of runRoleMatrix([c], () => "x")) {
      auth.current = { ...caseAuth(c, r.role), user: { id: "u1", name: "T" } };
      const view = renderWithProviders(
        <ConfirmProvider>
          <SkillDetail
            skill={{ ...base, capabilities: { view: true } } as TSkill}
            draft={{ name: "", description: "", content: "", category: "testing", scope: "personal" }}
            saveState="idle" isLoading={false} isMobile={false} contentDirty={false} onEdit={vi.fn()} onContentChange={vi.fn()} onContentSave={vi.fn()}
            onContentDiscard={vi.fn()} onBack={vi.fn()} onRetry={vi.fn()} onRestore={vi.fn()} onTrash={vi.fn()}
          />
        </ConfirmProvider>,
      );
      expect(screen.getByRole("button", { name: "History" })).toBeEnabled();
      view.unmount();
    }
  });
});
