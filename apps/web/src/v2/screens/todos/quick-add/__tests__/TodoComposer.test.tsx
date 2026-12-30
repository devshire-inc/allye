import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError, type AxiosResponse } from "axios";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";
import { renderWithProviders } from "@/test/render";

import type { UseTodoViewResult } from "../../data/use-todo-queries";
import { TodosScreen } from "../../TodosScreen";
import { TodoComposer } from "../TodoComposer";

const hooks = vi.hoisted(() => ({ mutateAsync: vi.fn(), toast: vi.fn(), desktop: true }));

vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => hooks.desktop }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("../../data/use-local-today", () => ({ useLocalToday: () => ({ today: "2026-10-18", utcOffset: -180 }) }));
vi.mock("../../data/use-todo-mutations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../data/use-todo-mutations")>()),
  useCreateTodo: () => ({ mutateAsync: hooks.mutateAsync }),
}));
vi.mock("@v2/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@v2/ui")>()),
  toast: hooks.toast,
}));
vi.mock("../../data/use-todo-queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../data/use-todo-queries")>();
  const empty: UseTodoViewResult = {
    items: [],
    isLoading: false,
    isError: false,
    error: null,
    retry: vi.fn(),
    loadMore: vi.fn(),
    hasMore: false,
    isLoadingMore: false,
    isFetching: false,
  };
  return {
    ...actual,
    useTodoUserId: () => "u1",
    useTodoCounts: () => {
      useEffect(() => undefined, []);
      return { counts: undefined, refetch: vi.fn() };
    },
    useTodoView: () => empty,
    useTodosByStatus: () => empty,
  };
});

