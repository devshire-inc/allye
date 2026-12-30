/** The key prefix proposed for a new team: up to four initials, or the first four letters of a single word. */
export function generatePrefix(name: string): string {
  const words = name.split(' ').filter((word) => word.length > 0)
  if (words.length === 1) return words[0].slice(0, 4).toUpperCase()
  return words.map((word) => word[0]).join('').slice(0, 4).toUpperCase()
}
