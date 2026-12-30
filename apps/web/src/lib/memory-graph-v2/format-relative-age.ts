export function formatRelativeAge(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime()
  const hours = ms / (1000 * 60 * 60)
  if (hours < 1) return 'just now'
  if (hours < 24) return `${Math.floor(hours)}h`
  const days = hours / 24
  if (days < 7) return `${Math.floor(days)}d`
  const weeks = days / 7
  if (weeks < 4.345) return `${Math.floor(weeks)}w`
  const months = days / 30.44
  return `${Math.floor(months)}mo`
}
