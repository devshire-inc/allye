// Marks a task whose spec was cancelled (ALY-72.7, TT-11): its done work no longer counts toward an active spec.
import { PixelIcon } from "@v2/assets";

import { ICON_2XS } from "../group/icon-sizes";

export function SpecCancelledBadge({ specKey }: { specKey: string }) {
  return (
    <span
      title={`Spec ${specKey} was cancelled; this task no longer counts toward an active spec.`}
      className="inline-flex items-center gap-ay-4 rounded-ay-pill bg-ay-r px-ay-6 text-ay-2xs font-bold text-ay-m"
    >
      <PixelIcon name="ban" size={ICON_2XS} />
      Spec cancelled
    </span>
  );
}
