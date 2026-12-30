import { isManagedImageRef } from "@/lib/managed-image-ref";
import { renderMarkdownWithAnchors } from "@/lib/markdown-anchors";
import { SPEC_STATUS_CONFIG, SPEC_TYPE_CONFIG, TASK_STATUS_CONFIG } from "@/lib/projects/constants";
import type { SpecDetail, SpecStatus, Task } from "@/types/projects.types";

import { withoutTitleHeading } from "../spec/spec-model";

// The Markdown "Copy for AI" puts on the clipboard (ALY-319). Pure: it only reads the named fields below, so
// no owner, reviewer or assignee name and no comment can reach the text. The sentences are the spec's Contract.

const BUILD = "Implement this spec. Follow its rules, decisions and scope, do the open tasks in order, and run the check of each task.";
const PLAN = "This spec is not approved yet. Use it to understand and plan. Ask before you write code.";

const OPENING: Record<SpecStatus, string> = {
  draft: PLAN,
  in_review: PLAN,
  approved: BUILD,
  in_progress: BUILD,
  done: "This spec is already delivered. Use it only as context and do not build it again.",
  cancelled: "This spec was cancelled. Use it only as context and do not build it.",
};

const IMAGE_NOTE = "Uploaded images are not included here. Open the link to see them.";

/**
 * True when the spec page would show an uploaded image from this content (ALY-322 BR-04): the page's own parser
 * decides what is an image, so code, links and plain text do not count. `DOMParser` builds a detached document,
 * where no script runs and no image loads.
 */
function hasUploadedImage(content: string): boolean {
  if (!content.includes("/api/storage/")) return false;
  const rendered = new DOMParser().parseFromString(renderMarkdownWithAnchors(content), "text/html");
  return Array.from(rendered.querySelectorAll("img")).some((img) => isManagedImageRef(img.getAttribute("src")));
}

/** `- Label: value`; a value of several lines goes below, indented under its item. */
function item(label: string, value: string | null | undefined): string | null {
  const text = value?.trimEnd();
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  if (lines.length === 1) return `- ${label}: ${text}`;
  return [`- ${label}:`, ...lines.map((line) => (line ? `  ${line}` : ""))].join("\n");
}

function lines(...items: (string | null)[]): string {
  return items.filter((entry) => entry !== null).join("\n");
}

function taskBlock(task: Task): string {
  return lines(
    `## ${task.key}: ${task.title}`,
    item("Status", TASK_STATUS_CONFIG[task.status].label),
    item("Covers", task.refs?.join(", ")),
    task.files?.length ? ["- Files:", ...task.files.map((file) => `  - ${file}`)].join("\n") : null,
    item("Check", task.verify),
    item("Notes", task.notes),
    item("Blocked by", task.blocked_by?.map((d) => `${d.key} (${TASK_STATUS_CONFIG[d.status].label})`).join(", ")),
  );
}

export function buildSpecForAi(spec: SpecDetail, tasks: readonly Task[], link: string): string {
  const open = spec.status !== "done" && spec.status !== "cancelled";
  const openItems = open ? (spec.open_items?.length ?? 0) : 0;
  const content = withoutTitleHeading(spec.content, spec.title).trimEnd();
  const listed = tasks
    .filter((task) => task.status !== "cancelled")
    .sort((a, b) => a.position - b.position || a.key.localeCompare(b.key));

  const blocks = [
    `# ${spec.key}: ${spec.title}`,
    OPENING[spec.status],
    openItems > 0 ? `Open items in this spec: ${openItems}. Ask about them, do not decide them yourself.` : null,
    lines(
      item("Status", `${SPEC_STATUS_CONFIG[spec.status].label} (version ${spec.current_version})`),
      item("Type", SPEC_TYPE_CONFIG[spec.type].label),
      item("Apps", spec.apps?.map((app) => app.name).join(", ")),
      item("Depends on", spec.dependencies?.depends_on.map((d) => `${d.key} ${d.title} (${SPEC_STATUS_CONFIG[d.status].label})`).join(", ")),
      item("Link", link),
    ),
    hasUploadedImage(content) ? IMAGE_NOTE : null,
    // The blank line before each rule keeps the line above from being read as a heading.
    "---",
    content || null,
    content ? "---" : null,
    "# Tasks",
    ...(listed.length > 0 ? listed.map(taskBlock) : ["No tasks yet."]),
  ];
  return `${blocks.filter((block) => block !== null).join("\n\n")}\n`;
}
