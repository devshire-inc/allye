import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError, type AxiosResponse } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NO_FILTERS, type QuickAddPrefill, type TodosViewContext } from "../../todos-types";
import { QuickAdd } from "../QuickAdd";

const hooks = vi.hoisted(() => ({ mutateAsync: vi.fn(), toast: vi.fn(), notifyError: vi.fn() }));

vi.mock("../../data/use-local-today", () => ({ useLocalToday: () => ({ today: "2026-10-18", utcOffset: -180 }) }));
vi.mock("../../data/use-todo-mutations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../data/use-todo-mutations")>()),
  useCreateTodo: () => ({ mutateAsync: hooks.mutateAsync }),
}));
vi.mock("@v2/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@v2/ui")>()),
  toast: hooks.toast,
  notifyError: hooks.notifyError,
}));

function makeCtx(partial: Partial<TodosViewContext> = {}): TodosViewContext {
  return {
    view: "today",
    setView: vi.fn(),
    layout: "list",
    density: "normal",
    sort: "manual",
    setSort: vi.fn(),
    filters: NO_FILTERS,
    setFilters: vi.fn(),
    filtersActive: false,
    clearFilters: vi.fn(),
    viewFilters: {},
    statusFilters: {},
    openTodoId: null,
    setOpenTodoId: vi.fn(),
    setDensity: vi.fn(),
    consumeQuickAddPrefill: vi.fn(),
    ...partial,
  };
}

