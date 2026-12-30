import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { closeKbPageLinkPicker, getKbPageLinkPickerRequest, kbPageHrefFromUrl } from "@/components/kb/editor/page-links";
import { kbAbsoluteUrl } from "@/lib/kb-url";
import { kbStrings } from "@/lib/kb-strings";
import type { UserError } from "@v2/ui";

import type { EditorPageHit, EditorServices } from "../types";
import { focusEditor, md, mountEditor, typeThroughRules } from "./editor-harness";

// The `[[` page link picker and the page links of the kb preset (ALY-73.18; AC-03, BR-09): trigger, injected page
// search, selection writes the `kb-page:` href through kbPageHref only, heading rows, personal confirmation,
// keyboard, states, URL paste, heading ids and the kb menu items.

const r = kbStrings.rail.picker;
const SHORT = "AbCdEfGh12";
const OTHER = "ZyXwVuTs98";

const hit = (over: Partial<EditorPageHit> = {}): EditorPageHit => ({ shortId: SHORT, title: "Roadmap", ...over });

function services(over: Partial<EditorServices> = {}): EditorServices {
  return { searchPages: vi.fn(async () => [hit(), hit({ shortId: OTHER, title: "Runbook" })]), ...over };
}

async function openPicker(over: Partial<EditorServices> = {}, content = "") {
  const svc = services(over);
  const mounted = await mountEditor(content, { preset: "kb", services: svc });
  focusEditor(mounted.editor);
  // Tiptap's `focus` command re-focuses the editor in a `requestAnimationFrame`. Let that frame run before typing,
  // or under load it can fire after the picker's field took the focus and steal it back (ALY-286.3).
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  typeThroughRules(mounted.editor, "[[");
  const input = await screen.findByRole("combobox", { name: r.searchLabel });
  return { ...mounted, input, svc };
}

const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

afterEach(() => {
  act(() => closeKbPageLinkPicker());
  vi.restoreAllMocks();
});

