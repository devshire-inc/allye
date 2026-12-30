/** PixelIcon size of the Home controls (lane icons, toggle). */
export const ICON_INLINE = 12;

/** Count as the phone pills and lane heads write it: `N`, `N+` for a lower bound, a dash while unknown. */
export function formatLaneCount(count: { status: string; count: number; approximate: boolean }): string {
  return count.status === "success" ? `${count.count}${count.approximate ? "+" : ""}` : "–";
}
