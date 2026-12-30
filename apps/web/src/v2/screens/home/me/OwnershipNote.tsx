import { PixelIcon } from "@v2/assets";

import { ICON_INLINE } from "../home-utils";

// Ownership note of the Me board (`merge` in `lanes_me`, d2.py; BR-05): the page says what "mine" means.
//

export function OwnershipNote() {
  return (
    <section aria-label="What is mine" className="flex flex-col gap-ay-4 text-ay-sm text-ay-m">
      <span className="flex items-center gap-ay-10">
        <PixelIcon name="swap" size={ICON_INLINE} />
        <span>
          <b className="font-semibold text-ay-t2">My Work is this view.</b> /my-work redirects to ?view=me; empty lanes collapse.
        </span>
      </span>
      <span className="pl-ay-24">
        Mine = spec.owner (defaults to the creator) and task.assignee (defaults to nobody: unassigned tasks never show here). Epics have no
        owner: an epic is mine when I own one of its specs.
      </span>
    </section>
  );
}
