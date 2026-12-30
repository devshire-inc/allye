import type { SpecDiffHunk, SpecDiffLine } from '@/types/projects.types'

export interface SideRow {
  left?: { no: number; line: SpecDiffLine };
  right?: { no: number; line: SpecDiffLine };
}

/** Pairs deletions with the following additions so a hunk can be shown side by side. */
export function toSideBySide(hunk: SpecDiffHunk): SideRow[] {
  const rows: SideRow[] = [];
  let oldNo = hunk.old_start;
  let newNo = hunk.new_start;
  let dels: { no: number; line: SpecDiffLine }[] = [];
  let adds: { no: number; line: SpecDiffLine }[] = [];
  const flush = () => {
    const n = Math.max(dels.length, adds.length);
    for (let i = 0; i < n; i++) rows.push({ left: dels[i], right: adds[i] });
    dels = [];
    adds = [];
  };
  for (const line of hunk.lines) {
    if (line.type === "del") dels.push({ no: oldNo++, line });
    else if (line.type === "add") adds.push({ no: newNo++, line });
    else {
      flush();
      rows.push({ left: { no: oldNo++, line }, right: { no: newNo++, line } });
    }
  }
  flush();
  return rows;
}
