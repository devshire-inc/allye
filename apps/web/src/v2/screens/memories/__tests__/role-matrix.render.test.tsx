import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router-dom";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { roleAuth, MATRIX_ROLES, ROLE_PERMISSIONS, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { drainVirtualizer, installViewport } from "@v2/ui/__tests__/virtual-viewport";
import { renderWithProviders } from "@/test/render";
import type { TMemory } from "@/types/memory.types";

import MemoriesGroup from "../MemoriesGroup";

/**
 * Role matrix, render side (ALY-127.7, retargeted to the mounted group by ALY-127.9, AC-12, BR-04, D-26): the reader renders New, Edit and Delete only with
 * memories:update, and Edit and Delete also only for the server's `owned` memory. Every case asserts ABSENT
 * nodes (queryBy* is null), never hidden ones. ?new=1 is ignored without memories:update.
 * The More menu is every reader's since ALY-128.3 ("Open full graph", BR-05): its Delete item is the gated node.
 */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@v2/patterns/editor/lazy", async (importOriginal) => (await import("./editor-stub")).mockLazyEditor(importOriginal as never));
const svc = vi.hoisted(() => ({ getById: vi.fn(), listPage: vi.fn(), getStats: vi.fn(), getTags: vi.fn() }));
vi.mock("@/services/memory.service", () => ({ memoryService: svc }));
vi.mock("@/services/memory-graph.service", () => ({
  memoryGraphService: { getRelations: vi.fn().mockResolvedValue({ memoryId: "m1", outgoing: [], incoming: [] }) },
}));

const ID = "11111111-1111-4111-8111-111111111111";

const alpha = (owned: boolean): TMemory => ({
  id: ID, title: "Alpha decision", content: "# Chosen path", tags: ["decision"], importance: "high", status: "active",
  accessCount: 1, createdAt: "2026-01-02T12:00:00Z", updatedAt: "2026-02-01T12:00:00Z", owned,
});

function renderReader(role: MatrixRole, owned: boolean, search: string) {
  auth.current = { ...roleAuth(role), user: { id: "u1", name: "Test User" } };
  localStorage.setItem("allye_current_team_id", "team-1");
  window.matchMedia = ((query: string) => ({
    matches: /min-width/.test(query), media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  svc.getById.mockResolvedValue(alpha(owned));
  svc.listPage.mockResolvedValue({ rows: [alpha(owned)], total: 1 });
  svc.getStats.mockResolvedValue({ total: 1 });
  svc.getTags.mockResolvedValue([]);
  return renderWithProviders(
    <ConfirmProvider>
      <Routes>
        <Route path="/memories/*" element={<MemoriesGroup />} />
      </Routes>
    </ConfirmProvider>,
    { routerProps: { initialEntries: [`/memories${search}`] } },
  );
}

const canUpdate = (role: MatrixRole) => ROLE_PERMISSIONS[role].includes("memories:update");

let restoreViewport: () => void;
afterAll(async () => {
  await drainVirtualizer();
});
afterEach(() => restoreViewport?.());

describe("Memories role matrix (render, reader)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    restoreViewport = installViewport({ height: 800, width: 1000 });
  });

  describe.each(MATRIX_ROLES)("%s", (role) => {
    it.each([true, false])("owned=%s: Edit, Delete and New follow memories:update and ownership", async (owned) => {
      const user = userEvent.setup();
      renderReader(role, owned, `?memory=${ID}`);
      await screen.findByRole("heading", { name: /^Alpha decision/ });
      const manage = canUpdate(role) && owned;
      await waitFor(() => expect(screen.queryByRole("button", { name: "Edit memory" }) !== null).toBe(manage));
      expect(screen.queryByRole("button", { name: /new memory/i }) !== null).toBe(canUpdate(role));
      expect(screen.queryByText("shared by a teammate") !== null).toBe(!owned);
      // Every reader has the More menu (Open full graph); Delete is in it only with the gate and ownership.
      await user.click(screen.getByRole("button", { name: "More actions" }));
      expect(await screen.findByRole("menuitem", { name: "Open full graph" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Delete" }) !== null).toBe(manage);
      if (!manage) {
        expect(screen.queryByRole("button", { name: "Edit memory" })).toBeNull();
        expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
      }
    });

    // ALY-133.4 (AC-02, AC-08, BR-02): the content is the editor only for gate x owned; every other cell is the strict viewer.
    it.each([true, false])("owned=%s: the content is the editor only with memories:update AND ownership, else the strict viewer", async (owned) => {
      const { container } = renderReader(role, owned, `?memory=${ID}`);
      await screen.findByRole("heading", { name: /^Alpha decision/ });
      const manage = canUpdate(role) && owned;
      await waitFor(() => expect(screen.queryByRole("textbox", { name: "Content" }) !== null).toBe(manage));
      expect(container.querySelector('[data-ay-editor="stub"], [contenteditable="true"]') !== null).toBe(manage);
      if (!manage) {
        expect(await screen.findByRole("heading", { name: "Chosen path" })).toBeInTheDocument();
        expect(screen.queryByRole("group", { name: "Unsaved content" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
      }
    });

    it(`?new=1 ${canUpdate(role) ? "opens the composer" : "is ignored"}`, async () => {
      renderReader(role, true, "?new=1");
      if (canUpdate(role)) {
        expect(await screen.findByRole("dialog")).toBeInTheDocument();
      } else {
        await screen.findByRole("heading", { name: /^Alpha decision/ });
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(screen.queryByRole("button", { name: /^Save memory/ })).toBeNull();
      }
    });
  });
});
