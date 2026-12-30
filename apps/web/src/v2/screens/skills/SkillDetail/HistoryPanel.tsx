import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { Button, ErrorState, Pill, Sheet, SheetContent, SheetHeader, SheetTitle, Skeleton } from "@v2/ui";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useSkillRevisions } from "@/hooks/use-skills";
import type { TSkill, TSkillRevision } from "@/types/skills.types";

import { dayTime, revisionAuthor, revisionLabel } from "./format";

// History of a skill (ALY-75.8). Ungated (v1 has no gate); Restore needs `canRestore`
// (skill.edit). Prototype Skills.dc.html: a NON-modal floating aside at md and up (top 96 -> composer-top 90,
// right 18 -> 20, width 320 -> listbox-max 300, radius 18 -> 16: token normalization), M-Skills.dc.html: a sheet.
interface HistoryPanelProps {
  skill: TSkill;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canRestore: boolean;
  /** Controls are disabled while the workspace saves (v1 navigationDisabled). */
  busy: boolean;
  previewId: string | null;
  restoringId: string | null;
  onPreview: (revision: TSkillRevision | null) => void;
  onRestore: (revision: TSkillRevision) => void;
}

export function HistoryPanel({ skill, open, onOpenChange, canRestore, busy, previewId, restoringId, onPreview, onRestore }: HistoryPanelProps) {
  const query = useSkillRevisions(skill.id, open);
  const revisions = query.data;
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const content = (
    <>
        {query.isError && !revisions ? (
          <ErrorState variant="inline" error={query.error} onRetry={() => void query.refetch()} />
        ) : !revisions ? (
          <div role="status" aria-label="Loading history">
            <Skeleton className="h-ay-40" />
          </div>
        ) : revisions.length === 0 ? (
          <p className="m-ay-0 text-ay-md text-ay-m">No earlier revisions.</p>
        ) : (
          <ol className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0">
            {revisions.map((revision) => {
              const latest = revision.id === skill.revisionId;
              const label = revisionLabel(revision);
              const previewing = previewId === revision.id;
              return (
                <li key={revision.id} className="flex items-center gap-ay-10 rounded-ay-12 border border-ay-b bg-ay-p px-ay-12 py-ay-10">
                  <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
                    <span className="flex items-center gap-ay-8 text-ay-md text-ay-t">
                      <span>Revision {label}</span>
                      {latest ? <Pill size="sm" tone="green">Latest</Pill> : null}
                    </span>
                    <span className="font-mono text-ay-xs text-ay-m">
                      {dayTime(revision.createdAt)} · {revisionAuthor(revision, skill)}
                    </span>
                  </div>
                  {revision.content !== undefined ? (
                    <Button variant="ghost" size="sm" onClick={() => onPreview(previewing ? null : revision)}>
                      {previewing ? "Hide preview" : "Preview"}
                    </Button>
                  ) : null}
                  {canRestore && !latest ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      aria-label={`Restore revision ${label}`}
                      loading={restoringId === revision.id}
                      disabled={busy || restoringId !== null}
                      onClick={() => onRestore(revision)}
                    >
                      Restore
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}
    </>
  );
  if (desktop) {
    if (!open) return null;
    return (
      <aside
        aria-label="History"
        className="absolute right-ay-20 top-ay-composer-top z-20 flex w-ay-listbox-max flex-col gap-ay-10 rounded-ay-16 border border-ay-b2 bg-ay-r p-ay-16 text-ay-md shadow-ay-float"
      >
        <span className="flex items-center justify-between font-mono text-ay-xs uppercase text-ay-m">
          History
          <Button variant="ghost" size="sm" aria-label="Close history" onClick={() => onOpenChange(false)}>
            ×
          </Button>
        </span>
        {content}
      </aside>
    );
  }
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent aria-describedby={undefined}>
        <SheetHeader>
          <SheetTitle className="text-ay-xl">History</SheetTitle>
        </SheetHeader>
        {content}
      </SheetContent>
    </Sheet>
  );
}
