import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { TodoDetailPanel, type TodoDetailData, type TodoDetailPanelProps } from "../index";

function todo(over: Partial<TodoDetailData> = {}): TodoDetailData {
  return {
    id: "t1",
    title: "Review PRs",
    content: "",
    status: "pending",
    priority: "medium",
    category: "work",
    tags: ["mcp"],
    scheduledFor: "2026-10-18",
    createdAt: "2026-10-10T10:00:00Z",
    updatedAt: "2026-10-12T10:00:00Z",
    closedAt: null,
    spec: null,
    checklistDone: 0,
    checklistTotal: 0,
    ...over,
  };
}

function setup(over: Partial<TodoDetailPanelProps> = {}, data: Partial<TodoDetailData> = {}) {
  const props = {
    todo: todo(data),
    today: "2026-10-18",
    onTitleChange: vi.fn(),
    onStatusChange: vi.fn(),
    onPriorityChange: vi.fn(),
    onCategoryChange: vi.fn(),
    onTagsChange: vi.fn(),
    onNotesChange: vi.fn(),
    formatTime: (iso: string) => `@${iso}`,
    ...over,
  } satisfies TodoDetailPanelProps;
  const view = render(<TodoDetailPanel {...props} />);
  return { props, ...view };
}

describe("TodoDetailPanel title", () => {
  it("commits a changed title on Enter and on blur, trimmed", async () => {
    const { props } = setup();
    const input = screen.getByRole("textbox", { name: "Title" });
    await userEvent.clear(input);
    await userEvent.type(input, "  New title  {Enter}");
    expect(props.onTitleChange).toHaveBeenCalledTimes(1);
    expect(props.onTitleChange).toHaveBeenCalledWith("New title");
    await userEvent.clear(input);
    await userEvent.type(input, "Other");
    await userEvent.tab();
    expect(props.onTitleChange).toHaveBeenLastCalledWith("Other");
  });

  it("cancels on Escape, rejects an empty title and ignores an unchanged one", async () => {
    const { props } = setup();
    const input = screen.getByRole("textbox", { name: "Title" });
    await userEvent.type(input, " more{Escape}");
    expect(props.onTitleChange).not.toHaveBeenCalled();
    expect(input).toHaveValue("Review PRs");
    await userEvent.clear(input);
    await userEvent.tab();
    expect(props.onTitleChange).not.toHaveBeenCalled();
    expect(screen.getByText("Title is required")).toBeInTheDocument();
    expect(input).toHaveValue("Review PRs");
    await userEvent.click(input);
    await userEvent.tab();
    expect(props.onTitleChange).not.toHaveBeenCalled();
  });

  it("shows markup in the title and tags as text", () => {
    setup({}, { title: "<b>bold</b> <img src=x onerror=alert(1)>", tags: ["<script>x</script>"] });
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("<b>bold</b> <img src=x onerror=alert(1)>");
    expect(screen.getByText("<script>x</script>")).toBeInTheDocument();
    expect(document.querySelector("script, b, img")).toBeNull();
  });
});

describe("TodoDetailPanel properties", () => {
  it("sends the chosen status from the status pill menu", async () => {
    const { props } = setup();
    await userEvent.click(screen.getByRole("button", { name: "Status: Backlog" }));
    await userEvent.click(await screen.findByRole("button", { name: "In progress" }));
    await waitFor(() => expect(props.onStatusChange).toHaveBeenCalledWith("in_progress"));
  });

  it("sends the chosen priority from the priority pill menu", async () => {
    const { props } = setup();
    await userEvent.click(screen.getByRole("button", { name: "Priority: Medium" }));
    await userEvent.click(await screen.findByRole("button", { name: "Urgent" }));
    await waitFor(() => expect(props.onPriorityChange).toHaveBeenCalledWith("urgent"));
  });

  it("sends the category, null for None, and shows an unknown stored category verbatim", async () => {
    const { props } = setup();
    const select = screen.getByRole("combobox", { name: "Category" });
    await userEvent.selectOptions(select, "health");
    expect(props.onCategoryChange).toHaveBeenLastCalledWith("health");
    await userEvent.selectOptions(select, "");
    expect(props.onCategoryChange).toHaveBeenLastCalledWith(null);
  });

  it("lists the 8 categories and an unknown value verbatim", () => {
    setup({}, { category: "<legacy>" });
    const select = screen.getByRole("combobox", { name: "Category" }) as HTMLSelectElement;
    expect(select).toHaveValue("<legacy>");
    expect(Array.from(select.options).map((o) => o.label)).toEqual([
      "None",
      "<legacy>",
      "Work",
      "Personal",
      "Study",
      "Health",
      "Finance",
      "Shopping",
      "Travel",
      "Other",
    ]);
  });

  it("renders the date read-only without a schedule slot and through the host slot with one", async () => {
    const { rerender, props } = setup();
    expect(screen.getByText("Today")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Schedule/ })).toBeNull();
    const onPick = vi.fn();
    rerender(
      <TodoDetailPanel
        {...props}
        renderSchedule={(trigger) => (
          <span data-testid="slot" onClick={() => onPick("2026-10-20")}>
            {trigger}
          </span>
        )}
      />,
    );
    const trigger = within(screen.getByTestId("slot")).getByRole("button", { name: "Schedule: Today" });
    await userEvent.click(trigger);
    expect(onPick).toHaveBeenCalledWith("2026-10-20");
  });

  it("labels no date and an overdue date", () => {
    const { rerender, props } = setup({}, { scheduledFor: null });
    expect(screen.getByText("No date")).toBeInTheDocument();
    rerender(<TodoDetailPanel {...props} todo={todo({ scheduledFor: "2026-10-01" })} />);
    expect(screen.getByText("Oct 1")).toBeInTheDocument();
  });
});

