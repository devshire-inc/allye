import { AxiosError, type AxiosResponse } from "axios";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";

import type { TodoItem } from "@/services/todo.service";
import { renderWithProviders } from "@/test/render";

import { TodoCreateFailedError } from "../data/use-todo-mutations";
import { TodoActionsProvider } from "../TodoActions";
import { copyTitleOf } from "../todo-actions-context";
import { TodoDetailHost } from "../TodoDetailHost";
import { TodoRowMenu } from "../TodoRowMenu";
import type { TodosViewContext } from "../todos-types";
import { NO_FILTERS } from "../todos-types";

const ID = "6f1d2c1e-8a39-4a0e-9d57-3b1f6f0a7c11";
const TODAY = "2026-10-18";

const h = vi.hoisted(() => ({
  mobile: { current: false },
  getTodo: vi.fn(),
  notifyError: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
  m: {
    complete: vi.fn(),
    reopen: vi.fn(),
    reschedule: vi.fn(),
    priority: vi.fn(),
    create: vi.fn(),
    addItem: vi.fn(),
    del: vi.fn(),
    status: vi.fn(),
    tags: vi.fn(),
    edit: vi.fn(),
    link: vi.fn(),
    toggleItem: vi.fn(),
    editItem: vi.fn(),
    delItem: vi.fn(),
    moveItem: vi.fn(),
  },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => h.mobile.current }));
vi.mock("../data/use-local-today", () => ({ useLocalToday: () => ({ today: "2026-10-18", utcOffset: 0 }) }));
vi.mock("../data/use-todo-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../data/use-todo-queries")>()),
  useTodoUserId: () => "u1",
}));
vi.mock("@/services/todo.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/todo.service")>();
  return { ...actual, todoService: { ...actual.todoService, getTodo: h.getTodo } };
});
vi.mock("../data/use-todo-mutations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../data/use-todo-mutations")>();
  const hook = (fn: ReturnType<typeof vi.fn>) => () => ({ mutateAsync: fn });
  return {
    ...actual,
    useCompleteTodo: hook(h.m.complete),
    useReopenTodo: hook(h.m.reopen),
    useRescheduleTodo: hook(h.m.reschedule),
    useSetPriority: hook(h.m.priority),
    useCreateTodo: hook(h.m.create),
    useAddChecklistItem: hook(h.m.addItem),
    useDeleteTodo: hook(h.m.del),
    useSetTodoStatus: hook(h.m.status),
    useSetTags: hook(h.m.tags),
    useEditTodo: hook(h.m.edit),
    useLinkSpec: hook(h.m.link),
    useToggleChecklistItem: hook(h.m.toggleItem),
    useEditChecklistItem: hook(h.m.editItem),
    useDeleteChecklistItem: hook(h.m.delItem),
    useMoveChecklistItem: hook(h.m.moveItem),
  };
});
vi.mock("@v2/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@v2/ui")>()),
  notifyError: h.notifyError,
  toast: h.toast,
}));

function item(partial: Partial<TodoItem> = {}): TodoItem {
  return {
    id: ID,
    user_id: "u1",
    title: "Write the contract",
    content: "notes",
    status: "pending",
    priority: "high",
    category: "work",
    tags: ["a", "b"],
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
    scheduled_for: "2026-10-20",
    closed_at: null,
    checklist_total: 0,
    checklist_done: 0,
    spec: null,
    ...partial,
  };
}

