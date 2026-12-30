import { Fragment, useState } from "react";

import { toSideBySide } from "@/lib/projects/diff";
import type { SpecDiff, SpecDiffHunk, SpecDiffLine } from "@/types/projects.types";
import { Button } from "@v2/ui";
import { cn } from "@v2/ui/cn";

// Structured diff of two versions (v1 SpecVersionDiff, SC-20): unified or side by side; phones unified only.

const LINE_TONE: Record<SpecDiffLine["type"], string> = {
  add: "bg-ay-as text-ay-g",
  del: "bg-ay-rs text-ay-red",
  context: "text-ay-m",
};
const PREFIX: Record<SpecDiffLine["type"], string> = { add: "+", del: "-", context: " " };

const hunkHeader = (h: SpecDiffHunk) => `@@ -${h.old_start},${h.old_lines} +${h.new_start},${h.new_lines} @@`;

export function SpecVersionDiff({ diff, compact }: { diff: SpecDiff; compact?: boolean }) {
  const [mode, setMode] = useState<"unified" | "split">("unified");
  const view = compact ? "unified" : mode;

  return (
    <div className="flex flex-col gap-ay-8" aria-label={`Diff v${diff.from} → v${diff.to}`}>
      <div className="flex flex-wrap items-center gap-ay-8 text-ay-sm">
        <span className="font-mono font-bold text-ay-t">
          v{diff.from} → v{diff.to}
        </span>
        <span className="text-ay-g">+{diff.stats.additions}</span>
        <span className="text-ay-red">-{diff.stats.deletions}</span>
        {compact ? null : (
          <div role="group" aria-label="Diff layout" className="ml-auto flex items-center gap-ay-4">
            <Button size="sm" variant={mode === "unified" ? "secondary" : "ghost"} aria-pressed={mode === "unified"} onClick={() => setMode("unified")}>
              Unified
            </Button>
            <Button size="sm" variant={mode === "split" ? "secondary" : "ghost"} aria-pressed={mode === "split"} onClick={() => setMode("split")}>
              Side by side
            </Button>
          </div>
        )}
      </div>

      {diff.title_changed && diff.title ? (
        <div className="rounded-ay-8 border border-ay-warn px-ay-8 py-ay-6 text-ay-sm text-ay-t">
          <span className="font-bold">Title changed: </span>
          <span className="line-through opacity-70">{diff.title.from}</span> → <span>{diff.title.to}</span>
        </div>
      ) : null}

      {diff.hunks.length === 0 ? (
        <p className="m-ay-0 text-ay-sm text-ay-m">No content changes.</p>
      ) : (
        <div className="overflow-x-auto rounded-ay-8 border border-ay-b font-mono text-ay-xs">
          {diff.hunks.map((hunk, hunkIndex) => (
            <Fragment key={hunkIndex}>
              <div className="border-b border-ay-b bg-ay-p px-ay-8 text-ay-m">{hunkHeader(hunk)}</div>
              {view === "unified" ? (
                hunk.lines.map((line, lineIndex) => (
                  <div key={lineIndex} data-diff-line={line.type} className={cn("whitespace-pre-wrap break-words px-ay-8", LINE_TONE[line.type])}>
                    <span className="mr-ay-8 select-none opacity-60">{PREFIX[line.type]}</span>
                    {line.text}
                  </div>
                ))
              ) : (
                <div className="grid grid-cols-2">
                  {toSideBySide(hunk).map((row, rowIndex) => (
                    <Fragment key={rowIndex}>
                      <div className={cn("whitespace-pre-wrap break-words border-r border-ay-b px-ay-8", row.left ? LINE_TONE[row.left.line.type] : "bg-ay-p")}>
                        {row.left ? (
                          <>
                            <span className="mr-ay-8 inline-block w-ay-24 select-none text-right opacity-50">{row.left.no}</span>
                            {row.left.line.text}
                          </>
                        ) : null}
                      </div>
                      <div className={cn("whitespace-pre-wrap break-words px-ay-8", row.right ? LINE_TONE[row.right.line.type] : "bg-ay-p")}>
                        {row.right ? (
                          <>
                            <span className="mr-ay-8 inline-block w-ay-24 select-none text-right opacity-50">{row.right.no}</span>
                            {row.right.line.text}
                          </>
                        ) : null}
                      </div>
                    </Fragment>
                  ))}
                </div>
              )}
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
