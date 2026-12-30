// "Recently updated" specs (PO-06, PO-10, PO-13): the six latest by activity. useSpecs returns [] when the
// list request fails (ALY-84), so a failure shows the empty copy until that bugfix lands.
import { ICON_2XS, ICON_XS, ICON_SM, ICON_LG } from "../icon-sizes";
import { formatDistanceToNow } from "date-fns";
import { Link } from "react-router-dom";

import { useSpecs } from "@/hooks/use-specs";
import { projectPath, specPath } from "@/lib/projects/routes";
import { PixelIcon } from "@v2/assets";
import { Card, Skeleton, StatusChip } from "@v2/ui";

const LIMIT = 6;

export function RecentSpecs({ projectId, projectKey }: { projectId: string; projectKey: string }) {
  const { data: specs = [], isLoading } = useSpecs({ project_id: projectId, include_done: true });
  const recent = [...specs]
    .sort((a, b) => (b.last_activity_at ?? b.updated_at ?? "").localeCompare(a.last_activity_at ?? a.updated_at ?? ""))
    .slice(0, LIMIT);

  return (
    <Card padding="16" gap="6" aria-label="Recently updated">
      <div className="mb-ay-6 flex items-baseline justify-between">
        <h2 className="m-ay-0 text-ay-lg font-semibold text-ay-t">Recently updated</h2>
        <Link to={projectPath(projectKey, "specs", { view: "list" })} className="text-ay-sm text-ay-a">
          All specs
        </Link>
      </div>
      {isLoading ? (
        <div className="flex flex-col gap-ay-8" role="status" aria-label="Loading recent specs">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} shape="block" />
          ))}
        </div>
      ) : recent.length === 0 ? (
        <p className="m-ay-0 flex items-center gap-ay-8 py-ay-16 text-ay-md text-ay-m">
          <PixelIcon name="docs" size={ICON_SM} /> No spec activity yet.
        </p>
      ) : (
        <ul className="m-ay-0 flex list-none flex-col gap-ay-6 p-ay-0" aria-label="Recently updated specs">
          {recent.map((spec) => {
            const at = spec.last_activity_at ?? spec.updated_at;
            return (
              <li key={spec.id}>
                <Link
                  to={specPath(projectKey, spec.key)}
                  className="flex items-center gap-ay-12 rounded-ay-12 bg-ay-r px-ay-12 py-ay-10 text-ay-t hover:bg-ay-as"
                >
                  <span className="w-ay-52 shrink-0 font-mono text-ay-xs text-ay-m">{spec.key}</span>
                  <span className="min-w-ay-0 flex-1 truncate text-ay-md">{spec.title}</span>
                  <StatusChip entity="spec" status={spec.status} />
                  {at ? (
                    <span className="hidden shrink-0 text-right font-mono text-ay-xs text-ay-m sm:inline">
                      {formatDistanceToNow(new Date(at), { addSuffix: true })}
                    </span>
                  ) : null}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