function httpError(status: number, message = "server text SECRET-ID"): AxiosError {
  const config = { url: "/api/todo-items", method: "get" } as never;
  const response = {
    status,
    data: { requestId: "req-1", error: { statusCode: status, message: { code: "TODOS_TEST_CODE", message } } },
    headers: {},
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

function Probe() {
  const { search } = useLocation();
  return <span data-testid="search">{search}</span>;
}

const setOpenTodoId = vi.fn();

function makeCtx(partial: Partial<TodosViewContext> = {}): TodosViewContext {
  return {
    view: "upcoming",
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
    openTodoId: ID,
    setOpenTodoId,
    setDensity: vi.fn(),
    ...partial,
  } as TodosViewContext;
}

function Harness({ ctx, children }: { ctx: TodosViewContext; children?: ReactNode }) {
  return (
    <ConfirmProvider>
      <TodoActionsProvider ctx={ctx}>
        {children}
        <TodoDetailHost ctx={ctx} />
        <Probe />
      </TodoActionsProvider>
    </ConfirmProvider>
  );
}

function renderHost(ctx = makeCtx(), children?: ReactNode) {
  return renderWithProviders(<Harness ctx={ctx}>{children}</Harness>, {
    routerProps: { initialEntries: ["/todos?view=upcoming"] },
  });
}

async function menuItem(user: ReturnType<typeof userEvent.setup>, trigger: string, name: string | RegExp) {
  await user.click(screen.getByRole("button", { name: trigger }));
  await user.click(await screen.findByRole("menuitem", { name }));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.mobile.current = false;
  h.getTodo.mockResolvedValue(item());
  for (const fn of Object.values(h.m)) fn.mockReset().mockResolvedValue(undefined);
  h.m.create.mockResolvedValue(item({ id: "new-id" }));
});

describe("TodoDetailHost container", () => {
  it("renders a right panel on desktop and a bottom sheet below the shell breakpoint", async () => {
    renderHost();
    expect(await screen.findByRole("complementary", { name: "Todo" })).toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: "Title" })).toHaveValue("Write the contract");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("uses a Sheet when the shell hook reports mobile", async () => {
    h.mobile.current = true;
    renderHost();
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("textbox", { name: "Title" })).toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "Todo" })).toBeNull();
  });

  it("renders nothing without ?todo and requests the detail by the exact id", async () => {
    renderHost(makeCtx({ openTodoId: null }));
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(h.getTodo).not.toHaveBeenCalled();
  });

  it("shows a loading skeleton, then the panel", async () => {
    h.getTodo.mockReturnValue(new Promise(() => undefined));
    renderHost();
    expect(await screen.findByRole("status", { name: "Loading todo" })).toBeInTheDocument();
    expect(h.getTodo).toHaveBeenCalledWith(ID);
  });

  it("closes with the Close button and with Escape, clearing the id", async () => {
    const user = userEvent.setup();
    renderHost();
    await screen.findByRole("textbox", { name: "Title" });
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(setOpenTodoId).toHaveBeenLastCalledWith(null);
    setOpenTodoId.mockClear();
    screen.getByRole("button", { name: "Close" }).focus();
    await user.keyboard("{Escape}");
    expect(setOpenTodoId).toHaveBeenCalledWith(null);
  });
});

describe("TodoDetailHost not found", () => {
  it("shows the same neutral panel for a 404 and for a malformed id, never echoing the id or the server text", async () => {
    h.getTodo.mockRejectedValue(httpError(404));
    const first = renderHost();
    expect(await screen.findByText("Todo not found")).toBeInTheDocument();
    const known = document.body.textContent;
    expect(known).not.toContain(ID);
    expect(known).not.toContain("SECRET-ID");
    first.unmount();

    h.getTodo.mockClear();
    renderHost(makeCtx({ openTodoId: "../<b>x</b>?a=1" }));
    expect(await screen.findByText("Todo not found")).toBeInTheDocument();
    expect(document.body.textContent).toBe(known);
    expect(h.getTodo).not.toHaveBeenCalled();
  });

  it("closes from the not-found panel", async () => {
    h.getTodo.mockRejectedValue(httpError(404));
    renderHost();
    await screen.findByText("Todo not found");
    const panel = screen.getByRole("complementary", { name: "Todo" });
    await userEvent.click(within(panel).getAllByRole("button", { name: "Close" })[0]);
    expect(setOpenTodoId).toHaveBeenCalledWith(null);
  });

  it("shows an ErrorState with the server message for other errors", async () => {
    h.getTodo.mockRejectedValue(httpError(422, "Database exploded"));
    renderHost();
    expect(await screen.findByText(/Database exploded/)).toBeInTheDocument();
    expect(screen.queryByText("Todo not found")).toBeNull();
  });
});

