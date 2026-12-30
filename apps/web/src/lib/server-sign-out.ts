/**
 * Ends on the server the sign-in that `refreshToken` belongs to (ALY-311). Never awaited and never reported:
 * `keepalive` lets it outlive a page change, and plain `fetch` stays clear of the 401 refresh.
 */
export function signOutOnServer(refreshToken: string): void {
  void fetch(`${import.meta.env.VITE_API_URL || ''}/api/auth/logout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: refreshToken }),
    keepalive: true,
  }).catch(() => {})
}
