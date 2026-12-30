import { PixelIcon } from "@v2/assets";

import { ICON_INLINE } from "../home-utils";
import { CardTag } from "./cards/card-parts";

// Live slot (`live_slot(True)` in dkit.py): a dashed strip reserved for the agent sessions of ALY-113, labelled
// "later" (D-03, BR-11). No data and no request.

export function TeamLiveSlot() {
  return (
    <div
      data-testid="live-slot"
      className="flex h-ay-nav-item items-center gap-ay-12 rounded-ay-12 border border-dashed border-ay-b2 px-ay-14 text-ay-sm text-ay-m"
    >
      <span className="inline-flex shrink-0">
        <PixelIcon name="signal" size={ICON_INLINE} />
      </span>
      <CardTag>LIVE</CardTag>
      <span className="min-w-0 flex-1 truncate">
        Agent sessions will stream here when <b className="font-semibold text-ay-t2">Allye Live</b> ships.
      </span>
      <CardTag>later</CardTag>
    </div>
  );
}