function apiError(status: number, code: string, message: string): AxiosError {
  const config = { url: "/api/todo-items", method: "post" } as never;
  const response = {
    status,
    data: { error: { statusCode: status, message: { code, message } } },
    headers: {},
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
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

const onClose = vi.fn();
const onCreated = vi.fn();

function renderComposer(seed = { text: "", date: null as string | null }) {
  return renderWithProviders(
    <ConfirmProvider>
      <TodoComposer seed={seed} onClose={onClose} onCreated={onCreated} />
    </ConfirmProvider>,
  );
}

const titleInput = () => screen.getByRole("textbox", { name: /^Title/ }) as HTMLInputElement;
const radio = (group: string, name: string) => within(screen.getByRole("radiogroup", { name: group })).getByRole("radio", { name });
const createButton = () => screen.getByRole("button", { name: /^Create todo/ });

beforeEach(() => {
  hooks.mutateAsync.mockReset().mockResolvedValue({ id: "t1" });
  hooks.toast.mockReset();
  hooks.desktop = true;
  onClose.mockReset();
  onCreated.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe("TodoComposer", () => {
  it("opens with every field, the 8 categories and the priority and status choices", async () => {
    renderComposer();
    expect(await screen.findByRole("dialog", { name: "new todo" })).toBeInTheDocument();
    expect(titleInput()).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Date" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Spec key" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Description" })).toBeInTheDocument();
    expect(screen.getByText("Tags")).toBeInTheDocument();
    const categories = within(screen.getByRole("radiogroup", { name: "Category" })).getAllByRole("radio");
    expect(categories.map((r) => r.textContent)).toEqual([
      "None",
      "Work",
      "Personal",
      "Study",
      "Health",
      "Finance",
      "Shopping",
      "Travel",
      "Other",
    ]);
    expect(within(screen.getByRole("radiogroup", { name: "Priority" })).getAllByRole("radio").map((r) => r.textContent)).toEqual([
      "Low",
      "Medium",
      "High",
      "Urgent",
    ]);
    expect(within(screen.getByRole("radiogroup", { name: "Status" })).getAllByRole("radio").map((r) => r.textContent)).toEqual([
      "Backlog",
      "In progress",
      "Done",
      "Cancelled",
    ]);
  });

  it("opens as a bottom sheet with the same fields below the md breakpoint", async () => {
    hooks.desktop = false;
    renderComposer({ text: "call mom !low", date: null });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(titleInput().value).toBe("call mom");
    expect(radio("Priority", "Low")).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(createButton()).toBeInTheDocument();
  });

  it("prefills every field from the quick-add text", async () => {
    renderComposer({ text: "review PRs tomorrow !high #mcp #api @ALY-57", date: null });
    await screen.findByRole("dialog");
    expect(titleInput().value).toBe("review PRs");
    expect((screen.getByRole("textbox", { name: "Date" }) as HTMLInputElement).value).toBe("2026-10-19");
    expect(radio("Priority", "High")).toHaveAttribute("aria-checked", "true");
    expect((screen.getByRole("textbox", { name: "Spec key" }) as HTMLInputElement).value).toBe("ALY-57");
    expect(screen.getByText("mcp")).toBeInTheDocument();
    expect(screen.getByText("api")).toBeInTheDocument();
  });

  it("creates with the exact fields, toasts, reports the creation and closes", async () => {
    const user = userEvent.setup();
    renderComposer({ text: "", date: "2026-10-20" });
    await screen.findByRole("dialog");
    await user.type(titleInput(), "  Write the report  ");
    await user.click(radio("Priority", "Urgent"));
    await user.click(radio("Status", "In progress"));
    await user.click(radio("Category", "Work"));
    await user.type(screen.getByRole("textbox", { name: "Spec key" }), "aly-57");
    await user.type(screen.getByRole("textbox", { name: "Description" }), "Notes <b>raw</b>");
    await user.click(createButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(hooks.mutateAsync).toHaveBeenCalledTimes(1);
    expect(hooks.mutateAsync).toHaveBeenCalledWith({
      title: "Write the report",
      priority: "urgent",
      status: "in_progress",
      category: "work",
      scheduledFor: "2026-10-20",
      specKey: "ALY-57",
      content: "Notes <b>raw</b>",
    });
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(hooks.toast).toHaveBeenCalledWith("Todo created");
  });

  it("sends only the title and medium priority when nothing else is filled", async () => {
    const user = userEvent.setup();
    renderComposer();
    await screen.findByRole("dialog");
    await user.type(titleInput(), "Just a title");
    await user.click(createButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(hooks.mutateAsync).toHaveBeenCalledWith({ title: "Just a title", priority: "medium" });
  });

  it("blocks an empty title and a malformed date or spec key under their fields without calling the API", async () => {
    const user = userEvent.setup();
    renderComposer();
    await screen.findByRole("dialog");
    await user.type(screen.getByRole("textbox", { name: "Date" }), "2026-13-45");
    await user.type(screen.getByRole("textbox", { name: "Spec key" }), "nope");
    await user.click(createButton());
    expect(await screen.findByText("Enter a title.")).toBeInTheDocument();
    expect(screen.getByText("Use a date like 2026-10-24.")).toBeInTheDocument();
    expect(screen.getByText("Use a spec key like ALY-57.")).toBeInTheDocument();
    expect(hooks.mutateAsync).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("shows the count and blocks submit when the title is longer than 200 characters", async () => {
    const user = userEvent.setup();
    renderComposer({ text: "", date: null });
    await screen.findByRole("dialog");
    await user.click(titleInput());
    await user.paste("x".repeat(201));
    expect(await screen.findByText(/Title 201\/200/)).toBeInTheDocument();
    await user.click(createButton());
    expect(hooks.mutateAsync).not.toHaveBeenCalled();
  });

  it("limits tags to 20 and 30 characters each", async () => {
    const user = userEvent.setup();
    renderComposer({ text: "", date: null });
    await screen.findByRole("dialog");
    await user.type(titleInput(), "Tagged");
    const tags = screen.getByRole("textbox", { name: /Tags/ });
    await user.type(tags, `${"t".repeat(31)}{Enter}`);
    await user.click(createButton());
    expect(await screen.findByText("A tag can have at most 30 characters.")).toBeInTheDocument();
    expect(hooks.mutateAsync).not.toHaveBeenCalled();
  });

  it("refuses more than 20 tags", async () => {
    const user = userEvent.setup();
    renderComposer({ text: Array.from({ length: 10 }, (_, i) => `#a${i}`).join(" ") + " ship", date: null });
    await screen.findByRole("dialog");
    const tags = screen.getByRole("textbox", { name: /Tags/ });
    for (let i = 0; i < 11; i += 1) await user.type(tags, `b${i}{Enter}`);
    await user.click(createButton());
    expect(await screen.findByText("A todo can have at most 20 tags.")).toBeInTheDocument();
    expect(hooks.mutateAsync).not.toHaveBeenCalled();
  });

  it("shows a past-date API error under the date field and keeps everything typed", async () => {
    const user = userEvent.setup();
    hooks.mutateAsync.mockRejectedValue(apiError(400, "TODO_DATE_IN_PAST", "Pick today or a later date"));
    renderComposer({ text: "", date: "2026-10-01" });
    await screen.findByRole("dialog");
    await user.type(titleInput(), "Old news");
    await user.click(createButton());
    const message = await screen.findByText("Pick today or a later date");
    expect(screen.getByRole("textbox", { name: "Date" })).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("textbox", { name: "Date" }).getAttribute("aria-describedby") ?? "").toContain(message.id);
    expect(titleInput().value).toBe("Old news");
    expect(onClose).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it("shows an unknown or unreadable spec key under the spec field", async () => {
    const user = userEvent.setup();
    hooks.mutateAsync.mockRejectedValue(apiError(404, "SPEC_NOT_FOUND_OR_UNREADABLE", "No spec with key ALY-9 that you can read."));
    renderComposer({ text: "ship it @ALY-9", date: null });
    await screen.findByRole("dialog");
    await user.click(createButton());
    await screen.findByText("No spec with key ALY-9 that you can read.");
    expect(screen.getByRole("textbox", { name: "Spec key" })).toHaveAttribute("aria-invalid", "true");
    expect(titleInput().value).toBe("ship it");
  });

  it("maps a tags validation failure to the tags field", async () => {
    const user = userEvent.setup();
    hooks.mutateAsync.mockRejectedValue(apiError(400, "VALIDATION_FAILED", "tags must contain at most 20 items"));
    renderComposer({ text: "ship it", date: null });
    await screen.findByRole("dialog");
    await user.click(createButton());
    await screen.findByText("tags must contain at most 20 items");
    expect(screen.getByRole("group", { name: "Tags" })).toHaveAttribute("aria-invalid", "true");
  });

  it("shows an API error without a field in the inline error state and keeps the text", async () => {
    const user = userEvent.setup();
    hooks.mutateAsync.mockRejectedValue(apiError(409, "TODO_LIMIT_REACHED", "You reached the limit of 10000 todos."));
    renderComposer({ text: "ship it", date: null });
    await screen.findByRole("dialog");
    await user.click(createButton());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("You reached the limit of 10000 todos.");
    expect(titleInput().value).toBe("ship it");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("blocks a double submit while the request is pending", async () => {
    const user = userEvent.setup();
    const pending = deferred<{ id: string }>();
    hooks.mutateAsync.mockReturnValue(pending.promise);
    renderComposer({ text: "ship it", date: null });
    await screen.findByRole("dialog");
    await user.click(createButton());
    await user.click(createButton());
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect(hooks.mutateAsync).toHaveBeenCalledTimes(1);
    pending.resolve({ id: "t1" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("asks before discarding a dirty composer and keeps it open on Keep editing", async () => {
    const user = userEvent.setup();
    renderComposer();
    await screen.findByRole("dialog");
    await user.type(titleInput(), "unsaved");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    const confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "Keep editing" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(titleInput().value).toBe("unsaved");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(hooks.mutateAsync).not.toHaveBeenCalled();
  });

  it("closes a pristine composer without asking", async () => {
    const user = userEvent.setup();
    renderComposer({ text: "prefilled", date: null });
    await screen.findByRole("dialog");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});

describe("New todo from the Todos screen", () => {
  function renderScreen() {
    return renderWithProviders(
      <ConfirmProvider>
        <TodosScreen />
      </ConfirmProvider>,
      { routerProps: { initialEntries: ["/todos"] } },
    );
  }
  const hero = () => screen.getByRole("textbox", { name: "Quick add todo" }) as HTMLInputElement;

  it("opens with the New todo button, prefilled from the hero text, and empties the hero after creating", async () => {
    const user = userEvent.setup();
    renderScreen();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.type(hero(), "review PRs tomorrow !high #mcp @ALY-57");
    await user.click(screen.getByRole("button", { name: "New todo" }));
    await screen.findByRole("dialog", { name: "new todo" });
    expect(titleInput().value).toBe("review PRs");
    expect((screen.getByRole("textbox", { name: "Date" }) as HTMLInputElement).value).toBe("2026-10-19");
    expect(radio("Priority", "High")).toHaveAttribute("aria-checked", "true");
    await user.click(createButton());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(hooks.mutateAsync).toHaveBeenCalledWith({
      title: "review PRs",
      priority: "high",
      scheduledFor: "2026-10-19",
      tags: ["mcp"],
      specKey: "ALY-57",
    });
    await waitFor(() => expect(hero().value).toBe(""));
  });

  it("opens empty from an empty hero and keeps the hero text when the composer is dismissed", async () => {
    const user = userEvent.setup();
    renderScreen();
    await user.click(screen.getByRole("button", { name: "New todo" }));
    await screen.findByRole("dialog");
    expect(titleInput().value).toBe("");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.type(hero(), "keep me");
    await user.click(screen.getByRole("button", { name: "New todo" }));
    await screen.findByRole("dialog");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(hero().value).toBe("keep me");
  });
});