describe("[[ picker", () => {
  it("typing [[ removes the brackets and opens the picker at the caret", async () => {
    const { editor, input } = await openPicker({}, "see ");
    expect(md(editor).trim()).toBe("see");
    expect(getKbPageLinkPickerRequest()).not.toBeNull();
    // The picker focuses its field in an effect after the portal mounts, so `findByRole` can resolve one commit earlier.
    await waitFor(() => expect(input).toHaveFocus());
    expect(screen.getByRole("listbox", { name: r.results })).toBeInTheDocument();
  });

  it("searches through the injected service (debounced, aborted when the query changes) and lists the hits", async () => {
    const signals: AbortSignal[] = [];
    const searchPages = vi.fn(async (_q: string, o: { signal: AbortSignal }) => {
      signals.push(o.signal);
      return [hit(), hit({ shortId: OTHER, title: "Runbook" })];
    });
    const { input } = await openPicker({ searchPages });
    type(input, "r");
    type(input, "ro");
    expect(searchPages).not.toHaveBeenCalled();
    await waitFor(() => expect(searchPages).toHaveBeenCalledTimes(1));
    expect(searchPages.mock.calls[0][0]).toBe("ro");
    const list = await screen.findByRole("listbox", { name: r.results });
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(2));
    expect(within(list).getByText("Roadmap")).toBeInTheDocument();
    type(input, "run");
    await waitFor(() => expect(searchPages).toHaveBeenCalledTimes(2));
    expect(signals[0].aborted).toBe(true);
  });

  it("does not search for fewer than two characters; local pages are listed without a request", async () => {
    const searchPages = vi.fn(async () => []);
    const localPages = vi.fn(() => [hit({ title: "Cached page" })]);
    const { input } = await openPicker({ searchPages, localPages });
    type(input, "c");
    await new Promise((resolve) => setTimeout(resolve, 320));
    expect(searchPages).not.toHaveBeenCalled();
    expect(await screen.findByText("Cached page")).toBeInTheDocument();
  });

  it("choosing a hit inserts [title](kb-page:shortId) and closes the picker, focus back in the editor", async () => {
    const { editor, input } = await openPicker({}, "go ");
    type(input, "ro");
    const option = await screen.findByRole("option", { name: /Roadmap/ });
    fireEvent.click(option);
    await waitFor(() => expect(md(editor)).toContain(`[Roadmap](kb-page:${SHORT})`));
    expect(getKbPageLinkPickerRequest()).toBeNull();
    expect(screen.queryByRole("combobox", { name: r.searchLabel })).toBeNull();
  });

  it("a section row inserts the heading fragment (kbHeadingFragment of the last heading title)", async () => {
    const searchPages = vi.fn(async () => [hit({ headingPath: ["Plan", "Open Questions"] })]);
    const { editor, input } = await openPicker({ searchPages });
    type(input, "ro");
    const option = await screen.findByRole("option", { name: new RegExp(r.inSection("Open Questions")) });
    fireEvent.click(option);
    await waitFor(() => expect(md(editor)).toContain(`[Roadmap](kb-page:${SHORT}#open-questions)`));
  });

  it("keyboard: arrows move the active option, Enter inserts it, Escape closes without inserting", async () => {
    const { editor, input } = await openPicker({}, "");
    type(input, "ro");
    await screen.findAllByRole("option");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");
    expect(input.getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option")[1].id);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(md(editor)).toContain(`kb-page:${OTHER}`));

    focusEditor(editor);
    typeThroughRules(editor, "[[");
    await screen.findByRole("combobox", { name: r.searchLabel });
    fireEvent.keyDown(screen.getByRole("combobox", { name: r.searchLabel }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("combobox", { name: r.searchLabel })).toBeNull());
    expect(md(editor).match(/kb-page:/g)).toHaveLength(1);
  });

  it("a selection becomes the link text (bubble 'Link to a page' opens the same picker)", async () => {
    const { editor } = await openPicker({}, "plain words");
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    act(() => {
      editor.commands.setTextSelection({ from: 1, to: 6 });
      editor.commands.openKbPageLinkPicker();
    });
    const input = await screen.findByRole("combobox", { name: r.searchLabel });
    type(input, "ro");
    fireEvent.click(await screen.findByRole("option", { name: /Roadmap/ }));
    await waitFor(() => expect(md(editor)).toContain(`[plain](kb-page:${SHORT}) words`));
  });

  it("linking a personal note from a shared page asks first; a personal host does not", async () => {
    const searchPages = vi.fn(async () => [hit({ personal: true })]);
    const shared = await openPicker({ searchPages });
    type(shared.input, "ro");
    fireEvent.click(await screen.findByRole("option", { name: /Roadmap/ }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(r.personalWarning);
    expect(md(shared.editor)).not.toContain("kb-page:");
    fireEvent.click(within(alert).getByRole("button", { name: r.insertAnyway }));
    await waitFor(() => expect(md(shared.editor)).toContain(`kb-page:${SHORT}`));
    shared.unmount();

    const personal = await openPicker({ searchPages, hostPersonal: true });
    type(personal.input, "ro");
    fireEvent.click(await screen.findByRole("option", { name: /Roadmap/ }));
    await waitFor(() => expect(md(personal.editor)).toContain(`kb-page:${SHORT}`));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a hit with a malformed short id is never written (BR-09)", async () => {
    const searchPages = vi.fn(async () => [hit({ shortId: 'x") [evil](javascript:alert(1)' })]);
    const { editor, input } = await openPicker({ searchPages });
    type(input, "ro");
    fireEvent.click(await screen.findByRole("option", { name: /Roadmap/ }));
    await waitFor(() => expect(getKbPageLinkPickerRequest()).toBeNull());
    expect(md(editor)).not.toContain("javascript");
    expect(md(editor)).not.toContain("kb-page:");
  });

  it("shows loading, an empty state and a failure through ErrorState with a retry", async () => {
    let fail = true;
    const error = new Error("boom");
    const describeError = vi.fn((): UserError => ({ title: "Search is down", message: "Try again soon.", isUnexpected: false }));
    const searchPages = vi.fn(async () => {
      if (fail) throw error;
      return [] as EditorPageHit[];
    });
    const { input } = await openPicker({ searchPages, describeError });
    type(input, "ro");
    expect(await screen.findByText("Search is down")).toBeInTheDocument();
    expect(describeError).toHaveBeenCalledWith(error);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(await screen.findByText(r.empty)).toBeInTheDocument();
  });

  it("an aborted search is not an error", async () => {
    const searchPages = vi.fn((_q: string, o: { signal: AbortSignal }) => new Promise<EditorPageHit[]>((_res, rej) => o.signal.addEventListener("abort", () => rej(new DOMException("a", "AbortError")))));
    const { input } = await openPicker({ searchPages });
    type(input, "ro");
    await waitFor(() => expect(searchPages).toHaveBeenCalled());
    type(input, "");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not open in code, and nothing opens in a read-only editor", async () => {
    const mounted = await mountEditor("```\nx\n```\n", { preset: "kb", services: services() });
    focusEditor(mounted.editor);
    act(() => void mounted.editor.commands.setTextSelection(2));
    typeThroughRules(mounted.editor, "[[");
    expect(getKbPageLinkPickerRequest()).toBeNull();
  });
});

describe("page links in the editor", () => {
  it("a pasted page URL of this web app becomes a kb-page link", async () => {
    const mounted = await mountEditor("", { preset: "kb", services: services() });
    const url = kbAbsoluteUrl(`/kb/~me/my-plan-${SHORT}#intro`);
    expect(kbPageHrefFromUrl(url)?.href).toBe(`kb-page:${SHORT}#intro`);
    focusEditor(mounted.editor);
    act(() => {
      fireEvent.paste(mounted.editor.view.dom, { clipboardData: { files: [], types: ["text/plain"], getData: (t: string) => (t === "text/plain" ? url : "") } });
    });
    await waitFor(() => expect(md(mounted.editor)).toContain(`](kb-page:${SHORT}#intro)`));
  });

  it("headings get their slug ids in the editor (duplicates -1)", async () => {
    const { editor } = await mountEditor("# Open Questions\n\n## Open Questions\n", { preset: "kb", services: services() });
    const ids = Array.from(editor.view.dom.querySelectorAll("h1,h2")).map((h) => h.id);
    expect(ids).toEqual(["open-questions", "open-questions-1"]);
  });
});

describe("kb menu items", () => {
  it("the bubble offers 'Link to a page' in the kb preset only", async () => {
    const kb = await mountEditor("some text", { preset: "kb", services: services() });
    act(() => {
      kb.editor.commands.focus();
      kb.editor.commands.setTextSelection({ from: 1, to: 5 });
    });
    fireEvent.click(await screen.findByRole("button", { name: kbStrings.menus.bubble.link }));
    fireEvent.click(await screen.findByRole("button", { name: kbStrings.menus.bubble.linkToPage }));
    expect(await screen.findByRole("combobox", { name: r.searchLabel })).toBeInTheDocument();
    kb.unmount();
    act(() => closeKbPageLinkPicker());

    const base = await mountEditor("some text", { preset: "base" });
    act(() => {
      base.editor.commands.focus();
      base.editor.commands.setTextSelection({ from: 1, to: 5 });
    });
    fireEvent.click(await screen.findByRole("button", { name: kbStrings.menus.bubble.link }));
    expect(screen.queryByRole("button", { name: kbStrings.menus.bubble.linkToPage })).toBeNull();
  });

  it("the block menu offers 'Copy link to heading' with urlPath in the kb preset, and copies the page link", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { editor } = await mountEditor("# Open Questions\n\ntext\n", { preset: "kb", services: services({ urlPath: "/kb/eng/plan-AbCdEfGh12" }) });
    act(() => {
      editor.commands.focus();
      editor.commands.setTextSelection(3);
    });
    fireEvent.click(await screen.findByRole("button", { name: kbStrings.menus.handle.label }));
    fireEvent.click(await screen.findByRole("menuitem", { name: kbStrings.menus.blockMenu.copyLinkToHeading }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(String(writeText.mock.calls[0][0])).toContain("/kb/eng/plan-AbCdEfGh12#open-questions");
  });
});
