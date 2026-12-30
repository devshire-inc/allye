import { useState } from "react";

import { useRevertSpec, useSpecDiff, useSpecVersions } from "@/hooks/use-specs";
import type { SpecDetail, SpecVersionSummary } from "@/types/projects.types";
import { Button, EmptyState, ErrorState, Pill, Skeleton, toUserError, type UserError } from "@v2/ui";

import { ChangeNoteDialog } from "./ChangeNoteDialog";
import { revertNotice, formatStamp } from "./spec-model";
import { SpecVersionDiff } from "./SpecVersionDiff";

// History tab (v1 SpecHistoryTab, SC-20, SC-21, SC-44, SC-45): versions with author, date and change note,
// view a version (the screen shows it read-only through the Document), compare two with the structured diff,
// and revert (a new version; change note required while in progress; gated spec.content.edit by the caller).

/** Compare / View / Revert reach the tap-target token (40) on touch screens only (`coarse:`, desktop unchanged); Button already lifts to 52 there, this also covers the min width. */
const TAP = "coarse:min-h-ay-40 coarse:min-w-ay-40";

export interface SpecHistoryProps {
  spec: Pick<SpecDetail, "key" | "status" | "current_version">;
  projectKey: string;
  /** `spec.content.edit` gate result. */
  canRevert: boolean;
  /** Phones: unified diff only. */
  compact?: boolean;
  /** Single-card layout (320px sidebar): tighter rows, actions on their own line, truncated change note. */
  dense?: boolean;
  /** When given, Compare hands the sorted pair to the caller (the screen shows the diff) instead of an inline diff. */
  onCompare?: (from: number, to: number) => void;
  onView: (version: number) => void;
}

export function SpecHistory({ spec, projectKey, canRevert, compact, dense, onCompare, onView }: SpecHistoryProps) {
  const versions = useSpecVersions(spec.key);
  const [selected, setSelected] = useState<number[]>([]);
  const [compare, setCompare] = useState<[number, number] | null>(null);
  const [reverting, setReverting] = useState<SpecVersionSummary | null>(null);
  const [revertError, setRevertError] = useState<UserError | null>(null);
  const diff = useSpecDiff(spec.key, compare?.[0], compare?.[1]);
  const revert = useRevertSpec();
  const required = spec.status === "in_progress";

  const toggle = (version: number) => {
    setCompare(null);
    setSelected((prev) => (prev.includes(version) ? prev.filter((v) => v !== version) : [...prev, version].slice(-2)));
  };

  const submitRevert = (note: string) => {
    if (!reverting) return;
    setRevertError(null);
    revert.mutate(
      { idOrKey: spec.key, version: reverting.version, changeNote: note || undefined },
      {
        onSuccess: () => setReverting(null),
        onError: (error) =>
          setRevertError(toUserError(error, { operation: "spec.revert", entityKey: spec.key, projectKey })),
      },
    );
  };

  if (versions.isLoading) {
    return (
      <div role="status" aria-label="Loading versions" className="flex flex-col gap-ay-8">
        <Skeleton />
        <Skeleton className="w-2/3" />
      </div>
    );
  }
  if (versions.isError) {
    return <ErrorState variant="inline" error={versions.error} context={{ operation: "spec.versions", entityKey: spec.key, projectKey }} onRetry={() => void versions.refetch()} />;
  }
  const list = versions.data ?? [];
  if (list.length === 0) return <EmptyState title="No versions yet" />;

  const sorted = [...selected].sort((a, b) => a - b) as [number, number];

  return (
    <div className="flex flex-col gap-ay-12">
      <div className="flex flex-wrap items-center gap-ay-8">
        <p className="m-ay-0 text-ay-xs text-ay-m">Select two versions to compare.</p>
        <Button className={`${TAP} ml-auto`} size="sm" variant="secondary" disabled={selected.length !== 2} onClick={() => (onCompare ? onCompare(sorted[0], sorted[1]) : setCompare(sorted))}>
          Compare
        </Button>
      </div>

      <ul aria-label="Versions" className="m-ay-0 flex list-none flex-col divide-y divide-ay-b rounded-ay-12 border border-ay-b p-ay-0">
        {list.map((v) => (
          <li key={v.version} className={dense ? "flex flex-wrap items-start gap-ay-6 p-ay-8" : "flex items-start gap-ay-8 p-ay-10"}>
            {/* The hit area is the label (tap-target token, ALY-175 BR-05); the box inside keeps its size. */}
            <label className="flex shrink-0 cursor-pointer items-center justify-center coarse:-m-ay-8 coarse:min-h-ay-40 coarse:min-w-ay-40">
              <input
                type="checkbox"
                aria-label={`Select v${v.version}`}
                checked={selected.includes(v.version)}
                onChange={() => toggle(v.version)}
                className="mt-ay-4 coarse:mt-ay-0 coarse:size-ay-16"
              />
            </label>
            <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
              <div className="flex flex-wrap items-center gap-ay-6 text-ay-sm">
                <span className="font-mono font-bold text-ay-t">v{v.version}</span>
                {v.is_current ? <Pill tone="accent">current</Pill> : null}
                <span className="text-ay-m">
                  {v.created_by?.name} · {formatStamp(v.created_at)}
                </span>
                {v.approvals_count > 0 ? (
                  <span className="text-ay-2xs text-ay-m">
                    {v.approvals_count} approval{v.approvals_count === 1 ? "" : "s"}
                  </span>
                ) : null}
              </div>
              {v.change_note ? (
                <p className={dense ? "m-ay-0 truncate text-ay-sm italic text-ay-m" : "m-ay-0 text-ay-sm italic text-ay-m"}>{v.change_note}</p>
              ) : null}
            </div>
            <span className={dense ? "flex w-full items-center justify-end gap-ay-4" : "contents"}>
            <Button size="sm" variant="ghost" className={TAP} aria-label={`View v${v.version}`} onClick={() => onView(v.version)}>
              View
            </Button>
            {canRevert && !v.is_current ? (
              <Button
                size="sm"
                variant="ghost"
                className={TAP}
                aria-label={`Revert to v${v.version}`}
                onClick={() => {
                  setRevertError(null);
                  setReverting(v);
                }}
              >
                Revert
              </Button>
            ) : null}
            </span>
          </li>
        ))}
      </ul>

      {compare && !onCompare ? (
        <div className="rounded-ay-12 border border-ay-b p-ay-10">
          {diff.isLoading ? (
            <div role="status" aria-label="Loading diff">
              <Skeleton />
            </div>
          ) : diff.data ? (
            <SpecVersionDiff diff={diff.data} compact={compact} />
          ) : (
            <div className="flex flex-col gap-ay-8">
              <p className="m-ay-0 text-ay-sm text-ay-red">Could not load the diff.</p>
              {diff.error ? <ErrorState variant="inline" error={diff.error} context={{ operation: "spec.diff", entityKey: spec.key, projectKey }} /> : null}
            </div>
          )}
        </div>
      ) : null}

      {reverting ? (
        <ChangeNoteDialog
          open
          title={`Revert to v${reverting.version}?`}
          description={`Reverting creates a new version (v${spec.current_version + 1}) with the content of v${reverting.version}. History is kept. ${revertNotice(spec.status)}`.trim()}
          required={required}
          initialNote={`Revert to v${reverting.version}`}
          confirmLabel="Revert"
          busy={revert.isPending}
          error={revertError}
          onSubmit={submitRevert}
          onClose={() => setReverting(null)}
        />
      ) : null}
    </div>
  );
}
