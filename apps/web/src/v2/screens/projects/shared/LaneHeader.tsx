// Collapsible group header of the project boards and lists (ALY-72.4; shared with the tasks tab):
// chevron toggle, title (a link when `href` is given), optional status and the item count.
import type { ReactNode } from "react";
import { Link } from "react-router-dom";

import { PixelIcon } from "@v2/assets";
import { IconButton } from "@v2/ui";

const CHEVRON = 12 as const;

export interface LaneHeaderProps {
  title: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
  /** In-app path: the title becomes a link (epic or spec lanes). */
  href?: string;
  /** Muted italic title (the "No epic" / "Unassigned" lane). */
  muted?: boolean;
  status?: ReactNode;
}

// One class string for every header (ALY-178.2, BR-02): no per-group indentation, so the first and the later
// groups share one left edge. Below md the header and its chevron reach the tap-target token (BR-03, 40).
const ROOT = "flex shrink-0 items-center gap-ay-8 font-mono text-ay-sm max-md:min-h-ay-40";
const TAP = "max-md:min-h-ay-40 max-md:min-w-ay-40";

export function LaneHeader({ title, count, collapsed, onToggle, href, muted = false, status }: LaneHeaderProps) {
  return (
    <div data-lane-header="" className={ROOT}>
      <IconButton
        size="sm"
        className={TAP}
        label={`${collapsed ? "Expand" : "Collapse"} ${title}`}
        aria-expanded={!collapsed}
        icon={<PixelIcon name={collapsed ? "chevronright" : "chevrondown"} size={CHEVRON} />}
        onClick={onToggle}
      />
      {href ? (
        <Link to={href} className="min-w-ay-0 truncate font-bold text-ay-t hover:text-ay-a">
          {title}
        </Link>
      ) : (
        <span className={muted ? "font-bold italic text-ay-m" : "font-bold text-ay-t"}>{title}</span>
      )}
      {status}
      <span aria-label={`${count} items`} className="rounded-ay-pill bg-ay-r px-ay-8 text-ay-xs text-ay-m">
        {count}
      </span>
    </div>
  );
}
