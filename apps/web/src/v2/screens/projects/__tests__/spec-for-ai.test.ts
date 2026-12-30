import { describe, expect, it } from "vitest";

import { makeSpecDetail, makeTask } from "@/test/fixtures/projects";

import { buildSpecForAi } from "../panels/spec-for-ai";

const LINK = "https://allye.example/hq/projects/SHOP/specs/SHOP-9";
const OPEN = "Implement this spec. Follow its rules, decisions and scope, do the open tasks in order, and run the check of each task.";
const UNAPPROVED = "This spec is not approved yet. Use it to understand and plan. Ask before you write code.";
const IMAGE_NOTE = "Uploaded images are not included here. Open the link to see them.";

const spec = makeSpecDetail({
  key: "SHOP-9",
  title: "Export a report as CSV",
  status: "in_progress",
  type: "functional",
  current_version: 3,
  owner: { id: "u1", name: "Olga Owner" },
  reviewers: [{ id: "u2", name: "Rui Reviewer" }],
  apps: [{ id: "a1", name: "shop-web", archived: false }],
  dependencies: { depends_on: [{ id: "s7", key: "SHOP-7", title: "Report filters", status: "done" }], consumers: [] },
  content: [
    "# Export a report as CSV",
    "",
    "## Goal",
    "A manager downloads the report on screen as a CSV file.",
    "",
    "## Acceptance criteria",
    "- [AC-01] WHEN the manager selects Export THE SYSTEM SHALL download the filtered rows.",
    "",
  ].join("\n"),
});

const task = (key: string, position: number, title: string, rest: Parameters<typeof makeTask>[0] = {}) =>
  makeTask({ key, position, title, refs: ["AC-01"], assignee: { id: "u3", name: "Ada Assignee" }, ...rest });

