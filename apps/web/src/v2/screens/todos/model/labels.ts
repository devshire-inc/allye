/** English labels for the Todos screens. Pure, plain strings, no markup. */
import { addDays, diffDays, isIsoDate } from './classify'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

/** "Oct 16"; the year is appended only when it differs from `today`'s year ("Jan 5, 2027"). */
export function formatShortDate(iso: string, today?: string): string {
  if (!isIsoDate(iso)) return iso
  const [y, m, d] = iso.split('-').map(Number)
  const base = `${MONTHS[m - 1]} ${d}`
  return today && isIsoDate(today) && today.slice(0, 4) !== iso.slice(0, 4) ? `${base}, ${y}` : base
}

/** "Today", "Tomorrow", otherwise "Oct 16". */
export function dayLabel(iso: string, today: string): string {
  if (!isIsoDate(iso)) return iso
  if (!isIsoDate(today)) return formatShortDate(iso)
  if (iso === today) return 'Today'
  if (iso === addDays(today, 1)) return 'Tomorrow'
  return formatShortDate(iso, today)
}

/** "Overdue 3d" for a date before today (calendar days); null when not overdue. */
export function overdueLabel(iso: string, today: string): string | null {
  if (!isIsoDate(iso) || !isIsoDate(today)) return null
  const days = diffDays(iso, today)
  return days > 0 ? `Overdue ${days}d` : null
}

/** "1/3"; null when the checklist is empty. */
export function checklistProgressLabel(done: number, total: number): string | null {
  return total > 0 ? `${Math.min(done, total)}/${total}` : null
}
