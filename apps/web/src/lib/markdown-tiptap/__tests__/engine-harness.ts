import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Editor } from "@tiptap/react";

import { buildEditorExtensions } from "@v2/patterns/editor/schema/extensions";

import { getEditorMarkdown } from "../index";

// Runs recorded Markdown documents through the editor, in its two presets. The recorded file (the golden) also holds
// columns of editors that no longer exist; they are not read.

export const NEW_ENGINE_CONFIGURATIONS = ["v2Kb", "v2Base"] as const;
export type EditorConfiguration = (typeof NEW_ENGINE_CONFIGURATIONS)[number];

/** A serialized output, `null` when the configuration did not produce one, or the error the code threw. */
export type Output = string | null | { error: string };

export interface GoldenCase {
  id: string;
  markdown: string;
  outputs: Record<string, Output | undefined>;
}

export const loadGolden = (): { cases: GoldenCase[] } => JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/markdown-baseline.json"), "utf8")) as { cases: GoldenCase[] };

const errorOf = (error: unknown): { error: string } => ({ error: error instanceof Error ? `${error.name}: ${error.message}`.split("\n")[0] : String(error) });

/** Writes `markdown` back through the editor in one preset. */
export function runNewEngine(markdown: string, configuration: EditorConfiguration): Output {
  let editor: Editor | null = null;
  try {
    editor = new Editor({ extensions: buildEditorExtensions({ kbPolicy: configuration === "v2Kb" }), content: markdown });
    return getEditorMarkdown(editor);
  } catch (error) {
    return errorOf(error);
  } finally {
    editor?.destroy();
  }
}
