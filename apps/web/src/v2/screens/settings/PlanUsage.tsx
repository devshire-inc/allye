import { cva } from "class-variance-authority";

import { Card, ErrorState, Pill, type PillTone } from "@v2/ui";

import { useOrganizationUsage } from "@/hooks/use-organization";
import type { PlanUsageLimit } from "@/types/organization.types";

import { PanelLabel, SectionHeader, SectionSkeleton } from "./settings-ui";

// ALY-343: how much of the plan is used. The server owns the limits; this screen only shows them.

const NAMES: Record<string, string> = {
  max_teams: "Teams",
  max_members: "People",
  max_projects: "Active projects",
  max_pats: "Access tokens",
  storage_mb: "Files",
  max_memories: "Memories",
  max_skills: "Skills",
  max_kb_pages: "Knowledge base pages",
};
/** A limit this app does not know yet: never its internal name (AC-10). */
const UNKNOWN_NAME = "Other limit";

/** Warning starts at 80% (D-22). */
const ALMOST_PERCENT = 80;

const MARKS = {
  almost: { label: "Almost full", tone: "warn" },
  full: { label: "Full", tone: "red" },
  over: { label: "Over the limit", tone: "red" },
} as const satisfies Record<string, { label: string; tone: PillTone }>;

const fill = cva("block h-ay-6 rounded-ay-4", {
  variants: { mark: { none: "bg-ay-a", almost: "bg-ay-warn", full: "bg-ay-red", over: "bg-ay-red" } },
});

/** MB below 1,024 MB, GB above, rounded down so a line never reads fuller than it is. */
function amount(value: number, unit: PlanUsageLimit["unit"]): string {
  if (unit !== "mb") return value.toLocaleString("en-US");
  if (value < 1024) return `${value.toLocaleString("en-US")} MB`;
  return `${(Math.floor((value / 1024) * 10) / 10).toLocaleString("en-US")} GB`;
}

function markOf(used: number, limit: number): keyof typeof MARKS | "none" {
  if (used > limit) return "over";
  if (used === limit) return "full";
  return used * 100 >= limit * ALMOST_PERCENT ? "almost" : "none";
}

function LimitLine({ line }: { line: PlanUsageLimit }) {
  const { feature, scope, unit, used, limit } = line;
  const base = Object.hasOwn(NAMES, feature) ? NAMES[feature] : UNKNOWN_NAME;
  const name = scope === "user" ? `${base} (yours)` : base;
  const mark = limit === null ? "none" : markOf(used, limit);
  // Two different amounts never read the same after the GB rounding.
  const inMb = unit === "mb" && limit !== null && used !== limit && amount(used, unit) === amount(limit, unit);
  const show = (value: number) => (inMb ? `${value.toLocaleString("en-US")} MB` : amount(value, unit));
  const text = limit === null ? `${show(used)} · Unlimited` : `${show(used)} of ${show(limit)}`;
  const percent = limit === null ? 0 : limit === 0 ? 100 : Math.min(100, Math.floor((used / limit) * 100));
  return (
    <li className="flex min-w-0 flex-col gap-ay-6">
      <div className="flex flex-wrap items-center gap-ay-8 text-ay-md">
        <span data-part="name" className="min-w-0 flex-auto break-words font-semibold text-ay-t">
          {name}
        </span>
        {mark === "none" ? null : (
          <Pill size="sm" tone={MARKS[mark].tone}>
            {MARKS[mark].label}
          </Pill>
        )}
        <span className="font-mono text-ay-sm text-ay-t2">{text}</span>
      </div>
      {limit === null ? null : (
        <span className="block h-ay-6 overflow-hidden rounded-ay-4 bg-ay-r">
          <span
            role="progressbar"
            aria-label={name}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={mark === "none" ? text : `${text}, ${MARKS[mark].label}`}
            className={fill({ mark })}
            // The width is data, so it is inline (as in the projects ProgressBar).
            style={{ width: `${percent}%` }}
          />
        </span>
      )}
      {mark === "over" ? (
        <p className="m-ay-0 text-ay-sm text-ay-m">Everything stays available. Only adding is stopped.</p>
      ) : null}
    </li>
  );
}

/** "Plan and usage" tab (D-21). Mounted only while the tab is open, so only it asks for the usage (NFR-01). */
export function PlanUsage({ mobile }: { mobile: boolean }) {
  const usage = useOrganizationUsage();
  const data = usage.data;
  return (
    <section aria-label="Plan and usage" className="flex flex-col gap-ay-14">
      <PanelLabel>PLAN AND USAGE</PanelLabel>
      {/* A failed refresh keeps the last numbers under the error. */}
      {usage.isError ? <ErrorState variant="inline" error={usage.error} onRetry={() => void usage.refetch()} /> : null}
      {data ? (
        <>
          <SectionHeader
            title={data.plan.name}
            subtitle="What your organization uses. Lines marked yours count only for you."
          />
          <Card padding={mobile ? "12" : "24"} gap="12">
            <ul aria-label="Limits" className="m-ay-0 flex list-none flex-col gap-ay-16 p-ay-0">
              {data.limits.map((line) => (
                <LimitLine key={line.feature} line={line} />
              ))}
            </ul>
          </Card>
          {data.plan.type === "free" ? <p className="m-ay-0 text-ay-md text-ay-m">Paid plans are coming soon.</p> : null}
        </>
      ) : usage.isError ? null : (
        <SectionSkeleton />
      )}
    </section>
  );
}
