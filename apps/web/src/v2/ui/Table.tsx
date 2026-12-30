import { type ForwardedRef, type HTMLAttributes, type ReactNode, type Ref, forwardRef, useCallback, useEffect } from "react";

import { cn } from "./cn";
import { FOCUS_RING, FOCUS_WITHIN_RING } from "./focus";
import { COLUMN_WIDTHS } from "@v2/tokens/scales";

import {
  DEFAULT_ROW_HEIGHT,
  assignScrollRef,
  ROW_BASE_CLASS,
  ROW_HEIGHT_CLASS,
  type RowHeight,
  useVirtualRows,
  warnDuplicates,
} from "./use-virtual-rows";

// Table (ALY-69.8, AC-08, BR-06, D-04, D-07): virtualized table with a sticky header. Prototype (P-Tasks
// list): header padding 10/16, mono 11 muted, 1px bottom border; rows 13px, column gap 10, columns
// 34/96/1fr/90/110/90/140/150. Normalized: column widths -> COLUMN_WIDTHS steps (tokens/scales.ts);
// header padding 10/16 -> fixed 40 header height; row padding 9 -> token row height; hover var(--hv) has
// no token -> bg-ay-r.
// Size the table with `className` (bounded height): it is the scroll container. Rows are role=row with
// a roving tab stop when `keyboardNav` is on; Enter/Space activate only from the row itself.

/** Column width step name (COLUMN_WIDTHS); `fill` takes the remaining space. */
export type ColumnWidth = keyof typeof COLUMN_WIDTHS | "fill";

/** Sticky header height in px; also the virtualizer's scroll margin so scrollToIndex is not clipped. */
const HEADER_HEIGHT = 40;

export interface TableColumn<T> {
  id: string;
  header: ReactNode;
  cell: (row: T, index: number) => ReactNode;
  width?: ColumnWidth;
}

export interface TableProps<T> extends Omit<HTMLAttributes<HTMLDivElement>, "children" | "onKeyDown" | "dangerouslySetInnerHTML"> {
  columns: readonly TableColumn<T>[];
  rows: readonly T[];
  getRowKey: (row: T, index: number) => string;
  rowHeight?: RowHeight;
  overscan?: number;
  /** Row count above which rows are virtualized (D-04, default 100). */
  virtualizeAbove?: number;
  keyboardNav?: boolean;
  onRowActivate?: (row: T, index: number) => void;
  /** Rendered under the header instead of the rows when `rows` is empty (compose an EmptyState). */
  empty?: ReactNode;
}

function template(columns: readonly { width?: ColumnWidth }[]): string {
  return columns
    .map((c) => (c.width && c.width !== "fill" ? `${COLUMN_WIDTHS[c.width]}px` : "minmax(0, 1fr)"))
    .join(" ");
}

function TableInner<T>(
  {
    columns,
    rows,
    getRowKey,
    rowHeight: requestedRowHeight = DEFAULT_ROW_HEIGHT,
    overscan,
    virtualizeAbove,
    keyboardNav = false,
    onRowActivate,
    empty,
    className,
    ...rest
  }: TableProps<T>,
  ref: ForwardedRef<HTMLDivElement>,
) {
  const { scrollRef, virtualized, rowHeight, indexes, totalSize, getRowProps } = useVirtualRows({
    rows,
    getRowKey,
    headerHeight: HEADER_HEIGHT,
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
  const gridTemplateColumns = template(columns);
  useEffect(() => {
    warnDuplicates("Table columns", columns.map((c) => c.id));
  }, [columns]);

  return (
    <div
      {...rest}
      ref={setRefs}
      role="table"
      aria-rowcount={rows.length + 1}
      className={cn("overflow-y-auto", className)}
    >
      <div role="rowgroup" className="sticky top-0 z-10 bg-ay-p">
        <div
          role="row"
          aria-rowindex={1}
          className="grid items-center gap-x-ay-10 border-b border-ay-b px-ay-16 h-ay-40 font-mono text-ay-xs text-ay-m"
          style={{ gridTemplateColumns }}
        >
          {columns.map((c) => (
            <div key={c.id} role="columnheader" className="truncate text-left">
              {c.header}
            </div>
          ))}
        </div>
      </div>
      {rows.length === 0 ? (
        empty
      ) : (
        <div
          role="rowgroup"
          className="relative"
          style={virtualized ? { height: totalSize } : undefined}
        >
          {indexes.map((index) => {
            const row = rows[index];
            const { style, ...rowProps } = getRowProps(index);
            return (
              <div
                key={getRowKey(row, index)}
                role="row"
                aria-rowindex={index + 2}
                {...rowProps}
                className={cn(
                  "grid items-center gap-x-ay-10", ROW_BASE_CLASS,
                  ROW_HEIGHT_CLASS[rowHeight],
                  virtualized && "absolute inset-x-0 top-0",
                  keyboardNav && FOCUS_RING,
                  FOCUS_WITHIN_RING,
                )}
                style={{ ...style, gridTemplateColumns }}
              >
                {columns.map((c) => (
                  <div key={c.id} role="cell" className="min-w-0 truncate">
                    {c.cell(row, index)}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export const Table = forwardRef(TableInner) as <T>(
  props: TableProps<T> & { ref?: Ref<HTMLDivElement> },
) => ReturnType<typeof TableInner>;