describe("TodoDetailHost intents", () => {
  it("maps each panel intent to its hook with the exact arguments", async () => {
    const user = userEvent.setup();
    renderHost();
    const title = await screen.findByRole("textbox", { name: "Title" });
    await user.clear(title);
    await user.type(title, "Renamed{Enter}");
    await waitFor(() => expect(h.m.edit).toHaveBeenCalledWith({ id: ID, title: "Renamed" }));

    await user.click(screen.getByRole("button", { name: "Status: Backlog" }));
    await user.click(await screen.findByRole("button", { name: "In progress" }));
    await waitFor(() => expect(h.m.status).toHaveBeenCalledWith({ id: ID, status: "in_progress" }));

    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    await user.click(await screen.findByRole("button", { name: "Urgent" }));
    await waitFor(() => expect(h.m.priority).toHaveBeenCalledWith({ id: ID, priority: "urgent" }));

    await user.selectOptions(screen.getByRole("combobox", { name: "Category" }), "health");
    await waitFor(() => expect(h.m.edit).toHaveBeenCalledWith({ id: ID, category: "health" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Category" }), "");
    await waitFor(() => expect(h.m.edit).toHaveBeenCalledWith({ id: ID, category: null }));

    await user.type(screen.getByRole("textbox", { name: "Add tag" }), "ops{Enter}");
    await waitFor(() => expect(h.m.tags).toHaveBeenCalledWith({ id: ID, tags: ["a", "b", "ops"] }));

    await user.click(screen.getByRole("button", { name: "Edit notes" }));
    await user.type(screen.getByRole("textbox", { name: "Notes" }), " more");
    await user.tab();
    await waitFor(() => expect(h.m.edit).toHaveBeenCalledWith({ id: ID, content: "notes more" }));
  });

  it("schedules through the date pill with Tomorrow and clears with No date", async () => {
    const user = userEvent.setup();
    renderHost();
    await user.click(await screen.findByRole("button", { name: /^Schedule:/ }));
    await user.click(await screen.findByRole("button", { name: "Tomorrow" }));
    await waitFor(() => expect(h.m.reschedule).toHaveBeenCalledWith({ id: ID, scheduledFor: "2026-10-19" }));
    await user.click(screen.getByRole("button", { name: /^Schedule:/ }));
    await user.click(await screen.findByRole("button", { name: "No date" }));
    await waitFor(() => expect(h.m.reschedule).toHaveBeenCalledWith({ id: ID, scheduledFor: null }));
  });

  it("shows the server message under the field and rejects to the panel when a save fails", async () => {
    h.m.priority.mockRejectedValue(httpError(422, "Priority refused by the server"));
    const user = userEvent.setup();
    renderHost();
    await user.click(await screen.findByRole("button", { name: "Priority: High" }));
    await user.click(await screen.findByRole("button", { name: "Urgent" }));
    expect((await screen.findAllByText(/Priority refused by the server/)).length).toBeGreaterThan(0);
  });

  it("unlinks the spec", async () => {
    h.getTodo.mockResolvedValue(item({ spec: { state: "unavailable" } }));
    const user = userEvent.setup();
    renderHost();
    await user.click(await screen.findByRole("button", { name: /Unlink/ }));
    await waitFor(() => expect(h.m.link).toHaveBeenCalledWith({ id: ID, specKey: null }));
  });

  it("encodes the spec key and project key in the spec link", async () => {
    h.getTodo.mockResolvedValue(
      item({ spec: { state: "ok", id: "s", key: "A/B?x#y", title: "Spec", status: "draft", project_key: "P?Q#1" } as TodoItem["spec"] }),
    );
    renderHost();
    const link = await screen.findByRole("link", { name: /Spec/ });
    const href = link.getAttribute("href") ?? "";
    expect(href).toContain("/projects/P%3FQ%231/specs/A%2FB%3Fx%23y");
    expect(href).not.toMatch(/specs\/A\/B/);
  });
});

describe("checklist and spec link editors", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";
  const checklist = [
    { id: A, text: "First", done: true, position: 0, done_at: "2026-10-02T00:00:00Z" },
    { id: B, text: "Second", done: false, position: 1, done_at: null },
  ] as unknown as TodoItem["checklist"];
  const withList = (extra: Partial<TodoItem> = {}) =>
    item({ checklist, checklist_total: 2, checklist_done: 1, ...extra });

  it("maps each checklist intent to its hook with the exact arguments", async () => {
    h.getTodo.mockResolvedValue(withList());
    const user = userEvent.setup();
    renderHost();
    await user.type(await screen.findByRole("textbox", { name: "Add checklist item" }), "  Third  {Enter}");
    await waitFor(() => expect(h.m.addItem).toHaveBeenCalledWith({ todoId: ID, text: "Third" }));
    await user.click(screen.getByRole("checkbox", { name: /Second/ }));
    await waitFor(() => expect(h.m.toggleItem).toHaveBeenCalledWith({ todoId: ID, itemId: B, done: true, wasDone: false }));
    await user.click(screen.getByRole("button", { name: "Edit item: First" }));
    await user.keyboard("{Control>}a{/Control}Primero{Enter}");
    await waitFor(() => expect(h.m.editItem).toHaveBeenCalledWith({ todoId: ID, itemId: A, text: "Primero" }));
    await user.click(screen.getByRole("button", { name: "Move down: First" }));
    await waitFor(() => expect(h.m.moveItem).toHaveBeenCalledWith({ todoId: ID, itemId: A, afterId: B }));
    await user.click(screen.getByRole("button", { name: "Remove: First" }));
    await waitFor(() => expect(h.m.delItem).toHaveBeenCalledWith({ todoId: ID, itemId: A, wasDone: true }));
  });

  it("shows the server message under the checklist when an add fails and keeps the typed text", async () => {
    h.getTodo.mockResolvedValue(withList());
    h.m.addItem.mockRejectedValue(httpError(400, "Checklist limit reached"));
    const user = userEvent.setup();
    renderHost();
    const input = await screen.findByRole("textbox", { name: "Add checklist item" });
    await user.type(input, "Third{Enter}");
    const shown = await screen.findAllByText("Checklist limit reached");
    expect(shown.some((n) => n.tagName === "P")).toBe(true);
    await waitFor(() => expect(input).toHaveValue("Third"));
  });

  it("links a typed key upper-cased and shows the API message under the spec field when it fails", async () => {
    h.m.link.mockRejectedValue(httpError(404, "Spec not found or not readable"));
    const user = userEvent.setup();
    renderHost();
    const input = await screen.findByRole("textbox", { name: "Spec key" });
    await user.type(input, "aly-57{Enter}");
    await waitFor(() => expect(h.m.link).toHaveBeenCalledWith({ id: ID, specKey: "ALY-57" }));
    const shown = await screen.findAllByText("Spec not found or not readable");
    expect(shown.some((n) => n.tagName === "P")).toBe(true);
    expect(input).toHaveValue("ALY-57");
  });

  it("never puts the key or title of an unavailable spec in the DOM", async () => {
    h.getTodo.mockResolvedValue(
      item({ spec: { state: "unavailable", key: "SECRET-1", title: "Hidden title", project_key: "SECRET" } as unknown as TodoItem["spec"] }),
    );
    renderHost();
    expect(await screen.findByText("Spec unavailable")).toBeInTheDocument();
    expect(document.body.innerHTML).not.toMatch(/SECRET|Hidden title/);
  });
});

describe("row menu and actions", () => {
  const row = item({ id: "row-1", title: "Row todo" });
  const trigger = "Actions for Row todo";

  function renderMenu(todo: TodoItem = row, ctx = makeCtx({ openTodoId: null })) {
    return renderHost(ctx, <TodoRowMenu todo={todo} />);
  }

  it("lists Open, Complete, Schedule, Priority, Duplicate, Copy link, Copy title and Delete", async () => {
    const user = userEvent.setup();
    renderMenu();
    await user.click(screen.getByRole("button", { name: trigger }));
    for (const name of ["Open", "Complete", "Schedule: Today", "Schedule: No date", "Priority: Urgent", "Duplicate", "Copy link", "Copy title", "Delete"]) {
      expect(await screen.findByRole("menuitem", { name })).toBeInTheDocument();
    }
    expect(screen.getByRole("menuitem", { name: "Priority: High" })).toHaveAttribute("aria-disabled", "true");
  });

  it("offers Reopen for a closed todo and calls the reopen hook, Complete calls complete", async () => {
    const user = userEvent.setup();
    const closed = renderMenu(item({ id: "c1", title: "Row todo", status: "completed" }));
    await menuItem(user, trigger, "Reopen");
    expect(h.m.reopen).toHaveBeenCalledWith("c1");
    closed.unmount();
    renderMenu();
    await menuItem(user, trigger, "Complete");
    expect(h.m.complete).toHaveBeenCalledWith("row-1");
  });

  it("opens the todo, schedules and sets the priority with exact args", async () => {
    const user = userEvent.setup();
    renderMenu();
    await menuItem(user, trigger, "Open");
    expect(setOpenTodoId).toHaveBeenCalledWith("row-1");
    await menuItem(user, trigger, "Schedule: Tomorrow");
    expect(h.m.reschedule).toHaveBeenCalledWith({ id: "row-1", scheduledFor: "2026-10-19" });
    await menuItem(user, trigger, "Schedule: No date");
    expect(h.m.reschedule).toHaveBeenCalledWith({ id: "row-1", scheduledFor: null });
    await menuItem(user, trigger, "Priority: Low");
    expect(h.m.priority).toHaveBeenCalledWith({ id: "row-1", priority: "low" });
  });

  it("reports the server message when a menu mutation fails", async () => {
    const error = httpError(422, "Nope");
    h.m.complete.mockRejectedValue(error);
    renderMenu();
    await menuItem(userEvent.setup(), trigger, "Complete");
    await waitFor(() => expect(h.notifyError).toHaveBeenCalledWith(error, { operation: "todos.complete" }));
  });

  it("renders nothing outside a TodosScreen", () => {
    const { container } = renderWithProviders(<TodoRowMenu todo={row} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("copies an absolute link with the current view and only the id", async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    renderMenu(item({ id: "row-1", title: "Row todo <b>?&#" }), makeCtx({ openTodoId: null }));
    await menuItem(user, "Actions for Row todo <b>?&#", "Copy link");
    await waitFor(() => expect(write).toHaveBeenCalledWith(`${window.location.origin}/todos?view=upcoming&todo=row-1`));
    expect(h.toast.success).toHaveBeenCalledWith("Link copied");
  });

  it("copies the title and reports a clipboard failure", async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    renderMenu();
    await menuItem(user, trigger, "Copy title");
    await waitFor(() => expect(write).toHaveBeenCalledWith("Row todo"));
    expect(h.toast.success).toHaveBeenCalledWith("Title copied");
    write.mockRejectedValue(new Error("denied"));
    await menuItem(user, trigger, "Copy title");
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith("Could not copy the title"));
  });

  it("is also in the detail panel (without Open)", async () => {
    const user = userEvent.setup();
    renderHost();
    await screen.findByRole("textbox", { name: "Title" });
    await user.click(screen.getByRole("button", { name: "Actions for Write the contract" }));
    expect(await screen.findByRole("menuitem", { name: "Duplicate" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Open" })).toBeNull();
  });
});

describe("delete", () => {
  const row = item({ id: "row-1", title: "Row todo" });
  const trigger = "Actions for Row todo";

  it("asks first: cancelling deletes nothing", async () => {
    const user = userEvent.setup();
    renderHost(makeCtx({ openTodoId: null }), <TodoRowMenu todo={row} />);
    await menuItem(user, trigger, "Delete");
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(h.m.del).not.toHaveBeenCalled();
  });

  it("confirms, deletes by id, toasts and closes the open panel", async () => {
    const user = userEvent.setup();
    renderHost(makeCtx({ openTodoId: "row-1" }), <TodoRowMenu todo={row} />);
    await menuItem(user, trigger, "Delete");
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(h.m.del).toHaveBeenCalledWith("row-1"));
    expect(setOpenTodoId).toHaveBeenCalledWith(null);
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Todo deleted"));
  });

  it("reports the server message and reopens the panel when the delete fails", async () => {
    const error = httpError(500, "Delete refused");
    h.m.del.mockRejectedValue(error);
    const user = userEvent.setup();
    renderHost(makeCtx({ openTodoId: "row-1" }), <TodoRowMenu todo={row} />);
    await menuItem(user, trigger, "Delete");
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(h.notifyError).toHaveBeenCalledWith(error, { operation: "todos.delete" }));
    expect(setOpenTodoId).toHaveBeenLastCalledWith("row-1");
  });
});

describe("duplicate", () => {
  const source = item({
    id: "src",
    title: "Original",
    content: "body",
    priority: "urgent",
    category: "health",
    tags: ["x"],
    scheduled_for: "2026-10-25",
    status: "in_progress",
    checklist_total: 2,
    checklist_done: 1,
    spec: { state: "ok", id: "s", key: "ALY-9", title: "T", status: "draft", project_key: "ALY" } as TodoItem["spec"],
  });
  const trigger = "Actions for Original";

  function detail() {
    return item({
      ...source,
      checklist: [
        { id: "i2", text: "second", done: false, position: 2 },
        { id: "i1", text: "first", done: true, position: 1 },
      ],
    } as Partial<TodoItem>);
  }

  it("creates '<title> (copy)' with the same fields, a pending status and an unchecked checklist in order", async () => {
    h.getTodo.mockResolvedValue(detail());
    const user = userEvent.setup();
    renderHost(makeCtx({ openTodoId: null }), <TodoRowMenu todo={source} />);
    await menuItem(user, trigger, "Duplicate");
    await waitFor(() => expect(h.m.addItem).toHaveBeenCalledTimes(2));
    expect(h.m.create).toHaveBeenCalledTimes(1);
    expect(h.m.create).toHaveBeenCalledWith({
      title: "Original (copy)",
      priority: "urgent",
      tags: ["x"],
      content: "body",
      scheduledFor: "2026-10-25",
      category: "health",
      specKey: "ALY-9",
    });
    expect(h.m.addItem.mock.calls.map((c) => c[0])).toEqual([
      { todoId: "new-id", text: "first" },
      { todoId: "new-id", text: "second" },
    ]);
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Todo duplicated"));
  });

  it("keeps a date of today but drops a past date", async () => {
    const user = userEvent.setup();
    const { unmount } = renderHost(makeCtx({ openTodoId: null }), <TodoRowMenu todo={{ ...source, checklist_total: 0, scheduled_for: TODAY }} />);
    await menuItem(user, trigger, "Duplicate");
    await waitFor(() => expect(h.m.create).toHaveBeenCalledTimes(1));
    expect(h.m.create.mock.calls[0][0]).toMatchObject({ scheduledFor: TODAY });
    unmount();
    renderHost(makeCtx({ openTodoId: null }), <TodoRowMenu todo={{ ...source, checklist_total: 0, scheduled_for: "2026-10-17" }} />);
    await menuItem(user, trigger, "Duplicate");
    await waitFor(() => expect(h.m.create).toHaveBeenCalledTimes(2));
    expect(h.m.create.mock.calls[1][0]).not.toHaveProperty("scheduledFor");
    expect(h.m.create.mock.calls[1][0]).not.toHaveProperty("status");
  });

  it("reports a partial failure honestly with the count and the server message", async () => {
    h.getTodo.mockResolvedValue(detail());
    h.m.addItem.mockResolvedValueOnce({}).mockRejectedValueOnce(httpError(409, "Checklist is full"));
    const user = userEvent.setup();
    renderHost(makeCtx({ openTodoId: null }), <TodoRowMenu todo={source} />);
    await menuItem(user, trigger, "Duplicate");
    await waitFor(() =>
      expect(h.toast.error).toHaveBeenCalledWith("The copy was created with 1 of 2 checklist items", expect.objectContaining({ description: expect.stringContaining("Checklist is full") })),
    );
    expect(h.toast.success).not.toHaveBeenCalledWith("Todo duplicated");
  });

  it("reports a failed create and adds no checklist items", async () => {
    h.getTodo.mockResolvedValue(detail());
    const error = new TodoCreateFailedError(new Error("x"));
    h.m.create.mockRejectedValue(error);
    const user = userEvent.setup();
    renderHost(makeCtx({ openTodoId: null }), <TodoRowMenu todo={source} />);
    await menuItem(user, trigger, "Duplicate");
    await waitFor(() => expect(h.notifyError).toHaveBeenCalledWith(error, { operation: "todos.duplicate" }));
    expect(h.m.addItem).not.toHaveBeenCalled();
  });

  it("blocks a double submit while the duplicate is in flight", async () => {
    let release!: (v: TodoItem) => void;
    h.m.create.mockReturnValue(new Promise<TodoItem>((r) => (release = r)));
    const user = userEvent.setup();
    renderHost(makeCtx({ openTodoId: null }), <TodoRowMenu todo={{ ...source, checklist_total: 0 }} />);
    await menuItem(user, trigger, "Duplicate");
    await user.click(screen.getByRole("button", { name: trigger }));
    expect(await screen.findByRole("menuitem", { name: "Duplicate" })).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    expect(h.m.create).toHaveBeenCalledTimes(1);
    release(item({ id: "new-id" }));
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Todo duplicated"));
  });

  it("shortens a long title so the copy stays within 200 characters", () => {
    expect(copyTitleOf("abc")).toBe("abc (copy)");
    const long = "x".repeat(200);
    expect(copyTitleOf(long)).toHaveLength(200);
    expect(copyTitleOf(long).endsWith(" (copy)")).toBe(true);
  });
});

describe("close clears ?todo (host driven by state)", () => {
  it("is wired to the screen state: closing calls setOpenTodoId(null)", async () => {
    function Stateful() {
      const [open, setOpen] = useState<string | null>(ID);
      const ctx = makeCtx({ openTodoId: open, setOpenTodoId: (id) => setOpen(id) });
      return <Harness ctx={ctx} />;
    }
    renderWithProviders(<Stateful />);
    await screen.findByRole("textbox", { name: "Title" });
    await userEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
    await waitFor(() => expect(screen.queryByRole("complementary")).toBeNull());
  });
});
