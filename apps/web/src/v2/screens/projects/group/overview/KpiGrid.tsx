// KPI cards (PO-01, P-Overview "Stats"): Total specs (excl. cancelled), % Completed, Velocity, Avg time per spec.
import { ICON_2XS, ICON_XS, ICON_SM, ICON_LG } from "../icon-sizes";
import { activeSpecsCount } from "@/lib/projects/format";
import type { ProjectOverview } from "@/types/projects.types";
import { PixelIcon, type GlyphName } from "@v2/assets";
import { Card } from "@v2/ui";

function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatDays(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return `${formatNumber(value)}d`;
}

function Kpi({ glyph, label, value, hint }: { glyph: GlyphName; label: string; value: string; hint: string }) {
  return (
    <Card padding="16" gap="6" aria-label={label}>
      <span className="flex items-center justify-between font-mono text-ay-xs uppercase tracking-wide text-ay-m">
        <span>{label}</span>
        <span className="text-ay-a">
          <PixelIcon name={glyph} size={ICON_SM} />
        </span>
      </span>
      <span className="font-mono text-ay-4xl font-bold tracking-tight text-ay-t">{value}</span>
      <span className="text-ay-sm text-ay-m">{hint}</span>
    </Card>
  );
}

export function KpiGrid({ overview }: { overview: ProjectOverview }) {
  const { count, cancelled } = activeSpecsCount(overview);
  const done = overview.specs_by_status?.done ?? 0;
  const velocity = overview.velocity_specs_per_week;
  return (
    <div className="grid grid-cols-2 gap-ay-12 md:grid-cols-4" data-testid="project-kpis">
      <Kpi
        glyph="layers"
        label="Total specs"
        value={String(count)}
        hint={cancelled > 0 ? `excl. ${cancelled} cancelled` : "excl. cancelled"}
      />
      <Kpi
        glyph="check"
        label="% Completed"
        value={`${Math.round(overview.specs_done_percent ?? 0)}%`}
        hint={count > 0 ? `${done} of ${count} specs done` : "No specs yet"}
      />
      <Kpi
        glyph="gauge"
        label="Velocity"
        value={formatNumber(velocity)}
        hint={velocity ? "specs done per week" : "specs done per week · none finished yet"}
      />
      <Kpi
        glyph="clock"
        label="Avg time per spec"
        value={formatDays(overview.avg_approved_to_done_days)}
        hint={
          overview.avg_approved_to_done_days == null ? "approved → done · shown once a spec is done" : "approved → done"
        }
      />
    </div>
  );
}
