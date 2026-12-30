import { Link } from "react-router-dom";

import { PixelIcon } from "@v2/assets";

import { specPath } from "@/lib/projects/routes";

import { ICON_INLINE } from "../../home-utils";
import type { LaneSpec } from "../../lanes/lane-model";
import { projectKeyOf, type TeamCardContext } from "../card-context";
import { ageLabel } from "../format";

// Shipped (`ship_cards` in d2.py): compact card on the page background: check, key, "updated Nd", two-line title.
// No epic card (INVENTED in the audit).

export function ShippedCards({ rows, ctx }: { rows: readonly LaneSpec[]; ctx: TeamCardContext }) {
  return (
    <>
      {rows.map((spec) => {
        const age = ageLabel(spec.done_at || spec.updated_at, ctx.now);
        return (
          <Link
            key={spec.id}
            to={specPath(projectKeyOf(ctx, spec.project_id, spec.key), spec.key)}
            data-card
            className="flex min-w-0 flex-col gap-ay-4 rounded-ay-8 border border-ay-b bg-ay-bg px-ay-10 py-ay-8 no-underline transition-colors duration-ay-dim ease-ay hover:bg-ay-r motion-reduce:transition-none"
          >
            <span className="flex items-center gap-ay-6">
              <span className="text-ay-g">
                <PixelIcon name="check" size={ICON_INLINE} />
              </span>
              <span className="font-mono text-ay-2xs text-ay-m">{spec.key}</span>
              <span className="flex-1" />
              {age ? <span className="font-mono text-ay-2xs text-ay-m">updated {age}</span> : null}
            </span>
            <span className="line-clamp-2 text-ay-xs leading-snug text-ay-t2">{spec.title}</span>
          </Link>
        );
      })}
    </>
  );
}
