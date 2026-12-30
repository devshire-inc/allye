// Specs by status (PO-02, PO-03, P-Overview "Specs by status"): a segmented bar plus a legend. Cancelled
// specs are outside the total and get their own dashed row. A legend row opens the specs list filtered by
// that status. The prototype draws the bar, not a donut chart (D-14).
import { SPEC_STATUSES, SPEC_STATUS_CONFIG } from "@/lib/projects/constants";
import type { SpecStatus } from "@/types/projects.types";
import { Button, Card, statusTone } from "@v2/ui";

import { TONE_BG } from "../tone-bg";

interface SpecsByStatusProps {
  byStatus: Partial<Record<SpecStatus, number>>;
  /** Total of non-cancelled specs (the "Total specs" KPI). */
  total: number;
  cancelled: number;
  onSelectStatus: (status: SpecStatus) => void;
}

export function SpecsByStatus({ byStatus, total, cancelled, onSelectStatus }: SpecsByStatusProps) {
  const rows = SPEC_STATUSES.filter((status) => status !== "cancelled").map((status) => ({
    status,
    label: SPEC_STATUS_CONFIG[status].label,
    value: byStatus?.[status] ?? 0,
    tone: statusTone.spec[status],
  }));
  const segments = rows.filter((row) => row.value > 0);

  return (
    <Card padding="16" gap="12" aria-label="Specs by status">
      <div className="flex items-baseline justify-between">
        <h2 className="m-ay-0 text-ay-lg font-semibold text-ay-t">Specs by status</h2>
        <span className="font-mono text-ay-sm text-ay-m" data-testid="spec-status-total">
          {cancelled > 0 ? `${total} · ${cancelled} cancelled` : String(total)}
        </span>
      </div>
      {segments.length > 0 ? (
        <div role="img" aria-label="Specs by status" className="flex h-ay-14 gap-ay-2 overflow-hidden rounded-ay-8">
          {segments.map((row) => (
            <span
              key={row.status}
              data-testid={`spec-segment-${row.status}`}
              className={`block h-full ${TONE_BG[row.tone]}`}
              style={{ flex: `${row.value} 1 0%` }}
            />
          ))}
        </div>
      ) : null}
      <ul className="m-ay-0 grid list-none grid-cols-1 gap-ay-4 p-ay-0 sm:grid-cols-2 xl:grid-cols-3">
        {rows.map((row) => (
          <li key={row.status}>
            <Button
              variant="ghost"
              size="sm"
              className={`w-full justify-start ${row.value === 0 ? "text-ay-m" : ""}`}
              onClick={() => onSelectStatus(row.status)}
            >
              <span aria-hidden="true" className={`h-ay-8 w-ay-8 shrink-0 rounded-ay-pill ${TONE_BG[row.tone]}`} />
              <span className="flex-1 text-left font-normal">{row.label}</span>
              <span className="font-mono text-ay-t">{row.value}</span>
            </Button>
          </li>
        ))}
        {cancelled > 0 ? (
          <li>
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start text-ay-m"
              title="Cancelled specs are not counted in the total"
              onClick={() => onSelectStatus("cancelled")}
            >
              <span aria-hidden="true" className="h-ay-8 w-ay-8 shrink-0 rounded-ay-pill border border-dashed border-ay-m" />
              <span className="flex-1 text-left font-normal">Cancelled (not in total)</span>
              <span className="font-mono">{cancelled}</span>
            </Button>
          </li>
        ) : null}
      </ul>
    </Card>
  );
}
