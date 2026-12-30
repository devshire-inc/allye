import type { BoardNotice } from "./use-board-moves";

// The Board's own polite live region (ALY-70.3, ALY-70.4, AC-13, BR-08), shared by the desktop and the
// mobile layout: canDrop reasons and the caller's UserError titles (dnd-kit's region only covers the drag).
// A new notice id is a new node, so the same text twice is announced twice.

export function NoticeRegion({ notice }: { notice: BoardNotice | null }) {
  return (
    <div role="status" aria-live="polite" aria-atomic="true" data-part="notice" className="sr-only">
      {notice ? <span key={notice.id}>{notice.text}</span> : null}
    </div>
  );
}
