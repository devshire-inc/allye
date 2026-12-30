import type { ReactNode } from "react";

import { SPEC_STATUSES, SPEC_STATUS_CONFIG } from "@/lib/projects/constants";
import type { EpicDetail } from "@/types/projects.types";
import { StatusChip, statusTone } from "@v2/ui";

import { ProgressBar } from "../list/ProgressBar";
import { TONE_BG } from "../group/tone-bg";
import { formatStamp } from "../spec/spec-model";
import { ActivityPanel } from "../panels";
import type { EpicPanelId } from "./epic-model";

// Panels of the epic card (ALY-164) / the stacked sections of PM-Epic (EP-12): Progress (specs by status, cancelled not
// counted), Details and Comments & activity (ALY-72.6 ActivityPanel: comments with edit / delete / react).

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-ay-10">
      <h2 className="m-ay-0 font-mono text-ay-xs font-normal uppercase text-ay-m">{`// ${title}`}</h2>
      {children}
    </section>
  );
}

function Progress({ epic }: { epic: EpicDetail }) {
  const counts = SPEC_STATUSES.map((status) => ({ status, count: (epic.specs ?? []).filter((s) => s.status === status).length })).filter(
    (c) => c.count > 0,
  );
  return (
    <div className="flex flex-col gap-ay-10">
      <ProgressBar label="Specs done" done={epic.progress?.done ?? 0} total={epic.progress?.total ?? 0} percent={epic.progress?.percent} />
      {counts.length > 0 ? (
        <ul aria-label="Specs by status" className="m-ay-0 flex list-none flex-col gap-ay-6 p-ay-0">
          {counts.map(({ status, count }) => (
            <li key={status} className="flex items-center gap-ay-8 text-ay-md text-ay-t2">
              <span aria-hidden="true" className={`size-ay-8 shrink-0 rounded-ay-pill ${TONE_BG[statusTone.spec[status]]}`} />
              <span className="flex-1">
                {SPEC_STATUS_CONFIG[status].label}
                {status === "cancelled" ? " (not counted)" : ""}
              </span>
              <span className="font-mono">{count}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function stamp(value: string | null | undefined): string {
  return value ? formatStamp(value) : "—";
}

function Details({ epic }: { epic: EpicDetail }) {
  const rows: [string, ReactNode][] = [
    ["Status", <StatusChip key="s" entity="epic" status={epic.status} />],
    ["Created", stamp(epic.created_at)],
    ["Updated", stamp(epic.updated_at)],
    ...(epic.cancelled_at ? ([["Cancelled", stamp(epic.cancelled_at)]] as [string, ReactNode][]) : []),
  ];
  return (
    <dl className="m-ay-0 flex flex-col gap-ay-8 text-ay-md">
      {rows.map(([label, value]) => (
        <div key={label} className="flex items-center justify-between gap-ay-16">
          <dt className="text-ay-m">{label}</dt>
          <dd className="m-ay-0 min-w-ay-0 text-right text-ay-t2">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** One panel of the desktop sidebar card (the card header carries the title). */
export function EpicPanelBody({ epic, panel }: { epic: EpicDetail; panel: EpicPanelId }) {
  switch (panel) {
    case "progress":
      return <Progress epic={epic} />;
    case "details":
      return <Details epic={epic} />;
    case "activity":
      return <ActivityPanel entityType="epic" entityId={epic.id} />;
  }
}

/** The three panels stacked, below md where there is no dock. */
export function EpicSidePanel({ epic }: { epic: EpicDetail }) {
  return (
    <>
      <Section title="Progress">
        <Progress epic={epic} />
      </Section>
      <Section title="Details">
        <Details epic={epic} />
      </Section>
      <Section title="Comments & activity">
        <ActivityPanel entityType="epic" entityId={epic.id} />
      </Section>
    </>
  );
}