function input(): HTMLInputElement {
  return screen.getByRole("textbox", { name: "Quick add todo" }) as HTMLInputElement;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function apiError(status: number, code: string, message: string): AxiosError {
  const response = { status, statusText: "", headers: {}, config: {}, data: { error: { code, message } } } as unknown as AxiosResponse;
  return new AxiosError(message, code, undefined, undefined, response);
}

beforeEach(() => {
  hooks.mutateAsync.mockReset().mockResolvedValue({ id: "t1" });
  hooks.toast.mockReset();
  hooks.notifyError.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe("QuickAdd", () => {
  it("shows the English placeholder and live chips for date, priority, tags and spec", async () => {
    const user = userEvent.setup();
    render(<QuickAdd ctx={makeCtx()} />);
    expect(input().placeholder).toBe("add a todo — try: review PRs tomorrow !high #mcp @ALY-57");
    await user.type(input(), "review PRs tomorrow !high #mcp @ALY-57");
    expect(screen.getByRole("button", { name: "Remove tomorrow · Tomorrow" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove !high · High" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove #mcp" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove @ALY-57" })).toBeTruthy();
  });

  it("returns the word of a dismissed chip to the title", async () => {
    const user = userEvent.setup();
    render(<QuickAdd ctx={makeCtx()} />);
    await user.type(input(), "fix login #mcp");
    await user.click(screen.getByRole("button", { name: "Remove #mcp" }));
    expect(screen.queryByRole("button", { name: "Remove #mcp" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /^add/ }));
    expect(hooks.mutateAsync).toHaveBeenCalledWith({ title: "fix login #mcp" });
  });

  it("creates with Enter and the exact fields, then clears the input, keeps focus and says where it went", async () => {
    const user = userEvent.setup();
    render(<QuickAdd ctx={makeCtx()} />);
    await user.type(input(), "review PRs tomorrow !high #mcp @ALY-57{Enter}");
    expect(hooks.mutateAsync).toHaveBeenCalledTimes(1);
    expect(hooks.mutateAsync).toHaveBeenCalledWith({
      title: "review PRs",
      scheduledFor: "2026-10-19",
      priority: "high",
      tags: ["mcp"],
      specKey: "ALY-57",
    });
    await waitFor(() => expect(input().value).toBe(""));
    expect(document.activeElement).toBe(input());
    expect(hooks.toast).toHaveBeenCalledWith("Added to Upcoming");
    expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
  });

  it("creates with the add button and stays quiet when the todo lands in the current view", async () => {
    const user = userEvent.setup();
    render(<QuickAdd ctx={makeCtx()} />);
    await user.type(input(), "call mom today");
    await user.click(screen.getByRole("button", { name: /^add/ }));
    expect(hooks.mutateAsync).toHaveBeenCalledWith({ title: "call mom", scheduledFor: "2026-10-18" });
    await waitFor(() => expect(input().value).toBe(""));
    expect(hooks.toast).not.toHaveBeenCalled();
  });

  it("blocks a double submit while the request is pending", async () => {
    const user = userEvent.setup();
    const pending = deferred<{ id: string }>();
    hooks.mutateAsync.mockReturnValue(pending.promise);
    render(<QuickAdd ctx={makeCtx()} />);
    await user.type(input(), "one thing");
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: /^add/ }).hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: /^add/ }));
    expect(hooks.mutateAsync).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve({ id: "t1" }));
    await waitFor(() => expect(input().value).toBe(""));
  });

  it("does not submit on the Enter that confirms an IME composition", async () => {
    const user = userEvent.setup();
    render(<QuickAdd ctx={makeCtx()} />);
    await user.type(input(), "nihon");
    fireEvent.keyDown(input(), { key: "Enter", keyCode: 229, isComposing: true });
    fireEvent.keyDown(input(), { key: "Process", keyCode: 229 });
    fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 });
    expect(hooks.mutateAsync).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: "Enter", keyCode: 13 });
    expect(hooks.mutateAsync).toHaveBeenCalledWith({ title: "nihon" });
  });

  it("blocks an empty or whitespace-only title", async () => {
    const user = userEvent.setup();
    render(<QuickAdd ctx={makeCtx()} />);
    await user.keyboard("{Enter}");
    await user.type(input(), "   {Enter}");
    expect(hooks.mutateAsync).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^add/ }).hasAttribute("disabled")).toBe(true);
  });

  it("shows the counter and blocks submit above 200 title characters", async () => {
    const user = userEvent.setup();
    render(<QuickAdd ctx={makeCtx()} />);
    fireEvent.change(input(), { target: { value: "a".repeat(201) } });
    expect(screen.getByText(/Title 201\/200/)).toBeTruthy();
    expect(screen.getByText(/longer than 200 characters/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /^add/ }).hasAttribute("disabled")).toBe(true);
    await user.type(input(), "{Enter}");
    expect(hooks.mutateAsync).not.toHaveBeenCalled();
    fireEvent.change(input(), { target: { value: "a".repeat(200) } });
    expect(screen.getByText(/Title 200\/200/)).toBeTruthy();
    await user.type(input(), "{Enter}");
    expect(hooks.mutateAsync).toHaveBeenCalledTimes(1);
  });

  it("limits the input to 500 characters and refuses a paste that would exceed it without truncating", async () => {
    const user = userEvent.setup();
    render(<QuickAdd ctx={makeCtx()} />);
    expect(input().maxLength).toBe(500);
    await user.click(input());
    await user.paste("b".repeat(480));
    expect(input().value).toHaveLength(480);
    await user.paste("c".repeat(40));
    expect(input().value).toBe("b".repeat(480));
    expect(screen.getByText(/Input 480\/500/)).toBeTruthy();
    expect(screen.getByText(/Nothing was pasted/)).toBeTruthy();
    await user.paste("d".repeat(20));
    expect(input().value).toBe("b".repeat(480) + "d".repeat(20));
  });

  it("lets a date typed in the input beat the Upcoming plus prefill", async () => {
    const user = userEvent.setup();
    const ctx = makeCtx({ view: "upcoming", quickAddPrefill: { date: "2026-10-22", nonce: 1 } });
    render(<QuickAdd ctx={ctx} />);
    expect(screen.getByRole("button", { name: "Remove Oct 22" })).toBeTruthy();
    await user.type(input(), "write report tomorrow{Enter}");
    expect(hooks.mutateAsync).toHaveBeenCalledWith({ title: "write report", scheduledFor: "2026-10-19" });
  });

  it("uses the prefill date when no date is typed, shows it as a removable chip and clears it after the submit", async () => {
    const user = userEvent.setup();
    const ctx = makeCtx({ view: "upcoming", quickAddPrefill: { date: "2026-10-22", nonce: 1 } });
    render(<QuickAdd ctx={ctx} />);
    expect(document.activeElement).toBe(input());
    await user.type(input(), "plan trip{Enter}");
    expect(hooks.mutateAsync).toHaveBeenCalledWith({ title: "plan trip", scheduledFor: "2026-10-22" });
    await waitFor(() => expect(input().value).toBe(""));
    expect(screen.queryByRole("button", { name: "Remove Oct 22" })).toBeNull();
    await user.type(input(), "next{Enter}");
    expect(hooks.mutateAsync).toHaveBeenLastCalledWith({ title: "next" });
  });

  it("drops the prefill when its chip is removed", async () => {
    const user = userEvent.setup();
    render(<QuickAdd ctx={makeCtx({ view: "upcoming", quickAddPrefill: { date: "2026-10-22", nonce: 1 } })} />);
    await user.click(screen.getByRole("button", { name: "Remove Oct 22" }));
    await user.type(input(), "no date{Enter}");
    expect(hooks.mutateAsync).toHaveBeenCalledWith({ title: "no date" });
  });

  it("consumes the prefill and takes a second request for the same date", () => {
    const consume = vi.fn();
    const first: QuickAddPrefill = { date: "2026-10-22", nonce: 1 };
    const { rerender } = render(<QuickAdd ctx={makeCtx({ view: "upcoming", quickAddPrefill: first, consumeQuickAddPrefill: consume })} />);
    expect(consume).toHaveBeenCalledTimes(1);
    rerender(<QuickAdd ctx={makeCtx({ view: "upcoming", quickAddPrefill: null, consumeQuickAddPrefill: consume })} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove Oct 22" }));
    expect(screen.queryByRole("button", { name: "Remove Oct 22" })).toBeNull();
    rerender(<QuickAdd ctx={makeCtx({ view: "upcoming", quickAddPrefill: { date: "2026-10-22", nonce: 2 }, consumeQuickAddPrefill: consume })} />);
    expect(consume).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Remove Oct 22" })).toBeTruthy();
  });

  it("does not keep a stale prefill across a view change", () => {
    const { rerender } = render(<QuickAdd ctx={makeCtx({ view: "upcoming", quickAddPrefill: { date: "2026-10-22", nonce: 1 } })} />);
    expect(screen.getByRole("button", { name: "Remove Oct 22" })).toBeTruthy();
    rerender(<QuickAdd ctx={makeCtx({ view: "someday", quickAddPrefill: null })} />);
    expect(screen.queryByRole("button", { name: "Remove Oct 22" })).toBeNull();
  });

  it("shows an API error inline and keeps the text and chips", async () => {
    const user = userEvent.setup();
    hooks.mutateAsync.mockRejectedValue(apiError(422, "VALIDATION_ERROR", "Title is not allowed."));
    render(<QuickAdd ctx={makeCtx()} />);
    await user.type(input(), "keep me #mcp{Enter}");
    const alert = await screen.findByText(/Title is not allowed/);
    expect(alert.closest("[aria-live]")?.getAttribute("aria-live")).toBe("assertive");
    expect(input().value).toBe("keep me #mcp");
    expect(screen.getByRole("button", { name: "Remove #mcp" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^add/ }).hasAttribute("disabled")).toBe(false);
  });

  it("shows an unknown spec key inline under the input and keeps the text", async () => {
    const user = userEvent.setup();
    hooks.mutateAsync.mockRejectedValue(
      apiError(404, "SPEC_NOT_FOUND_OR_UNREADABLE", "No spec with key ALY-9 that you can read."),
    );
    render(<QuickAdd ctx={makeCtx()} />);
    await user.type(input(), "ship it @ALY-9{Enter}");
    expect(await screen.findByText(/No spec with key ALY-9 that you can read/)).toBeTruthy();
    expect(input().value).toBe("ship it @ALY-9");
    expect(hooks.notifyError).not.toHaveBeenCalled();
  });

  it("reports a TodoCreateFailedError through notifyError and keeps the text", async () => {
    const user = userEvent.setup();
    const { TodoCreateFailedError } = await import("../../data/use-todo-mutations");
    const failure = new TodoCreateFailedError(new Error("x"));
    hooks.mutateAsync.mockRejectedValue(failure);
    render(<QuickAdd ctx={makeCtx()} />);
    await user.type(input(), "partial{Enter}");
    await waitFor(() => expect(hooks.notifyError).toHaveBeenCalledWith(failure, { operation: "todos.create" }));
    expect(input().value).toBe("partial");
  });
});
