import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { createTestQueryClient } from "@/test/query-client";
import type { TMemory } from "@/types/memory.types";

import { MemoriesReader } from "../MemoriesReader";
import { MemoryReader } from "../MemoryReader";

// Draft guard over the REAL MemoriesReader + MemoryReader (ALY-127.8; AC-16, BR-05, D-25).
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@v2/patterns/editor/lazy", async (importOriginal) => (await import("./editor-stub")).mockLazyEditor(importOriginal as never));
const svc = vi.hoisted(() => ({ getById: vi.fn(), listPage: vi.fn(), getStats: vi.fn(), update: vi.fn(), create: vi.fn() }));
vi.mock("@/services/memory.service", () => ({ memoryService: svc }));
vi.mock("@/services/memory-graph.service", () => ({
  memoryGraphService: { getRelations: vi.fn().mockResolvedValue({ memoryId: "m", outgoing: [], incoming: [] }) },
}));

const ID = "11111111-1111-4111-8111-111111111111";
const alpha: TMemory = {
  id: ID, title: "Alpha", content: "body", tags: ["decision"], importance: "high", status: "active", accessCount: 1,
  createdAt: "2026-01-02T12:00:00Z", updatedAt: "2026-02-01T12:00:00Z", owned: true,
};

function Probe() {
  const location = useLocation();
  return <output data-testid="url">{location.pathname + location.search}</output>;
}

function mount(search: string) {
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "T" } };
  localStorage.setItem("allye_current_team_id", "team-1");
  window.matchMedia = ((query: string) => ({
    matches: /min-width/.test(query), media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  svc.getById.mockResolvedValue(alpha);
  svc.listPage.mockResolvedValue({ rows: [alpha], total: 1 });
  svc.getStats.mockResolvedValue({ total: 1 });
  window.history.replaceState(null, "", "/other");
  window.history.pushState(null, "", `/memories${search}`);
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <BrowserRouter>
        <ConfirmProvider>
          <MemoriesReader ReaderPane={MemoryReader} />
          <Probe />
        </ConfirmProvider>
      </BrowserRouter>
    </QueryClientProvider>,
  );
}

const url = () => screen.getByTestId("url").textContent;
const confirms = () => screen.queryAllByRole("alertdialog");
const back = async () => {
  await act(async () => {
    window.history.back();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

beforeEach(() => vi.clearAllMocks());
afterEach(() => window.history.replaceState(null, "", "/"));

describe("create draft", () => {
  async function dirtyCreate(user: ReturnType<typeof userEvent.setup>) {
    mount("?new=1");
    await user.type(await screen.findByPlaceholderText("Memory title..."), "my draft");
  }

  it("Cancel then Discard shows exactly one confirm and closes the create", async () => {
    const user = userEvent.setup();
    await dirtyCreate(user);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByRole("alertdialog");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(url()).not.toContain("new=1"));
    expect(confirms()).toHaveLength(0);
  });

  it("Cancel then Keep editing leaves the create open with its text", async () => {
    const user = userEvent.setup();
    await dirtyCreate(user);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(confirms()).toHaveLength(0));
    expect(url()).toContain("new=1");
    expect(screen.getByPlaceholderText("Memory title...")).toHaveValue("my draft");
  });
});

describe("edit draft with browser Back", () => {
  async function dirtyEdit(user: ReturnType<typeof userEvent.setup>) {
    mount(`?memory=${ID}`);
    await user.click(await screen.findByRole("button", { name: "Edit memory" }));
    return screen.findByRole("textbox", { name: "Title" });
  }

  it("Keep editing leaves the form mounted with its text; Discard goes back", async () => {
    const user = userEvent.setup();
    const title = await dirtyEdit(user);
    await user.type(title, " draft");
    await back();
    expect(await screen.findAllByRole("alertdialog")).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "Title", hidden: true })).toBe(title);
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(confirms()).toHaveLength(0));
    expect(url()).toBe(`/memories?memory=${ID}`);
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Alpha draft");

    await back();
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(window.location.pathname).toBe("/other"));
  });

  it("an importance-only change is dirty for the guard", async () => {
    const user = userEvent.setup();
    await dirtyEdit(user);
    await user.selectOptions(screen.getByRole("combobox", { name: "Importance" }), "low");
    await back();
    expect(await screen.findAllByRole("alertdialog")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(confirms()).toHaveLength(0));
    expect(screen.getByRole("combobox", { name: "Importance" })).toHaveValue("low");
  });
});