describe("buildSpecForAi", () => {
  it("writes the header, the content and the tasks in page order, without cancelled tasks or people", () => {
    const tasks = [
      task("SHOP-9.2", 1, "Add the Export button", {
        files: ["src/report/ReportPage.tsx"],
        verify: "bun run test src/report/ReportPage.test.tsx",
        notes: "Reuse the toolbar button.",
      }),
      task("SHOP-9.3", 2, "Dropped", { status: "cancelled" }),
      // Position comes first (9.4 leads); the key only breaks the tie of 9.1 and 9.2.
      task("SHOP-9.4", 0, "Pick the columns"),
      task("SHOP-9.1", 1, "Build the CSV text", { status: "done", files: ["src/report/csv.ts"], verify: "bun run test src/report/csv.test.ts" }),
    ];

    expect(buildSpecForAi(spec, tasks, LINK)).toBe(`# SHOP-9: Export a report as CSV

${OPEN}

- Status: In progress (version 3)
- Type: Functional
- Apps: shop-web
- Depends on: SHOP-7 Report filters (Done)
- Link: ${LINK}

---

## Goal
A manager downloads the report on screen as a CSV file.

## Acceptance criteria
- [AC-01] WHEN the manager selects Export THE SYSTEM SHALL download the filtered rows.

---

# Tasks

## SHOP-9.4: Pick the columns
- Status: Todo
- Covers: AC-01

## SHOP-9.1: Build the CSV text
- Status: Done
- Covers: AC-01
- Files:
  - src/report/csv.ts
- Check: bun run test src/report/csv.test.ts

## SHOP-9.2: Add the Export button
- Status: Todo
- Covers: AC-01
- Files:
  - src/report/ReportPage.tsx
- Check: bun run test src/report/ReportPage.test.tsx
- Notes: Reuse the toolbar button.
`);
  });

  it("leaves out empty fields, keeps multi-line text under its item and lists the blockers", () => {
    const bare = makeSpecDetail({ key: "SHOP-1", title: "Bare", status: "approved", content: "Body" });
    const blocked = makeTask({
      key: "SHOP-1.1",
      title: "Wire it",
      refs: [],
      verify: "bun run lint\nbun run typecheck",
      notes: "First.\n\nSecond.",
      blocked_by: [{ key: "SHOP-1.0", status: "in_progress" }],
    });

    const text = buildSpecForAi(bare, [blocked], LINK);

    expect(text).not.toMatch(/Apps:|Depends on:|Covers:|Files:/);
    expect(text).toContain(`## SHOP-1.1: Wire it
- Status: Todo
- Check:
  bun run lint
  bun run typecheck
- Notes:
  First.

  Second.
- Blocked by: SHOP-1.0 (In progress)
`);
    expect(buildSpecForAi(bare, [], LINK)).toContain("# Tasks\n\nNo tasks yet.\n");
    // An API answer without the list fields still gives a text.
    const thin = { ...blocked, refs: undefined, files: undefined, blocked_by: undefined } as never;
    const sparse = { ...bare, apps: undefined, dependencies: undefined, open_items: undefined } as never;
    expect(buildSpecForAi(sparse, [thin], LINK)).toContain("## SHOP-1.1: Wire it\n- Status: Todo\n- Check:");
  });

  it("writes no content section when the content is only the title heading", () => {
    const text = buildSpecForAi({ ...spec, content: `# ${spec.title}\n` }, [], LINK);
    expect(text.match(/^---$/gm)).toHaveLength(1);
  });

  it("chooses the opening line by status and names open items only while the spec is open", () => {
    const lines = {
      draft: UNAPPROVED,
      in_review: UNAPPROVED,
      approved: OPEN,
      in_progress: OPEN,
      done: "This spec is already delivered. Use it only as context and do not build it again.",
      cancelled: "This spec was cancelled. Use it only as context and do not build it.",
    } as const;
    const items = [{ type: "question", line: 1 }, { type: "needs_clarification", line: 2 }] as const;
    const sentence = "Open items in this spec: 2. Ask about them, do not decide them yourself.";

    for (const [status, line] of Object.entries(lines)) {
      const text = buildSpecForAi({ ...spec, status: status as keyof typeof lines, open_items: [...items] }, [], LINK);
      const open = status !== "done" && status !== "cancelled";
      expect(text.split("\n\n").slice(1, 3), status).toEqual([line, open ? sentence : expect.stringContaining("- Status:")]);
    }
    expect(buildSpecForAi(spec, [], LINK)).not.toContain("Open items");
  });

  const ADDRESS = "/api/storage/0b8f6c1e-2a47-4c3b-9d10-5f6a7b8c9d0e";

  it.each([
    ["a Markdown image", `![shot](${ADDRESS})`],
    ["with a title", `![shot](${ADDRESS} "The screen")`],
    ["in angle brackets", `![shot](<${ADDRESS}>)`],
    ["by reference", `![shot][one]\n\n[one]: ${ADDRESS}`],
    ["inside a link", `[![shot](${ADDRESS})](https://example.com)`],
    ["inside a list", `- first\n- ![shot](${ADDRESS})`],
    ["inside a table", `| a |\n|---|\n| ![shot](${ADDRESS}) |`],
    ["an HTML img", `<img src="${ADDRESS}" alt="shot">`],
  ])("notes an uploaded image: %s", (_label, content) => {
    const text = buildSpecForAi({ ...spec, content }, [], LINK);
    expect(text).toContain(IMAGE_NOTE);
    expect(text).toContain(content);
  });

  it.each([
    ["inline code", `Use \`![shot](${ADDRESS})\` here.`],
    ["a backtick block", `\`\`\`md\n![shot](${ADDRESS})\n\`\`\``],
    ["a tilde block", `~~~html\n<img src="${ADDRESS}">\n~~~`],
    ["an indented block", `Text.\n\n    ![shot](${ADDRESS})`],
    ["a normal link", `[the file](${ADDRESS})`],
    ["plain text", `Images are stored as ${ADDRESS}.`],
    ["an HTML comment", `<!-- ![shot](${ADDRESS}) <img src="${ADDRESS}"> -->`],
    ["another site's address", `![shot](https://example.com${ADDRESS})`],
  ])("does not note %s", (_label, content) => {
    expect(buildSpecForAi({ ...spec, content }, [], LINK)).not.toContain(IMAGE_NOTE);
  });

  it("copies long code, tables and diagrams unchanged and notes uploaded images", () => {
    const content = ["| a | b |", "|---|---|", "```mermaid", "graph TD", "  A --> B", "```", "x".repeat(200_000), "![x](https://example.com/a.png)", "## Last"].join("\n");

    const plain = buildSpecForAi({ ...spec, content }, [], LINK);
    expect(plain).toContain(`\n---\n\n${content}\n\n---\n`);
    expect(plain).not.toContain(IMAGE_NOTE);

    const image = "![shot](/api/storage/0b8f6c1e-2a47-4c3b-9d10-5f6a7b8c9d0e)";
    const withImage = buildSpecForAi({ ...spec, content: image }, [], LINK);
    expect(withImage).toContain(IMAGE_NOTE);
    expect(withImage).toContain(image);
  });
});