describe("TodoDetailPanel tags", () => {
  it("adds a lower-cased tag with Enter and ignores duplicates", async () => {
    const { props } = setup();
    const input = screen.getByRole("textbox", { name: "Add tag" });
    await userEvent.type(input, "#Ops{Enter}");
    expect(props.onTagsChange).toHaveBeenLastCalledWith(["mcp", "ops"]);
    await userEvent.type(input, "MCP{Enter}");
    expect(props.onTagsChange).toHaveBeenCalledTimes(1);
  });

  it("removes a tag", async () => {
    const { props } = setup({}, { tags: ["a", "b"] });
    await userEvent.click(screen.getByRole("button", { name: "Remove a" }));
    expect(props.onTagsChange).toHaveBeenCalledWith(["b"]);
  });
});

describe("TodoDetailPanel notes", () => {
  it("renders notes through the strict viewer: markup is text, images are inert, javascript: is not a link", async () => {
    const content = "<script>alert(1)</script>\n\n![leak](https://evil.example/x.png)\n\n[bad](javascript:alert(1))\n\nplain **bold**";
    const { container } = setup({}, { content });
    expect(await screen.findByText("bold")).toBeInTheDocument();
    await waitFor(() => expect(container.querySelector("strong")).not.toBeNull());
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('a[href^="javascript:" i]')).toBeNull();
    expect(Array.from(container.querySelectorAll("a")).some((a) => (a.getAttribute("href") ?? "").toLowerCase().includes("javascript"))).toBe(false);
    expect(container.querySelector('[src*="evil.example"]')).toBeNull();
  });

  it("edits in a textarea, commits on blur only when changed and cancels with Escape", async () => {
    const { props } = setup({}, { content: "old" });
    await userEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    const area = screen.getByRole("textbox", { name: "Notes" });
    expect(area).toHaveFocus();
    expect(area).toHaveValue("old");
    await userEvent.type(area, " new");
    await userEvent.tab();
    expect(props.onNotesChange).toHaveBeenCalledWith("old new");
    await userEvent.click(await screen.findByRole("button", { name: "Edit notes" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Notes" }), "zzz{Escape}");
    expect(props.onNotesChange).toHaveBeenCalledTimes(1);
    await userEvent.click(await screen.findByRole("button", { name: "Edit notes" }));
    await userEvent.tab();
    expect(props.onNotesChange).toHaveBeenCalledTimes(1);
  });

  it("offers Add notes when empty", () => {
    setup();
    expect(screen.getByText("No notes yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add notes" })).toBeInTheDocument();
  });
});

describe("TodoDetailPanel spec", () => {
  const ok = { state: "ok", key: "ALY-57", title: "Search <i>everything</i>", status: "in_progress" } as const;

  it("shows an ok spec as a link only when a href is given", () => {
    const { rerender, props } = setup({ hrefForSpec: (s) => `/specs/${s.key}` }, { spec: ok });
    const link = screen.getByRole("link", { name: /ALY-57/ });
    expect(link).toHaveAttribute("href", "/specs/ALY-57");
    expect(screen.getByText("Search <i>everything</i>")).toBeInTheDocument();
    rerender(<TodoDetailPanel {...props} hrefForSpec={undefined} todo={todo({ spec: ok })} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("ALY-57")).toBeInTheDocument();
  });

  it("shows only Spec unavailable with Unlink for an unavailable spec, never a key, title or link", async () => {
    const onUnlinkSpec = vi.fn();
    const leaky = { state: "unavailable", key: "SECRET-1", title: "Secret title", id: "x" } as unknown as TodoDetailData["spec"];
    const { container } = setup({ onUnlinkSpec, hrefForSpec: () => "/specs/SECRET-1" }, { spec: leaky });
    expect(screen.getByText("Spec unavailable")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/SECRET|Secret/);
    expect(container.querySelector("a, [href]")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Unlink" }));
    expect(onUnlinkSpec).toHaveBeenCalledTimes(1);
  });

  it("lets the host replace the spec field and the checklist", () => {
    setup({ specField: <div>spec editor slot</div>, checklist: <div>checklist editor slot</div> }, { spec: ok, checklistTotal: 2 });
    expect(screen.getByText("spec editor slot")).toBeInTheDocument();
    expect(screen.getByText("checklist editor slot")).toBeInTheDocument();
    expect(screen.queryByText("ALY-57")).toBeNull();
  });
});

describe("TodoDetailPanel checklist and activity", () => {
  it("summarizes the checklist as n/m by default", () => {
    setup({}, { checklistDone: 1, checklistTotal: 3 });
    expect(screen.getByLabelText("Checklist: 1 of 3 done")).toBeInTheDocument();
  });

  it("lists created and updated times and never mentions MCP", () => {
    const { container } = setup();
    expect(screen.getByText("Created @2026-10-10T10:00:00Z")).toBeInTheDocument();
    expect(screen.getByText("Updated @2026-10-12T10:00:00Z")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/created via|via MCP/i);
  });

  it("shows the completed time for a closed todo and Cancelled for a cancelled one", () => {
    const { rerender, props, container } = setup({}, { status: "completed", closedAt: "2026-10-13T09:00:00Z" });
    expect(screen.getByText("Completed @2026-10-13T09:00:00Z")).toBeInTheDocument();
    expect(container.querySelector("section")).toHaveAttribute("data-closed", "true");
    rerender(<TodoDetailPanel {...props} todo={todo({ status: "cancelled", closedAt: "2026-10-14T09:00:00Z" })} />);
    expect(screen.getByText("Cancelled @2026-10-14T09:00:00Z")).toBeInTheDocument();
  });

  it("renders the host actions and shows the error under its field and inline", () => {
    setup({
      actions: <button type="button">Menu</button>,
      error: { isUnexpected: false, title: "Could not save", message: "The server said no", fields: { notes: "Notes too long" } },
    });
    expect(screen.getByRole("button", { name: "Menu" })).toBeInTheDocument();
    expect(screen.getByText("Notes too long")).toBeInTheDocument();
    expect(screen.getByText("The server said no")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Todo details" })).toBeInTheDocument();
  });

  it("marks a pending field busy", () => {
    const { container } = setup({ pending: { tags: true } });
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    fireEvent.blur(screen.getByRole("textbox", { name: "Title" }));
  });
});

describe("TodoDetailPanel focus, todo switch and rejections", () => {
  it("leaves focus on the control that took it after the notes textarea blurs, and refocuses Edit notes after Escape", async () => {
    setup({ checklist: <button type="button">after notes</button> }, { content: "old" });
    await userEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    await userEvent.click(screen.getByRole("textbox", { name: "Add tag" }));
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(screen.getByRole("textbox", { name: "Add tag" })).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    await userEvent.tab();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(screen.getByRole("button", { name: "after notes" })).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit notes" })).toHaveFocus());
  });

  it.each([
    ["notes", async () => { await userEvent.click(screen.getByRole("button", { name: "Edit notes" })); await userEvent.type(screen.getByRole("textbox", { name: "Notes" }), " edit"); }],
    ["title", async () => { await userEvent.type(screen.getByRole("textbox", { name: "Title" }), " x"); }],
    ["tags", async () => { await userEvent.type(screen.getByRole("textbox", { name: "Add tag" }), "half"); }],
  ])("discards an open %s draft without calling an intent when the todo changes", async (_name, edit) => {
    const { props, rerender } = setup({}, { content: "old" });
    await edit();
    rerender(<TodoDetailPanel {...props} todo={todo({ id: "t2", title: "Other", content: "other" })} />);
    fireEvent.blur(document.body);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(props.onNotesChange).not.toHaveBeenCalled();
    expect(props.onTitleChange).not.toHaveBeenCalled();
    expect(props.onTagsChange).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Other");
    expect(screen.getByRole("textbox", { name: "Add tag" })).toHaveValue("");
    expect(screen.queryByRole("textbox", { name: "Notes" })).toBeNull();
  });

  it("shows a schedule field error under the date", () => {
    setup({ error: { isUnexpected: false, title: "Could not save", message: "x", fields: { schedule: "Pick today or a later date" } } });
    expect(screen.getByText("Pick today or a later date")).toBeInTheDocument();
  });

  it("keeps the typed notes and the editor open when the save is rejected", async () => {
    const onNotesChange = vi.fn(() => Promise.reject(new Error("no")));
    setup({ onNotesChange }, { content: "old" });
    await userEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Notes" }), " typed");
    await userEvent.tab();
    expect(onNotesChange).toHaveBeenCalledWith("old typed");
    const area = await screen.findByRole("textbox", { name: "Notes" });
    expect(area).toHaveValue("old typed");
  });

  it("reverts the title when the save is rejected", async () => {
    const onTitleChange = vi.fn(() => Promise.reject(new Error("no")));
    setup({ onTitleChange });
    const input = screen.getByRole("textbox", { name: "Title" });
    await userEvent.clear(input);
    await userEvent.type(input, "Changed{Enter}");
    expect(onTitleChange).toHaveBeenCalledWith("Changed");
    await waitFor(() => expect(input).toHaveValue("Review PRs"));
  });
});
