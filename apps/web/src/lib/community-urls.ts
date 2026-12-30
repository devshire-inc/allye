// Community links (ALY-248, BR-07, D-69). The Discord invite is build-time configuration: only an https URL
// is accepted, anything else (unset, blank, other scheme, malformed) returns null and the entry stays hidden.
export function discordInviteUrl(): string | null {
  const raw = import.meta.env.VITE_DISCORD_INVITE_URL?.trim()
  if (!raw) return null
  try {
    return new URL(raw).protocol === 'https:' ? raw : null
  } catch {
    return null
  }
}
