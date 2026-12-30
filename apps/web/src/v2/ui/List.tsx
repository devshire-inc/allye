import { type ForwardedRef, type HTMLAttributes, type ReactNode, type Ref, forwardRef, useCallback } from "react";

import { cn } from "./cn";
import { FOCUS_RING, FOCUS_WITHIN_RING } from "./focus";
import {
  DEFAULT_ROW_HEIGHT,
  ROW_BASE_CLASS,
  ROW_HEIGHT_CLASS, type RowHeight,
  assignScrollRef,
  useVirtualRows,
} from "./use-virtual-rows";

// List (ALY-69.8, AC-08, BR-06, D-04, D-07): virtualized row list. Prototype rows (P-Tasks list):
// padding 9/16, 1px bottom border b, 13px text, hover surface. Normalized: row padding 9 -> a fixed
// token row height (32/40/52); prototype hover var(--hv) has no token -> bg-ay-r.
// Size the list with `className` (for example `flex-1 min-h-0` or a height step): virtualization
// needs a bounded scroll container (dev builds warn otherwise).
// Semantics: always role list/listitem (aria-posinset/setsize carry the virtualized position), so rows
// may contain controls. `keyboardNav` adds a roving tab stop on the row itself: arrows/Home/End move it,
// Enter/Space call `onRowActivate` only when the row itself is focused (keys typed inside a control stay
// with the control).
export interface ListProps<T>
  extends Omit<HTMLAttributes<HTMLDivElement>, "children" | "onKeyDown" | "dangerouslySetInnerHTML"> {
  rows: readonly T[];
  getRowKey: (row: T, index: number) => string;
  renderRow: (row: T, index: number) => ReactNode;
  rowHeight?: RowHeight;
  overscan?: number;
  /** Row count above which rows are virtualized (D-04, default 100). */
  virtualizeAbove?: number;
  /** Arrow/Home/End move the active row, Enter/Space call `onRowActivate`. */
  keyboardNav?: boolean;
  onRowActivate?: (row: T, index: number) => void;
  /** Rendered instead of the rows when `rows` is empty (compose an EmptyState). */
  empty?: ReactNode;
}

function ListInner<T>(
  {
    rows,
    getRowKey,
    renderRow,
    rowHeight: requestedRowHeight = DEFAULT_ROW_HEIGHT,
    overscan,
    virtualizeAbove,
    keyboardNav = false,
    onRowActivate,
    empty,
    className,
    ...rest
  }: ListProps<T>,
  ref: ForwardedRef<HTMLDivElement>,
) {
  const { scrollRef, virtualized, rowHeight, indexes, totalSize, getRowProps } = useVirtualRows({
    rows,
    getRowKey,
    rowHeight: requestedRowHeight,
    overscan,
    virtualizeAbove,
    keyboardNav,
    onRowActivate,
  });
  const setRefs = useCallback(
    (node: HTMLDivElement | null) => assignScrollRef(scrollRef, ref, node),
    [ref, scrollRef],
  );

  return (
    <div
      {...rest}
      ref={setRefs}
      role={rows.length === 0 ? undefined : "list"}
      className={cn("overflow-y-auto", className)}
    >
      {rows.length === 0 ? (
        empty
      ) : (
        <div
          className={cn("relative", !virtualized && "flex flex-col")}
          style={virtualized ? { height: totalSize } : undefined}
        >
          {indexes.map((index) => {
            const row = rows[index];
            const { style, ...rowProps } = getRowProps(index);
            return (
              <div
                key={getRowKey(row, index)}
                role="listitem"
                aria-posinset={index + 1}
                aria-setsize={rows.length}
                {...rowProps}
                style={style}
                className={cn(
                  "flex items-center", ROW_BASE_CLASS,
                  ROW_HEIGHT_CLASS[rowHeight],
                  virtualized && "absolute inset-x-0 top-0",
                  keyboardNav && FOCUS_RING,
                  FOCUS_WITHIN_RING,
                )}
              >
                {renderRow(row, index)}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export const List = forwardRef(ListInner) as <T>(
  props: ListProps<T> & { ref?: Ref<HTMLDivElement> },
) => ReturnType<typeof ListInner>;
